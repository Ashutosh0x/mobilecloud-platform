# MobileCloud DNS Control Plane

The DNS module is a provider-neutral control plane: it connects registrars and
DNS hosts through capability-declared adapters, discovers domains, imports and
synchronizes zones, publishes approved changes to the real provider, and
verifies the result through independent public DNS. It is not an authoritative
nameserver — published zones are served by the connected provider's own DNS.

## Architecture: three planes, one engine

| Plane | Responsibility | Where it lives |
| :--- | :--- | :--- |
| Control plane | Providers, discovery, zones, records, publishing, verification | `lib/server/dnshub.ts` |
| Data plane | Answering DNS queries for published zones | The connected provider's nameservers — **not** this process |
| Application network | Reverse proxy, TLS termination, load balancing | Separate infrastructure (the `dns-authority` crate is a standalone server) |

The engine is vendor-blind. `lib/server/dns-providers.ts` defines the
contract: capability declarations, a normalized record model, validation, and
the registry. A provider integrates by adding one adapter that implements
`RegistrarAdapter` / `DnsZoneAdapter` and a descriptor with its capabilities —
never by teaching the engine about itself.

## Provider contract

`ProviderDescriptor` declares: identity, category, credential fields (with
secrets marked), sandbox availability, a static `ProviderCapabilities` object,
and two functions — `connect(credentials)` builds live adapters,
`validate(credentials)` performs one cheap authenticated read.

`ProviderCapabilities` declares what the provider can actually do:
`writableRecordTypes`, whether writes are whole-zone or granular,
nameserver management, domain discovery, routing features, DNSSEC, TTL
bounds. Unsupported operations are refused with the capability reason, never
approximated.

## What works end to end

1. **Connect a provider** — `POST /api/dns/providers/connect` with the
   descriptor's declared credential fields. Credentials are sealed with
   AES-256-GCM (the same master-key scheme as GitHub tokens) and never leave
   the server, never appear in responses, logs, or the change history.
2. **Discover a domain** — `POST /api/dns/domains/discover` queries public NS
   records and the registrar's delegation answer, then classifies the zone
   (`provider-dns | thirdparty | custom | unknown`) with a confidence level
   (`confirmed | highly-likely | inferred | unknown`) and the evidence behind
   it. Registrar identity is never treated as authoritative-DNS control.
3. **Import a zone** — `POST /api/dns/domains/import` creates the zone row and
   imports the provider's current records as `published` (provider-confirmed).
   Provider-specific types the engine cannot represent (e.g. URL redirects)
   are reported as skipped and left at the provider untouched.
4. **Synchronize** — `POST /api/dns/zones/:id/sync` compares local records
   with the provider's set and reports: confirmed, drifted
   (`provider-differs` / `removed-at-provider`), local-only (pending), and
   unmanaged (present at the provider, not created here).
5. **Publish** — `POST /api/dns/zones/:id/publish-preview` computes the exact
   change set; `POST /api/dns/zones/:id/publish` executes it. Whole-zone
   providers receive the complete desired set: every record this console did
   not create is preserved verbatim, and any unsupported or conflicting local
   record refuses the entire write. The zone is read back after the write and
   only verified records are marked `published`.
6. **Verify propagation** — `POST /api/dns/zones/:id/propagation` queries the
   zone's authoritative nameservers directly (via resolved NS IPs) and three
   independent public resolvers (8.8.8.8, 1.1.1.1, 9.9.9.9) per record. A
   provider write is never equated with public visibility; a small resolver
   sample shows visibility, not universal propagation.
7. **Expose an application** — `POST /api/dns/deploy-preview` generates
   recommended records (A for address endpoints, CNAME/ALIAS for hostnames,
   a www companion) from an endpoint the user supplies or the server detects
   (`GET /api/dns/detect-endpoints` — the outbound view, explicitly labeled as
   needing confirmation behind NAT). `POST /api/dns/deploy-apply` stores the
   approved records as pending; publishing remains a separate explicit act.
8. **Record management** — `POST/PATCH/DELETE /api/dns/records` with
   engine-side validation (A/AAAA/MX/SRV/CAA shapes, TTL bounds, CNAME
   coexistence, duplicate and conflict detection) on nine record types.

## Record types

The engine stores and validates: **A, AAAA, CNAME, MX, TXT, NS, CAA, SRV,
ALIAS**. A provider's writable set comes from its capabilities: an adapter
refuses what it cannot write and the engine refuses the whole publish while a
refused record remains. Provider-specific types seen during import (URL,
URL301, FRAME, MXE on whole-zone providers) are kept at the provider and
listed as skipped.

## Honest limits

These are **not** implemented and must not be described as such:

* **Authoritative DNS on MobileCloud** — this process never serves port 53.
  The separate `dns-authority` crate is a standalone server and is not wired
  into this control plane.
* **TLS/ACME** — no certificate issuance. The domain lifecycle's `ssl_status`
  stays recorded-only. Certificate automation is a future provider category
  (`CertificateProvider` is declared but unimplemented).
* **DNSSEC** — no DS/DNSKEY inspection or signing yet; capabilities report
  `dnssec: false` for current providers.
* **Provider-side deletions** — publishing adds and updates; it never deletes
  at the provider. A record removed locally stops being managed, and its
  provider copy shows up in sync reports as unmanaged. Deleting at the
  provider is always a separate, explicit future operation.
* **Failover/geo routing at the provider** — internal routing decisions
  (`dns/resolve`) are local simulations; providers whose capabilities lack
  routing features never receive routing writes.
* **Propagation sample** — three public resolvers plus authoritative checks
  show visibility, not global propagation.

## Tests

`lib/server/dnshub.test.ts` runs the whole surface against an in-memory XML
provider that keeps state: connect/seal/redaction, catalog capabilities,
discovery classification, import idempotence, publish preservation and
verification, refusal before submission, CNAME coexistence, drift detection,
and authenticated-route boundaries. Run with `npm test`.
