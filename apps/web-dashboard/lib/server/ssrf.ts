import { promises as dns } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

/**
 * The one HTTP client for every request the platform makes to a
 * user-supplied URL.
 *
 * A hostname check is not enough. Two attacks defeat it:
 *
 *   * **DNS rebinding** - the name resolves to a public address when the
 *     operator looks at it and to `127.0.0.1` when the platform connects.
 *   * **Redirects** - the name passes the check and answers `302
 *     Location: http://169.254.169.254/`, and the default `fetch` follows
 *     it into the cloud metadata service.
 *
 * So the client resolves the name itself, validates *every* address it
 * resolved, and then connects to the address it validated - the connection
 * can never land somewhere the check did not look at. Redirects are followed
 * by hand, and each hop is resolved and validated again.
 *
 * The transport is Node's own HTTP client with a pinned `lookup`, so no
 * dependency is added and the TLS handshake still uses the real hostname.
 */

export class SsrfError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type AddressFamily = "ipv4" | "ipv6";

export type ResolvedAddress = { address: string; family: AddressFamily };

export type SafeResponse = {
  status: number;
  headers: Headers;
  body: string;
};

/** The part of the request that actually goes out on the wire. */
export type Transport = (
  url: URL,
  addresses: ResolvedAddress[],
  init: RequestInit,
  timeoutMs: number,
) => Promise<SafeResponse>;

export type SafeRequestOptions = {
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /** Maximum number of response bytes kept. */
  maxBytes?: number;
  /** Maximum number of redirects followed. */
  maxRedirects?: number;
  /** Resolver used for the tests and for a pinned deployment. */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** The transport used for the request. The real one is used when absent. */
  transport?: Transport;
  /** Allows a private target. Development and local testing only. */
  allowPrivate?: boolean;
};

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

