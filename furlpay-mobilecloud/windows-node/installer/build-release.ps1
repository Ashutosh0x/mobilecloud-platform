<#
.SYNOPSIS
    Builds the MobileCloud Windows Node release artifacts.

.DESCRIPTION
    Produces, under <repo>/release/mobilecloud/:
      * MobileCloud-Setup-x64.exe   - the NSIS installer with an uninstaller
      * MobileCloud-Portable-x64.zip - the portable package
      * SHA256SUMS.txt              - checksums for every artifact
      * release-metadata.json       - version, build and signing information

    The script is idempotent: it can be re-run without cleaning first.

.PARAMETER SkipRust
    Skip `cargo build --release` and reuse the binaries already in target/.

.PARAMETER SkipAndroid
    Skip the Android APK staging step.
#>
[CmdletBinding()]
param(
    [switch]$SkipRust,
    [switch]$SkipAndroid
)

$ErrorActionPreference = 'Stop'

# The installer lives at <repo>/furlpay-mobilecloud/windows-node/installer,
# so the repository root is three levels up.
$RepoRoot     = Resolve-Path (Join-Path $PSScriptRoot '..\..\..')
$WindowsNode  = Join-Path $RepoRoot 'furlpay-mobilecloud\windows-node'
$Supervisor   = Join-Path $WindowsNode 'supervisor'
$InstallerDir = Join-Path $WindowsNode 'installer'
$ReleaseDir   = Join-Path $RepoRoot 'release\mobilecloud'
$StagingDir   = Join-Path $ReleaseDir 'staging'
$AssetsDir    = Join-Path $RepoRoot 'assets\icons'
$DocsDir      = Join-Path $RepoRoot 'docs'

function Write-Step([string]$Message) {
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "    [ok] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Host "    [warn] $Message" -ForegroundColor Yellow
}

New-Item -ItemType Directory -Force -Path $ReleaseDir, $StagingDir, $AssetsDir | Out-Null

# ---------------------------------------------------------------------------
# 1. Rust supervisor
# ---------------------------------------------------------------------------

if (-not $SkipRust) {
    Write-Step 'Building the Rust supervisor (release)'
    Push-Location $Supervisor
    try {
        cargo build --release
        if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
        Write-Ok 'supervisor built'
    }
    finally { Pop-Location }
}
else {
    Write-Step 'Skipping the Rust build (--SkipRust)'
}

$SupervisorExe = Join-Path $Supervisor 'target\release\mobilecloud-supervisor.exe'
$CtlExe        = Join-Path $Supervisor 'target\release\mobilecloudctl.exe'

foreach ($binary in @($SupervisorExe, $CtlExe)) {
    if (-not (Test-Path $binary)) { throw "missing build output: $binary" }
}

Copy-Item $SupervisorExe (Join-Path $StagingDir 'mobilecloud-supervisor.exe') -Force
Copy-Item $CtlExe        (Join-Path $StagingDir 'mobilecloudctl.exe') -Force
Copy-Item (Join-Path $Supervisor 'config\mobilecloud-supervisor.toml') (Join-Path $StagingDir 'mobilecloud-supervisor.toml') -Force
Write-Ok 'supervisor binaries staged'

# ---------------------------------------------------------------------------
# 2. Node runtime binaries (optional - the core engine and tunnel client)
# ---------------------------------------------------------------------------

$RuntimeTargets = @(
    @{ Source = Join-Path $RepoRoot 'target\release\mobilecloud-core.exe';  Name = 'mobilecloud-core.exe' },
    @{ Source = Join-Path $RepoRoot 'target\release\mc-tunnel-client.exe';   Name = 'mc-tunnel-client.exe' }
)

foreach ($target in $RuntimeTargets) {
    if (Test-Path $target.Source) {
        Copy-Item $target.Source (Join-Path $StagingDir $target.Name) -Force
        Write-Ok "staged $($target.Name)"
    }
    else {
        Write-Warn "$($target.Name) was not built - the installer will not offer the runtime component"
    }
}

# Runtime configuration templates.
@'
# MobileCloud Core Engine - node configuration template.
#
# The installer copies this file to %ProgramData%\MobileCloud\core-engine.toml.
# Secrets MUST NOT be stored here; reference them through environment
# variables that the service account can read.

[engine]
bind_address = "127.0.0.1:8081"
data_dir = "C:\\ProgramData\\MobileCloud\\data"
log_level = "info"

