# Endpoint Latency Baseline

**Date:** 2026-11-29
**Measured on:** the local three-instance deployment (operator `:3210`, demo
`:3220`, production `:3230`) and the public Cloudflare Tunnel, on the
development machine.
**Method:** every request is timed end to end — connect, TLS, handler, body —
with a warm pass before the measured one so the number is the warm path, not
the first compile. The harness is `scripts/latency.mjs` (see
[Running it](#running-it)).

---

## 1. The headline

| Target | Requests | p50 | p95 | max | errors |
|:--|--:|--:|--:|--:|--:|
| **production `:3230`** (prebuilt bundle) | 5 | **5.9 ms** | 8.1 ms | 8.1 ms | 0 |
| **engine `:3000`** `/healthz` | 1 | **3.0 ms** | 3.0 ms | 3.0 ms | 1 (not running) |
| **operator `:3210`** (dev bundle) | 5 | 63.7 ms | 244.2 ms | 244.2 ms | 0 |
| **demo `:3220`** (dev bundle) | 66 | 51.2 ms | 231.4 ms | 5002.0 ms | 0 |
| **tunnel** (HTTPS, public) | 5 | 121.3 ms | 1030.3 ms | 1030.3 ms | 0 |

**The most useful number in this document is the difference between the
production and the development instances: 5.9 ms against 51.2 ms for the same
handler.** The development servers compile a route on first request and serve
the result from the dev server's module graph; the production instance serves a
prebuilt bundle. The development numbers are therefore an upper bound for
everything except the first hit on a route.

## 2. What the slow cases are

| Request | Time | Why |
|:--|--:|:--|
| `POST /api/auth/login` (first hit on a dev server) | 5 002 ms | the route had not been compiled yet; the warm path is the p50 |
| Tunnel, first request | 1 030 ms | TLS to Cloudflare plus a cold route on the origin |
| Tunnel, warm requests | ~121 ms | the round trip through the tunnel is roughly 70 ms more than the local call |
| `POST /api/auth/login` (operator, wrong password) | 244 ms | the password verifier runs before the failure is reported, so a wrong password is not a cheap way to test one |

Everything else sits between 39 ms and 230 ms on the development servers, and
between 4 ms and 9 ms on the production instance.

## 3. The endpoint set

The demo instance answered 66 requests: 39 API routes and 26 console pages.

**Fastest (development server, warm):**

| Endpoint | Time |
|:--|--:|
| `GET /api/health/live` | 39.0 ms |
| `GET /api/health/ready` | 39.9 ms |
| `GET /api/health/subsystems` | 47.0 ms |
| `GET /api/auth/me` | 41.6 ms |
| `GET /api/health` | 44.1 ms |

**Console pages (development server, warm):** 160–600 ms, with the first hit
on each page the slowest because it compiles the route.

**Twenty `404`s** are the demo account's empty state: `/api/projects`,
`/api/deployments`, `/api/databases`, `/api/functions`, `/api/objects`,
`/api/logs`, `/api/team`, `/api/settings`, `/api/firewall`,
`/api/observability`, `/api/vitals`, `/api/workflows`, `/api/drives`,
`/api/capabilities`, `/api/notifications`, `/api/tokens`, `/api/webhooks`,
`/api/protection` and `/api/events` report "nothing here" for an account with
no records. They are 404s by design, not failures.

## 4. What this does and does not say

- These are **local** numbers on a development machine. They are a baseline
  for regressions, not a capacity measurement.
- The engine's `/healthz` was **not running** during this run, so that row
  records a connection failure rather than a latency.
- The operator instance could only be measured unauthenticated: its account
  uses the operator's own password, not the demo credential, so the
  authenticated sweep ran against the demo, production and tunnel instances.
- The p95 on the tunnel is dominated by the public path, not by the console.

## 5. Running it

```bash
# from the repository root
node scripts/latency.mjs
```

The script signs in with the demo account, walks every API route and every
console page against each instance and the tunnel, and prints the status, the
latency and the response size for each one, followed by the p50/p95/max
summary per target.

## 6. Chain probe round trips (mainnet)

The overview and the **Chains** page also measure two public mainnet RPC
endpoints. These are **not** console endpoints: they are outbound request round
trips from this host to Stellar Soroban RPC and the XRP Ledger Clio cluster,
recorded here only so a regression is visible. See [CHAINS.md](CHAINS.md) for
the full description.

| Target | Method | Observed round trip |
|:--|:--|--:|
| `mainnet.sorobanrpc.com` | `getLatestLedger` | 492 ms |
| `xrplcluster.com` | `server_info` | 402 ms |

These are **single observations** from the development host on 2026-11-29, not a
p50/p95 baseline. The probe returns the ledger height and server state it read
and marks a reading older than 60 seconds *stale* rather than healthy.
