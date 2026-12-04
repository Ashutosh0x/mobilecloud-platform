# ============================================================================
# health-all.ps1 - probe every health/readiness endpoint (local + public).
#
#   .\scripts\health-all.ps1
#   .\scripts\health-all.ps1 -Public     # also probe the public HTTPS domains
# ============================================================================
[CmdletBinding()]
param([switch]$Public)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\platform.config.ps1"

$script:Failures = 0
function Check {
  param([string]$Name, [string]$Url, [string]$ExpectSubstring)
  $r = Invoke-Probe $Url 25
  $ok = $r.ok
  if ($ok -and $ExpectSubstring) { $ok = ($r.body -like "*$ExpectSubstring*") }
  $tag = if ($ok) { 'PASS' } else { 'FAIL' }
  $col = if ($ok) { 'Green' } else { 'Red' }
  if (-not $ok) { $script:Failures++ }
  $snippet = ($r.body -replace '\s+', ' ')
  if ($snippet.Length -gt 90) { $snippet = $snippet.Substring(0, 90) }
  Write-Host ("{0}  {1,-34} http {2,-4} {3}" -f $tag, $Name, $r.status, $snippet) -ForegroundColor $col
}

Write-Host "=== LOCAL health ===" -ForegroundColor White
Check 'mobilecloud /api/health/live'   "http://127.0.0.1:$McConsolePort/api/health/live"   'ok'
Check 'mobilecloud /api/health/ready'  "http://127.0.0.1:$McConsolePort/api/health/ready"  'ready'
Check 'mobilecloud /api/health'        "http://127.0.0.1:$McConsolePort/api/health"        'MobileCloud'
Check 'mobilecloud realtime /api/health' "http://127.0.0.1:$McRealtimePort/api/health"     'realtime'
Check 'mobilecloud oidc discovery'     "http://127.0.0.1:$McConsolePort/.well-known/openid-configuration" 'issuer'
Check 'furlpay /api/health'            "http://127.0.0.1:$FurlPayPort/api/health"           'ok'
Check 'furlpay / manifest'             "http://127.0.0.1:$FurlPayPort/manifest.webmanifest" 'Furlpay'
Check 'furlpay service worker'         "http://127.0.0.1:$FurlPayPort/sw.js"                ''

if ($Public) {
  Write-Host "`n=== PUBLIC health (through Cloudflare) ===" -ForegroundColor White
  Check 'auth.furlpay.com readiness' "https://$HostAuth/api/health/ready" 'ready'
  Check 'auth.furlpay.com discovery' "https://$HostAuth/.well-known/openid-configuration" 'issuer'
  Check 'furlpay.com homepage'       "https://$HostFurlPay/" ''
  Check 'furlpay.com manifest'       "https://$HostFurlPay/manifest.webmanifest" 'Furlpay'
}

Write-Host ""
if ($script:Failures -eq 0) { Write-Host "All health checks passed." -ForegroundColor Green }
else { Write-Host "$($script:Failures) health check(s) FAILED." -ForegroundColor Red; exit 1 }
