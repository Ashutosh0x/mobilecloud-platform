# ============================================================================
# stop-all.ps1 - stop the whole dual platform (only processes we own).
#
#   .\scripts\stop-all.ps1
#   .\scripts\stop-all.ps1 -KeepTunnel
#
# Never kills a foreign Node/Rust/Docker/tunnel process: ownership is verified
# from the process command line before anything is terminated.
# ============================================================================
[CmdletBinding()]
param([switch]$KeepTunnel)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

function Stop-ByOwner {
  param([int]$Port, [scriptblock]$IsOurs, [string]$Label)
  $owner = Get-PortListener $Port
  if (-not $owner) { Write-Host "[$Label] not running on :$Port" -ForegroundColor DarkGray; return }
  if (-not (& $IsOurs $owner)) {
    Write-Warning "[$Label] port $Port held by a FOREIGN process (pid $($owner.ProcessId)) - left untouched"
    return
  }
  Write-Host "[$Label] stopping pid $($owner.ProcessId) on :$Port ..." -ForegroundColor Cyan
  Stop-Process -Id $owner.ProcessId -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}

function Stop-MobileCloud {
  $owner = Get-PortListener $McConsolePort
  if ($owner -and (Test-MobileCloudProcess $owner)) {
    # Prefer the repository's own stop script (it knows about the child tree).
    $repoStop = Join-Path $PSScriptRoot 'stop-mobilecloud.ps1'
    if (Test-Path $repoStop) {
      Write-Host "[mobilecloud] invoking $repoStop ..." -ForegroundColor Cyan
      try { & $repoStop } catch { Write-Warning "[mobilecloud] $($_.Exception.Message)" }
    }
  }
  # Belt and braces: terminate anything of ours still on our ports.
  Stop-ByOwner -Port $McConsolePort  -IsOurs { param($p) Test-MobileCloudProcess $p } -Label 'mobilecloud'
  Stop-ByOwner -Port $McRealtimePort -IsOurs { param($p) Test-MobileCloudProcess $p } -Label 'mobilecloud-realtime'
  Clear-Pid 'mobilecloud'
}

function Stop-Tunnel {
  $id = Read-Pid 'cloudflared'
  if ($id) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
    if ($proc -and (Test-TunnelProcess $proc)) {
      Write-Host "[tunnel] stopping pid $id" -ForegroundColor Cyan
      Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
    }
  } else {
    # Fall back to any cloudflared started with our config/token.
    Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
      if (Test-TunnelProcess $_) { Write-Host "[tunnel] stopping pid $($_.ProcessId)" -ForegroundColor Cyan; Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
  }
  Clear-Pid 'cloudflared'
}

Write-Host "=== MobileCloud + FurlPay: stop-all ===" -ForegroundColor White
Stop-ByOwner -Port $FurlPayPort -IsOurs { param($p) Test-FurlPayProcess $p } -Label 'furlpay'
Clear-Pid 'furlpay'
Stop-MobileCloud
if (-not $KeepTunnel) { Stop-Tunnel }
Write-Host "done." -ForegroundColor Green
