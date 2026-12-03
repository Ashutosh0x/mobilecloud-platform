<#
.SYNOPSIS
    FurlPay MobileCloud — register the boot-time WSL2 headless Docker host task.

.DESCRIPTION
    Registers a Windows Scheduled Task named "FurlPay-WSL2-Headless-Boot" that:
      * triggers At startup;
      * runs the start-wsl-headless.ps1 wrapper hidden;
      * principal LogonType S4U + RunLevel Highest (runs whether or not a user
        is logged on, initializing the user-owned WSL2 distro at boot without an
        interactive GUI logon, while keeping TPM / Credential Guard intact);
      * has a restart-on-failure policy and is allowed to start on batteries.

    Run this once as Administrator after the distro + compose stack are prepared.

.NOTES
    S4U requires the account to be able to log on as a batch job and needs no
    stored password. Replace the principal user if it must be a dedicated service
    account rather than the current user (pass -RunAsUser).
#>
#Requires -Version 5.1
#Requires -RunAsAdministrator

[CmdletBinding()]
param(
    [string]$TaskName = 'FurlPay-WSL2-Headless-Boot',
    [string]$StartScript = 'C:\FurlPay\scripts\start-wsl-headless.ps1',
    # Account that owns the WSL2 distro. Defaults to the current machine\user.
    [string]$RunAsUser = ("{0}\{1}" -f $env:COMPUTERNAME, $env:USERNAME),
    # Delay after boot to let the network stack and WSL2 service settle.
    [int]$StartupDelaySeconds = 15
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $StartScript)) {
    throw "Start script not found: $StartScript"
}

$Action = New-ScheduledTaskAction `
    -Execute 'powershell.exe' `
    -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $StartScript)

$Trigger = New-ScheduledTaskTrigger -AtStartup
# Optional settle delay (Task Scheduler applies this to the AtStartup trigger).
$Trigger.Delay = ('PT{0}S' -f $StartupDelaySeconds)

$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew

$Principal = New-ScheduledTaskPrincipal `
    -UserId $RunAsUser `
    -LogonType S4U `
    -RunLevel Highest

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Settings $Settings `
    -Principal $Principal `
    -Force | Out-Null

Write-Host ("Registered scheduled task '{0}'." -f $TaskName) -ForegroundColor Green
Write-Host ("  Principal : {0} (S4U, RunLevel Highest)" -f $RunAsUser)
Write-Host ("  Trigger   : At startup (+{0}s delay)" -f $StartupDelaySeconds)
Write-Host '  Restart   : every 1 minute, up to 999 times; starts on batteries'
Write-Host ''
Write-Host 'Verify with:' -ForegroundColor Cyan
Write-Host ("  Get-ScheduledTask -TaskName '{0}' | Get-ScheduledTaskInfo" -f $TaskName)
Write-Host 'Then reboot and confirm: GET http://127.0.0.1:8443/healthz eventually returns 200.'
