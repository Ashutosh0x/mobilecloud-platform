# ============================================================================
# restore-all.ps1 - restore a MobileCloud SQLite backup from .runtime\backups.
#
#   .\scripts\restore-all.ps1 -Backup 20261130-101500
#   .\scripts\restore-all.ps1 -Backup 20261130-101500 -Force
#
# Refuses to overwrite the live database without -Force. Always stops the
# console first so the file is not restored underneath an open handle.
# ============================================================================
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Backup,
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

$src = Join-Path $BackupDir $Backup
if (-not (Test-Path $src)) { throw "backup not found: $src" }

$srcDb = Join-Path $src 'mobilecloud-prod.db'
if (-not (Test-Path $srcDb)) { throw "no mobilecloud-prod.db inside $src" }

$mcDb = Join-Path $MobileCloudRepo '.tmp\prod.db'
if ((Test-Path $mcDb) -and -not $Force) {
  throw "live database exists at $mcDb. Re-run with -Force to overwrite it (a pre-restore copy will be taken)."
}

Write-Host "[restore] stopping MobileCloud..." -ForegroundColor Cyan
& "$PSScriptRoot\stop-all.ps1" -KeepTunnel

if (Test-Path $mcDb) {
  $pre = "$mcDb.pre-restore-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item $mcDb $pre -Force
  Write-Host "[restore] pre-restore copy -> $pre" -ForegroundColor DarkGray
  foreach ($sfx in @('-wal', '-shm')) { $p = "$mcDb$sfx"; if (Test-Path $p) { Remove-Item $p -Force } }
}

Copy-Item $srcDb $mcDb -Force
Write-Host "[restore] restored $srcDb -> $mcDb" -ForegroundColor Green

Write-Host "[restore] restarting..." -ForegroundColor Cyan
& "$PSScriptRoot\start-all.ps1" -SkipTunnel
& "$PSScriptRoot\health-all.ps1"
