import { createContext, Script } from "node:vm";

/**
 * In-process handler runtime for the Functions surface.
 *
 * A function stores a small JavaScript module body. It is executed inside a
 * Node `vm` context that has no `require`, `process`, `fetch`, filesystem, or
 * timer access, so a stored handler cannot reach the host. Execution is
 * synchronous and bounded by a wall-clock timeout; an async handler is
 * rejected rather than left to run unbounded.
 *
 * This is intentionally a *bounded* runtime, not a sandbox for hostile code:
 * `vm` isolates globals but does not isolate the process. Only the signed-in
 * owner of a function can register or invoke it.
 */

export const MAX_SOURCE_BYTES = 32 * 1024;
export const MAX_OUTPUT_BYTES = 256 * 1024;
const EXEC_TIMEOUT_MS = 250;

/**
 * Whether the in-process runtime may execute untrusted handler code.
 *
 * Production is fail-closed: `vm` is not a sandbox, so operators must opt in
 * explicitly after moving execution to an isolated worker. Development and
 * tests keep the bounded runtime for the documented feature.
 */
export function inProcessRuntimeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== "production" || /^(1|true|yes|on)$/i.test((env.MOBILECLOUD_IN_PROCESS_RUNTIME ?? "").trim());
}

/** Stable error text used by API routes and operators. */
export const RUNTIME_DISABLED =
  "In-process functions and workflows are disabled in production. Run handlers in an isolated worker by setting MOBILECLOUD_ISOLATED_RUNTIME=1, or explicitly set MOBILECLOUD_IN_PROCESS_RUNTIME=1 for a non-production evaluation deployment.";

export type FunctionRequest = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
};

export type FunctionResult = {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  durationMs: number;
};

export class FunctionError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function validateSource(source: unknown): string {
  if (typeof source !== "string" || !source.trim()) throw new FunctionError(400, "Provide the function source");
  if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) throw new FunctionError(413, "Function source exceeds 32 KB");
  return source;
}

/** Errors thrown inside the vm belong to another realm, so `instanceof` is unreliable. */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 300);
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message.slice(0, 300);
  }
  return "unknown error";
}

function isTimeout(error: unknown): boolean {
  return /timed out/i.test(describe(error));
}

/** Normalises a handler's raw return value into the API response shape. */
export function normalizeResult(raw: unknown): Omit<FunctionResult, "durationMs"> {
  if (raw === undefined || raw === null) return { status: 200, headers: {}, body: null };
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > MAX_OUTPUT_BYTES) throw new FunctionError(413, "Handler response exceeds 256 KB");
    return { status: 200, headers: {}, body: raw };
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return { status: 200, headers: {}, body: raw };
  }
  if (typeof raw === "object") {
    const value = raw as { status?: unknown; headers?: unknown; body?: unknown };
    let status = 200;
    if (value.status !== undefined) {
      if (!Number.isInteger(value.status) || (value.status as number) < 100 || (value.status as number) > 599) {
        throw new FunctionError(422, "Handler status must be an integer from 100 to 599");
      }
      status = value.status as number;
    }
    const headers: Record<string, string> = {};
    if (value.headers && typeof value.headers === "object") {
      for (const [name, header] of Object.entries(value.headers as Record<string, unknown>)) {
        if (typeof header === "string" && /^[A-Za-z0-9-]{1,64}$/.test(name)) headers[name.toLowerCase()] = header.slice(0, 512);
      }
    }
    const body = "body" in value ? value.body : raw;
    const encoded = JSON.stringify(body ?? null);
    if (encoded.length > MAX_OUTPUT_BYTES) throw new FunctionError(413, "Handler response exceeds 256 KB");
    return { status, headers, body };
  }
  throw new FunctionError(422, "Handler must return a string, number, boolean, or object");
}

/** Runs [source] for [req]. Throws {@link FunctionError} on any failure. */
export function runFunction(source: string, req: FunctionRequest): FunctionResult {
  validateSource(source);
  // The context starts empty. Its intrinsics are created by the VM realm, not
  // injected from the host: a host `Object` leaked through the sandbox gives
  // user code `Object.constructor("return process")()`, which defeats the
  // `codeGeneration` restriction. The request and module wrapper are also
  // created *inside* the context (from a JSON literal) for the same reason.
  const context = createContext({}, { codeGeneration: { strings: false, wasm: false } });
  const started = Date.now();
  const requestJson = JSON.stringify(req ?? {})
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const prelude = `
    const console = Object.freeze({ log() {}, info() {}, warn() {}, error() {}, debug() {} });
    const module = { exports: {} };
    const exports = module.exports;
    const __req = ${requestJson};
  `;
  try {
    new Script(prelude, { filename: "prelude.js" }).runInContext(context, { timeout: EXEC_TIMEOUT_MS });
    new Script(source, { filename: "handler.js" }).runInContext(context, { timeout: EXEC_TIMEOUT_MS });
  } catch (error) {
    if (isTimeout(error)) {
      throw new FunctionError(422, `Function exceeded the ${EXEC_TIMEOUT_MS} ms execution budget`);
    }
    throw new FunctionError(422, `Function failed to load: ${describe(error)}`);
  }
  // Resolve and invoke the handler entirely inside the realm. Passing a host
  // function or host object back in would reopen the escape this avoids.
  const invocation = `(() => {
    const fn = (typeof module.exports === "function")
      ? module.exports
      : (module.exports && typeof module.exports.handler === "function")
        ? module.exports.handler
        : (typeof handler === "function" ? handler : null);
    if (typeof fn !== "function") return undefined;
    return fn(__req);
  })()`;
  let result: unknown;
  try {
    result = new Script(invocation, { filename: "invoke.js" }).runInContext(context, { timeout: EXEC_TIMEOUT_MS });
  } catch (error) {
    if (isTimeout(error)) {
      throw new FunctionError(422, `Function exceeded the ${EXEC_TIMEOUT_MS} ms execution budget`);
    }
    throw new FunctionError(422, `Function threw: ${describe(error)}`);
  }
  if (result === undefined) throw new FunctionError(422, "Function must export a handler via module.exports or exports.handler");
  if (result && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function") {
    throw new FunctionError(422, "Async handlers are not supported; return a value synchronously");
  }
  const normalized = normalizeResult(result);
  return { ...normalized, durationMs: Date.now() - started };
}
