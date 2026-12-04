# ============================================================================
# backup-all.ps1 - consistent, integrity-checked backups of local state.
#
#   .\scripts\backup-all.ps1
#
# MobileCloud's SQLite database is snapshotted with SQLite's own online backup
# (VACUUM INTO) - safe while the console is running - and integrity-checked.
# FurlPay's local PGlite store is in-process and non-durable by design, so it
# is reported rather than copied (its durable store is Supabase in production).
# ============================================================================
[CmdletBinding()]
param([string]$Label)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

$stamp  = if ($Label) { $Label } else { Get-Date -Format 'yyyyMMdd-HHmmss' }
$target = Join-Path $BackupDir $stamp
New-Item -ItemType Directory -Force -Path $target | Out-Null

$manifest = [ordered]@{ created = (Get-Date).ToString('u'); host = $env:COMPUTERNAME; items = @() }

# --- MobileCloud SQLite ------------------------------------------------------
$mcDb = Join-Path $MobileCloudRepo '.tmp\prod.db'
if (Test-Path $mcDb) {
  $dst = Join-Path $target 'mobilecloud-prod.db'
  $jsPath = Join-Path $RuntimeDir 'sqlite-backup.mjs'
  @'
import Database from "better-sqlite3";
const [src, dst] = process.argv.slice(2);
const db = new Database(src, { fileMustExist: true });
db.pragma("busy_timeout = 6000");
const integrity = db.pragma("integrity_check");
console.log("integrity_check:", JSON.stringify(integrity));
if (!(Array.isArray(integrity) && integrity[0] && integrity[0].integrity_check === "ok")) {
  console.error("integrity check FAILED - refusing to call this a valid backup");
  process.exit(3);
}
db.exec(`VACUUM INTO '${dst.replace(/'/g, "''")}'`);
db.close();
console.log("ok");
'@ | Set-Content -Path $jsPath -Encoding utf8
  Write-Host "[backup] MobileCloud prod.db -> $dst" -ForegroundColor Cyan
  Push-Location (Join-Path $MobileCloudRepo 'apps\web-dashboard')
  try {
    & $NodeExe $jsPath $mcDb $dst
    if ($LASTEXITCODE -ne 0) { throw "sqlite backup failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }
  $manifest.items += @{ name = 'mobilecloud-prod.db'; source = $mcDb; bytes = (Get-Item $dst).Length }
} else {
  Write-Warning "[backup] MobileCloud database not found at $mcDb (console may never have booted)"
}

# --- FurlPay ----------------------------------------------------------------
$fpDb = Join-Path $FurlPayRepo 'apps\web\.pglite'
if (Test-Path $fpDb) {
  Write-Host "[backup] FurlPay local PGlite dir found; snapshotting files..." -ForegroundColor Cyan
  Copy-Item $fpDb (Join-Path $target 'furlpay-pglite') -Recurse -Force
  $manifest.items += @{ name = 'furlpay-pglite'; source = $fpDb }
} else {
  Write-Host "[backup] FurlPay: no durable local store (PGlite is in-process / non-durable; production uses Supabase). Nothing to copy." -ForegroundColor DarkGray
  $manifest.items += @{ name = 'furlpay'; note = 'no durable local store' }
}

# --- Configuration ----------------------------------------------------------
$cfgDir = Join-Path $target 'config'
New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null
foreach ($f in @(
    (Join-Path $MobileCloudRepo 'deploy\dual\env\mobilecloud.production.env'),
    (Join-Path $FurlPayRepo 'apps\web\.env.production.local'),
    (Join-Path $TunnelDir 'config.yml')
  )) {
  if (Test-Path $f) { Copy-Item $f (Join-Path $cfgDir (Split-Path $f -Leaf)) -Force }
}

$manifest | ConvertTo-Json -Depth 5 | Set-Content -Path (Join-Path $target 'manifest.json') -Encoding utf8
$size = (Get-ChildItem $target -Recurse -File | Measure-Object Length -Sum).Sum
Write-Host "[backup] done: $target ($([math]::Round($size/1MB,2)) MB)" -ForegroundColor Green
