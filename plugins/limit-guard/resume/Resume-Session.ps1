# Run by the scheduled task that Arm-Resume.ps1 registers: continues one Claude Code session headlessly after a usage limit
# reset. It does nothing when the session already continued, and at most one copy runs per session (a lease file held open).
# -Probe only answers "is no copy of this session running?" with exit 0 (free) or 3 (busy or unknown).
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string]$StateDir,
    [Parameter(Mandatory)] [string]$SessionId,
    [string]$TaskName,
    [double]$MaxLateHours = 6,
    [string]$TranscriptDir,
    [switch]$Probe
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($SessionId -notmatch '^[A-Za-z0-9_-]{8,64}$') { Write-Output 'the session id is not valid'; exit 2 }

$stateFile = Join-Path $StateDir "resume-$SessionId.json"
$claimed = Join-Path $StateDir "resume.running-$SessionId.json"
$leaseFile = Join-Path $StateDir "resume.lease-$SessionId"
$log = Join-Path $StateDir 'resume.log'

function Write-Log([string]$Text) {
    $line = "$([DateTime]::UtcNow.ToString('s'))Z $SessionId $Text"
    foreach ($try in 1..6) {
        try { Add-Content -LiteralPath $log -Value $line -Encoding utf8; return } catch { Start-Sleep -Milliseconds 200 }
    }
}

