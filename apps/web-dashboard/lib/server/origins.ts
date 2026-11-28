/**
 * Trusted origins for the identity plane.
 *
 * The browser tells the server which origin a request came from. That header
 * is attacker-controlled, so it may never *create* trust — it may only select
 * among origins the operator approved in the configuration. This module is
 * the single place where that decision is made.
 *
 * Three sources of trust, in order:
 *
 *   1. `MOBILECLOUD_PUBLIC_ORIGIN` — the canonical origin. In production it
 *      must be HTTPS. It is also the origin the server uses when it builds a
 *      redirect, and the default expected WebAuthn origin.
 *   2. `MOBILECLOUD_TRUSTED_ORIGINS` — additional approved origins, exact
 *      matches only, comma or whitespace separated. A Cloudflare Tunnel
 *      hostname for a development deployment goes here, and nowhere else: an
 *      arbitrary `trycloudflare.com` host is still rejected.
 *   3. Loopback origins (`http://localhost:<port>`, `127.0.0.1`, `[::1]`) —
 *      development only, and only on the port this console actually listens
 *      on.
 *
 * What this module never does:
 *
 *   - It never derives trust from `Host`, `X-Forwarded-Host`, `Forwarded` or
 *     `X-Forwarded-Proto`. A request that arrives through a proxy can only
 *     present one of the approved origins.
 *   - It never matches a wildcard. `https://*.example.com` is not a valid
 *     entry; each hostname has to be approved on its own.
 *   - It never trusts a hostname just because it looks like a tunnel.
 */

export type OriginPolicy = {
  /** The canonical origin, or null when the deployment has not configured one. */
  canonical: string | null;
  /** Every origin a browser may present, canonical and trusted alike. */
  trusted: string[];
  /** The loopback origins allowed in development, on this console's own port. */
  loopback: string[];
  /** True when the deployment is in production mode. */
  production: boolean;
  /** A safe identifier for the configuration, used in diagnostics. */
  id: string;
};

/**
 * Parses a bare origin: scheme, host and optional port, with no path, query,
 * fragment or credentials. Returns the normalised origin, or null.
 */
export function parseOrigin(value: string | null | undefined): string | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.origin;
}

/**
 * Splits a configured list of origins. A wildcard entry is rejected outright:
 * an approval has to name exactly one origin.
 */
export function parseOriginList(raw: string | null | undefined): { origins: string[]; invalid: string[] } {
  const origins: string[] = [];
  const invalid: string[] = [];
  for (const part of (raw ?? "").split(/[\s,]+/)) {
    const entry = part.trim();
    if (!entry) continue;
    if (entry.includes("*")) {
      invalid.push(entry);
      continue;
    }
    const parsed = parseOrigin(entry);
    if (!parsed) {
      invalid.push(entry);
      continue;
    }
    if (!origins.includes(parsed)) origins.push(parsed);
  }
  return { origins, invalid };
}

function loopbackOrigins(port: number): string[] {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return [];
  return ["localhost", "127.0.0.1", "[::1]"].map((host) => `http://${host}:${port}`);
}

/**
 * Builds the trust policy for a deployment.
 *
 * The policy is derived from the environment only. It never looks at a
 * request, which is what makes it safe to compare a request's origin with.
 */
export function resolveOriginPolicy(env: Record<string, string | undefined> = process.env): OriginPolicy {
  const production = env.NODE_ENV === "production";
  const configuredRaw = (env.MOBILECLOUD_PUBLIC_ORIGIN ?? "").trim();
  const canonical = parseOrigin(configuredRaw);
  const extra = parseOriginList(env.MOBILECLOUD_TRUSTED_ORIGINS);

  const trusted: string[] = [];
  if (canonical) trusted.push(canonical);
  for (const origin of extra.origins) {
    // In production an extra origin must be HTTPS; an http entry would let a
    // network attacker rewrite a request in transit.
    if (production && !origin.startsWith("https://")) continue;
    if (!trusted.includes(origin)) trusted.push(origin);
  }

  const port = Number(env.PORT ?? 3210);
  // Loopback is a development affordance. It is refused in production, and it
  // is refused when the deployment *tried* to configure a canonical origin and
  // got it wrong: a broken configuration must fail closed rather than fall
  // back to a weaker rule.
  const misconfigured = configuredRaw.length > 0 && canonical === null;
  const loopback = production || misconfigured ? [] : loopbackOrigins(port);

  const id = canonical ?? (extra.origins[0] ?? "unconfigured");
  return { canonical, trusted, loopback, production, id };
}

/** True when the origin is one the operator approved. */
export function isTrustedOrigin(origin: string | null | undefined, policy: OriginPolicy): boolean {
  if (!origin) return false;
  const parsed = parseOrigin(origin);
  if (!parsed) return false;
  return policy.trusted.includes(parsed) || policy.loopback.includes(parsed);
}

/**
 * The origin the request claims to come from, but only when that origin is
 * approved. An unapproved origin never becomes an expected origin — the
 * ceremony fails, which is the correct outcome.
 */
export function approvedRequestOrigin(req: Request, policy: OriginPolicy): string | null {
  const header = req.headers.get("origin");
  if (header) {
    const parsed = parseOrigin(header);
    return parsed && isTrustedOrigin(parsed, policy) ? parsed : null;
  }
  // No Origin header: a native client, a same-origin form post or a GET.
  // Nothing to trust here — the caller falls back to the canonical origin.
  return null;
}

/**
 * The origin the server should use when it builds an absolute URL for this
 * request: the approved request origin when there is one, otherwise the
 * canonical origin. It never returns an unapproved origin.
 */
export function effectiveOrigin(req: Request, policy: OriginPolicy): string | null {
  return approvedRequestOrigin(req, policy) ?? policy.canonical;
}

/**
 * The relying party id for a WebAuthn ceremony.
 *
 * The RP id is a *hostname*, never a URL, and it must be the hostname of the
 * origin the browser is on (or a parent domain of it). It is never taken from
 * a request header: it comes from the approved origin or from an explicit
 * `MOBILECLOUD_WEBAUTHN_RP_ID` that is compatible with it.
 */
export function relyingPartyId(origin: string, configured: string | null | undefined): string | null {
  const hostname = new URL(origin).hostname;
  const explicit = (configured ?? "").trim();
  if (!explicit) return hostname;
  if (explicit.includes("://") || explicit.includes("/") || explicit.includes(":")) return null;
  if (hostname !== explicit && !hostname.endsWith(`.${explicit}`)) return null;
  return explicit;
}
