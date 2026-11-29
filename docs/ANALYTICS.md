# MobileCloud Analytics — measurement contract

The Analytics dashboard displays only what this process actually observed and
persisted. Two dimensions are reported and they are never conflated:

| Dimension | Source table | Meaning |
| :--- | :--- | :--- |
| **Control-plane requests** | `requests` | Authenticated API calls this process served (path, status, duration, method, user agent). This is this server's own API surface — **not** internet traffic and **not** traffic "protected by the firewall". |
| **Firewall decisions** | `firewall_events` | Actual rule matches recorded by `inspectRequest`: allow, deny, log, rate-limit, challenge, each with an `enforced` flag telling whether the response was actually altered. A stored HTTP 200 is never counted as an allow. |

## What each number means

* **Control-plane requests** — count of stored `requests` rows in the window.
* **Allowed** — matches of `allow` rules (the request continued because a rule
  allowed it). Not "responses with status 2xx".
* **Denied** — `deny` rules enforced (the request received 403).
* **Challenged** — `challenge` rules enforced (the request received 401 with a
  proof-of-work nonce: sha256(nonce‖solution) must have `N` leading zero
  bits; a solved challenge passes and produces no event).
* **Logged** — `log` rule matches (always non-blocking).
* **Rate limited** — `rate_limit` matches that **actually returned 429**
  (`enforced = 1`). A match that stayed under the limit is recorded with
  `enforced = 0` and is never counted as rate limited.
* **P50 / P95 / P99** — nearest-rank percentiles of the stored `duration_ms`
  of real requests (observability view, 24h).
* **Top IPs** — only client addresses attributed through trusted-proxy mode.
* **Top JA4** — only digests observed from the trusted ingress header.
* **Top AS names** — only networks the local `geoip.csv` enriches (columns:
  CIDR, country, lat, lon, optional ASN number and name).

## Attribution rules

* Forwarded headers are never trusted. Client IP and JA4 are accepted only
  when `MOBILECLOUD_TRUST_PROXY=1` and the private ingress sets
  `x-mobilecloud-client-ip` / `x-ja4-fingerprint` itself.
* Each `requests` row stores `ip_source` (`trusted-proxy` or NULL), so
  analytics can tell a trusted observation from an unattributed one.
* Requests that failed authentication are not recorded: no account exists to
  store them under, and storing them would leak account existence.
* Exempt paths (`overview`, `metrics`, `analytics`, `events`, `vitals`,
  `host`, `search`, plus everything under `auth/` and `firewall/`) are never
  firewall-evaluated, so they cannot produce firewall decisions.

## Sensitive data

Stored request rows contain: event id, UTC timestamp, method, normalized
path, status, duration, user agent, host, optional JA4 digest, optional
attributed client IP with its source, request correlation id. They never
contain authorization headers, cookies, tokens, request bodies, or query
strings with credentials.

## Known limitations

* **No edge telemetry**: there is no upstream proxy or edge deployment, so
  "protected application traffic" does not exist yet. When it does, it gets
  its own scope — control-plane analytics will never be relabelled as edge
  protection.
* **JA4 coverage is zero without a trusted ingress**; this process does not
  parse TLS ClientHellos.
* **ASN enrichment is offline** from the local geoip table; networks absent
  from the table are reported as not enriched, never guessed.
* **Rate-limit enforcement before migration v18** could not be reconstructed;
  those rows keep `enforced = 1` and pre-date the honest metric.
* **No retention job yet**: `requests` and `firewall_events` grow until an
  operator prunes them. Deletion is safe (rows are self-contained); a
  scheduled retention pass is the planned follow-up.

## Tests

`lib/server/analytics.test.ts` drives the real route table against an
isolated database: request recording, attribution (trusted and untrusted,
IPv4), firewall allow/deny decisions with enforcement flags, rate-limit
under/over-limit behavior, the challenge round trip (issue → solve → pass
without an event), account isolation, time-window filtering, percentile
ordering, restart persistence, and honest zeros for an empty account.
`lib/server/firewall.test.ts` asserts the separation contract directly.