[cloud]
# The control plane endpoint. The supervisor probes this for reachability.
control_plane_url = "https://control.furlpay.example"

[security]
# mTLS material issued by the enrolment endpoint, never committed to git.
cert_path = "C:\\ProgramData\\MobileCloud\\data\\node.crt"
key_path  = "C:\\ProgramData\\MobileCloud\\data\\node.key"
'@ | Set-Content -Path (Join-Path $StagingDir 'core-engine.toml') -Encoding UTF8

@'
# MobileCloud WebSocket Agent - tunnel configuration template.
#
# The device never opens an inbound port: all traffic leaves through an
# outbound mTLS WebSocket to the coordination endpoint.

[ tunnel ]
url = "wss://sync.furlpay.example/v1/node"
heartbeat_interval_sec = 15
reconnect_base_ms = 1000
reconnect_max_ms = 60000
reconnect_jitter_ms = 500

[security]
cert_path = "C:\\ProgramData\\MobileCloud\\data\\node.crt"
key_path  = "C:\\ProgramData\\MobileCloud\\data\\node.key"
'@ | Set-Content -Path (Join-Path $StagingDir 'tunnel.toml') -Encoding UTF8

# ---------------------------------------------------------------------------
# 3. Documentation staged for the installer
# ---------------------------------------------------------------------------

foreach ($doc in @('WINDOWS_INSTALLATION.md', 'AUTO_START_RECOVERY_ARCHITECTURE.md')) {
    $source = Join-Path $DocsDir $doc
    if (Test-Path $source) {
        Copy-Item $source (Join-Path $StagingDir $doc) -Force
        Write-Ok "staged $doc"
    }
    else {
        Write-Warn "$doc has not been written yet - the installer will build without it"
    }
}

# ---------------------------------------------------------------------------
# 4. Installer icon
# ---------------------------------------------------------------------------

$IconPath = Join-Path $AssetsDir 'mobilecloud.ico'
if (-not (Test-Path $IconPath)) {
    Write-Step 'Generating the installer icon'
    Add-Type -AssemblyName System.Drawing
    $size = 256
    $bitmap = New-Object System.Drawing.Bitmap $size, $size
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias

    $background = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 12, 22, 40))
    $graphics.FillEllipse($background, 8, 8, $size - 16, $size - 16)

    $accent = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 61, 219, 190))
    $graphics.FillEllipse($accent, 58, 96, 140, 92)
    $graphics.FillEllipse($accent, 96, 62, 96, 96)

    $core = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 255, 255, 255))
    $graphics.FillEllipse($core, 104, 112, 48, 48)

    $handle = $bitmap.GetHicon()
    $icon = [System.Drawing.Icon]::FromHandle($handle)
    $stream = [System.IO.File]::Create($IconPath)
    try { $icon.Save($stream) } finally { $stream.Dispose(); $icon.Dispose(); $bitmap.Dispose(); $graphics.Dispose() }
    Write-Ok "icon written to $IconPath"
}

# ---------------------------------------------------------------------------
# 5. NSIS installer
# ---------------------------------------------------------------------------

$Makensis = 'C:\Program Files (x86)\NSIS\makensis.exe'
if (-not (Test-Path $Makensis)) {
    $found = Get-Command makensis.exe -ErrorAction SilentlyContinue
    if ($found) { $Makensis = $found.Source }
}

if (Test-Path $Makensis) {
    Write-Step 'Compiling the NSIS installer'
    Push-Location $InstallerDir
    try {
        & $Makensis 'MobileCloud.nsi'
        if ($LASTEXITCODE -ne 0) { throw "makensis failed with exit code $LASTEXITCODE" }
        Write-Ok 'installer compiled'
    }
    finally { Pop-Location }
}
else {
    Write-Warn 'NSIS (makensis.exe) was not found - the installer executable was not produced'
}

# ---------------------------------------------------------------------------
# 6. Portable ZIP
# ---------------------------------------------------------------------------

