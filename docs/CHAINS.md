# Chain Health

The **Chains** page (`/chains`, in the **Network** group of the console) and the
compact **Chain health** panel on the overview show a live, read-only read of the
two mainnet networks this platform settles on. Each card runs one health method
against a public endpoint and reports the on-chain values that method returned
next to the network round-trip latency.

> These are outbound request round trips from **this control-plane host**. They
> are not regional PoP measurements, and they are not transaction inclusion,
> consensus, or settlement times. No transaction is ever submitted.

## What is probed

| Chain | Asset | Network | Endpoint | Method | Reported readings |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Stellar (Soroban) | XLM | Mainnet | `mainnet.sorobanrpc.com` | `getLatestLedger` | Ledger height, protocol version, ledger hash |
| XRP Ledger (Clio) | XRP | Mainnet | `xrplcluster.com` | `server_info` | Validated ledger index, server state, build version |

Both are read-only JSON-RPC methods. `getLatestLedger` returns the most recent
closed Soroban ledger; `server_info` returns the serving Clio node's state and
its last validated ledger. `xrplcluster.com` is the Cloudflare-fronted Clio
cluster the GeoDNS benchmark selected; `mainnet.sorobanrpc.com` is the public
Soroban RPC.

## Cadence and status

| Where | Refreshes |
| :--- | :--- |
| Overview **Chain health** panel | every 20 seconds |
| **Chains** page | every 15 seconds |

Either view has a **Probe now** button. A probe is marked **Stale** when its last
observation is more than 60 seconds old, so a hung tab can never keep showing a
fresh green.

Overlapping callers never stack requests on an endpoint: concurrent requests
share a single probe run, and a fresh result is reused for
`MOBILECLOUD_CHAIN_MIN_INTERVAL_MS` (default 8 s). The overview timer, the page
timer and **Probe now** therefore cannot multiply the load. **Probe now** sends
`?force=1`, which bypasses the short-lived cache but still joins an in-flight
run.

| Status | Meaning |
| :--- | :--- |
| **Healthy** | the method returned a valid response and the readings parsed |
| **Degraded** | HTTP answered, but the body failed validation |
| **Down** | the endpoint is unreachable or exceeded the 5 s timeout |
| **Stale** | the last observation is older than 60 seconds |

A latency is shown only when there was a measured round trip. When a probe
failed, the card shows "—" and "no latency measured" rather than a zero, and the
readings table is empty — the console never invents a figure it did not measure.

## Recorded history and availability

Every probe run writes one row per chain to the `chain_probe_observations` table
(status, round-trip latency — `NULL` when nothing answered — and the moment).
The **Chains** page derives its availability figures from those rows, never from
an assumption:

- **Availability** — healthy samples ÷ recorded samples over the window (default
  60 minutes), to one decimal.
- **Transitions** — the number of status changes seen in the window, with the
  most recent `from → to` shown.
- **Consecutive failures** — non-healthy observations counting back from the
  newest, surfaced as an amber line on the card.
- A compact **history strip** renders the most recent observations, oldest first,
  with bar height tracking the recorded round trip and colour tracking status.

Rows older than `MOBILECLOUD_CHAIN_RETENTION_HOURS` (default 24 h) are pruned
after each probe. A failed history write never fails the probe response.

## Alerting

A chain raises an alert once its consecutive non-healthy streak reaches
`MOBILECLOUD_CHAIN_ALERT_FAILURES` (default 3). The alert is **critical** when
the streak includes an endpoint that is not answering, and **warning** when the
endpoint is answering but failing validation. Alerts appear as a banner on the
**Chains** page and as a line in the overview **Chain health** panel.

## Configuration

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `MOBILECLOUD_CHAIN_MIN_INTERVAL_MS` | `8000` | Minimum spacing between fresh probes |
| `MOBILECLOUD_CHAIN_HISTORY_MINUTES` | `60` | Window for availability and transitions |
| `MOBILECLOUD_CHAIN_RETENTION_HOURS` | `24` | How long observations are kept |
| `MOBILECLOUD_CHAIN_RECENT_POINTS` | `40` | Points in the history strip |
| `MOBILECLOUD_CHAIN_ALERT_FAILURES` | `3` | Consecutive failures before an alert |

