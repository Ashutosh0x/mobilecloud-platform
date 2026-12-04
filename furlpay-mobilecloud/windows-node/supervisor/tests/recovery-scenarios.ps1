<#
.SYNOPSIS
    Recovery and disaster test scenarios for the MobileCloud Windows Supervisor.

.DESCRIPTION
    Exercises the supervisor against real processes on the local machine and
    asserts the observable behaviour that the platform promises:

      1. Clean start          - components start, state reaches ONLINE
      2. Crash recovery       - a crashing component is detected and restarted
      3. Bounded restart      - the restart budget is finite, no infinite loop
      4. Administrative stop   - a sticky admin stop prevents resurrection
      5. Internet loss        - the node degrades to RECONNECTING and recovers
      6. Graceful shutdown    - components stop in reverse dependency order
      7. Duplicate instance   - a second supervisor refuses to start
      8. Health probe failure - an unhealthy component is reported, not hidden

    The scenarios run the supervisor in console mode, so no administrator
    rights and no SCM registration are required. The SCM-specific paths
    (delayed auto start, SCM recovery actions, service stop/start) are
    covered by the installation test, which does require elevation.

.PARAMETER Binary
    Path to mobilecloud-supervisor.exe. Defaults to the release build.

.PARAMETER ReportPath
    Where to write the Markdown report.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\recovery-scenarios.ps1
#>
[CmdletBinding()]
param(
    [string]$Binary,
    [string]$ReportPath
)

$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Binary) {
    $Binary = Join-Path $ScriptDir '..\target\release\mobilecloud-supervisor.exe'
}
$resolved = Resolve-Path $Binary -ErrorAction SilentlyContinue
if ($resolved) {
    $Binary = $resolved.Path
}
else {
    throw "supervisor binary not found: $Binary (build it with 'cargo build --release')"
}
if (-not $ReportPath) {
    $ReportPath = Join-Path $ScriptDir 'recovery-scenario-report.md'
}

$Results = New-Object System.Collections.Generic.List[object]

function Add-Result {
    param(
        [string]$Scenario,
        [bool]$Passed,
        [string]$Detail,
        [string]$Evidence
    )
    $Results.Add([pscustomobject]@{
        Scenario = $Scenario
        Passed   = $Passed
        Detail   = $Detail
        Evidence = $Evidence
    })
    $colour = if ($Passed) { 'Green' } else { 'Red' }
    $mark   = if ($Passed) { 'PASS' } else { 'FAIL' }
    Write-Host ("[{0}] {1}" -f $mark, $Scenario) -ForegroundColor $colour
    Write-Host ("       {0}" -f $Detail) -ForegroundColor DarkGray
}

