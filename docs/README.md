# MobileCloud

A web console and an Android console share one SQLite account. The Rust engine, the DNS server, and the edge-shield crate are separate programs in the same repository. Opening a screen does not start those programs.

![MobileCloud](https://github.com/Ashutosh0x/mobilecloud-platform/raw/main/assets/mobilecloud_concept.jpg)

This is the overview from a local run of the web console (`npm run dev`). The cards show what that process had recorded. The reserve panel stays unverified until signers are configured.

The web app is `apps/web-dashboard` (Next.js 15.5, React 19, Node 22). The phone app is `android-app` (Kotlin 2.0.21, Jetpack Compose, API 30–35). Both call the same HTTP API. A viewer cannot write DNS, regions, cache, fleet, the ledger, or compliance. Public signup is off.

FurlPay is a separate product. This repository can be its OpenID provider when that is configured. A MobileCloud session does not authorize a payment, a transfer, a withdrawal, a wallet signature, or an agent spend.

## What is running

| Piece | Status |
| :--- | :--- |
| Web console and Android console | Implemented. They edit the same stored records. |
| Network pages | SQLite only. No port 53, no public DNS, no CDN, no phone mesh, no settlement. |
| Deployment listener | Requires a project token or the operator token. Anonymous only when `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`. This is on `main`. |
| Preview and images | `Set-Cookie` is stripped. Image paths must stay under `static/`. |
| Edge shield | The crate is not mounted. |
| DNS authority | A separate server. The console does not start it. |
| Proof of reserve | Unverified unless signer keys are configured and the quorum checks. Not a custody attestation. The contract evidence is Stellar testnet. |
| Chain health | Read-only Stellar (Soroban) and XRP Ledger (Clio) mainnet probes: the ledger height and server state each endpoint returned, beside a host round-trip latency. See [CHAINS.md](CHAINS.md). |
| Trading engine | Paper only. |
| CloudShell API | Fixed commands: help, whoami, projects, deployments, metrics, zones. Not a host shell. |
| Self-hosted edge | Prepared, not deployed. A relay VPS and a WireGuard tunnel carry `:80`/`:443` to this host, where Caddy terminates Let's Encrypt TLS. See [SELF-HOSTED-EDGE.md](SELF-HOSTED-EDGE.md). |

## Setup

Node.js 22 or newer. From `apps/web-dashboard`:

```powershell
npm ci
$env:MOBILECLOUD_BOOTSTRAP_PASSWORD = "replace-with-12-or-more-chars"
npm run dev
```

Open `http://localhost:3210`. The gateway is on port 3211. The database is `apps/web-dashboard/data/mobilecloud.db` unless `MOBILECLOUD_DB` is set. Remove the bootstrap password from the environment after the account exists.

Continue with [installation](getting-started/INSTALLATION.md), [Windows](getting-started/WINDOWS-SETUP.md), [macOS](getting-started/MACOS-SETUP.md), [Linux](getting-started/LINUX-SETUP.md), [troubleshooting](getting-started/TROUBLESHOOTING.md), [environment variables](development/ENVIRONMENT-VARIABLES.md), and the [CLI](cli/COMMAND-REFERENCE.md).

## Stack

The clients use Rust, Kotlin 2.0.21, Jetpack Compose, TypeScript 5.9, Node.js 22, Next.js 15.5, React 19, and SQLite.

<p align="left">
  <img src="https://img.shields.io/badge/Rust-000000?style=for-the-badge&logo=rust&logoColor=white" alt="Rust" />
  <img src="https://img.shields.io/badge/Kotlin_2.0.21-7F52FF?style=for-the-badge&logo=kotlin&logoColor=white" alt="Kotlin" />
  <img src="https://img.shields.io/badge/Jetpack_Compose-4285F4?style=for-the-badge&logo=jetpackcompose&logoColor=white" alt="Jetpack Compose" />
  <img src="https://img.shields.io/badge/TypeScript_5.9-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Node.js_22-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/Next.js_15.5-000000?style=for-the-badge&logo=nextdotjs&logoColor=white" alt="Next.js" />
  <img src="https://img.shields.io/badge/React_19-61DAFB?style=for-the-badge&logo=react&logoColor=black" alt="React" />
  <img src="https://img.shields.io/badge/SQLite-003B57?style=for-the-badge&logo=sqlite&logoColor=white" alt="SQLite" />
</p>

<p align="left">
  <img src="https://img.shields.io/badge/Caddy-1F8AC0?style=for-the-badge&logo=caddy&logoColor=white" alt="Caddy" />
  <img src="https://img.shields.io/badge/WireGuard-88171A?style=for-the-badge&logo=wireguard&logoColor=white" alt="WireGuard" />
  <img src="https://img.shields.io/badge/Let's_Encrypt-003A70?style=for-the-badge&logo=letsencrypt&logoColor=white" alt="Let's Encrypt" />
  <img src="https://img.shields.io/badge/WebAuthn_passkeys-00B4AB?style=for-the-badge" alt="WebAuthn passkeys" />
  <img src="https://img.shields.io/badge/OIDC_%2B_PKCE-EB5424?style=for-the-badge&logo=openid&logoColor=white" alt="OpenID Connect and PKCE" />
  <img src="https://img.shields.io/badge/Stellar_Soroban_testnet-08B5E5?style=for-the-badge&logo=stellar&logoColor=white" alt="Stellar Soroban on testnet" />
</p>

These are in the repository and are not what those screens are serving: `dns-authority`, `mobilecloud-shield` (not mounted), the Soroban contract on Stellar testnet, and the paper trading engine.

The worldwide edge is documented in [self-hosted edge](SELF-HOSTED-EDGE.md): a relay VPS carries `:80`/`:443` over a WireGuard tunnel to the operator's own host, where Caddy terminates Let's Encrypt TLS and nothing is cached at the relay.

## Security

[SECURITY-AUDIT-2026-11.md](SECURITY-AUDIT-2026-11.md) describes commit `8305cee`. In that commit the deployment listener had no auth layer. Current `main` requires a token unless the operator sets `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`. [WEB-ANDROID-AUDIT-2026-11.md](WEB-ANDROID-AUDIT-2026-11.md) is the web and Android register. The shield crate is still not mounted. `api.ts` is still one handler. Health probes use the SSRF-safe client.

Figures on the product screens come from the database, the operating system, or a probe. This page does not add any.
