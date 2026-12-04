# ============================================================================
# restart-all.ps1 - controlled stop, then start.
#
#   .\scripts\restart-all.ps1
#   .\scripts\restart-all.ps1 -FurlPayMode production
# ============================================================================
[CmdletBinding()]
param(
  [ValidateSet('local', 'production')][string]$FurlPayMode = 'local',
  [switch]$KeepTunnel
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

Write-Host "=== restart-all ===" -ForegroundColor White
if ($KeepTunnel) { & "$PSScriptRoot\stop-all.ps1" -KeepTunnel } else { & "$PSScriptRoot\stop-all.ps1" }
Start-Sleep -Seconds 3
& "$PSScriptRoot\start-all.ps1" -FurlPayMode $FurlPayMode -SkipTunnel:$KeepTunnel