# ConvertFrom-Json turns ISO text into DateTime by itself, so accept both.
function ConvertTo-Utc($Value) {
    if ($Value -is [DateTime]) { return $Value.ToUniversalTime() }
    [DateTime]::Parse([string]$Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
}

# Only the lease holder asks, so no runner is alive: what a killed one left behind is free once no Claude process
# can still be its run. Any doubt means "busy".
function Test-ClaimFree {
    if (-not (Test-Path -LiteralPath $claimed)) { return $true }
    try {
        $running = @(Get-CimInstance Win32_Process -Filter "Name='claude.exe' OR Name='node.exe'" -ErrorAction Stop | Where-Object {
                if (-not $_.CommandLine) { $_.Name -eq 'claude.exe' }
                else { $_.CommandLine -match '(^|\s)-p(\s|$)' -and $_.CommandLine -match "--resume[\s""]+$([regex]::Escape($SessionId))" }
            })
        return $running.Count -eq 0
    }
    catch { return $false }
}

$lease = $null
foreach ($try in 1..4) {
    try { $lease = [IO.FileStream]::new($leaseFile, 'OpenOrCreate', 'ReadWrite', 'None', 1, [IO.FileOptions]::DeleteOnClose); break }
    catch { Start-Sleep -Milliseconds 400 }
}

$exit = 0
$spent = ''   # the scheduled task this run uses up
$ownsClaim = $false
try {
  do {   # one pass; 'break' leaves it early and still runs 'finally'
    if ($Probe) {
        $exit = if ($lease -and (Test-ClaimFree)) { 0 } else { 3 }
        if ($exit -eq 0) { Remove-Item -LiteralPath $claimed -Force -ErrorAction SilentlyContinue }
        break
    }
    if (-not $lease) { Write-Log 'SKIP another run holds the lease'; break }
    if (-not (Test-Path -LiteralPath $stateFile)) { Write-Log 'SKIP nothing armed'; break }
    if (-not (Test-ClaimFree)) { Write-Log 'SKIP an earlier run may still be working'; break }

    # A task that was replaced, or that fires early, must leave the newer appointment alone.
    $due = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    if ($TaskName -and [string]$due.taskName -ne $TaskName) {
        Write-Log "SKIP $TaskName was replaced by a newer task"
        if ($TaskName -like 'LimitGuard-Resume-*') { $spent = $TaskName }
        break
    }
    if ($due.fireUtc -and ((ConvertTo-Utc $due.fireUtc) - [DateTime]::UtcNow).TotalMinutes -gt 5) { Write-Log 'SKIP not due yet'; break }

    [IO.File]::Move($stateFile, $claimed, $true)
    $ownsClaim = $true
    $s = Get-Content -LiteralPath $claimed -Raw | ConvertFrom-Json
    $s | Add-Member -NotePropertyName lease -NotePropertyValue $true -Force
    $s | Add-Member -NotePropertyName runnerPid -NotePropertyValue $PID -Force
    [IO.File]::WriteAllText($claimed, ($s | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    if ([string]$s.taskName -like 'LimitGuard-Resume-*') { $spent = [string]$s.taskName }

    # Keep the log small.
    if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 512KB) {
        try { Set-Content -LiteralPath $log -Value @(Get-Content -LiteralPath $log -Tail 2000) -Encoding utf8 } catch { }
    }

    if (-not $s.resetUtc) { Write-Log 'SKIP the state file has no reset time'; break }
    $reset = ConvertTo-Utc $s.resetUtc
    $now = [DateTime]::UtcNow
    if (($now - $reset).TotalHours -gt $MaxLateHours) { Write-Log "SKIP stale: the reset was $($reset.ToString('s'))Z"; break }
    if (-not $s.root -or -not (Test-Path -LiteralPath $s.root -PathType Container)) { Write-Log "SKIP the project folder is gone: $($s.root)"; break }
    if ((Split-Path ([string]$s.claude) -Leaf) -notmatch '^claude(\.exe|\.cmd|\.ps1)?$' -or -not (Test-Path -LiteralPath $s.claude -PathType Leaf)) {
        Write-Log "SKIP not a claude command: $($s.claude)"; $exit = 1; break
    }

    if (-not $TranscriptDir) {
        $config = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }
        $TranscriptDir = Join-Path $config 'projects' (([string]$s.root).TrimEnd('\') -replace '[^A-Za-z0-9]', '-')
    }
    $own = Join-Path $TranscriptDir "$SessionId.jsonl"
    if (Test-Path -LiteralPath $own) {
        $written = (Get-Item -LiteralPath $own).LastWriteTimeUtc
        if ($written -gt $reset -or ($now - $written).TotalMinutes -lt 10) { Write-Log 'SKIP the session already continued or is in use'; break }
    }
    $fork = Get-ChildItem -LiteralPath $TranscriptDir -Filter '*.jsonl' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.BaseName -ne $SessionId -and $_.LastWriteTimeUtc -gt $reset } |
        Where-Object { (Get-Content -LiteralPath $_.FullName -TotalCount 12) -match "`"forkedFrom`":\s*\{\s*`"sessionId`":\s*`"$([regex]::Escape($SessionId))`"" } |
        Select-Object -First 1
    if ($fork) { Write-Log "SKIP the session continued as $($fork.BaseName)"; break }

    # The mode is read now, not when armed, so a later /mode change counts.
    $mode = 'standard'
    try {
        if ((Get-Content -LiteralPath (Join-Path $StateDir 'modes' "$SessionId.json") -Raw | ConvertFrom-Json).mode -eq 'afk') { $mode = 'afk' }
    }
    catch { }
    $text = ''
    try { $text = [string](Get-Content -LiteralPath (Join-Path $StateDir "prompt-$SessionId.json") -Raw | ConvertFrom-Json).$mode } catch { }
    if (-not $text) {
        $text = 'USAGE GUARD (automatic): the expected usage limit reset time has passed. Continue the work saved before the guard paused it. ' +
            'Nobody may be present: ask no questions, do nothing irreversible, and finish with a short summary.'
    }
    # cmd.exe reads a .cmd shim's arguments again, so the text loses line breaks and every character cmd acts on.
    if ([IO.Path]::GetExtension([string]$s.claude) -eq '.cmd') {
        $text = ($text -replace '\s*[\r\n]+\s*', ' ') -replace '"', "'" -replace '[&|<>^%!]', ' '
    }

    $permission = if ($s.permissionMode -in 'auto', 'acceptEdits', 'default') { [string]$s.permissionMode } else { 'default' }
    $cli = @('-p', $text, '--permission-mode', $permission, '--resume', $SessionId)
    if ($s.model -and [string]$s.model -match '^[A-Za-z0-9][A-Za-z0-9._\[\]:-]*$') { $cli += '--model', [string]$s.model }
    if ($s.effort -in 'low', 'medium', 'high', 'xhigh', 'max') { $cli += '--effort', [string]$s.effort }

    Write-Log "START headless resume mode=$mode permission=$permission in $($s.root)"
    $env:LIMIT_GUARD_RESUME_RUN = $SessionId
    # A .cmd shim starts node by name, and cmd.exe would take one from the project folder first.
    if ([IO.Path]::GetExtension([string]$s.claude) -eq '.cmd') { $env:NoDefaultCurrentDirectoryInExePath = '1' }
    Push-Location -LiteralPath $s.root
    try {
        $ErrorActionPreference = 'Continue'
        $global:LASTEXITCODE = 0
        # Claude's answer is not logged: the session transcript already holds it. A failed run keeps a short tail.
        $lines = 0
        $tail = [Collections.Generic.Queue[string]]::new()
        & $s.claude @cli *>&1 | ForEach-Object {
            $lines++
            $tail.Enqueue([string]$_)
            if ($tail.Count -gt 5) { $null = $tail.Dequeue() }
        }
        $exit = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = 'Stop'
        Pop-Location
        $env:LIMIT_GUARD_RESUME_RUN = $null
    }
    Write-Log "END exit $exit, output lines: $lines"
    if ($exit -ne 0) { foreach ($line in $tail) { Write-Log "claude: $($line.Substring(0, [Math]::Min(300, $line.Length)))" } }
  } while ($false)
}
catch {
    Write-Log "ERROR $($_.Exception.Message)"
    $exit = 1
}
finally {
    if ($ownsClaim) { Remove-Item -LiteralPath $claimed -Force -ErrorAction SilentlyContinue }
    if ($lease) { $lease.Dispose() }
    if ($spent) {
        try { Unregister-ScheduledTask -TaskName $spent -Confirm:$false -ErrorAction Stop }
        catch { Write-Log "the task $spent stays until Windows expires it: $($_.Exception.Message)" }
    }
}
exit $exit
