# ============================================================================
# install-edge.ps1 - one-time, ELEVATED setup of the Windows edge.
#
#   # 1) First run: generate the workstation key and learn its public key.
#   powershell -ExecutionPolicy Bypass -File .\scripts\install-edge.ps1
#
#   # 2) Second run: finish once the VPS side is known.
#   powershell -ExecutionPolicy Bypass -File .\scripts\install-edge.ps1 `
#       -VpsEndpoint 203.0.113.10:51820 -VpsPublicKey <VPS_PUBKEY> `
#       -AcmeEmail you@furlpay.com
#
# It installs WireGuard for Windows (needs admin), writes the tunnel config,
# opens the firewall for :80/:443 on the tunnel interface only, and registers
# Caddy to start at boot. It never touches the existing app ports.
# ============================================================================
[CmdletBinding()]
param(
  [string] $VpsEndpoint,
  [string] $VpsPublicKey,
  [string] $AcmeEmail,
  [string] $WinTunnelAddress = '10.66.0.2/24'
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'install-edge.ps1 must run from an elevated (Administrator) PowerShell.'
}

$wgDir = Join-Path $RuntimeDir 'wireguard'
if (-not (Test-Path $wgDir)) { New-Item -ItemType Directory -Force -Path $wgDir | Out-Null }
$privPath = Join-Path $wgDir 'win.private'
$pubPath  = Join-Path $wgDir 'win.public'
$confPath = Join-Path $wgDir 'furlpay-win.conf'
$tunnelName = 'furlpay-win'

# --- 1. WireGuard -----------------------------------------------------------
$wgExe = Join-Path $env:ProgramFiles 'WireGuard\wg.exe'
$wgUiExe = Join-Path $env:ProgramFiles 'WireGuard\wireguard.exe'
if (-not (Test-Path $wgUiExe)) {
  Write-Host '[edge] installing WireGuard for Windows (winget)...' -ForegroundColor Cyan
  $winget = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\winget.exe'
  & $winget install --id WireGuard.WireGuard -e --accept-package-agreements --accept-source-agreements --disable-interactivity
  Start-Sleep -Seconds 3
}
if (-not (Test-Path $wgExe)) { throw "wg.exe not found after install ($wgExe)" }

# --- 2. keys ----------------------------------------------------------------
if (-not (Test-Path $privPath)) {
  Write-Host '[edge] generating the workstation WireGuard keypair...' -ForegroundColor Cyan
  $priv = (& $wgExe genkey).Trim()
  Set-Content -Path $privPath -Value $priv -NoNewline -Encoding ascii
  $pub = ($priv | & $wgExe pubkey).Trim()
  Set-Content -Path $pubPath -Value $pub -NoNewline -Encoding ascii
  # Restrict the private key to the current user.
  icacls $privPath /inheritance:r /grant:r "$($identity.Name):(R,W)" | Out-Null
}
$winPub = (Get-Content $pubPath -Raw).Trim()
Write-Host "[edge] workstation public key: $winPub" -ForegroundColor Yellow

if (-not $VpsEndpoint -or -not $VpsPublicKey) {
  Write-Host ''
  Write-Host 'NEXT: put this key in /etc/wireguard/wg0.conf on the VPS as the [Peer] PublicKey,' -ForegroundColor Yellow
  Write-Host 'then re-run this script with -VpsEndpoint and -VpsPublicKey.' -ForegroundColor Yellow
  return
}

# --- 3. tunnel config -------------------------------------------------------
$priv = (Get-Content $privPath -Raw).Trim()
$conf = @"
[Interface]
PrivateKey = $priv
Address    = $WinTunnelAddress
DNS        = 1.1.1.1

[Peer]
PublicKey           = $VpsPublicKey
Endpoint            = $VpsEndpoint
AllowedIPs          = 10.66.0.0/24
PersistentKeepalive = 25
"@
Set-Content -Path $confPath -Value $conf -Encoding ascii
Write-Host "[edge] wrote $confPath" -ForegroundColor Cyan

# --- 4. install + start the tunnel service ----------------------------------
& $wgUiExe /uninstalltunnelservice $tunnelName 2>$null | Out-Null
& $wgUiExe /installtunnelservice $confPath
Start-Sleep -Seconds 3
$wgShow = & $wgExe show
Write-Host "[edge] tunnel status:`n$wgShow" -ForegroundColor Cyan

# --- 5. firewall: allow :80/:443 on the tunnel interface only ---------------
$ruleName = 'FurlPay edge (WG TUNNELPORT)'
Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 80,443 -RemoteAddress 10.66.0.0/24 | Out-Null
Write-Host '[edge] firewall rule added (80/443 from 10.66.0.0/24)' -ForegroundColor Cyan

# --- 6. Caddyfile + Caddy at boot -------------------------------------------
$caddyExe = Join-Path $MobileCloudRepo '.tmp\bin\caddy.exe'
if (-not (Test-Path $caddyExe)) { throw "caddy.exe not found at $caddyExe" }
$caddyfile = Join-Path $MobileCloudRepo 'deploy\dual\caddy\Caddyfile'
if ($AcmeEmail) {
  (Get-Content $caddyfile -Raw).Replace('ACME_EMAIL_REPLACE_ME', $AcmeEmail) | Set-Content $caddyfile -Encoding ascii
}

& $caddyExe validate --config $caddyfile
if ($LASTEXITCODE -ne 0) { throw 'Caddyfile is invalid' }

$taskName = 'FurlPayCaddy'
$action = "`"$caddyExe`" run --config `"$caddyfile`""
schtasks /Create /TN $taskName /TR $action /SC ONSTART /RU SYSTEM /RL HIGHEST /F | Out-Null
Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 3
Write-Host '[edge] Caddy scheduled task registered and started.' -ForegroundColor Green
Write-Host '[edge] verify:  .\scripts\status-all.ps1' -ForegroundColor Green
