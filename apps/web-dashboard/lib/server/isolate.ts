import { spawnSync } from "node:child_process";
import {
  FunctionError,
  MAX_OUTPUT_BYTES,
  inProcessRuntimeAllowed,
  normalizeResult,
  runFunction,
  validateSource,
  type FunctionRequest,
  type FunctionResult,
} from "./runtime.ts";

/**
 * Process-isolated handler runtime (P1).
 *
 * The bounded `node:vm` runtime in `runtime.ts` isolates globals but not the
 * process: a handler that allocates without bound or ignores its budget runs
 * inside the server. This runner executes the same handler in a *separate,
 * resource-limited child process* instead:
 *
 *  - a fresh child process per invocation, so a crash, `process.exit`, or an
 *    out-of-memory handler can only take down the child, never the server;
 *  - a hard V8 old-space ceiling (`--max-old-space-size`), so a memory bomb is
 *    killed by the allocator rather than the host;
 *  - a wall-clock budget enforced both inside the child (via `vm`) and by the
 *    parent as a backstop that SIGKILLs a child that ignores it;
 *  - the child still evaluates the handler inside `vm` with `codeGeneration`
 *    disabled, so the "no host globals" property is preserved.
 *
 * What this is *not*: a filesystem or network jail. The child shares the host
 * kernel and filesystem namespace; it is process and resource isolation, not a
 * container. Operators who need a syscall/interfaces boundary must place the
 * server inside one (seccomp, gVisor, a container). It is enabled with
 * `MOBILECLOUD_ISOLATED_RUNTIME=1`; without it the in-process runtime gate is
 * unchanged and production stays fail-closed.
 */

const EXEC_TIMEOUT_MS = 250;
/** Backstop: if the child ignores its own budget, the parent kills it here. */
const PARENT_KILL_GRACE_MS = 1000;
const CHILD_MAX_OLD_SPACE_MB = 128;
const CHILD_MAX_BUFFER = MAX_OUTPUT_BYTES + 64 * 1024;

/**
 * The child bootstrap. It is a self-contained module passed to `node -e` so it
 * needs no build step or import graph of its own. It reads one JSON request on
 * stdin and writes one JSON reply on stdout.
 */
const BOOTSTRAP = `
const { createContext, Script } = require("node:vm");
const noop = () => {};
const reply = (value) => { process.stdout.write(JSON.stringify(value)); };
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  let payload;
  try { payload = JSON.parse(raw); } catch (error) { return reply({ ok: false, status: 422, message: "Isolated runner received a malformed request" }); }
  const source = payload.source;
  const req = payload.req;
  const timeoutMs = payload.timeoutMs;
  const maxOutputBytes = payload.maxOutputBytes;
  // Do not inject host intrinsics. A host Object/Function in the sandbox lets
  // user code do Object.constructor("return process")() and defeats vm.
  const requestJson = JSON.stringify(req === undefined ? {} : req)
    .replace(/\\u2028/g, "\\\\u2028")
    .replace(/\\u2029/g, "\\\\u2029");
  const context = createContext({}, { codeGeneration: { strings: false, wasm: false } });
  try {
    const prelude = 'const console = Object.freeze({ log() {}, info() {}, warn() {}, error() {}, debug() {} });' +
      ' const module = { exports: {} }; const exports = module.exports;' +
      ' const __req = ' + requestJson + ';';
    new Script(prelude, { filename: "prelude.js" }).runInContext(context, { timeout: timeoutMs });
    new Script(source, { filename: "handler.js" }).runInContext(context, { timeout: timeoutMs });
    const invocation = '(() => {' +
      ' const fn = (typeof module.exports === "function") ? module.exports' +
      ' : (module.exports && typeof module.exports.handler === "function") ? module.exports.handler' +
      ' : (typeof handler === "function" ? handler : null);' +
      ' if (typeof fn !== "function") return undefined;' +
      ' return fn(__req);' +
      ' })()';
    const value = new Script(invocation, { filename: "invoke.js" }).runInContext(context, { timeout: timeoutMs });
    if (value === undefined) return reply({ ok: false, status: 422, message: "Function must export a handler via module.exports or exports.handler" });
    if (value && (typeof value === "object" || typeof value === "function") && typeof value.then === "function") {
      return reply({ ok: false, status: 422, message: "Async handlers are not supported; return a value synchronously" });
    }
    const encoded = JSON.stringify(value === undefined ? null : value);
    if (encoded && encoded.length > maxOutputBytes) return reply({ ok: false, status: 413, message: "Handler response exceeds 256 KB" });
    return reply({ ok: true, value: value === undefined ? null : value });
  } catch (error) {
    const message = error && error.message ? String(error.message).slice(0, 300) : "unknown error";
    if (/timed out/i.test(message)) return reply({ ok: false, status: 422, message: "Function exceeded the " + timeoutMs + " ms execution budget" });
    return reply({ ok: false, status: 422, message: "Function threw: " + message });
  }
});
`;

/** Process isolation is opt-in so the fail-closed default is unchanged. */
export function isolatedRuntimeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env.MOBILECLOUD_ISOLATED_RUNTIME ?? "").trim());
}

