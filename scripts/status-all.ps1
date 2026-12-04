# ============================================================================
# status-all.ps1 - one-glance inventory of every local service + the tunnel.
#
#   .\scripts\status-all.ps1
# ============================================================================
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

function Show-Service {
  param([string]$Label, [int]$Port, [scriptblock]$IsOurs, [string]$Url)
  $owner = Get-PortListener $Port
  if (-not $owner) {
    Write-Host ("{0,-22} {1,-7} {2,-8} {3}" -f $Label, $Port, 'down', '-') -ForegroundColor DarkGray
    return
  }
  $mine = & $IsOurs $owner
  $tag  = if ($mine) { 'up' } else { 'FOREIGN' }
  $col  = if ($mine) { 'Green' } else { 'Yellow' }
  Write-Host ("{0,-22} {1,-7} {2,-8} pid={3,-7} {4}" -f $Label, $Port, $tag, $owner.ProcessId, $Url) -ForegroundColor $col
}

Write-Host "=== dual-platform status ($(Get-Date -Format 'u')) ===" -ForegroundColor White
Write-Host ("{0,-22} {1,-7} {2,-8} {3}" -f 'SERVICE', 'PORT', 'STATE', 'PID / URL') -ForegroundColor White
Show-Service 'mobilecloud-console'  $McConsolePort  { param($p) Test-MobileCloudProcess $p } "http://127.0.0.1:$McConsolePort"
Show-Service 'mobilecloud-realtime' $McRealtimePort { param($p) Test-MobileCloudProcess $p } "ws://127.0.0.1:$McRealtimePort/api/realtime"
Show-Service 'furlpay-web'          $FurlPayPort    { param($p) Test-FurlPayProcess $p }    "http://127.0.0.1:$FurlPayPort"

$cf = Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue
if ($cf) { foreach ($c in $cf) { Write-Host ("{0,-22} {1,-7} {2,-8} pid={3,-7} {4}" -f 'cloudflared-tunnel', '-', 'up', $c.ProcessId, $TunnelDir) -ForegroundColor Green } }
else { Write-Host ("{0,-22} {1,-7} {2,-8} {3}" -f 'cloudflared-tunnel', '-', 'down', '-') -ForegroundColor DarkGray }

Write-Host ""
Write-Host "Domains (once the tunnel + DNS are live):" -ForegroundColor White
Write-Host "  https://$HostFurlPay      -> furlpay-web        (127.0.0.1:$FurlPayPort)"
Write-Host "  https://$HostWww         -> furlpay-web        (127.0.0.1:$FurlPayPort)"
Write-Host "  https://$HostConsole     -> mobilecloud-console(127.0.0.1:$McConsolePort)"
Write-Host "  https://$HostAuth        -> mobilecloud-console(127.0.0.1:$McConsolePort)"
Write-Host "  wss://$HostAuth/api/realtime -> mobilecloud-realtime (127.0.0.1:$McRealtimePort)"