## Trading readiness

The page carries an explicit **Trading readiness** panel. **Live execution** is
marked *Not deployed*: no trading service is connected to these endpoints. The
reads above are exactly the health signals a live path would depend on, and
orders are not sent from this console. **Proof of reserve** points at the
`/reserve` view, where Soroban attestations are verified on Stellar and where
custody and on-chain state remain separate checks.

## How to verify

Sign in and open **Network → Chains**, or call the API directly:

```bash
curl -s -b cookies.txt https://<host>/api/blockchain/latency
```

```json
{
  "checkedAt": 1795930316935,
  "origin": "control_plane",
  "source": "probe",
  "measuredFrom": "control-plane-01",
  "windowMinutes": 60,
  "minIntervalMs": 8000,
  "probes": [
    {
      "id": "stellar", "name": "Stellar", "asset": "XLM", "network": "mainnet",
      "method": "getLatestLedger", "endpoint": "mainnet.sorobanrpc.com",
      "url": "https://mainnet.sorobanrpc.com", "status": "healthy",
      "latencyMs": 492, "checkedAt": 1795930316935,
      "detail": "getLatestLedger returned a live Soroban mainnet ledger.",
      "readings": [
        { "label": "Ledger", "value": "#65,728,846" },
        { "label": "Protocol", "value": "v30" },
        { "label": "Ledger hash", "value": "7ad130a479c5…" }
      ],
      "history": {
        "windowMinutes": 60, "samples": 240, "healthy": 240, "degraded": 0, "down": 0,
        "availabilityPct": 100, "transitions": 0, "lastTransition": null,
        "consecutiveFailures": 0, "lastLatencyMs": 492, "recent": [ "…" ]
      }
    },
    {
      "id": "xrpl", "name": "XRP Ledger", "asset": "XRP", "network": "mainnet",
      "method": "server_info", "endpoint": "xrplcluster.com",
      "url": "https://xrplcluster.com/", "status": "healthy",
      "latencyMs": 402, "checkedAt": 1795930316935,
      "detail": "server_info returned a live Clio mainnet node.",
      "readings": [
        { "label": "Validated ledger", "value": "#108,643,410" },
        { "label": "Server state", "value": "full" },
        { "label": "Build", "value": "3.4.1" }
      ],
      "history": {
        "windowMinutes": 60, "samples": 240, "healthy": 240, "degraded": 0, "down": 0,
        "availabilityPct": 100, "transitions": 0, "lastTransition": null,
        "consecutiveFailures": 0, "lastLatencyMs": 402, "recent": [ "…" ]
      }
    }
  ],
  "alerts": []
}
```

The `latencyMs` values above are a single observation from the development host
on 2026-11-29; they are not a baseline and not a capacity figure.

## Source of truth

- `apps/web-dashboard/lib/server/blockchain-health.ts` — the probe definitions, the read-only methods and the response parsing.
- `apps/web-dashboard/components/ChainsView.tsx` — the `/chains` page.
- `apps/web-dashboard/components/HomeDashboard.tsx` — the overview **Chain health** panel.
- `apps/web-dashboard/app/(console)/chains/page.tsx` — the route.

The older overview probed four chains (Stellar `getHealth`, XRPL `server_info`,
Solana `getHealth`, TRON `getnowblock`) every 20 seconds. It now probes the two
networks the platform settles on and reads real on-chain state for each.

## Limitations

- The measurement origin is this control-plane host, not a distributed regional
  probe fleet, so the latency is not a figure for India, Singapore, Europe or the
  US.
- The probe does not submit a transaction, sign anything, or hold a key.
- It does not measure transaction inclusion, ledger close time, consensus, or
  settlement.
- A healthy probe is not a custody attestation; on-chain reserve state is a
  separate check (see [Proof of reserve](INTEGRATION-GUIDE.md)).