Write-Step 'Building the portable package'
$PortableDir = Join-Path $ReleaseDir 'portable'
if (Test-Path $PortableDir) { Remove-Item $PortableDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $PortableDir, (Join-Path $PortableDir 'bin'), (Join-Path $PortableDir 'config'), (Join-Path $PortableDir 'docs') | Out-Null

Copy-Item (Join-Path $StagingDir 'mobilecloud-supervisor.exe') (Join-Path $PortableDir 'bin') -Force
Copy-Item (Join-Path $StagingDir 'mobilecloudctl.exe')        (Join-Path $PortableDir 'bin') -Force
Copy-Item (Join-Path $StagingDir 'mobilecloud-supervisor.toml') (Join-Path $PortableDir 'config') -Force
Copy-Item (Join-Path $StagingDir 'core-engine.toml')           (Join-Path $PortableDir 'config') -Force
Copy-Item (Join-Path $StagingDir 'tunnel.toml')                (Join-Path $PortableDir 'config') -Force
if (Test-Path (Join-Path $StagingDir 'WINDOWS_INSTALLATION.md')) {
    Copy-Item (Join-Path $StagingDir '*.md') (Join-Path $PortableDir 'docs') -Force
}

@'
@echo off
REM MobileCloud portable node - runs the supervisor in the foreground.
REM This is a diagnostic tool: the supported way to run the node is the
REM installed Windows service, which starts automatically at boot.
setlocal
set "MOBILECLOUD_SUPERVISOR_CONFIG=%~dp0config\mobilecloud-supervisor.toml"
"%~dp0bin\mobilecloudctl.exe" diagnose
echo.
echo Starting the supervisor in the foreground. Press Ctrl+C to stop.
"%~dp0bin\mobilecloud-supervisor.exe" --console
endlocal
'@ | Set-Content -Path (Join-Path $PortableDir 'Start-MobileCloud-Portable.cmd') -Encoding ASCII

$ZipPath = Join-Path $ReleaseDir 'MobileCloud-Portable-x64.zip'
if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
Compress-Archive -Path (Join-Path $PortableDir '*') -DestinationPath $ZipPath -CompressionLevel Optimal
Write-Ok "portable package: $ZipPath"

# ---------------------------------------------------------------------------
# 7. Checksums and metadata
# ---------------------------------------------------------------------------

Write-Step 'Writing checksums and release metadata'

$Artifacts = @(
    'MobileCloud-Setup-x64.exe',
    'MobileCloud-Portable-x64.zip'
) | ForEach-Object { Join-Path $ReleaseDir $_ } | Where-Object { Test-Path $_ }

$ChecksumLines = foreach ($artifact in $Artifacts) {
    $hash = (Get-FileHash -Algorithm SHA256 -Path $artifact).Hash.ToLowerInvariant()
    "$hash  $([System.IO.Path]::GetFileName($artifact))"
}
$ChecksumLines | Set-Content -Path (Join-Path $ReleaseDir 'SHA256SUMS.txt') -Encoding ASCII
Write-Ok 'SHA256SUMS.txt written'

$metadata = [ordered]@{
    product            = 'MobileCloud Windows Node'
    version            = (Select-String -Path (Join-Path $Supervisor 'Cargo.toml') -Pattern '^version\s*=\s*"([^"]+)"' | Select-Object -First 1).Matches.Groups[1].Value
    buildDateUtc       = (Get-Date).ToUniversalTime().ToString('o')
    platform           = 'windows-x64'
    installer          = 'NSIS 3.x (uninstaller included)'
    supervisorBinary   = 'mobilecloud-supervisor.exe'
    cliBinary          = 'mobilecloudctl.exe'
    serviceName        = 'MobileCloudSupervisor'
    serviceStartType   = 'delayed-auto'
    recoveryActions    = @('restart/5000', 'restart/15000', 'restart/30000', 'restart/60000')
    codeSigning        = 'NOT SIGNED - no Authenticode certificate was available on the build host. See docs/WINDOWS_INSTALLATION.md for the signing procedure.'
    androidApk         = $null
    androidApkSha256  = $null
    androidSigning    = $null
    artifacts          = @($Artifacts | ForEach-Object { [ordered]@{
        file   = [System.IO.Path]::GetFileName($_)
        sha256 = (Get-FileHash -Algorithm SHA256 -Path $_).Hash.ToLowerInvariant()
        bytes  = (Get-Item $_).Length
    } })
}
$metadata | ConvertTo-Json -Depth 5 | Set-Content -Path (Join-Path $ReleaseDir 'release-metadata.json') -Encoding UTF8
Write-Ok 'release-metadata.json written'

Write-Step 'Artifacts'
Get-ChildItem $ReleaseDir -File | ForEach-Object {
    Write-Host ("    {0,-40} {1,12} bytes" -f $_.Name, $_.Length)
}
Write-Host ''
Write-Host 'Release artifacts are in ' -NoNewline
Write-Host $ReleaseDir -ForegroundColor Green
