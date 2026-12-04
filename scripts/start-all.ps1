# ============================================================================
# start-all.ps1 - start the whole dual platform.
#
#   .\scripts\start-all.ps1                     # MobileCloud + FurlPay(local) + tunnel
#   .\scripts\start-all.ps1 -FurlPayMode production
#   .\scripts\start-all.ps1 -MobileCloudOnly
#   .\scripts\start-all.ps1 -SkipTunnel
#
# Idempotent: a service that is already running (and is ours) is left alone,
# and a port held by a FOREIGN process is never touched - the script fails
# loudly instead.
# ============================================================================
[CmdletBinding()]
param(
  [ValidateSet('local', 'production')][string]$FurlPayMode = 'local',
  [switch]$MobileCloudOnly,
  [switch]$FurlPayOnly,
  [switch]$SkipTunnel
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

function Start-MobileCloud {
  $owner = Get-PortListener $McConsolePort
  if ($owner) {
    if (Test-MobileCloudProcess $owner) {
      Write-Host "[mobilecloud] already running  pid=$($owner.ProcessId)  http://127.0.0.1:$McConsolePort" -ForegroundColor DarkGray
      return
    }
    throw "[mobilecloud] port $McConsolePort is held by a FOREIGN process (pid $($owner.ProcessId)). Refusing to interfere."
  }
  Write-Host "[mobilecloud] starting production console on :$McConsolePort (origin $McPublicOrigin)..." -ForegroundColor Cyan
  Start-Detached -ScriptPath (Join-Path $PSScriptRoot 'run-service.ps1') -ScriptArgs @('-Service', 'mobilecloud') -WorkingDirectory $PSScriptRoot | Out-Null
  if (Wait-Port $McConsolePort 90) {
    $o = Get-PortListener $McConsolePort
    Write-Pid 'mobilecloud' $o.ProcessId
    Write-Host "[mobilecloud] up  pid=$($o.ProcessId)" -ForegroundColor Green
  } else { Write-Warning "[mobilecloud] did not bind :$McConsolePort - check the instance logs under apps\web-dashboard\.logs" }
}

function Start-FurlPay {
  $owner = Get-PortListener $FurlPayPort
  if ($owner) {
    if (Test-FurlPayProcess $owner) {
      Write-Host "[furlpay] already running  pid=$($owner.ProcessId)  http://127.0.0.1:$FurlPayPort" -ForegroundColor DarkGray
      return
    }
    throw "[furlpay] port $FurlPayPort is held by a FOREIGN process (pid $($owner.ProcessId)). Refusing to interfere."
  }
  $appDir = Join-Path $FurlPayRepo 'apps\web'
  if (-not (Test-Path $appDir)) { throw "[furlpay] app dir not found: $appDir" }

  $svc = if ($FurlPayMode -eq 'production') { 'furlpay-production' } else { 'furlpay-local' }
  if ($FurlPayMode -eq 'production') {
    Write-Host "[furlpay] starting PRODUCTION on :$FurlPayPort (requires SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY)..." -ForegroundColor Cyan
  } else {
    Write-Host "[furlpay] starting LOCAL mode on :$FurlPayPort (PGlite + real migrations, non-production)..." -ForegroundColor Cyan
  }
  Start-Detached -ScriptPath (Join-Path $PSScriptRoot 'run-service.ps1') -ScriptArgs @('-Service', $svc) -WorkingDirectory $PSScriptRoot | Out-Null
  if (Wait-Port $FurlPayPort 90) {
    $o = Get-PortListener $FurlPayPort
    Write-Pid 'furlpay' $o.ProcessId
    Write-Host "[furlpay] up  pid=$($o.ProcessId)" -ForegroundColor Green
  } else {
    Write-Warning "[furlpay] did not bind :$FurlPayPort - last log lines:"
    $errLog = Join-Path $LogDir 'furlpay.err.log'
    $outLog = Join-Path $LogDir 'furlpay.out.log'
    if (Test-Path $errLog) { Get-Content $errLog -Tail 15 }
    if (Test-Path $outLog) { Get-Content $outLog -Tail 15 }
  }
}

function Start-Tunnel {
  if (-not $CloudflaredExe) { Write-Warning "[tunnel] cloudflared.exe not found - install it or place one in .tmp\bin. Skipping."; return }
  $existing = Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue
  if ($existing) { Write-Host "[tunnel] cloudflared already running (pid $($existing[0].ProcessId))" -ForegroundColor DarkGray; return }

  $outLog = Join-Path $LogDir 'cloudflared.out.log'
  $errLog = Join-Path $LogDir 'cloudflared.err.log'
  $cfg    = Join-Path $TunnelDir 'config.yml'

  if ($env:CLOUDFLARE_TUNNEL_TOKEN) {
    # Remotely-managed tunnel: ingress is configured in the Cloudflare dashboard.
    Write-Host "[tunnel] starting named tunnel (token mode)..." -ForegroundColor Cyan
    $env:TUNNEL_TOKEN = $env:CLOUDFLARE_TUNNEL_TOKEN
    $p = Start-Process -FilePath $CloudflaredExe -ArgumentList @('tunnel', '--no-autoupdate', 'run') `
          -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  } elseif (Test-Path $cfg) {
    # Locally-managed tunnel: ingress described by config.yml + credentials file.
    Write-Host "[tunnel] starting named tunnel (config.yml mode)..." -ForegroundColor Cyan
    $p = Start-Process -FilePath $CloudflaredExe -ArgumentList @('tunnel', '--config', "`"$cfg`"", '--no-autoupdate', 'run') `
          -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  } else {
    Write-Host "[tunnel] no token and no $cfg - starting a temporary quick tunnel for a reachability check..." -ForegroundColor Yellow
    $p = Start-Process -FilePath $CloudflaredExe -ArgumentList @('tunnel', '--no-autoupdate', '--url', "http://127.0.0.1:$McConsolePort") `
          -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  }
  Write-Pid 'cloudflared' $p.Id
  Write-Host "[tunnel] pid=$($p.Id)  logs: $outLog" -ForegroundColor Green
}

Write-Host "=== MobileCloud + FurlPay: start-all ===" -ForegroundColor White
if (-not $FurlPayOnly) { Start-MobileCloud }
if (-not $MobileCloudOnly) { Start-FurlPay }
if (-not $SkipTunnel) { Start-Tunnel }
Write-Host ""
& "$PSScriptRoot\status-all.ps1"
