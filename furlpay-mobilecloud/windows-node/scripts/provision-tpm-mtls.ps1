<#
.SYNOPSIS
    FurlPay MobileCloud — provision a TPM 2.0 hardware-backed, non-exportable
    mTLS client certificate for the Windows 11 primary node.

.DESCRIPTION
    Binds this PC's node identity to its TPM 2.0 via the Microsoft Platform
    Crypto Provider (PCP) and creates a NonExportable client-auth certificate in
    LocalMachine\My. The private key never leaves the TPM.

    Steps:
      1. Verify the TPM is present, enabled and ready (Get-Tpm).
      2. Verify the "Microsoft Platform Crypto Provider" CSP is registered
         (certutil -csplist).
      3. Create a NonExportable client-auth certificate using the PCP provider.
      4. Print the certificate thumbprint for use by the watchdog / agents.

.NOTES
    * Run as Administrator.
    * For an enterprise CA, enroll a CSR with ProviderName = "Microsoft Platform
      Crypto Provider" (certreq.exe) instead of a self-signed cert.
    * For a private PKI (e.g. step-ca) bootstrap, generate the keypair in the TPM
      and have the Control Plane CA sign the CSR.
    * The certificate Extended Key Usage is "Client Authentication"
      (OID 1.3.6.1.5.5.7.3.2), required for the outbound mTLS heartbeat and sync
      WebSocket handshake.
#>
#Requires -Version 5.1
#Requires -RunAsAdministrator

[CmdletBinding()]
param(
    [string]$Subject = 'CN=furlpay-pc-node-01',
    [int]$KeyLength = 2048,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

$PcpProviderName = 'Microsoft Platform Crypto Provider'
$ClientAuthOid  = '1.3.6.1.5.5.7.3.2'   # id-kp-clientAuth
$CertStore      = 'Cert:\LocalMachine\My'

# --- 1. Verify the TPM is ready --------------------------------------------
Write-Host '=== 1. Verifying TPM 2.0 readiness ===' -ForegroundColor Cyan
$tpm = Get-Tpm
if ($null -eq $tpm) {
    throw 'Get-Tpm returned nothing — no TPM available on this machine.'
}
$tpm | Format-List TpmPresent, TpmReady, TpmEnabled, TpmOwned, ManufacturerIdTxt
if (-not $tpm.TpmPresent) {
    throw 'TPM 2.0 is not present on this machine.'
}
if (-not $tpm.TpmReady) {
    throw 'TPM 2.0 is not ready on this machine.'
}
Write-Host 'TPM 2.0 is present and ready.' -ForegroundColor Green

# --- 2. Verify the Microsoft Platform Crypto Provider is registered --------
Write-Host '=== 2. Verifying Microsoft Platform Crypto Provider (PCP) ===' -ForegroundColor Cyan
$csp = certutil -csplist | Select-String -SimpleMatch $PcpProviderName
if (-not $csp) {
    throw ("'{0}' not found in `certutil -csplist`. TPM-backed key creation is unavailable." -f $PcpProviderName)
}
Write-Host ("Found CSP: {0}" -f $csp.ToString().Trim()) -ForegroundColor Green

# --- 3. Create the NonExportable client-auth certificate -------------------
Write-Host '=== 3. Creating TPM-backed non-exportable client certificate ===' -ForegroundColor Cyan

$existing = Get-ChildItem -Path $CertStore -ErrorAction SilentlyContinue |
    Where-Object { $_.Subject -eq $Subject }
if ($existing -and -not $Force) {
    Write-Warning ("A certificate with subject '{0}' already exists (Thumbprint {1})." -f $Subject, $existing[0].Thumbprint)
    Write-Warning 'Re-run with -Force to create an additional certificate.'
}
else {
    $cert = New-SelfSignedCertificate `
        -Type Custom `
        -Provider $PcpProviderName `
        -Subject $Subject `
        -TextExtension @("2.5.29.37={text}$ClientAuthOid") `
        -KeyExportPolicy NonExportable `
        -KeyUsage DigitalSignature `
        -KeyAlgorithm RSA `
        -KeyLength $KeyLength `
        -CertStoreLocation $CertStore

    Write-Host ''
    Write-Host '=== 4. TPM-bound client certificate created ===' -ForegroundColor Green
    Write-Host ("Subject     : {0}" -f $cert.Subject)
    Write-Host ("Provider    : {0}" -f $PcpProviderName)
    Write-Host ("Export policy: NonExportable (private key is sealed in the TPM)")
    Write-Host ("Thumbprint  : {0}" -f $cert.Thumbprint) -ForegroundColor Yellow
    Write-Host ''
    Write-Host 'Use this thumbprint with:' -ForegroundColor Cyan
    Write-Host ("  furlpay-watchdog.ps1 -Thumbprint {0}" -f $cert.Thumbprint)
}

# --- 5. Re-imprint the created/existing thumbprint for scripting -----------
$finalCert = Get-ChildItem -Path $CertStore |
    Where-Object { $_.Subject -eq $Subject } |
    Sort-Object NotAfter -Descending |
    Select-Object -First 1
if ($finalCert) {
    Write-Host ''
    Write-Host ("Active thumbprint: {0}" -f $finalCert.Thumbprint)
}
