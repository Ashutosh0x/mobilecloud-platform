<#
.SYNOPSIS
    FurlPay MobileCloud — install the cloudflared Windows service for the
    Windows 11 primary node and configure SCM crash-recovery.

.DESCRIPTION
    Per Cloudflare's official Windows service documentation, cloudflared.exe runs
    under NT AUTHORITY\SYSTEM, so its credentials and config.yml must live in the
    LocalSystem profile: C:\Windows\System32\config\systemprofile\.cloudflared.

    Steps:
      1. Create C:\Cloudflared\bin and the LocalSystem .cloudflared directory.
      2. Copy cert.pem + tunnel credentials JSON (and, if supplied, config.yml)
         from the interactive user's %USERPROFILE%\.cloudflared.
      3. Install and start the Windows service.
      4. Configure Service Control Manager (SCM) auto-restart recovery:
           restart after 5s (1st), 15s (2nd), 30s (subsequent);
           reset the failure counter after 86400s (24h);
           treat service exit non-zero as a failure; start as delayed-auto.
      5. Verify the recovery policy with `sc.exe qfailure`.

.NOTES
    Run as Administrator. Prepare the tunnel first (see README):
        cloudflared.exe login
        cloudflared.exe tunnel create furlpay-pc-primary
    This creates %USERPROFILE%\.cloudflared\cert.pem and <UUID>.json, which this
    script then copies into the LocalSystem profile.
#>
#Requires -Version 5.1
#Requires -RunAsAdministrator

[CmdletBinding()]
param(
    [string]$BinDir          = 'C:\Cloudflared\bin',
    [string]$ServiceName     = 'cloudflared',
    [string]$ExeName         = 'cloudflared.exe',
    # Directory holding cert.pem + <tunnel-uuid>.json created by `cloudflared login`.
    [string]$SourceCredDir   = (Join-Path $env:USERPROFILE '.cloudflared'),
    # Optional path to a prepared config.yml to deploy alongside the credentials.
    [string]$ConfigYmlSource = ''
)

$ErrorActionPreference = 'Stop'

$SystemProfileDir = Join-Path $env:SystemRoot 'System32\config\systemprofile\.cloudflared'
$ExePath = Join-Path $BinDir $ExeName

# --- 1. Create directories --------------------------------------------------
Write-Host '=== 1. Creating cloudflared directories ===' -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $BinDir           | Out-Null
New-Item -ItemType Directory -Force -Path $SystemProfileDir | Out-Null
Write-Host ("  bin        : {0}" -f $BinDir)
Write-Host ("  systemprofile: {0}" -f $SystemProfileDir)

if (-not (Test-Path -LiteralPath $ExePath)) {
    throw ("cloudflared.exe not found at {0}. Download the official Windows build and place it there, then re-run." -f $ExePath)
}

# --- 2. Copy credentials (and optional config.yml) -------------------------
Write-Host '=== 2. Copying credentials to the LocalSystem profile ===' -ForegroundColor Cyan
if (-not (Test-Path -LiteralPath $SourceCredDir)) {
    throw ("Source credentials directory not found: {0}. Run 'cloudflared login' and 'cloudflared tunnel create <name>' first." -f $SourceCredDir)
}

$certPem = Join-Path $SourceCredDir 'cert.pem'
if (-not (Test-Path -LiteralPath $certPem)) {
    throw ("cert.pem not found in {0}. Run 'cloudflared login' first." -f $SourceCredDir)
}
Copy-Item -LiteralPath $certPem -Destination $SystemProfileDir -Force

$credJson = Get-ChildItem -LiteralPath $SourceCredDir -Filter '*.json' -File -ErrorAction SilentlyContinue
if (-not $credJson) {
    throw ("No tunnel credentials (*.json) found in {0}. Run 'cloudflared tunnel create <name>' first." -f $SourceCredDir)
}
foreach ($f in $credJson) {
    Copy-Item -LiteralPath $f.FullName -Destination $SystemProfileDir -Force
}

if ($ConfigYmlSource) {
    if (-not (Test-Path -LiteralPath $ConfigYmlSource)) {
        throw ("ConfigYmlSource not found: {0}" -f $ConfigYmlSource)
    }
    Copy-Item -LiteralPath $ConfigYmlSource -Destination (Join-Path $SystemProfileDir 'config.yml') -Force
    Write-Host ('  deployed config.yml from {0}' -f $ConfigYmlSource)
}
Write-Host '  credentials copied.'

# --- 3. Install and start the Windows service ------------------------------
Write-Host '=== 3. Installing and starting the cloudflared service ===' -ForegroundColor Cyan
& $ExePath service install
if ($LASTEXITCODE -ne 0) {
    throw ("cloudflared service install failed with exit code {0}." -f $LASTEXITCODE)
}
Start-Service -Name $ServiceName
Write-Host ("  {0} : {1}" -f $ServiceName, (Get-Service -Name $ServiceName).Status)

# --- 4. Configure SCM crash-recovery ---------------------------------------
Write-Host '=== 4. Configuring SCM recovery (sc.exe failure) ===' -ForegroundColor Cyan
# Restart after 5s (1st), 15s (2nd), 30s (subsequent). Reset failure count after 86400s (24h).
& sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/15000/restart/30000
& sc.exe failureflag $ServiceName 1
& sc.exe config $ServiceName start= delayed-auto

# --- 5. Verify recovery policy ---------------------------------------------
Write-Host '=== 5. Verifying recovery policy (sc.exe qfailure) ===' -ForegroundColor Cyan
& sc.exe qfailure $ServiceName

Write-Host ''
Write-Host 'cloudflared service installed and hardened.' -ForegroundColor Green
Write-Host 'Verify the tunnel end-to-end: curl https://app.furlpay.example/ (should reach the PC web frontend).'
