# ============================================================================
# deploy-all.ps1 - build both applications, then (re)start the platform.
#
#   .\scripts\deploy-all.ps1
#   .\scripts\deploy-all.ps1 -FurlPayMode production
#   .\scripts\deploy-all.ps1 -SkipBuild
#
# Every build step must succeed; the script stops on the first failure so a
# half-built platform is never started.
# ============================================================================
[CmdletBinding()]
param(
  [ValidateSet('local', 'production')][string]$FurlPayMode = 'local',
  [switch]$SkipBuild,
  [switch]$SkipTunnel
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

Write-Host "=== deploy-all ===" -ForegroundColor White

if (-not $SkipBuild) {
  Write-Host "[build] MobileCloud console (-> .next-production)..." -ForegroundColor Cyan
  Push-Location $MobileCloudRepo
  try {
    & npm --prefix apps/web-dashboard run build
    if ($LASTEXITCODE -ne 0) { throw "MobileCloud build failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }

  Write-Host "[build] FurlPay web (production bundle)..." -ForegroundColor Cyan
  Push-Location (Join-Path $FurlPayRepo 'apps\web')
  try {
    $env:NODE_ENV = 'production'
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "FurlPay build failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }
}

Write-Host "[deploy] restarting platform..." -ForegroundColor Cyan
& "$PSScriptRoot\stop-all.ps1" -KeepTunnel
Start-Sleep -Seconds 2
& "$PSScriptRoot\start-all.ps1" -FurlPayMode $FurlPayMode -SkipTunnel:$SkipTunnel