/** Exporting the argv keeps the resource flags reviewable and testable. */
export function isolatedSpawnArgs(maxOldSpaceMb = CHILD_MAX_OLD_SPACE_MB): string[] {
  return [`--max-old-space-size=${maxOldSpaceMb}`, "-e", BOOTSTRAP];
}

/** Functions are live when either runtime is enabled. */
export function runtimeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isolatedRuntimeAllowed(env) || inProcessRuntimeAllowed(env);
}

/** Picks the isolated runner when enabled, otherwise the in-process runtime. */
export function executeFunction(source: string, req: FunctionRequest): FunctionResult {
  return isolatedRuntimeAllowed() ? runFunctionIsolated(source, req) : runFunction(source, req);
}

/** Async non-blocking variant for HTTP handlers so isolated functions never stall the event loop. */
export async function executeFunctionAsync(source: string, req: FunctionRequest): Promise<FunctionResult> {
  return isolatedRuntimeAllowed() ? await runFunctionIsolatedAsync(source, req) : runFunction(source, req);
}

/** {@link executeFunction} but always the child process, regardless of config. */
export function runFunctionIsolated(
  source: string,
  req: FunctionRequest,
  options: { timeoutMs?: number; maxOldSpaceMb?: number } = {},
): FunctionResult {
  validateSource(source);
  const timeoutMs = options.timeoutMs ?? EXEC_TIMEOUT_MS;
  const started = Date.now();
  const child = spawnSync(process.execPath, isolatedSpawnArgs(options.maxOldSpaceMb), {
    input: JSON.stringify({ source, req, timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES }),
    timeout: timeoutMs + PARENT_KILL_GRACE_MS,
    maxBuffer: CHILD_MAX_BUFFER,
    encoding: "utf8",
    windowsHide: true,
    env: { NODE_ENV: "production" },
  });
  return parseIsolatedChildResult(child.stdout, child.stderr, child.status, child.signal, (child.error as NodeJS.ErrnoException | undefined) ?? null, timeoutMs, started);
}

/** Async child-process runner that keeps the server event loop responsive. */
export async function runFunctionIsolatedAsync(
  source: string,
  req: FunctionRequest,
  options: { timeoutMs?: number; maxOldSpaceMb?: number } = {},
): Promise<FunctionResult> {
  validateSource(source);
  const timeoutMs = options.timeoutMs ?? EXEC_TIMEOUT_MS;
  const started = Date.now();
  const { spawn } = await import("node:child_process");

  return new Promise<FunctionResult>((resolve, reject) => {
    const child = spawn(process.execPath, isolatedSpawnArgs(options.maxOldSpaceMb), {
      windowsHide: true,
      env: { NODE_ENV: "production" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let overflow = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs + PARENT_KILL_GRACE_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      outLen += chunk.length;
      if (outLen > CHILD_MAX_BUFFER) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errLen < 8192) {
        errChunks.push(chunk);
        errLen += chunk.length;
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new FunctionError(422, `Isolated runner could not start: ${err.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (overflow) return reject(new FunctionError(413, "Handler response exceeds 256 KB"));
      if (timedOut) return reject(new FunctionError(422, `Function exceeded the ${timeoutMs} ms execution budget`));
      try {
        const result = parseIsolatedChildResult(
          Buffer.concat(outChunks).toString("utf8"),
          Buffer.concat(errChunks).toString("utf8"),
          code,
          signal,
          null,
          timeoutMs,
          started,
        );
        resolve(result);
      } catch (err) {
        reject(err);
      }
    });

    child.stdin?.end(JSON.stringify({ source, req, timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES }));
  });
}

function parseIsolatedChildResult(
  stdoutRaw: string | null | undefined,
  stderrRaw: string | null | undefined,
  status: number | null,
  signal: NodeJS.Signals | null,
  error: NodeJS.ErrnoException | null,
  timeoutMs: number,
  started: number,
): FunctionResult {
  const code = error?.code;
  if (code === "ETIMEDOUT") throw new FunctionError(422, `Function exceeded the ${timeoutMs} ms execution budget`);
  if (code === "ENOBUFS") throw new FunctionError(413, "Handler response exceeds 256 KB");
  if (error) throw new FunctionError(422, `Isolated runner could not start: ${error.message}`);
  if (signal) {
    throw new FunctionError(422, `Isolated runner was terminated (${signal}); the function exceeded its memory or time budget`);
  }

  const stdout = (stdoutRaw ?? "").trim();
  if (!stdout) {
    const stderr = (stderrRaw ?? "").trim().slice(0, 200);
    throw new FunctionError(422, `Isolated runner produced no response (exit ${status ?? "null"})${stderr ? `: ${stderr}` : ""}`);
  }
  let reply: { ok?: boolean; value?: unknown; status?: number; message?: string };
  try {
    reply = JSON.parse(stdout) as typeof reply;
  } catch {
    throw new FunctionError(422, "Isolated runner returned a malformed response");
  }
  if (!reply.ok) {
    throw new FunctionError(typeof reply.status === "number" ? reply.status : 422, reply.message ?? "Function failed");
  }
  const normalized = normalizeResult(reply.value);
  return { ...normalized, durationMs: Date.now() - started };
}