function toBytes(address: string): number[] | null {
  const bare = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  if (isIP(bare) === 4) return bare.split(".").map((part) => Number(part));
  if (isIP(bare) !== 6) return null;
  const [head, tail] = bare.split("::");
  // An IPv6 address may end with an embedded IPv4 address: `::ffff:127.0.0.1`.
  const expand = (part: string): string[] => {
    if (!part) return [];
    const pieces = part.split(":").filter(Boolean);
    const last = pieces[pieces.length - 1];
    if (last && last.includes(".")) {
      const octets = last.split(".").map((value) => Number(value));
      if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return [];
      const high = ((octets[0] << 8) | octets[1]).toString(16);
      const low = ((octets[2] << 8) | octets[3]).toString(16);
      pieces.splice(pieces.length - 1, 1, high, low);
    }
    return pieces;
  };
  const headBytes = expand(head);
  const tailBytes = expand(tail);
  const words = [...headBytes, ...Array(8 - headBytes.length - tailBytes.length).fill("0"), ...tailBytes];
  if (words.length !== 8) return null;
  const bytes: number[] = [];
  for (const word of words) {
    const value = Number.parseInt(word, 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

/**
 * True when the address belongs to a network the platform must never reach
 * on behalf of a user: loopback, private, link-local (including the cloud
 * metadata address), carrier-grade NAT, unique-local, multicast and the
 * documentation ranges that resolve nowhere.
 */
export function isPrivateAddress(address: string): boolean {
  const bytes = toBytes(address);
  if (!bytes) return true;
  if (bytes.length === 4) {
    const [a, b, c] = bytes;
    if (a === 0) return true;                                  // 0.0.0.0/8 "this network"
    if (a === 10) return true;                                 // 10.0.0.0/8 private
    if (a === 100 && b >= 64 && b <= 127) return true;         // 100.64.0.0/10 CGNAT
    if (a === 127) return true;                                // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true;                   // 169.254.0.0/16 link-local + metadata
    if (a === 172 && b >= 16 && b <= 31) return true;          // 172.16.0.0/12 private
    if (a === 192 && b === 0 && c === 0) return true;           // 192.0.0.0/24 protocol assignments
    if (a === 192 && b === 0 && c === 2) return true;           // 192.0.2.0/24 documentation
    if (a === 192 && b === 88 && c === 99) return true;         // 192.88.99.0/24 6to4 relay
    if (a === 192 && b === 168) return true;                    // 192.168.0.0/16 private
    if (a === 198 && b >= 18 && b <= 19) return true;           // 198.18.0.0/15 benchmarking
    if (a === 198 && b === 51 && c === 100) return true;        // 198.51.100.0/24 documentation
    if (a === 203 && b === 0 && c === 113) return true;         // 203.0.113.0/24 documentation
    if (a >= 224) return true;                                 // multicast and reserved
    return false;
  }
  // IPv6.
  const first = bytes[0];
  const second = bytes[1];
  const isZero = (from: number, to: number) => bytes.slice(from, to).every((byte) => byte === 0);
  if (isZero(0, 15) && bytes[15] === 1) return true;           // ::1
  if (isZero(0, 16)) return true;                              // ::
  if ((first & 0xfe) === 0xfc) return true;                    // fc00::/7 unique local
  if (first === 0xfe && (second & 0xc0) === 0x80) return true;  // fe80::/10 link-local
  if (first === 0xff) return true;                             // ff00::/8 multicast
  // IPv6 forms that embed an IPv4 address and can bypass the v4 checks when a
  // 6to4/Teredo route exists.
  if (first === 0x20 && second === 0x02) return true;          // 2002::/16 6to4
  if (first === 0x20 && second === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) return true; // 2001::/32 Teredo
  if (first === 0x20 && second === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // 2001:db8::/32 documentation
  // ::ffff:0:0/96 - an IPv4 address in disguise.
  if (isZero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isPrivateAddress(bytes.slice(12).join("."));
  }
  // 64:ff9b::/96 - NAT64 translation of an IPv4 address.
  if (first === 0x00 && second === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && isZero(4, 12)) {
    return isPrivateAddress(bytes.slice(12).join("."));
  }
  return false;
}

/** The resolver used when the caller does not supply one. */
export async function resolveHost(hostname: string): Promise<ResolvedAddress[]> {
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (isIP(bare)) {
    return [{ address: bare, family: isIP(bare) === 4 ? "ipv4" : "ipv6" }];
  }
  const records = await dns.lookup(bare, { all: true, verbatim: true });
  return records.map((record) => ({ address: record.address, family: record.family === 6 ? "ipv6" : "ipv4" }));
}

export type SafeUrl = {
  url: URL;
  /** The addresses the name resolved to, all validated. */
  addresses: ResolvedAddress[];
};

/**
 * Resolves a URL and refuses it when any of its addresses is private.
 *
 * Every address has to pass. A name that resolves to one public and one
 * private address is refused, because the connection could land on either.
 */
export async function resolveSafeUrl(rawUrl: string, options: SafeRequestOptions = {}): Promise<SafeUrl> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError(400, "the target is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new SsrfError(400, "only http and https targets are supported");
  }
  if (url.username || url.password) {
    throw new SsrfError(400, "credentials in the target URL are not allowed");
  }
  const bareHost = url.hostname.startsWith("[") && url.hostname.endsWith("]")
    ? url.hostname.slice(1, -1)
    : url.hostname;
  if (/^\d+$/.test(bareHost) || /^0x[0-9a-f]+$/i.test(bareHost)) {
    throw new SsrfError(400, "numeric host literals are not permitted");
  }
  const resolve = options.resolve ?? resolveHost;
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolve(url.hostname);
  } catch {
    throw new SsrfError(502, "the target host could not be resolved");
  }
  if (!addresses.length) {
    throw new SsrfError(502, "the target host could not be resolved");
  }
  if (!options.allowPrivate) {
    for (const entry of addresses) {
      if (isPrivateAddress(entry.address)) {
        throw new SsrfError(403, "the target host resolves to a private or reserved address");
      }
    }
  }
  return { url, addresses };
}

/**
 * A request that cannot be talked into reaching a private network.
 *
 * The connection is pinned to an address the client resolved and validated,
 * so a name that changes its answer between the check and the connection
 * cannot move the request. Redirects are followed by hand and each hop goes
 * through the same validation.
 */
export async function safeRequest(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeRequestOptions = {},
): Promise<SafeResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const transport = options.transport ?? nodeTransport;

  let current = rawUrl;
  let currentInit: RequestInit = { ...init };
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { url, addresses } = await resolveSafeUrl(current, options);
    const response = await transport(url, addresses, currentInit, timeoutMs);
    const location = response.headers.get("location");
    const isRedirect = response.status >= 300 && response.status < 400;
    if (!isRedirect || !location) return response;
    if (hop === maxRedirects) throw new SsrfError(502, "the target redirected too many times");
    const nextUrl = new URL(location, url);
    if (url.protocol === "https:" && nextUrl.protocol !== "https:") {
      throw new SsrfError(403, "refusing HTTPS to HTTP downgrade redirect");
    }
    const nextHeaders = new Headers(currentInit.headers as HeadersInit | undefined);
    if (nextUrl.origin !== url.origin) {
      nextHeaders.delete("authorization");
      nextHeaders.delete("cookie");
      nextHeaders.delete("proxy-authorization");
      nextHeaders.delete("x-api-key");
    }
    let nextMethod = (currentInit.method ?? "GET").toUpperCase();
    let nextBody = currentInit.body;
    if ((response.status === 301 || response.status === 302 || response.status === 303) && nextMethod !== "GET" && nextMethod !== "HEAD") {
      nextMethod = "GET";
      nextBody = undefined;
      nextHeaders.delete("content-type");
      nextHeaders.delete("content-length");
    }
    currentInit = { ...currentInit, method: nextMethod, body: nextBody, headers: nextHeaders };
    // A redirect target is resolved and validated like any other target.
    current = nextUrl.toString();
  }
  throw new SsrfError(502, "the target redirected too many times");
}

/**
 * The real transport.
 *
 * The socket goes to the address that was validated, while the TLS
 * handshake and the `Host` header keep the original hostname.
 */
export const nodeTransport: Transport = async (url, addresses, init, timeoutMs) => {
  const pinned = addresses[0];
  const maxBytes = (init as { maxBytes?: number }).maxBytes ?? DEFAULT_MAX_BYTES;
  const headers = new Headers(init.headers as HeadersInit | undefined);
  const body = typeof init.body === "string" ? init.body : undefined;
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<SafeResponse>((resolve, reject) => {
    const request = send({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: init.method ?? "GET",
      headers: Object.fromEntries(headers.entries()),
      timeout: timeoutMs,
      // The connection is pinned: the name is never resolved again. The
      // callback hands back an array — the single-address form Node used to
      // accept stopped working in Node 26 and would fail every request.
      lookup: (_hostname, _options, callback) => callback(null, [{ address: pinned.address, family: pinned.family === "ipv6" ? 6 : 4 }]),
    }, (response) => {
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          request.destroy();
          reject(new SsrfError(502, "the response body exceeded the size limit"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(response.headers ?? {})) {
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
          else if (value !== undefined) responseHeaders.set(key, value);
        }
        resolve({
          status: response.statusCode ?? 0,
          headers: responseHeaders,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
      response.on("error", reject);
    });
    request.on("timeout", () => {
      request.destroy();
      reject(new SsrfError(504, "the target did not answer in time"));
    });
    request.on("error", (error) => reject(new SsrfError(502, error.message)));
    if (body !== undefined) request.write(body);
    request.end();
  });
};
