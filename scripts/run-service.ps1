# ============================================================================
# run-service.ps1 - launch ONE service and exit.
#
# This script is not meant to be run directly by a user; start-all.ps1 launches
# it through Start-Detached (WMI), so the service it starts is not a child of
# the interactive terminal and keeps running after that terminal closes.
#
#   .\scripts\run-service.ps1 -Service mobilecloud
#   .\scripts\run-service.ps1 -Service furlpay-local
#   .\scripts\run-service.ps1 -Service furlpay-production
# ============================================================================
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('mobilecloud', 'furlpay-local', 'furlpay-production')]
  [string] $Service
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

function Resolve-NextBin {
  foreach ($cand in @(
      (Join-Path $FurlPayRepo 'node_modules\next\dist\bin\next'),
      (Join-Path $FurlPayRepo 'node_modules\next\dist\bin\next.js'),
      (Join-Path $FurlPayRepo 'apps\web\node_modules\next\dist\bin\next'),
      (Join-Path $FurlPayRepo 'apps\web\node_modules\next\dist\bin\next.js')
    )) {
    if (Test-Path $cand) { return $cand }
  }
  return $null
}

switch ($Service) {
  'mobilecloud' {
    $env:MOBILECLOUD_PUBLIC_ORIGIN = $McPublicOrigin
    $env:MOBILECLOUD_ISSUER        = $McPublicOrigin
    & "$PSScriptRoot\start-production.ps1"
  }
  default {
    # furlpay-local / furlpay-production
    $appDir = Join-Path $FurlPayRepo 'apps\web'
    if (-not (Test-Path $appDir)) { throw "run-service: app dir not found: $appDir" }
    $nextBin = Resolve-NextBin
    if (-not $nextBin) { throw "run-service: next not installed - run npm install in $FurlPayRepo" }

    $outLog = Join-Path $LogDir 'furlpay.out.log'
    $errLog = Join-Path $LogDir 'furlpay.err.log'

    if ($Service -eq 'furlpay-production') {
      $env:NODE_ENV      = 'production'
      $env:FURLPAY_ORIGIN = "https://$HostFurlPay"
      $env:FURLPAY_RP_ID  = $BaseDomain
      $env:PUBLIC_API_ORIGIN = "https://$HostFurlPay"
      if (-not $env:FURLPAY_TRUSTED_PROXY_HOPS) { $env:FURLPAY_TRUSTED_PROXY_HOPS = '1' }
      $mode = 'start'
    } else {
      $env:NODE_ENV          = 'development'
      $env:FURLPAY_LOCAL_DB  = '1'
      $env:FURLPAY_ORIGIN    = "http://localhost:$FurlPayPort"
      $env:FURLPAY_RP_ID     = 'localhost'
      $mode = 'dev'
    }

    # Start-Process does not quote an argument containing a space, so the
    # Next.js entry point is pre-quoted (the repository path contains one).
    $null = Start-Process -FilePath $NodeExe `
      -ArgumentList @("`"$nextBin`"", $mode, '-p', "$FurlPayPort") `
      -WorkingDirectory $appDir -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  }
}
