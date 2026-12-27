# Tests for resume/Arm-Resume.ps1 and resume/Resume-Session.ps1. No real Claude runs: a stub records how it was called.
# Everything is written to a new temporary folder. A scheduled task is registered only with -RealTask, under a random
# test session id, and it is removed again before the script ends.
#   pwsh -NoProfile -File tests/Test-Resume.ps1            # no scheduled task
#   pwsh -NoProfile -File tests/Test-Resume.ps1 -RealTask  # also register, run and remove one real task
[CmdletBinding()]
param([switch]$RealTask)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { Write-Output 'SKIP: the resume scripts are Windows only'; exit 0 }

$scripts = Join-Path (Split-Path $PSScriptRoot) 'plugins' 'limit-guard' 'resume'
$arm = Join-Path $scripts 'Arm-Resume.ps1'
$runner = Join-Path $scripts 'Resume-Session.ps1'
$pwsh = (Get-Process -Id $PID).Path

$root = Join-Path ([IO.Path]::GetTempPath()) "limit-guard-test $([guid]::NewGuid().ToString('N').Substring(0, 8))"  # with a space, on purpose
$state = Join-Path $root 'state'
$project = Join-Path $root 'project'
$transcripts = Join-Path $root 'transcripts'
$null = New-Item -ItemType Directory $state, $project, $transcripts, (Join-Path $state 'modes')
$sid = "test-$([guid]::NewGuid().ToString('N').Substring(0, 12))"
$called = Join-Path $root 'called.txt'
$log = Join-Path $state 'resume.log'
$claim = Join-Path $state "resume.running-$sid.json"
$leaseFile = Join-Path $state "resume.lease-$sid"
$stateFile = Join-Path $state "resume-$sid.json"

# Stubs. Each must be called "claude", or the scripts refuse to start it.
function New-Stub([string]$Folder, [string]$Name, [string]$Body) {
    $dir = Join-Path $root $Folder
    $null = New-Item -ItemType Directory $dir -Force
    $path = Join-Path $dir $Name
    Set-Content -LiteralPath $path -Value $Body
    $path
}
$record = "@{ args = `$args; run = `$env:LIMIT_GUARD_RESUME_RUN; dir = (Get-Location).Path } | ConvertTo-Json -Compress | Add-Content -LiteralPath '$called'"
$stub = New-Stub 'stub' 'claude.ps1' $record
$slow = New-Stub 'slow' 'claude.ps1' "$record`nStart-Sleep 60"
$talking = New-Stub 'talking' 'claude.ps1' "$record`nWrite-Output 'PRIVATE-ANSWER'"
$privateFailure = New-Stub 'privateFailure' 'claude.ps1' "$record`nWrite-Output 'PRIVATE-ANSWER'`nWrite-Error 'PRIVATE-ERROR'`nexit 7"
$throwing = New-Stub 'throwing' 'claude.ps1' "throw 'PRIVATE-EXCEPTION'"
$cmdStub = New-Stub 'cmd' 'claude.cmd' "@echo off`r`necho called %* >> `"$root\cmd-called.txt`""

$failed = [Collections.Generic.List[string]]::new()
$script:count = 0
function Assert([string]$Name, [bool]$Ok) { $script:count++; if (-not $Ok) { $failed.Add($Name); Write-Output "FAIL $Name" } }

function Reset-Folder {
    Remove-Item -LiteralPath $called -Force -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath $state -File | Remove-Item -Force
    Get-ChildItem -LiteralPath (Join-Path $state 'modes'), $transcripts -File | Remove-Item -Force
}

# The state file as Arm-Resume.ps1 writes it, for a reset that is $LateMin minutes past.
function Set-Armed {
    param([double]$LateMin = 11, [string]$Claude = $stub, [string]$Id = $sid, [hashtable]$Change = @{}, [switch]$Keep)
    if (-not $Keep) { Reset-Folder }
    $s = [ordered]@{
        resetUtc = [DateTime]::UtcNow.AddMinutes(-$LateMin).ToString('o'); sessionId = $Id; root = $project
        model = 'model-1'; effort = 'high'; permissionMode = 'auto'; claude = $Claude; taskName = ''
    }
    foreach ($key in $Change.Keys) { $s[$key] = $Change[$key] }
    $s | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state "resume-$Id.json")
    @{ afk = "AFK text`nwith a second line and `"quotes`""; standard = 'STANDARD text' } | ConvertTo-Json |
        Set-Content -LiteralPath (Join-Path $state "prompt-$Id.json")
}
function Set-Mode([string]$Mode, [string]$Id = $sid) { Set-Content -LiteralPath (Join-Path $state 'modes' "$Id.json") -Value "{`"mode`":`"$Mode`"}" }

