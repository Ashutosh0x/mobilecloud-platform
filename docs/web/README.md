# Web console

Path: `apps/web-dashboard`.

```bash
cd apps/web-dashboard
npm ci
npm run dev
```

| Script | Command |
| :--- | :--- |
| `dev` | `node server/run.mjs dev` — console and realtime gateway |
| `dev:web` | `next dev --port 3210` |
| `dev:realtime` | `node server/realtime.mjs` |
| `build` | `node server/build.mjs` — writes `.next-production` |
| `start` | `node server/run.mjs start` |
| `test` | `node --experimental-strip-types --test lib/server/*.test.ts` |

Authentication: session cookie `mc_session`, CSRF header on writes, roles `owner`, `member`, and `viewer`. A viewer cannot call the Network writes.

The HTTP API is one handler, `lib/server/api.ts`. Routes include auth, projects, deployments, domains, functions, workflows, webhooks, and the ecosystem routes `dns/zones`, `dns/records`, `health`, `pops`, `cache`, `fleet`, `ledger`, `compliance`, and `blockchain/latency`. A route that is not in that file does not exist. Read the handler before adding a client call.

Longer notes: [../AUTH.md](../AUTH.md), [../ORIGINS.md](../ORIGINS.md), [../REALTIME-SYNC.md](../REALTIME-SYNC.md), [../DOMAINS.md](../DOMAINS.md), [../CHAINS.md](../CHAINS.md).
