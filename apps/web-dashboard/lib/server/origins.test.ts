import assert from "node:assert/strict";
import test from "node:test";
import {
  approvedRequestOrigin,
  effectiveOrigin,
  isTrustedOrigin,
  parseOrigin,
  parseOriginList,
  relyingPartyId,
  resolveOriginPolicy,
} from "./origins.ts";

type Env = Record<string, string | undefined>;

function env(overrides: Env = {}): Env {
  const result: Env = { ...overrides };
  if (result.NODE_ENV === undefined) result.NODE_ENV = "production";
  return result;
}

function request(headers: Record<string, string>): Request {
  return new Request("http://internal:3210/api/auth/login", { method: "POST", headers });
}

/* ----------------------------------------------------------- parsing ---- */

test("an origin is parsed strictly: no path, query, fragment or credentials", () => {
  assert.equal(parseOrigin("https://auth.furlpay.com"), "https://auth.furlpay.com");
  assert.equal(parseOrigin("https://auth.furlpay.com/"), "https://auth.furlpay.com");
  assert.equal(parseOrigin("http://127.0.0.1:3220"), "http://127.0.0.1:3220");
  assert.equal(parseOrigin("https://auth.furlpay.com/path"), null);
  assert.equal(parseOrigin("https://auth.furlpay.com?a=1"), null);
  assert.equal(parseOrigin("https://auth.furlpay.com#x"), null);
  assert.equal(parseOrigin("https://user:pass@auth.furlpay.com"), null);
  assert.equal(parseOrigin("not a url"), null);
  assert.equal(parseOrigin(""), null);
  assert.equal(parseOrigin(null), null);
});

test("a wildcard entry is refused instead of being expanded", () => {
  const { origins, invalid } = parseOriginList("https://*.example.com, https://auth.furlpay.com");
  assert.deepEqual(origins, ["https://auth.furlpay.com"]);
  assert.deepEqual(invalid, ["https://*.example.com"]);
});

/* ------------------------------------------------------------ policy ---- */

test("the canonical origin is the only trusted origin by default", () => {
  const policy = resolveOriginPolicy(env({ MOBILECLOUD_PUBLIC_ORIGIN: "https://auth.furlpay.com" }));
  assert.equal(policy.canonical, "https://auth.furlpay.com");
  assert.equal(isTrustedOrigin("https://auth.furlpay.com", policy), true);
  assert.equal(isTrustedOrigin("https://evil.example", policy), false);
  assert.equal(isTrustedOrigin("http://auth.furlpay.com", policy), false);
});

test("an explicitly approved tunnel origin is trusted, an arbitrary one is not", () => {
  const policy = resolveOriginPolicy(env({
    MOBILECLOUD_PUBLIC_ORIGIN: "https://auth.furlpay.com",
    MOBILECLOUD_TRUSTED_ORIGINS: "https://sandy-suggest-marsh-tribes.trycloudflare.com",
  }));
  assert.equal(isTrustedOrigin("https://sandy-suggest-marsh-tribes.trycloudflare.com", policy), true);
  // Any other trycloudflare host stays untrusted.
  assert.equal(isTrustedOrigin("https://some-other-host.trycloudflare.com", policy), false);
});

test("an http trusted origin is dropped in production and kept in development", () => {
  const production = resolveOriginPolicy(env({
    MOBILECLOUD_PUBLIC_ORIGIN: "https://auth.furlpay.com",
    MOBILECLOUD_TRUSTED_ORIGINS: "http://insecure.example",
  }));
  assert.equal(isTrustedOrigin("http://insecure.example", production), false);

  const development = resolveOriginPolicy({
    NODE_ENV: "development",
    MOBILECLOUD_PUBLIC_ORIGIN: "https://auth.furlpay.com",
    MOBILECLOUD_TRUSTED_ORIGINS: "http://insecure.example",
  });
  assert.equal(isTrustedOrigin("http://insecure.example", development), true);
});

