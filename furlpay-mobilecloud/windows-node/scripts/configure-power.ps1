<#
.SYNOPSIS
    FurlPay MobileCloud — Windows 11 Primary Node power policy configuration.

.DESCRIPTION
    Run this script as Administrator on the Windows 11 primary compute node
    (24H2 / 25H2 / 26H2). It:
      1. Inspects supported sleep states (S0 Modern Standby vs legacy S3).
      2. Disables sleep / hibernate / disk spin-down while on AC power.
      3. Keeps the monitor power-off timeout while still never sleeping the host.
      4. Applies conservative DC (battery) timeouts.
      5. Enables "Allow wake timers" on AC using the documented power GUIDs.
      6. Prints the active power requests (blockers) report.
      7. Prints the mandatory BIOS/UEFI manual checklist.

    The unattended-hosting guarantee relies on the host staying awake while
    plugged into AC power; nothing here depends on a logged-on user session.

.NOTES
    GUIDs (Windows power policy):
      Sleep subgroup                 : 238c9fa8-0aad-41ed-83f4-97be242c8f20
      Allow wake timers setting      : bd3b718a-0680-4d9d-8ab2-e1d2b4ac806d
#>
#Requires -Version 5.1
#Requires -RunAsAdministrator

[CmdletBinding()]
param(
    # Monitor turns off after this many minutes on AC (host still stays awake).
    [ValidateRange(1, 120)]
    [int]$MonitorTimeoutAcMinutes = 15,

    # Conservative battery timeouts so a laptop does not drain / overheat on DC.
    [ValidateRange(1, 120)]
    [int]$StandbyTimeoutDcMinutes = 15,

    [ValidateRange(1, 240)]
    [int]$HibernateTimeoutDcMinutes = 30
)

$ErrorActionPreference = 'Stop'

function Write-Section {
    param([Parameter(Mandatory = $true)][string]$Title)
    Write-Host ("=== {0} ===" -f $Title) -ForegroundColor Cyan
}

function Invoke-PowerCfg {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)
    & powercfg.exe @Arguments
    if ($LASTEXITCODE -ne 0) {
        Write-Warning ("powercfg {0} exited with code {1}" -f ($Arguments -join ' '), $LASTEXITCODE)
    }
}

Write-Section '1. Inspecting Supported Sleep States (S0 Modern Standby vs S3)'
Invoke-PowerCfg -Arguments @('/a')

Write-Section '2. Applying AC No-Sleep Policy (wired power)'
# Never sleep, hibernate, or spin down disks while the host is on AC power.
Invoke-PowerCfg -Arguments @('/change', 'standby-timeout-ac', '0')
Invoke-PowerCfg -Arguments @('/change', 'hibernate-timeout-ac', '0')
Invoke-PowerCfg -Arguments @('/change', 'disk-timeout-ac', '0')
# Turn the monitor off to save wear, without ever sleeping the host.
Invoke-PowerCfg -Arguments @('/change', 'monitor-timeout-ac', [string]$MonitorTimeoutAcMinutes)

Write-Section '3. Applying Conservative DC (battery) Timeouts'
Invoke-PowerCfg -Arguments @('/change', 'standby-timeout-dc', [string]$StandbyTimeoutDcMinutes)
Invoke-PowerCfg -Arguments @('/change', 'hibernate-timeout-dc', [string]$HibernateTimeoutDcMinutes)

Write-Section '4. Enabling Wake Timers on AC (documented power GUIDs)'
# Subgroup "Sleep" = 238c9fa8-0aad-41ed-83f4-97be242c8f20
# Setting "Allow wake timers" = bd3b718a-0680-4d9d-8ab2-e1d2b4ac806d  (1 = Enable)
Invoke-PowerCfg -Arguments @(
    '/setacvalueindex', 'SCHEME_CURRENT',
    '238c9fa8-0aad-41ed-83f4-97be242c8f20',
    'bd3b718a-0680-4d9d-8ab2-e1d2b4ac806d',
    '1'
)
Invoke-PowerCfg -Arguments @('/setactive', 'SCHEME_CURRENT')

Write-Section '5. Active Power Requests / Blockers Check'
Invoke-PowerCfg -Arguments @('/requests')

Write-Section '6. MANUAL BIOS/UEFI CHECKLIST (physical access required)'
Write-Host @'
Enter UEFI/BIOS Firmware Setup and configure the following:
  - Restore on AC/Power Loss .......... Power On      (unattended recovery after a utility outage)
  - Wake-on-LAN (PCIe/NIC) ............ Enabled       (optional remote recovery path)
  - Fast Boot ......................... Disabled      (improves NIC/TPM initialization reliability)
'@ -ForegroundColor Yellow

Write-Host ''
Write-Host '--- SetThreadExecutionState discipline (READ THIS) ---' -ForegroundColor Yellow
Write-Host @'
If any Windows-side agent calls the Win32 API
SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) to keep the host
awake while running compute jobs, Microsoft explicitly warns that you MUST clear
the request with SetThreadExecutionState(ES_CONTINUOUS) when the device is on DC
(battery) power or idle.

Never hold ES_SYSTEM_REQUIRED | ES_CONTINUOUS continuously on DC battery: this
blocks Modern Standby (S0 low-power idle), causing laptops to overheat and drain
inside a bag. Use "powercfg /change standby-timeout-ac 0" as the PRIMARY
AC-plugged no-sleep control instead of an unbounded execution-state request.
'@ -ForegroundColor Yellow

Write-Host ''
Write-Host 'Power policy configuration complete.' -ForegroundColor Green
