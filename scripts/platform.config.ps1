# ============================================================================
# platform.config.ps1 - shared configuration for the MobileCloud + FurlPay
# dual-platform control plane.
#
# Dot-source it from the other scripts:
#     . "$PSScriptRoot\platform.config.ps1"
#
# Nothing here starts or stops anything; it only resolves paths, ports, the
# documented domain mapping and a few safe process helpers.
# ============================================================================

$ErrorActionPreference = 'Stop'

# --- Repositories -----------------------------------------------------------
# The control plane lives inside the MobileCloud "platform" repository. The
# FurlPay repository is referenced by absolute path (override with the
# FURLPAY_REPO environment variable if it moves).
$PlatformRoot    = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$MobileCloudRepo = $PlatformRoot
$FurlPayRepo     = if ($env:FURLPAY_REPO) {
  $env:FURLPAY_REPO
} elseif (Test-Path (Join-Path (Split-Path $PlatformRoot -Parent) 'furlpay')) {
  Join-Path (Split-Path $PlatformRoot -Parent) 'furlpay'
} else {
  Join-Path $HOME 'Documents\Payment App'
}

# --- Runtime layout (created on demand, git-ignored) ------------------------
$RuntimeDir = Join-Path $PSScriptRoot '.runtime'
$LogDir     = Join-Path $RuntimeDir 'logs'
$BackupDir  = Join-Path $RuntimeDir 'backups'
$PidDir     = Join-Path $RuntimeDir 'pids'
$TunnelDir  = Join-Path $RuntimeDir 'cloudflared'
foreach ($d in @($RuntimeDir, $LogDir, $BackupDir, $PidDir, $TunnelDir)) {
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
}

# --- Ports (all bound to loopback; the tunnel is the only public ingress) ----
$McConsolePort  = 3230
$McRealtimePort = 3231
$FurlPayPort    = 3000

# --- Documented domain mapping ----------------------------------------------
$BaseDomain     = if ($env:MOBILECLOUD_DOMAIN) { $env:MOBILECLOUD_DOMAIN } else { 'furlpay.com' }
$HostFurlPay    = $BaseDomain
$HostWww        = "www.$BaseDomain"
$HostAuth       = "auth.$BaseDomain"
$HostConsole    = "console.$BaseDomain"
$McPublicOrigin = "https://$HostAuth"

# --- Node.js ----------------------------------------------------------------
$NodeExe = $null
foreach ($cand in @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
    'C:\Program Files\nodejs\node.exe'
  )) {
  if ($cand -and (Test-Path $cand)) { $NodeExe = $cand; break }
}
if (-not $NodeExe) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $NodeExe = $cmd.Source }
}
if (-not $NodeExe) { throw 'Node.js not found. Install Node.js or add node.exe to PATH.' }

# --- cloudflared ------------------------------------------------------------
# Prefer a repo-local binary (MobileCloud ships one in .tmp/bin), then PATH.
$CloudflaredExe = $null
foreach ($cand in @(
    (Join-Path $MobileCloudRepo '.tmp\bin\cloudflared.exe'),
    (Join-Path $RuntimeDir 'cloudflared\cloudflared.exe')
  )) {
  if ($cand -and (Test-Path $cand)) { $CloudflaredExe = $cand; break }
}
if (-not $CloudflaredExe) {
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd) { $CloudflaredExe = $cmd.Source }
}

# ============================================================================
# Helpers
# ============================================================================

# Returns the Win32_Process owning the LISTEN socket on $Port, or $null.
function Get-PortListener([int]$Port) {
  $c = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $c) { return $null }
  Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue
}

# True only when the process is unambiguously one of OUR MobileCloud processes.
function Test-MobileCloudProcess($proc) {
  if (-not $proc) { return $false }
  $cl = [string]$proc.CommandLine
  return ($cl -like '*mobilecloud-platform*' -and $cl -like '*web-dashboard*')
}

# True only when the process belongs to the FurlPay repository.
function Test-FurlPayProcess($proc) {
  if (-not $proc) { return $false }
  $cl = [string]$proc.CommandLine
  return ($cl -like '*Payment App*' -or $cl -like '*furlpay*')
}

# True only when the process is our cloudflared (ours = our config or our token).
function Test-TunnelProcess($proc) {
  if (-not $proc) { return $false }
  $cl = [string]$proc.CommandLine
  return ($cl -like '*cloudflared*')
}

function Write-Pid([string]$Name, [int]$ProcessId) {
  Set-Content -Path (Join-Path $PidDir "$Name.pid") -Value $ProcessId -Encoding ascii
}
function Read-Pid([string]$Name) {
  $f = Join-Path $PidDir "$Name.pid"
  if (Test-Path $f) { $v = (Get-Content $f -Raw).Trim(); if ($v) { return [int]$v } }
  return $null
}
function Clear-Pid([string]$Name) {
  $f = Join-Path $PidDir "$Name.pid"
  if (Test-Path $f) { Remove-Item $f -Force }
}
function Test-PidAlive([string]$Name) {
  $id = Read-Pid $Name
  if (-not $id) { return $false }
  return [bool](Get-Process -Id $id -ErrorAction SilentlyContinue)
}

# HTTP probe returning @{ ok; status; body } - never throws.
function Invoke-Probe([string]$Url, [int]$TimeoutSec = 15) {
  try {
    $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
    # Some content types (e.g. application/manifest+json) come back as byte[].
    $body = $r.Content
    if ($body -is [byte[]]) { $body = [System.Text.Encoding]::UTF8.GetString($body) }
    return @{ ok = $true; status = [int]$r.StatusCode; body = [string]$body }
  } catch {
    $resp = $_.Exception.Response
    if ($resp) { return @{ ok = $false; status = [int]$resp.StatusCode; body = $_.Exception.Message } }
    return @{ ok = $false; status = 0; body = $_.Exception.Message }
  }
}

# Launches a PowerShell script in a process that is NOT a child of the caller,
# so it survives the caller exiting (and the terminal/job that ran the caller).
# A plain Start-Process child is torn down together with the caller's job;
# WMI-created processes are parented to WmiPrvSE and escape it.
function Start-Detached {
  param(
    [Parameter(Mandatory = $true)][string] $ScriptPath,
    [string[]] $ScriptArgs,
    [string] $WorkingDirectory
  )
  if (-not (Test-Path $ScriptPath)) { throw "Start-Detached: script not found: $ScriptPath" }
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $argLine = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $ScriptPath
  if ($ScriptArgs) { $argLine += ' ' + ($ScriptArgs -join ' ') }
  $cmdLine = '"{0}" {1}' -f $ps, $argLine
  $cwd = if ($WorkingDirectory) { $WorkingDirectory } else { $PlatformRoot }
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
          CommandLine = $cmdLine; CurrentDirectory = $cwd
        }
  if ($r.ReturnValue -ne 0) { throw "Start-Detached: Win32_Process.Create failed (rc=$($r.ReturnValue))" }
  return [int]$r.ProcessId
}

# Waits until a TCP port is listening, or the timeout elapses. Returns $true/$false.
function Wait-Port([int]$Port, [int]$TimeoutSec = 45) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  do {
    if (Get-PortListener $Port) { return $true }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  return [bool](Get-PortListener $Port)
}