function Invoke-Runner([string]$Id = $sid) { & $pwsh -NoProfile -File $runner -StateDir $state -SessionId $Id -TranscriptDir $transcripts *> $null; $LASTEXITCODE }
function Invoke-Probe([string]$Id = $sid) { & $pwsh -NoProfile -File $runner -StateDir $state -SessionId $Id -Probe *> $null; $LASTEXITCODE }
function Start-Runner { Start-Process $pwsh -ArgumentList "-NoProfile -File `"$runner`" -StateDir `"$state`" -SessionId $sid -TranscriptDir `"$transcripts`"" -PassThru -WindowStyle Hidden }
function Get-Calls { if (Test-Path -LiteralPath $called) { @(Get-Content -LiteralPath $called | ForEach-Object { $_ | ConvertFrom-Json }) } else { @() } }
function Get-Log { if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Raw } else { '' } }
function Wait-Until([scriptblock]$Test, [int]$Seconds = 30) {
    # Bounded by time, not by tries: a check such as Get-ScheduledTask can take seconds on a busy machine.
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    do { if (& $Test) { return $true }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $until)
    $false
}

try {
    # ---- The runner: what it starts --------------------------------------------------------------------------------------
    Set-Armed; Set-Mode 'afk'
    $exit = Invoke-Runner
    $call = @(Get-Calls)[0]
    $cli = @($call.args)
    Assert 'resumes the armed session' ($exit -eq 0 -and ($cli -join ' ') -match "--resume $sid")
    Assert 'passes the AFK prompt whole, with its line break and quotes' ($cli[0] -eq '-p' -and $cli[1] -eq "AFK text`nwith a second line and `"quotes`"")
    Assert 'passes the permission mode, model and effort' (($cli -join ' ') -match '--permission-mode auto .*--model model-1 --effort high')
    Assert 'never asks Claude to skip permissions' (($cli -join ' ') -notmatch 'dangerously|bypassPermissions')
    Assert 'tells the copy that it is the copy, and runs it in the project' ($call.run -eq $sid -and $call.dir -eq $project)
    Assert 'leaves no state, claim or lease behind' (-not (Test-Path $stateFile) -and -not (Test-Path $claim) -and -not (Test-Path $leaseFile))
    $null = Invoke-Runner
    Assert 'a second run does nothing' (@(Get-Calls).Count -eq 1)

    Set-Armed; $null = Invoke-Runner
    Assert 'no mode file means Standard Mode' (@(Get-Calls)[0].args[1] -eq 'STANDARD text')
    Set-Armed; Set-Mode 'afk' 'other-session-1'; $null = Invoke-Runner
    Assert "another session's AFK does not count" (@(Get-Calls)[0].args[1] -eq 'STANDARD text')
    Set-Armed; Remove-Item (Join-Path $state "prompt-$sid.json"); $null = Invoke-Runner
    Assert 'without a prompt file it uses a cautious default' (@(Get-Calls)[0].args[1] -match 'do nothing irreversible')

    Set-Armed -Change @{ permissionMode = 'bypassPermissions'; model = '--dangerously-skip-permissions'; effort = '--dangerously-skip-permissions' }
    $null = Invoke-Runner
    $cli = @(@(Get-Calls)[0].args) -join ' '
    Assert 'a tampered state file cannot widen permissions' ($cli -match '--permission-mode default' -and $cli -notmatch 'dangerously|--model|--effort')

    Set-Armed -Claude $privateFailure
    Assert 'a failed run keeps its exit code and logs no output' ((Invoke-Runner) -eq 7 -and (Get-Log) -match 'END exit 7' -and (Get-Log) -notmatch 'PRIVATE-')
    Set-Armed -Claude $throwing
    Assert 'exceptions do not copy private messages into the log' ((Invoke-Runner) -eq 1 -and (Get-Log) -match 'ERROR' -and (Get-Log) -notmatch 'PRIVATE-EXCEPTION')
    Set-Armed -Claude $talking
    Assert "a successful run logs the outcome, not Claude's answer" ((Invoke-Runner) -eq 0 -and (Get-Log) -match 'END exit 0, output lines: 1' -and (Get-Log) -notmatch 'PRIVATE-ANSWER')

    $other = New-Stub 'other' 'notclaude.ps1' $record
    Set-Armed -Claude $other
    Assert 'refuses to start anything not called claude' ((Invoke-Runner) -eq 1 -and @(Get-Calls).Count -eq 0)

    # cmd.exe reads special characters itself, so a prompt for a .cmd shim must not be able to run a command.
    Set-Armed -Claude $cmdStub
    @{ standard = "one`ntwo & echo x > injected.txt | more ^ %PATH% `"q`" & echo y > injected2.txt" } | ConvertTo-Json |
        Set-Content -LiteralPath (Join-Path $state "prompt-$sid.json")
    $null = Invoke-Runner
    Assert 'a .cmd shim is called' (Test-Path -LiteralPath (Join-Path $root 'cmd-called.txt'))
    Assert 'a prompt cannot run a command through a .cmd shim' (@(Get-ChildItem -LiteralPath $project -Filter 'injected*').Count -eq 0)

    # A lone quote ends the quoting PowerShell adds, and a text without spaces gets no quoting at all.
    foreach ($attack in 'say " & echo x > injected3.txt', 'a&echo.x>injected4.txt') {
        Set-Armed -Claude $cmdStub
        @{ standard = $attack } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state "prompt-$sid.json")
        $null = Invoke-Runner
        Assert "a .cmd shim does not run: $attack" (@(Get-ChildItem -LiteralPath $project -Filter 'injected*').Count -eq 0)
    }

    # ---- The runner: when it stays out -----------------------------------------------------------------------------------
    Set-Armed -LateMin 300; $null = Invoke-Runner
    Assert 'still resumes five hours late' (@(Get-Calls).Count -eq 1)
    Set-Armed -LateMin 420; $null = Invoke-Runner
    Assert 'skips when the machine was off too long' (@(Get-Calls).Count -eq 0 -and (Get-Log) -match 'SKIP stale')
    Set-Armed -Change @{ root = (Join-Path $root 'gone') }; $null = Invoke-Runner
    Assert 'skips when the project folder is gone' (@(Get-Calls).Count -eq 0)

    $own = Join-Path $transcripts "$sid.jsonl"
    Set-Armed; Set-Content -LiteralPath $own -Value '{}'; $null = Invoke-Runner
    Assert 'skips when the session already continued' (@(Get-Calls).Count -eq 0 -and (Get-Log) -match 'SKIP the session already continued')
    Set-Armed -LateMin 1; Set-Content -LiteralPath $own -Value '{}'; (Get-Item -LiteralPath $own).LastWriteTimeUtc = [DateTime]::UtcNow.AddMinutes(-5); $null = Invoke-Runner
    Assert 'skips while the session is in use' (@(Get-Calls).Count -eq 0)
    Set-Armed; Set-Content -LiteralPath (Join-Path $transcripts 'other-session-1.jsonl') -Value '{}'; $null = Invoke-Runner
    Assert 'another busy session does not block it' (@(Get-Calls).Count -eq 1)

    $fork = Join-Path $transcripts 'forked-session-1.jsonl'
    Set-Armed; Set-Content -LiteralPath $fork -Value "{`"sessionId`":`"forked-session-1`",`"forkedFrom`":{`"sessionId`":`"$sid`"}}"; $null = Invoke-Runner
    Assert 'skips when the session went on as a fork' (@(Get-Calls).Count -eq 0 -and (Get-Log) -match 'SKIP the session continued as')
    Set-Armed; Set-Content -LiteralPath $fork -Value '{"sessionId":"forked-session-1","forkedFrom":{"sessionId":"some-other-session"}}'; $null = Invoke-Runner
    Assert "another session's fork does not block it" (@(Get-Calls).Count -eq 1)

    Assert 'refuses a malformed session id' ((Invoke-Runner '..\x') -eq 2)

    # ---- One writer ------------------------------------------------------------------------------------------------------
    Set-Armed -Claude $slow
    Assert 'the probe says free before a run' ((Invoke-Probe) -eq 0)
    $first = Start-Runner; $second = Start-Runner
    $null = Wait-Until { (Get-Log) -match ' START ' -and (Get-Log) -match ' SKIP ' }
    Assert 'two runners fired together: one starts, the other logs a skip' ([regex]::Matches((Get-Log), ' START ').Count -eq 1 -and @(Get-Calls).Count -eq 1)
    Assert 'the probe says busy while the copy runs' ((Invoke-Probe) -eq 3)
    Assert 'another session is not busy' ((Invoke-Probe 'other-session-1') -eq 0)
    Set-Armed -Claude $slow -Keep
    $null = Invoke-Runner
    Assert 'armed again while the copy runs, it still does not start a second' ([regex]::Matches((Get-Log), ' START ').Count -eq 1)
    $runnerPid = (Get-Content -LiteralPath $claim -Raw | ConvertFrom-Json).runnerPid
    Assert 'the claim names the process to stop' ($runnerPid -in $first.Id, $second.Id)
    & taskkill.exe /PID $runnerPid /T /F *> $null
    $null = Wait-Until { -not (Test-Path -LiteralPath $leaseFile) }
    Assert 'killing the copy frees the lease and leaves its claim' ((Test-Path -LiteralPath $claim) -and (Invoke-Probe) -eq 0)
    Set-Armed -Keep; $null = Invoke-Runner
    Assert 'the next trigger takes over a dead claim' ([regex]::Matches((Get-Log), ' START ').Count -eq 2)

    Set-Armed; Set-Content -LiteralPath $claim -Value 'not json'; $null = Invoke-Runner
    Assert 'a claim cut off mid-write does not lock the session' (@(Get-Calls).Count -eq 1)
    Set-Armed; Set-Content -LiteralPath $claim -Value '{"runnerPid":1}'
    Assert 'a claim left with no runner is free, and the probe clears it' ((Invoke-Probe) -eq 0 -and -not (Test-Path -LiteralPath $claim))

    # ---- A replaced or early task ----------------------------------------------------------------------------------------
    Set-Armed -Change @{ taskName = 'LimitGuard-Resume-new' }
    & $pwsh -NoProfile -File $runner -StateDir $state -SessionId $sid -TranscriptDir $transcripts -TaskName 'LimitGuard-Resume-old' *> $null
    Assert 'a replaced task leaves the newer appointment alone' (@(Get-Calls).Count -eq 0 -and (Test-Path -LiteralPath $stateFile) -and (Get-Log) -match 'was replaced')
    Set-Armed -Change @{ fireUtc = [DateTime]::UtcNow.AddHours(3).ToString('o') }; $null = Invoke-Runner
    Assert 'an appointment that is not due stays armed' (@(Get-Calls).Count -eq 0 -and (Test-Path -LiteralPath $stateFile))
    Set-Armed; Set-Content -LiteralPath $leaseFile -Value 'left by a power cut'; $null = Invoke-Runner
    Assert 'a lease file that nobody holds does not block' (@(Get-Calls).Count -eq 1)

    # A claude process that outlived its runner: cmd.exe under the name claude.exe stands in for it.
    $orphanExe = Join-Path $root 'orphan' 'claude.exe'
    $null = New-Item -ItemType Directory (Split-Path $orphanExe)
    Copy-Item "$env:SystemRoot\System32\cmd.exe" $orphanExe
    Set-Armed; Set-Content -LiteralPath $claim -Value '{"lease":true,"runnerPid":1}'
    $orphan = Start-Process $orphanExe -ArgumentList "/c `"ping -n 60 127.0.0.1 >nul & rem -p x --resume $sid`"" -PassThru -WindowStyle Hidden
    Start-Sleep 1
    $null = Invoke-Runner
    Assert 'a claude that outlived its runner blocks a second one' (@(Get-Calls).Count -eq 0 -and (Invoke-Probe) -eq 3)
    & taskkill.exe /PID $orphan.Id /T /F *> $null
    $null = Wait-Until { -not (Get-Process -Id $orphan.Id -ErrorAction SilentlyContinue) }
    Assert 'once it has ended the probe says free' ((Invoke-Probe) -eq 0)

    # ---- Arming, without scheduling anything ------------------------------------------------------------------------------
    Reset-Folder
    function Invoke-Arm([hashtable]$Change = @{}, [string[]]$Extra = @('-DryRun')) {
        $p = @{ SessionId = $sid; StateDir = $state; ResetUtc = [DateTime]::UtcNow.AddHours(1).ToString('o'); Root = $project; ClaudePath = $stub }
        foreach ($key in $Change.Keys) { $p[$key] = $Change[$key] }
        $list = @(foreach ($key in $p.Keys) { if ($null -ne $p[$key]) { "-$key"; [string]$p[$key] } })
        $out = @(& $pwsh -NoProfile -File $arm @list @Extra 2>&1) -join "`n"
        [pscustomobject]@{ Exit = $LASTEXITCODE; Out = $out }
    }
    $r = Invoke-Arm
    $plan = $r.Out.Split("`n")[0] | ConvertFrom-Json
    $fireStamp = ([DateTime]$plan.fireUtc).ToUniversalTime().ToString('yyyyMMddHHmm')
    Assert 'a dry run succeeds and names one task per session and fire time' ($r.Exit -eq 0 -and $r.Out -match "would register LimitGuard-Resume-$sid-$fireStamp")
    Assert 'the task fires ten minutes after the reset' ([Math]::Abs((([DateTime]$plan.fireUtc) - ([DateTime]$plan.resetUtc)).TotalMinutes - 10) -lt 0.01)
    Assert 'a dry run writes nothing' (@(Get-ChildItem -LiteralPath $state -File -Recurse).Count -eq 0)
    $r = Invoke-Arm @{ PermissionMode = 'bypassPermissions'; Model = '-x'; Effort = 'huge' }
    $plan = $r.Out.Split("`n")[0] | ConvertFrom-Json
    Assert 'arming never records a wider permission mode or an odd model' ($plan.permissionMode -eq 'default' -and -not $plan.model -and -not $plan.effort)
    Assert 'refuses a past reset' ((Invoke-Arm @{ ResetUtc = [DateTime]::UtcNow.AddMinutes(-30).ToString('o') }).Exit -eq 2)
    Assert 'refuses a missing project folder' ((Invoke-Arm @{ Root = (Join-Path $root 'gone') }).Exit -eq 2)
    Assert 'refuses a malformed session id' ((Invoke-Arm @{ SessionId = 'x; calc' }).Out -match 'ARM_REFUSED')
    Assert 'refuses a missing reset time' ((Invoke-Arm @{ ResetUtc = $null }).Out -match 'ARM_REFUSED: -ResetUtc is missing')
    Assert 'refuses when there is no claude to start' ((Invoke-Arm @{ ClaudePath = (Join-Path $root 'no-claude.exe') }).Exit -eq 2)

    $oldPath = $env:PATH
    try {
        $env:PATH = "$(Split-Path $cmdStub);$(Split-Path $stub);$oldPath"
        $plan = (Invoke-Arm @{ ClaudePath = $null }).Out.Split("`n")[0] | ConvertFrom-Json
        Assert 'finds claude on PATH and prefers a launcher that keeps the prompt whole' ($plan.claude -notmatch '\.cmd$')
    }
    finally { $env:PATH = $oldPath }

    Set-Content -LiteralPath $stateFile -Value '{}'
    Set-Content -LiteralPath (Join-Path $state "prompt-$sid.json") -Value '{}'
    $r = @(& $pwsh -NoProfile -File $arm -Disarm -SessionId $sid -StateDir $state) -join "`n"
    Assert 'disarm removes this session state and prompt' ($r -match 'removed 0 task' -and -not (Test-Path $stateFile) -and -not (Test-Path (Join-Path $state "prompt-$sid.json")))

    Set-Armed
    $failure = & {
        function New-Object { throw 'scheduler unavailable' }
        & $arm -Disarm -SessionId $sid -StateDir $state
    }
    Assert 'scheduler failure still cancels the local appointment' ($failure -match 'ARM_FAILED: scheduler unavailable' -and -not (Test-Path -LiteralPath $stateFile))

    # ---- One real scheduled task, only when asked ------------------------------------------------------------------------
    if ($RealTask) {
        Reset-Folder
        $oldMode = Join-Path $state 'modes' 'old-session-1.json'
        Set-Content -LiteralPath $oldMode -Value '{}'; (Get-Item -LiteralPath $oldMode).LastWriteTime = (Get-Date).AddDays(-31)
        $r = Invoke-Arm -Extra @()
        $tasks = @(Get-ScheduledTask -TaskName "LimitGuard-Resume-$sid-*" -ErrorAction SilentlyContinue)
        Assert 'arming registers one task' ($r.Exit -eq 0 -and $tasks.Count -eq 1)
        Assert 'the task runs unelevated, from a copy in the state folder' ($tasks[0].Principal.RunLevel -eq 'Limited' -and $tasks[0].Actions[0].Arguments -match [regex]::Escape((Join-Path $state 'bin' 'Resume-Session.ps1')))
        Assert 'arming writes the state file and removes month-old mode files' ((Test-Path $stateFile) -and -not (Test-Path $oldMode))
        $r = Invoke-Arm @{ ResetUtc = [DateTime]::UtcNow.AddHours(2).ToString('o') } -Extra @()
        Assert 'arming again leaves one task' (@(Get-ScheduledTask -TaskName "LimitGuard-Resume-$sid-*" -ErrorAction SilentlyContinue).Count -eq 1)
        # Started by hand ahead of its time, so the appointment is moved to now first.
        $armed = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
        $armed.fireUtc = [DateTime]::UtcNow.ToString('o')
        $armed | ConvertTo-Json | Set-Content -LiteralPath $stateFile
        Start-ScheduledTask -TaskName (Get-ScheduledTask -TaskName "LimitGuard-Resume-$sid-*").TaskName
        $ran = Wait-Until { (Get-Log) -match 'END exit' } 90
        Assert 'the registered task really starts claude, in the project' ($ran -and @(Get-Calls).Count -eq 1 -and @(Get-Calls)[0].dir -eq $project)
        # A task registered from an elevated shell cannot be removed by the unelevated run: Windows expires it instead.
        $elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        if ($elevated) {
            $spent = Get-ScheduledTask -TaskName "LimitGuard-Resume-$sid-*"
            Assert 'armed elevated, the spent task expires on its own' ([bool]$spent.Settings.DeleteExpiredTaskAfter -and [bool]$spent.Triggers[0].EndBoundary)
        }
        else {
            $gone = Wait-Until { -not (Get-ScheduledTask -TaskName "LimitGuard-Resume-$sid-*" -ErrorAction SilentlyContinue) }
            Assert 'the task removes itself after it ran' $gone
            if (-not $gone) { Write-Output (Get-Log) }
        }
        $null = Invoke-Arm -Extra @()
        $r = @(& $pwsh -NoProfile -File $arm -Disarm -SessionId $sid -StateDir $state) -join "`n"
        Assert 'disarm removes the real task' ($r -match 'removed 1 task' -and -not (Get-ScheduledTask -TaskName "LimitGuard-Resume-$sid-*" -ErrorAction SilentlyContinue))
    }
}
finally {
    Get-ScheduledTask -TaskName "LimitGuard-Resume-$sid-*" -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false
    Get-CimInstance Win32_Process -Filter "Name='pwsh.exe' OR Name='claude.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($sid) -and $_.ProcessId -ne $PID } |
        ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F *> $null }
    Start-Sleep -Milliseconds 500
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failed.Count) { Write-Output "FAILED $($failed.Count) of $script:count"; exit 1 }
Write-Output "PASS $script:count checks$(if (-not $RealTask) { ' (no scheduled task; add -RealTask for that)' })"
exit 0
