# Arms (or removes) the ONE Windows scheduled task that resumes a Claude Code session after a usage limit resets, even if
# the editor is closed by then. The plugin runs it, and only when "backgroundResume" is turned on. The task fires at
# reset +10 minutes, after the in-session trigger (reset +2 minutes), and Resume-Session.ps1 does nothing if the session
# already continued. Runs as the current user, not elevated, stores no password, writes only inside -StateDir.
# The last output line is the result; exit code 0 means success.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string]$SessionId,
    [Parameter(Mandatory)] [string]$StateDir,
    [string]$ResetUtc,                         # the limit's reset time, e.g. 2027-01-02T13:40:00Z (required unless -Disarm)
    [string]$Root,                             # the session's project folder (required unless -Disarm)
    [string]$Model,
    [string]$Effort,
    [string]$PermissionMode = 'default',       # auto | acceptEdits | default
    [string]$ClaudePath,                       # found on PATH when empty
    [switch]$DryRun,                           # check everything, schedule nothing
    [switch]$Disarm
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Stop-Refused([string]$Why) { Write-Output "ARM_REFUSED: $Why"; exit 2 }

# Only this session's own tasks. The name carries the whole session id, so sessions never touch each other.
function Get-OwnTask([string]$Base) {
    $service = New-Object -ComObject Schedule.Service
    $service.Connect()
    $folder = $service.GetFolder('\')
    foreach ($task in @($folder.GetTasks(1))) {
        if ($task.Name -match "^$([regex]::Escape($Base))-\d{12}$") { [pscustomobject]@{ Folder = $folder; Name = $task.Name } }
    }
}

try {
    if ($SessionId -notmatch '^[A-Za-z0-9_-]{8,64}$') { Stop-Refused 'the session id is not valid' }
    $StateDir = $StateDir.TrimEnd('\', '/')
    $base = "LimitGuard-Resume-$SessionId"
    $stateFile = Join-Path $StateDir "resume-$SessionId.json"

    if ($Disarm) {
        # Invalidate local state even if Task Scheduler is unavailable when we cancel.
        Remove-Item -LiteralPath $stateFile, (Join-Path $StateDir "prompt-$SessionId.json") -Force -ErrorAction SilentlyContinue
        $removed = 0
        foreach ($task in @(Get-OwnTask $base)) { $task.Folder.DeleteTask($task.Name, 0); $removed++ }
        Write-Output "removed $removed task(s)"
        exit 0
    }

    if (-not $ResetUtc) { Stop-Refused '-ResetUtc is missing' }
    if (-not $Root -or -not (Test-Path -LiteralPath $Root -PathType Container)) { Stop-Refused "the project folder does not exist: $Root" }
    if ($Model -and $Model -notmatch '^[A-Za-z0-9][A-Za-z0-9._\[\]:-]*$') { $Model = '' }
    if ($Effort -and $Effort -notin 'low', 'medium', 'high', 'xhigh', 'max') { $Effort = '' }
    if ($PermissionMode -notin 'auto', 'acceptEdits', 'default') { $PermissionMode = 'default' }

    $reset = [DateTimeOffset]::Parse($ResetUtc, [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::AssumeUniversal).ToUniversalTime()
    $fire = $reset.AddMinutes(10)
    if ($fire -le [DateTimeOffset]::UtcNow) { Stop-Refused "the reset time $ResetUtc is already past" }

    if (-not $ClaudePath) {
        # An .exe or .ps1 keeps a multi-line prompt whole; a .cmd shim cannot, so it comes last.
        $ClaudePath = @(Get-Command claude -All -CommandType Application, ExternalScript -ErrorAction SilentlyContinue |
                Where-Object { (Split-Path $_.Source -Leaf) -match '^claude(\.exe|\.cmd|\.ps1)?$' } |
                Sort-Object { @{ '.exe' = 0; '.ps1' = 1; '.cmd' = 2 }[[IO.Path]::GetExtension($_.Source).ToLowerInvariant()] ?? 3 } |
                Select-Object -First 1).Source
    }
    if (-not $ClaudePath -or -not (Test-Path -LiteralPath $ClaudePath -PathType Leaf)) { Stop-Refused 'the claude command was not found' }
    if (-not (Get-Command Register-ScheduledTask -ErrorAction SilentlyContinue)) { Stop-Refused 'Windows Task Scheduler is not available' }

    # A fresh name each time: reusing the name of a fired one-shot task lets its expiry delete the new one.
    $taskName = "$base-$($fire.ToString('yyyyMMddHHmm'))"
    $local = $fire.LocalDateTime
    $state = [ordered]@{
        resetUtc = $reset.ToString('o'); fireUtc = $fire.ToString('o'); sessionId = $SessionId; root = $Root
        model = $Model; effort = $Effort; permissionMode = $PermissionMode; claude = $ClaudePath; taskName = $taskName
    }

    if ($DryRun) {
        Write-Output ($state | ConvertTo-Json -Compress)
        Write-Output "would register $taskName at $($local.ToString('s'))"
        exit 0
    }

    # The task runs a copy in the state folder: the plugin's own folder is versioned and moves on update.
    $bin = Join-Path $StateDir 'bin'
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    $script = Join-Path $bin 'Resume-Session.ps1'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Resume-Session.ps1') -Destination $script -Force

    # Old files of other sessions.
    $now = [DateTime]::UtcNow
    Get-ChildItem -LiteralPath (Join-Path $StateDir 'modes') -Filter '*.json' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTimeUtc -lt $now.AddDays(-30) } | Remove-Item -Force -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath $StateDir -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^(resume|prompt)-.+\.json$' -and $_.LastWriteTimeUtc -lt $now.AddDays(-8) } |
        Remove-Item -Force -ErrorAction SilentlyContinue

    [IO.File]::WriteAllText($stateFile, ($state | ConvertTo-Json), [Text.UTF8Encoding]::new($false))

    $pwsh = (Get-Process -Id $PID).Path
    $action = New-ScheduledTaskAction -Execute $pwsh -Argument "-NoProfile -WindowStyle Hidden -File `"$script`" -StateDir `"$StateDir`" -SessionId $SessionId -TaskName $taskName"
    $trigger = New-ScheduledTaskTrigger -Once -At $local
    $trigger.EndBoundary = $local.AddHours(2).ToString('s')
    $settings = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable -MultipleInstances IgnoreNew `
        -ExecutionTimeLimit (New-TimeSpan -Hours 12) -DeleteExpiredTaskAfter (New-TimeSpan -Minutes 1)
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

    # Only after the new task exists, drop the older ones of this session.
    foreach ($task in @(Get-OwnTask $base)) {
        if ($task.Name -ne $taskName) { $task.Folder.DeleteTask($task.Name, 0) }
    }
    Write-Output "task $taskName runs at $($local.ToString('s'))"
    exit 0
}
catch {
    Write-Output "ARM_FAILED: $($_.Exception.Message)"
    exit 1
}
