import assert from "node:assert/strict";
import test from "node:test";
import { chooseEndpoint, freshLatency, PROBE_FRESH_MS } from "./ecosystem.ts";
import { viewerMayMutate } from "./rbac.ts";

const mumbai = { id: "a", country: "IN", value: "192.0.2.10", weight: 10, priority: 1, latencyMs: 20, healthy: true };
const frankfurt = { id: "b", country: "DE", value: "192.0.2.20", weight: 5, priority: 2, latencyMs: 80, healthy: true };
const fallback = { id: "c", country: null, value: "192.0.2.30", weight: 1, priority: 9, latencyMs: null, healthy: null };

test("geolocation uses the country record and otherwise the default", () => {
  assert.equal(chooseEndpoint("geolocation", "IN", [mumbai, frankfurt, fallback]).value, "192.0.2.10");
  const other = chooseEndpoint("geolocation", "BR", [mumbai, frankfurt, fallback]);
  assert.equal(other.value, "192.0.2.30");
  assert.match(other.reason, /default/);
});

test("an unhealthy country match falls through to the default", () => {
  const decision = chooseEndpoint("geolocation", "IN", [{ ...mumbai, healthy: false }, fallback]);
  assert.equal(decision.value, "192.0.2.30");
});

test("latency routing refuses to guess when nothing has been probed", () => {
  const decision = chooseEndpoint("latency", "IN", [{ ...mumbai, latencyMs: null }, fallback]);
  assert.equal(decision.value, null);
  assert.match(decision.reason, /probe/);
});

test("a probe older than five minutes is not a latency sample", () => {
  const now = 1_000_000;
  assert.equal(freshLatency(now - PROBE_FRESH_MS - 1, 12, now), null);
  assert.equal(freshLatency(now - 1000, 12, now), 12);
});

test("a viewer cannot mutate network records", () => {
  for (const head of ["dns", "pops", "cache", "fleet", "ledger", "compliance", "health"]) {
    assert.equal(viewerMayMutate([head]), false);
  }
});

test("cost routing is refused because no bill is measured", () => {
  const decision = chooseEndpoint("cost", "IN", [mumbai, frankfurt]);
  assert.equal(decision.value, null);
});
