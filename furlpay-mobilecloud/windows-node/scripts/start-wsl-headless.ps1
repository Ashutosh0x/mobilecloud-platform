<#
.SYNOPSIS
    FurlPay MobileCloud — boot the WSL2 systemd + Docker CE stack headlessly and
    hold it alive pre-login.

.DESCRIPTION
    Invoked by the "FurlPay-WSL2-Headless-Boot" scheduled task (At startup,
    LogonType S4U, RunLevel Highest). It:
      1. Ensures docker.service is active inside the distribution.
      2. Brings up the FurlPay compose stack (idempotent `up -d`).
      3. Holds a zero-CPU `wsl.exe ... sleep infinity` handle open so the WSL2
         VM is never auto-terminated after the last shell exits.

    This process is intentionally long-lived: the scheduled task keeps it running
    and Task Scheduler restarts it on failure (see register-boot-task.ps1).

.NOTES
    Requires that /etc/wsl.conf sets [boot] systemd=true and that this task runs
    as the Windows account which owns the WSL2 distribution.
#>
#Requires -Version 5.1

[CmdletBinding()]
param(
    [string]$DistroName = 'Ubuntu-24.04',
    [string]$ComposeDir = '/opt/furlpay',
    [string]$ComposeFile = 'compose.yaml'
)

$ErrorActionPreference = 'Stop'

function Write-Log {
    param([string]$Message, [string]$Level = 'INFO')
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    Write-Host ("[{0}] [{1}] {2}" -f $stamp, $Level, $Message)
}

function Invoke-WslBash {
    param([Parameter(Mandatory = $true)][string]$Command)
    & wsl.exe -d $DistroName -u root -- bash -lc $Command
    return $LASTEXITCODE
}

Write-Log ("Starting FurlPay WSL2 headless host for distro '{0}'" -f $DistroName)

# 1) Ensure the Docker daemon is up (systemd=true prerequisite).
$dockerExit = Invoke-WslBash -Command 'systemctl is-active --quiet docker || systemctl start docker; systemctl is-active docker'
if ($dockerExit -ne 0) {
    Write-Log 'docker.service is not active inside WSL2 — aborting so Task Scheduler can retry.' 'ERROR'
    exit 1
}
Write-Log 'docker.service is active.'

# 2) Bring the FurlPay compose stack up (idempotent; survives reboots).
$composeExit = Invoke-WslBash -Command ("cd {0} && docker compose -f {1} up -d --remove-orphans" -f $ComposeDir, $ComposeFile)
if ($composeExit -ne 0) {
    Write-Log 'docker compose up failed — aborting so Task Scheduler can retry.' 'ERROR'
    exit 1
}
Write-Log 'FurlPay compose stack is up.'

# 3) Hold a zero-CPU handle so the WSL2 VM never auto-terminates after shell exit.
#    This call blocks for the lifetime of the boot task; Task Scheduler restarts
#    it automatically if it ever exits (see register-boot-task.ps1).
Write-Log 'Holding WSL2 keepalive (sleep infinity). Ctrl-C / service stop to release.'
Invoke-WslBash -Command 'exec sleep infinity'

Write-Log 'Keepalive exited unexpectedly.' 'ERROR'
exit 1
