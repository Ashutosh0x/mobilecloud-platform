# Starts the demo MobileCloud console.
#
#   .\scripts\start-demo.ps1             # local only
#   .\scripts\start-demo.ps1 -Tunnel     # local plus a public tunnel
#
# The demo instance is a second client of the platform with its own database
# (`.tmp/demo.db`), its own realtime gateway (:3221) and its own build output
# (`.next-demo`). Demo authentication, demo seed data and demo background jobs
# therefore never touch the operator's data.
#
# With -Tunnel the tunnel hostname is read from the tunnel's own log and
# handed to the console as an explicitly approved origin. The console trusts
# that one hostname and nothing else - another tunnel host is still refused.
param([switch] $Tunnel)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib/instances.ps1')

$origin = $null
if ($Tunnel) {
  $origin = Start-McTunnel -Name 'demo'
}

Start-McInstance -Name 'demo' -TrustedOrigin $origin

if ($origin) {
  Write-Output "public origin: $origin"
  Write-Output "sign in at $origin/login with owner@mobilecloud.local"
}