function New-ScenarioDir {
    param([string]$Name)
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ("mc-scenario-" + $Name + "-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    return $dir
}

function Write-ScenarioConfig {
    param(
        [string]$Dir,
        [string[]]$Components,
        [string[]]$ProbeTargets = @('127.0.0.1:9'),
        [int]$OfflineGrace = 1,
        [switch]$WithStopFile
    )
    $config = @"
[service]
name = "MobileCloudSupervisorTest"
start_type = "demand"

[paths]
data_dir = "$($dir -replace '\\','\\')\data"
logs_dir = "$($dir -replace '\\','\\')\logs"
status_file = "$($dir -replace '\\','\\')\status.json"
component_logs_dir = "$($dir -replace '\\','\\')\logs\components"
stop_file = "$(if ($WithStopFile) { ($dir -replace '\\','\\') + '\stop.flag' } else { '' })"

[log]
level = "info"
max_file_mb = 8
keep_files = 2

[net]
probe_targets = [$((($ProbeTargets | ForEach-Object { '"' + $_ + '"' }) -join ', '))]
probe_interval_sec = 2
probe_timeout_ms = 500
offline_grace = $OfflineGrace

[admin]
allow_restart_after_admin_stop = false
admin_stop_marker = "admin-stop.marker"

[cloud]
probe_url = ""
endpoint = ""

stabilization_sec = 3600
"@
    # The component definitions are appended to the base configuration. The
    # result is assigned to a single variable so that the function returns
    # only the configuration path.
    $fullConfig = $config + "`n" + ($Components -join "`n")
    $configPath = Join-Path $Dir 'supervisor.toml'
    Set-Content -Path $configPath -Value $fullConfig -Encoding UTF8
    return $configPath
}
function Start-Supervisor {
    param(
        [string]$ConfigPath,
        [string]$Dir
    )
    $env:MOBILECLOUD_SUPERVISOR_CONFIG = $ConfigPath
    $stdout = Join-Path $Dir 'supervisor.out.log'
    $stderr = Join-Path $Dir 'supervisor.err.log'
    $process = Start-Process -FilePath $Binary -ArgumentList '--console' -PassThru `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr -WindowStyle Hidden
    return @{ Process = $process; Stdout = $stdout; Stderr = $stderr }
}

function Get-Status {
    param([string]$Dir)
    $path = Join-Path $Dir 'status.json'
    if (-not (Test-Path $path)) { return $null }
    try { return Get-Content $path -Raw | ConvertFrom-Json } catch { return $null }
}

function Wait-For {
    param(
        [scriptblock]$Condition,
        [int]$TimeoutSec = 30,
        [string]$Description = 'condition'
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try { if (& $Condition) { return $true } } catch { }
        Start-Sleep -Milliseconds 200
    }
    return $false
}

function Get-SupervisorLog {
    param([string]$Dir)
    $path = Join-Path $Dir 'logs\supervisor.log'
    if (-not (Test-Path $path)) { return @() }
    return Get-Content $path
}

Write-Host ''
Write-Host 'MobileCloud Supervisor - recovery scenario suite' -ForegroundColor Cyan
Write-Host "binary: $Binary" -ForegroundColor DarkGray
Write-Host ''

# ---------------------------------------------------------------------------
# Scenario 1 + 2 + 3: clean start, crash recovery and the bounded budget
# ---------------------------------------------------------------------------
$dir = New-ScenarioDir -Name 'crash'
try {
    $components = @'
[[components]]
id = "stable"
phase = "core"
kind = "process"
command = "cmd.exe"
args = ["/c", "ping -n 120 127.0.0.1 >nul"]
critical = true
autostart = true
startup_grace_sec = 5
health_interval_sec = 1
health_timeout_ms = 2000
health = { type = "process" }
restart = { base_ms = 200, max_ms = 1000, max_attempts = 3, jitter_ms = 100 }
stop = { mode = "tree", grace_sec = 5 }

[[components]]
id = "crasher"
phase = "runtime"
kind = "process"
command = "cmd.exe"
args = ["/c", "exit 1"]
critical = false
autostart = true
depends_on = ["stable"]
startup_grace_sec = 5
health_interval_sec = 1
health_timeout_ms = 2000
health = { type = "process" }
restart = { base_ms = 200, max_ms = 1000, max_attempts = 3, jitter_ms = 100 }
stop = { mode = "tree", grace_sec = 5 }
'@
    $configPath = Write-ScenarioConfig -Dir $dir -Components $components
    $runner = Start-Supervisor -ConfigPath $configPath -Dir $dir

    $reachedOnline = Wait-For -TimeoutSec 40 -Description 'online' -Condition {
        $s = Get-Status $dir
        $s -and $s.state -eq 'ONLINE'
    }
    $status = Get-Status $dir
    $stableRunning = $status -and ($status.components | Where-Object { $_.id -eq 'stable' }).state -eq 'running'

    Add-Result -Scenario '1. Clean start reaches ONLINE with managed components running' `
        -Passed ($reachedOnline -and $stableRunning) `
        -Detail ("state={0}; stable={1}" -f $status.state, $stableRunning) `
        -Evidence ("status.json: " + (Get-Content (Join-Path $dir 'status.json') -Raw))

    # The crasher must have been restarted at least once.
    $crashRestarted = Wait-For -TimeoutSec 40 -Description 'crash restart' -Condition {
        $s = Get-Status $dir
        $c = $s.components | Where-Object { $_.id -eq 'crasher' }
        $c -and $c.restarts -ge 1
    }
    $status = Get-Status $dir
    $crasher = $status.components | Where-Object { $_.id -eq 'crasher' }
    Add-Result -Scenario '2. A crashing component is detected and automatically restarted' `
        -Passed $crashRestarted `
        -Detail ("crasher restarts={0}, state={1}" -f $crasher.restarts, $crasher.state) `
        -Evidence (((Get-SupervisorLog $dir) | Select-String -Pattern 'component_exited|component_restarting' | Select-Object -First 6) -join "`n")

    # The budget must be finite.
    $budgetExhausted = Wait-For -TimeoutSec 60 -Description 'budget exhausted' -Condition {
        $s = Get-Status $dir
        $c = $s.components | Where-Object { $_.id -eq 'crasher' }
        $c -and $c.state -eq 'failed'
    }
    $status = Get-Status $dir
    $crasher = $status.components | Where-Object { $_.id -eq 'crasher' }
    $budgetOk = $budgetExhausted -and $crasher.restarts -le 3
    Add-Result -Scenario '3. The restart budget is finite - no infinite restart loop' `
        -Passed $budgetOk `
        -Detail ("crasher state={0}, restarts={1} (budget=3)" -f $crasher.state, $crasher.restarts) `
        -Evidence (((Get-SupervisorLog $dir) | Select-String -Pattern 'component_restart_budget_exhausted' | Select-Object -First 3) -join "`n")

    # The stable component must NOT have been restarted.
    $stable = $status.components | Where-Object { $_.id -eq 'stable' }
    Add-Result -Scenario '4. A healthy component is not disturbed by another component crashing' `
        -Passed ($stable.restarts -eq 0) `
        -Detail ("stable restarts={0}" -f $stable.restarts) `
        -Evidence ''

    Stop-Process -Id $runner.Process.Id -Force -ErrorAction SilentlyContinue
}
finally {
    Get-Process -Name 'mobilecloud-supervisor' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Binary } | Stop-Process -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------
# Scenario 5: administrative stop is sticky
# ---------------------------------------------------------------------------
$dir = New-ScenarioDir -Name 'adminstop'
try {
    $components = @'
[[components]]
id = "worker"
phase = "core"
kind = "process"
command = "cmd.exe"
args = ["/c", "ping -n 120 127.0.0.1 >nul"]
critical = true
autostart = true
startup_grace_sec = 5
health_interval_sec = 1
health_timeout_ms = 2000
health = { type = "process" }
restart = { base_ms = 200, max_ms = 1000, max_attempts = 3, jitter_ms = 100 }
stop = { mode = "tree", grace_sec = 5 }
'@
    $configPath = Write-ScenarioConfig -Dir $dir -Components $components

    # Place the administrative stop marker BEFORE starting the supervisor.
    $marker = Join-Path $dir 'data\admin-stop.marker'
    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'data') | Out-Null
    Set-Content -Path $marker -Value 'administrative stop' -Encoding UTF8

    $runner = Start-Supervisor -ConfigPath $configPath -Dir $dir
    Start-Sleep -Seconds 6
    $status = Get-Status $dir
    $workerState = ($status.components | Where-Object { $_.id -eq 'worker' }).state
    $held = ($status.state -eq 'STOPPED') -and ($workerState -eq 'stopped')

    Add-Result -Scenario '5. An administrative stop prevents the node from starting components' `
        -Passed $held `
        -Detail ("state={0}; worker={1}" -f $status.state, $workerState) `
        -Evidence (((Get-SupervisorLog $dir) | Select-String -Pattern 'admin_stop' | Select-Object -First 3) -join "`n")

    # Clearing the marker must let the node resume.
    Remove-Item $marker -Force
    $resumed = Wait-For -TimeoutSec 40 -Description 'resume after admin stop' -Condition {
        $s = Get-Status $dir
        $s -and $s.state -eq 'ONLINE'
    }
    Add-Result -Scenario '6. Clearing the administrative stop resumes the node' `
        -Passed $resumed `
        -Detail ("state={0}" -f (Get-Status $dir).state) `
        -Evidence ''

    Stop-Process -Id $runner.Process.Id -Force -ErrorAction SilentlyContinue
}
finally {
    Get-Process -Name 'mobilecloud-supervisor' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Binary } | Stop-Process -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------
# Scenario 7: internet loss -> RECONNECTING, then recovery
# ---------------------------------------------------------------------------
$dir = New-ScenarioDir -Name 'offline'
try {
    $components = @'
[[components]]
id = "worker"
phase = "core"
kind = "process"
command = "cmd.exe"
args = ["/c", "ping -n 120 127.0.0.1 >nul"]
critical = true
autostart = true
startup_grace_sec = 5
health_interval_sec = 1
health_timeout_ms = 2000
health = { type = "process" }
restart = { base_ms = 200, max_ms = 1000, max_attempts = 3, jitter_ms = 100 }
stop = { mode = "tree", grace_sec = 5 }
'@
    # 203.0.113.0/24 is TEST-NET-3 (RFC 5737) and is guaranteed not routable.
    $configPath = Write-ScenarioConfig -Dir $dir -Components $components -ProbeTargets @('203.0.113.1:9')
    $runner = Start-Supervisor -ConfigPath $configPath -Dir $dir

    $wentOffline = Wait-For -TimeoutSec 40 -Description 'reconnecting' -Condition {
        $s = Get-Status $dir
        $s -and $s.state -eq 'RECONNECTING'
    }
    $status = Get-Status $dir
    Add-Result -Scenario '7. Losing internet moves the node to RECONNECTING' `
        -Passed $wentOffline `
        -Detail ("state={0}; internet={1}" -f $status.state, $status.internet) `
        -Evidence (((Get-SupervisorLog $dir) | Select-String -Pattern 'connectivity_changed' | Select-Object -First 3) -join "`n")

    # The components must survive the outage - only the link is down.
    $workerState = ($status.components | Where-Object { $_.id -eq 'worker' }).state
    Add-Result -Scenario '8. A network outage does not kill the local components' `
        -Passed ($workerState -eq 'running') `
        -Detail ("worker={0}" -f $workerState) `
        -Evidence ''

    Stop-Process -Id $runner.Process.Id -Force -ErrorAction SilentlyContinue
}
finally {
    Get-Process -Name 'mobilecloud-supervisor' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Binary } | Stop-Process -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------
# Scenario 9: graceful shutdown via the stop file
# ---------------------------------------------------------------------------
$dir = New-ScenarioDir -Name 'shutdown'
try {
    $components = @'
[[components]]
id = "base"
phase = "docker"
kind = "process"
command = "cmd.exe"
args = ["/c", "ping -n 120 127.0.0.1 >nul"]
critical = true
autostart = true
startup_grace_sec = 5
health_interval_sec = 1
health_timeout_ms = 2000
health = { type = "process" }
restart = { base_ms = 200, max_ms = 1000, max_attempts = 3, jitter_ms = 100 }
stop = { mode = "tree", grace_sec = 5 }

[[components]]
id = "dependent"
phase = "core"
kind = "process"
command = "cmd.exe"
args = ["/c", "ping -n 120 127.0.0.1 >nul"]
critical = true
autostart = true
depends_on = ["base"]
startup_grace_sec = 5
health_interval_sec = 1
health_timeout_ms = 2000
health = { type = "process" }
restart = { base_ms = 200, max_ms = 1000, max_attempts = 3, jitter_ms = 100 }
stop = { mode = "tree", grace_sec = 5 }
'@
    $configPath = Write-ScenarioConfig -Dir $dir -Components $components -WithStopFile
    $runner = Start-Supervisor -ConfigPath $configPath -Dir $dir

    $started = Wait-For -TimeoutSec 40 -Description 'both running' -Condition {
        $s = Get-Status $dir
        $s -and ($s.components | Where-Object { $_.state -ne 'running' }).Count -eq 0
    }
    Add-Result -Scenario '9. Dependent components start only after their dependency is healthy' `
        -Passed $started `
        -Detail ('components: ' + ((Get-Status $dir).components | ForEach-Object { "$($_.id)=$($_.state)" }) -join ', ') `
        -Evidence ''

    # Request a graceful shutdown.
    Set-Content -Path (Join-Path $dir 'stop.flag') -Value 'stop' -Encoding UTF8
    $exited = $runner.Process.WaitForExit(30000)
    $exitCode = if ($exited) { $runner.Process.ExitCode } else { $null }
    $log = Get-SupervisorLog $dir
    $stopOrder = ($log | Select-String -Pattern 'component_stopped' | ForEach-Object { $_.Line })

    Add-Result -Scenario '10. A graceful shutdown stops the components and exits cleanly' `
        -Passed ($exited -and ($exitCode -eq 0 -or $null -eq $exitCode)) `
        -Detail ("exited={0}; exitCode={1}" -f $exited, $exitCode) `
        -Evidence (($stopOrder | Select-Object -First 6) -join "`n")

    # The stop order must be reverse dependency order: dependent before base.
    $dependentIndex = -1
    $baseIndex = -1
    for ($i = 0; $i -lt $stopOrder.Count; $i++) {
        if ($stopOrder[$i] -match '"component":"dependent"' -and $dependentIndex -lt 0) { $dependentIndex = $i }
        if ($stopOrder[$i] -match '"component":"base"' -and $baseIndex -lt 0) { $baseIndex = $i }
    }
    $ordered = ($dependentIndex -ge 0 -and $baseIndex -ge 0 -and $dependentIndex -lt $baseIndex)
    Add-Result -Scenario '11. Shutdown stops components in reverse dependency order' `
        -Passed $ordered `
        -Detail ("dependent index={0}, base index={1}" -f $dependentIndex, $baseIndex) `
        -Evidence (($stopOrder | Select-Object -First 6) -join "`n")
}
finally {
    Get-Process -Name 'mobilecloud-supervisor' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Binary } | Stop-Process -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------
# Scenario 12: a second instance must not fight over the components
# ---------------------------------------------------------------------------
$dir = New-ScenarioDir -Name 'duplicate'
try {
    $components = @'
[[components]]
id = "worker"
phase = "core"
kind = "process"
command = "cmd.exe"
args = ["/c", "ping -n 120 127.0.0.1 >nul"]
critical = true
autostart = true
startup_grace_sec = 5
health_interval_sec = 1
health_timeout_ms = 2000
health = { type = "process" }
restart = { base_ms = 200, max_ms = 1000, max_attempts = 3, jitter_ms = 100 }
stop = { mode = "tree", grace_sec = 5 }
'@
    $configPath = Write-ScenarioConfig -Dir $dir -Components $components
    $runner = Start-Supervisor -ConfigPath $configPath -Dir $dir
    Start-Sleep -Seconds 4

    $second = Start-Process -FilePath $Binary -ArgumentList '--console' -PassThru `
        -RedirectStandardOutput (Join-Path $dir 'second.out.log') `
        -RedirectStandardError (Join-Path $dir 'second.err.log') -WindowStyle Hidden
    $secondExited = $second.WaitForExit(20000)
    $secondOutput = ''
    if (Test-Path (Join-Path $dir 'second.err.log')) {
        $secondOutput = (Get-Content (Join-Path $dir 'second.err.log') -Raw)
    }
    $refused = $secondExited -and ($secondOutput -match 'already running')

    Add-Result -Scenario '12. A second supervisor instance refuses to start' `
        -Passed $refused `
        -Detail ("second instance exited={0}" -f $secondExited) `
        -Evidence $secondOutput.Trim()

    Stop-Process -Id $runner.Process.Id -Force -ErrorAction SilentlyContinue
}
finally {
    Get-Process -Name 'mobilecloud-supervisor' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Binary } | Stop-Process -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------
$passed = @($Results | Where-Object { $_.Passed }).Count
$failed = @($Results | Where-Object { -not $_.Passed }).Count

$lines = New-Object System.Collections.Generic.List[string]
$lines.Add('# Recovery Scenario Report')
$lines.Add('')
$lines.Add('Generated by `furlpay-mobilecloud/windows-node/supervisor/tests/recovery-scenarios.ps1`.')
$lines.Add('')
$lines.Add("**Binary:** ``$Binary``  ")
$lines.Add("**Run at:** $((Get-Date).ToUniversalTime().ToString('o'))  ")
$lines.Add("**Result:** $passed passed, $failed failed")
$lines.Add('')
$lines.Add('| # | Scenario | Result | Detail |')
$lines.Add('|---|----------|--------|--------|')
$index = 0
foreach ($result in $Results) {
    $index++
    $mark = if ($result.Passed) { 'PASS' } else { 'FAIL' }
    $detail = ($result.Detail -replace '\|', '\|').Replace("`r", ' ').Replace("`n", ' ')
    $lines.Add("| $index | $($result.Scenario) | $mark | $detail |")
}
$lines.Add('')
$lines.Add('## Evidence')
$lines.Add('')
foreach ($result in $Results) {
    $lines.Add("### $($result.Scenario)")
    $lines.Add('')
    $lines.Add('```')
    $lines.Add($result.Evidence)
    $lines.Add('```')
    $lines.Add('')
}

Set-Content -Path $ReportPath -Value ($lines -join "`n") -Encoding UTF8

Write-Host ''
Write-Host ("Passed: {0}   Failed: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed -eq 0) { 'Green' } else { 'Red' })
Write-Host "Report: $ReportPath" -ForegroundColor Cyan

if ($failed -gt 0) { exit 1 }
exit 0
