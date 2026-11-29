# MobileCloud

A web console and an Android console share one SQLite account. The Rust engine, the DNS server, and the edge-shield crate are separate programs in the same repository. Opening a screen does not start those programs.

![MobileCloud](https://github.com/Ashutosh0x/mobilecloud-platform/raw/main/assets/mobilecloud_concept.jpg)

This is the overview from a local run of the web console (`npm run dev`). The cards show what that process had recorded. The reserve panel stays unverified until signers are configured.

![Web console overview](images/dashboard.png)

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

These are in the repository and are not what those screens are serving: `dns-authority`, `mobilecloud-shield` (not mounted), the Soroban contract on Stellar testnet, and the paper trading engine.

## Security

[SECURITY-AUDIT-2026-11.md](SECURITY-AUDIT-2026-11.md) describes commit `8305cee`. In that commit the deployment listener had no auth layer. Current `main` requires a token unless the operator sets `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`. [WEB-ANDROID-AUDIT-2026-11.md](WEB-ANDROID-AUDIT-2026-11.md) is the web and Android register. The shield crate is still not mounted. `api.ts` is still one handler. Health probes use the SSRF-safe client.

Figures on the product screens come from the database, the operating system, or a probe. This page does not add any.