test("loopback is trusted in development on the console's own port only", () => {
  const policy = resolveOriginPolicy({ NODE_ENV: "development", PORT: "3220" });
  assert.equal(isTrustedOrigin("http://localhost:3220", policy), true);
  assert.equal(isTrustedOrigin("http://127.0.0.1:3220", policy), true);
  assert.equal(isTrustedOrigin("http://[::1]:3220", policy), true);
  // A different port is a different origin.
  assert.equal(isTrustedOrigin("http://localhost:3210", policy), false);
  // Loopback is never trusted in production.
  const production = resolveOriginPolicy(env({ PORT: "3210" }));
  assert.equal(isTrustedOrigin("http://localhost:3210", production), false);
});

test("a request header cannot create trust", () => {
  const policy = resolveOriginPolicy(env({ MOBILECLOUD_PUBLIC_ORIGIN: "https://auth.furlpay.com" }));

  // A forged Host header on a request whose Origin is unapproved.
  const forged = request({ origin: "https://evil.example", host: "auth.furlpay.com" });
  assert.equal(approvedRequestOrigin(forged, policy), null);
  assert.equal(isTrustedOrigin("https://evil.example", policy), false);

  // Spoofed forwarding headers do not help either.
  const spoofed = request({
    origin: "https://evil.example",
    "x-forwarded-host": "auth.furlpay.com",
    "x-forwarded-proto": "https",
    forwarded: "host=auth.furlpay.com;proto=https",
  });
  assert.equal(approvedRequestOrigin(spoofed, policy), null);
});

test("an approved origin is recognised from the request", () => {
  const policy = resolveOriginPolicy(env({
    MOBILECLOUD_PUBLIC_ORIGIN: "https://auth.furlpay.com",
    MOBILECLOUD_TRUSTED_ORIGINS: "https://sandy-suggest-marsh-tribes.trycloudflare.com",
  }));
  const tunnel = request({ origin: "https://sandy-suggest-marsh-tribes.trycloudflare.com" });
  assert.equal(approvedRequestOrigin(tunnel, policy), "https://sandy-suggest-marsh-tribes.trycloudflare.com");
  assert.equal(effectiveOrigin(tunnel, policy), "https://sandy-suggest-marsh-tribes.trycloudflare.com");
});

test("a request without an origin header falls back to the canonical origin", () => {
  const policy = resolveOriginPolicy(env({ MOBILECLOUD_PUBLIC_ORIGIN: "https://auth.furlpay.com" }));
  const native = request({ "user-agent": "mobilecloud-cli" });
  assert.equal(approvedRequestOrigin(native, policy), null);
  assert.equal(effectiveOrigin(native, policy), "https://auth.furlpay.com");
});

test("a deployment with no canonical origin has no effective origin", () => {
  const policy = resolveOriginPolicy({ NODE_ENV: "production" });
  assert.equal(policy.canonical, null);
  assert.equal(effectiveOrigin(request({}), policy), null);
});

/* ----------------------------------------------------------- rp id ----- */

test("the relying party id is the hostname of the origin", () => {
  assert.equal(relyingPartyId("https://auth.furlpay.com", null), "auth.furlpay.com");
  assert.equal(relyingPartyId("https://sandy.trycloudflare.com", null), "sandy.trycloudflare.com");
});

test("a configured relying party id must be a bare hostname of the origin or a parent domain", () => {
  assert.equal(relyingPartyId("https://auth.furlpay.com", "furlpay.com"), "furlpay.com");
  assert.equal(relyingPartyId("https://auth.furlpay.com", "auth.furlpay.com"), "auth.furlpay.com");
  // Not a parent domain of the origin.
  assert.equal(relyingPartyId("https://auth.furlpay.com", "example.com"), null);
  // A URL is not a relying party id.
  assert.equal(relyingPartyId("https://auth.furlpay.com", "https://furlpay.com"), null);
  assert.equal(relyingPartyId("https://auth.furlpay.com", "furlpay.com:443"), null);
});
