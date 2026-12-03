<#
.SYNOPSIS
    FurlPay MobileCloud — Windows primary-node watchdog & control-plane heartbeat.

.DESCRIPTION
    A continuous Supervisor loop (run as a Windows service via NSSM/WinSW, with
    `sc.exe failure` recovery — see install-cloudflared-service.ps1 for the SCM
    pattern). Each interval it:
      1. Ensures the cloudflared Windows service is running (start if stopped).
      2. Probes the local readiness gate at http://127.0.0.1:8443/healthz and
         measures round-trip latency (tunnel_rtt_ms).
      3. On probe failure, triggers a WSL2 self-heal: docker compose up -d.
      4. Sends an mTLS-authenticated heartbeat to the Control Plane every 10s
         using the TPM-backed client certificate (HttpClient.ClientCertificates).

    Heartbeat contract (POST https://control.furlpay.example/v1/nodes/heartbeat):
      { node_id, platform, role, healthy, cf_tunnel_up,
        battery_pct?, thermal_state?, tunnel_rtt_ms?, timestamp }

.NOTES
    The client certificate is the NonExportable TPM cert created by
    provision-tpm-mtls.ps1. .NET's SslStream/CryptoAPI can use the TPM/CNG key
    handle directly via the certificate store, so no private key leaves the TPM.
    Run as a service account with access to LocalMachine\My.
#>
#Requires -Version 5.1

[CmdletBinding()]
param(
    [string]$Thumbprint = '<INSERT_TPM_CERT_THUMBPRINT>',
    [string]$ControlPlaneHeartbeatUrl = 'https://control.furlpay.example/v1/nodes/heartbeat',
    [string]$LocalHealthUrl = 'http://127.0.0.1:8443/healthz',
    [string]$NodeId = 'pc-win11-primary-01',
    [string]$CloudflaredService = 'cloudflared',
    [string]$DistroName = 'Ubuntu-24.04',
    [string]$ComposeDir = '/opt/furlpay',
    [int]$IntervalSeconds = 10
)

$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.Net.Http

function Write-Log {
    param([string]$Message, [string]$Level = 'INFO')
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    Write-Host ("[{0}] [{1}] {2}" -f $stamp, $Level, $Message)
}

# --- mTLS HttpClient (TPM-backed client certificate) ------------------------
$httpHandler = [System.Net.Http.HttpClientHandler]::new()
if ($Thumbprint -and $Thumbprint -notlike '<*') {
    try {
        $cert = Get-Item -Path ("Cert:\LocalMachine\My\{0}" -f $Thumbprint) -ErrorAction Stop
        $httpHandler.ClientCertificates.Add($cert) | Out-Null
        Write-Log ("Loaded TPM-backed client certificate {0}" -f $Thumbprint)
    }
    catch {
        Write-Log ("Could not load client certificate {0}: {1}. Heartbeats will fail mTLS until provisioned." -f $Thumbprint, $_.Exception.Message) 'WARN'
    }
}
else {
    Write-Log 'No valid -Thumbprint supplied. Do not ship this state to production.' 'WARN'
}
$http = [System.Net.Http.HttpClient]::new($httpHandler)
$http.Timeout = [TimeSpan]::FromSeconds(5)

# Plain client for the local loopback probe (never throws on 503).
$localHttp = [System.Net.Http.HttpClient]::new()
$localHttp.Timeout = [TimeSpan]::FromSeconds(3)

function Get-BatteryPercent {
    try {
        $b = Get-CimInstance -ClassName Win32_Battery -ErrorAction Stop | Select-Object -First 1
        if ($null -ne $b -and $null -ne $b.EstimatedChargeRemaining) {
            return [int]$b.EstimatedChargeRemaining
        }
    }
    catch { }
    return $null
}

function Get-ThermalState {
    # Best-effort thermal zone read; omitted when the platform does not expose it.
    try {
        $zones = Get-CimInstance -Namespace 'root/wmi' -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop
        $maxC = 0.0
        foreach ($z in $zones) {
            if ($null -ne $z.CurrentTemperature) {
                $c = ([double]$z.CurrentTemperature / 10.0) - 273.15
                if ($c -gt $maxC) { $maxC = $c }
            }
        }
        if ($maxC -le 0) { return $null }
        if ($maxC -ge 90) { return 'critical' }
        if ($maxC -ge 75) { return 'hot' }
        if ($maxC -ge 60) { return 'warm' }
        return 'nominal'
    }
    catch {
        return $null
    }
}

function Send-Heartbeat {
    param(
        [bool]$Healthy,
        [bool]$TunnelUp,
        [Nullable[int]]$TunnelRttMs
    )

    $payload = [ordered]@{
        node_id      = $NodeId
        platform     = 'windows-11'
        role         = 'primary'
        healthy      = $Healthy
        cf_tunnel_up = $TunnelUp
        timestamp    = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    }

    $battery = Get-BatteryPercent
    if ($null -ne $battery) { $payload['battery_pct'] = $battery }

    $thermal = Get-ThermalState
    if ($null -ne $thermal) { $payload['thermal_state'] = $thermal }

    if ($TunnelRttMs.HasValue) { $payload['tunnel_rtt_ms'] = $TunnelRttMs.Value }

    $json = $payload | ConvertTo-Json -Compress

    try {
        $content = [System.Net.Http.StringContent]::new($json, [System.Text.Encoding]::UTF8, 'application/json')
        $resp = $http.PostAsync($ControlPlaneHeartbeatUrl, $content).GetAwaiter().GetResult()
        if (-not $resp.IsSuccessStatusCode) {
            Write-Log ("Heartbeat rejected: HTTP {0}" -f [int]$resp.StatusCode) 'WARN'
        }
    }
    catch {
        Write-Log ("Heartbeat failed: {0}" -f $_.Exception.Message) 'WARN'
    }
}

Write-Log ("Watchdog started for node {0} (interval {1}s)" -f $NodeId, $IntervalSeconds)

while ($true) {
    # 1) Ensure cloudflared service is running.
    $cfService = Get-Service -Name $CloudflaredService -ErrorAction SilentlyContinue
    $cfRunning = $false
    if ($null -eq $cfService) {
        Write-Log ("Service '{0}' not found." -f $CloudflaredService) 'WARN'
    }
    else {
        if ($cfService.Status -ne 'Running') {
            Write-Log ("Service '{0}' is {1}; attempting start." -f $CloudflaredService, $cfService.Status) 'WARN'
            try { Start-Service -Name $CloudflaredService -ErrorAction Stop }
            catch { Write-Log ("Start-Service failed: {0}" -f $_.Exception.Message) 'ERROR' }
            $cfService.Refresh()
        }
        $cfRunning = ($cfService.Status -eq 'Running')
    }

    # 2) Probe the local readiness gate and measure RTT.
    $localHealthy = $false
    $rttMs = $null
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $localResp = $localHttp.GetAsync($LocalHealthUrl).GetAwaiter().GetResult()
        $sw.Stop()
        $rttMs = [int]$sw.ElapsedMilliseconds
        # 200 => healthy; 503 => catching_up / draining (still "up" but not serving).
        $localHealthy = ([int]$localResp.StatusCode -eq 200)
    }
    catch {
        $sw.Stop()
        Write-Log ("Local health probe failed: {0}" -f $_.Exception.Message) 'WARN'
    }

    # 3) Self-heal the WSL2 compose stack if the local API is not serving.
    if (-not $localHealthy) {
        Write-Log 'Local readiness gate not healthy — triggering WSL2 docker compose self-heal.' 'WARN'
        try {
            & wsl.exe -d $DistroName -u root -- bash -lc ("cd {0} && docker compose up -d" -f $ComposeDir) | Out-Null
        }
        catch {
            Write-Log ("WSL2 self-heal failed: {0}" -f $_.Exception.Message) 'ERROR'
        }
    }

    # 4) Heartbeat the control plane.
    Send-Heartbeat -Healthy ($localHealthy -and $cfRunning) -TunnelUp $cfRunning -TunnelRttMs $rttMs

    Start-Sleep -Seconds $IntervalSeconds
}
