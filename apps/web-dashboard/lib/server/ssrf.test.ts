import assert from "node:assert/strict";
import test from "node:test";
import {
  isPrivateAddress,
  resolveSafeUrl,
  safeRequest,
  SsrfError,
  type ResolvedAddress,
  type SafeResponse,
  type Transport,
} from "./ssrf.ts";

const PUBLIC: ResolvedAddress[] = [{ address: "93.184.216.34", family: "ipv4" }];

function resolver(map: Record<string, ResolvedAddress[]>) {
  return async (hostname: string): Promise<ResolvedAddress[]> => {
    const found = map[hostname];
    if (!found) throw new Error(`unknown host ${hostname}`);
    return found;
  };
}

function transportReturning(response: Partial<SafeResponse> & { status: number }): Transport {
  const calls: URL[] = [];
  const transport: Transport = async (url) => {
    calls.push(url);
    return { status: response.status, headers: new Headers(response.headers), body: response.body ?? "" };
  };
  return Object.assign(transport, { calls });
}

test("the private and reserved ranges are refused", () => {
  for (const address of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "192.0.2.10", "198.51.100.7", "203.0.113.9", "198.18.0.1",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1",
  ]) {
    assert.equal(isPrivateAddress(address), true, `${address} must be private`);
  }
});

test("a public address is allowed", () => {
  for (const address of ["93.184.216.34", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"]) {
    assert.equal(isPrivateAddress(address), false, `${address} must be public`);
  }
});

test("a name that resolves to a private address is refused", async () => {
  await assert.rejects(
    () => resolveSafeUrl("https://internal.example/", { resolve: resolver({ "internal.example": [{ address: "127.0.0.1", family: "ipv4" }] }) }),
    (error: unknown) => error instanceof SsrfError && error.status === 403,
  );
});

test("a name that resolves to both a public and a private address is refused", async () => {
  await assert.rejects(
    () => resolveSafeUrl("https://mixed.example/", {
      resolve: resolver({ "mixed.example": [{ address: "93.184.216.34", family: "ipv4" }, { address: "10.0.0.5", family: "ipv4" }] }),
    }),
    (error: unknown) => error instanceof SsrfError && error.status === 403,
  );
});

test("a rebinding name is refused before anything is sent", async () => {
  let sent = 0;
  const transport: Transport = async () => {
    sent += 1;
    return { status: 200, headers: new Headers(), body: "" };
  };
  // The name answers with a public address to the operator and with loopback
  // to the platform. The platform resolves it itself, so it sees the loopback.
  await assert.rejects(
    () => safeRequest("https://rebind.example/", {}, {
      resolve: resolver({ "rebind.example": [{ address: "127.0.0.1", family: "ipv4" }] }),
      transport,
    }),
    (error: unknown) => error instanceof SsrfError && error.status === 403,
  );
  assert.equal(sent, 0, "nothing may be sent to a refused target");
});

test("a redirect into a private address is refused", async () => {
  const transport = transportReturning({
    status: 302,
    headers: new Headers([["location", "http://169.254.169.254/latest/meta-data/"]]),
  });
  await assert.rejects(
    () => safeRequest("https://public.example/", {}, {
      resolve: resolver({
        "public.example": PUBLIC,
        "169.254.169.254": [{ address: "169.254.169.254", family: "ipv4" }],
      }),
      transport,
    }),
    (error: unknown) => error instanceof SsrfError && error.status === 403,
  );
});

test("a redirect to a public address is followed", async () => {
  const calls: URL[] = [];
  const transport: Transport = async (url) => {
    calls.push(url);
    if (url.hostname === "public.example") {
      return { status: 302, headers: new Headers([["location", "https://other.example/hook"]]), body: "" };
    }
    return { status: 200, headers: new Headers(), body: "delivered" };
  };
  const response = await safeRequest("https://public.example/", {}, {
    resolve: resolver({ "public.example": PUBLIC, "other.example": PUBLIC }),
    transport,
  });
  assert.equal(response.status, 200);
  assert.equal(response.body, "delivered");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].toString(), "https://other.example/hook");
});

test("a redirect loop is stopped", async () => {
  const transport = transportReturning({ status: 302, headers: new Headers([["location", "https://public.example/"]]) });
  await assert.rejects(
    () => safeRequest("https://public.example/", {}, { resolve: resolver({ "public.example": PUBLIC }), transport }),
    (error: unknown) => error instanceof SsrfError && error.status === 502,
  );
});

test("a non-http scheme is refused", async () => {
  await assert.rejects(
    () => resolveSafeUrl("file:///etc/passwd", { resolve: resolver({}) }),
    (error: unknown) => error instanceof SsrfError && error.status === 400,
  );
  await assert.rejects(
    () => resolveSafeUrl("gopher://example.com/", { resolve: resolver({}) }),
    (error: unknown) => error instanceof SsrfError && error.status === 400,
  );
});

test("credentials in the target URL are refused", async () => {
  await assert.rejects(
    () => resolveSafeUrl("https://user:pass@example.com/", { resolve: resolver({}) }),
    (error: unknown) => error instanceof SsrfError && error.status === 400,
  );
});

test("a host that does not resolve is a failure, not a pass", async () => {
  await assert.rejects(
    () => resolveSafeUrl("https://nowhere.example/", { resolve: resolver({}) }),
    (error: unknown) => error instanceof SsrfError && error.status === 502,
  );
});

test("a private target is allowed only when the deployment opts in", async () => {
  const resolved = await resolveSafeUrl("http://127.0.0.1:8080/hook", {
    resolve: resolver({ "127.0.0.1": [{ address: "127.0.0.1", family: "ipv4" }] }),
    allowPrivate: true,
  });
  assert.equal(resolved.addresses[0].address, "127.0.0.1");
});
