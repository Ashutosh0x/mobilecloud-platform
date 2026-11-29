#!/usr/bin/env node
/**
 * Starts the MobileCloud control plane: the Next.js dashboard and the realtime
 * WebSocket gateway, wired to the same SQLite database.
 *
 *   npm run dev     -> next dev  + realtime gateway
 *   npm start       -> next start + realtime gateway
 *
 * Keeping two processes (instead of one) is deliberate: Next owns the HTTP API
 * on :3210 and cannot answer a WebSocket `upgrade`, so the gateway needs its
 * own listener. `server/realtime.mjs` reads the same WAL database, so both
 * processes share one authoritative data model.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDatabasePath, resolveDistDir } from "./instance.mjs";
import { normalizeNextEnv } from "./next-env.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");
const mode = process.argv[2] === "start" ? "start" : "dev";
const port = String(process.env.PORT ?? 3210);
const realtimePort = String(process.env.MOBILECLOUD_REALTIME_PORT ?? 3211);
const distDir = resolveDistDir({ mode, port });
const databasePath = resolveDatabasePath({ env: process.env, cwd: appRoot });

const nextBin = join(appRoot, "node_modules", "next", "dist", "bin", "next");
if (!existsSync(nextBin)) {
  console.error(`[run] Next.js is not installed at ${nextBin}. Run \`npm install\` first.`);
  process.exit(1);
}

const children = new Set();
const restarts = new Set();
let stopping = false;

function launch(label, script, args, env, failures = 0, nodeFlags = []) {
  if (stopping) return;
  const started = Date.now();
  const child = spawn(process.execPath, [...nodeFlags, script, ...args], { cwd: appRoot, env, stdio: "inherit" });
  children.add(child);
  const restart = () => {
    if (!children.delete(child) || stopping) return;
    const next = Date.now() - started < 60_000 ? failures + 1 : 1;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(next, 6));
    console.error(`[run] ${label} stopped; restarting in ${delay} ms`);
    const timer = setTimeout(() => {
      restarts.delete(timer);
      launch(label, script, args, env, next, nodeFlags);
    }, delay);
    restarts.add(timer);
  };
  child.once("error", restart);
  child.once("exit", restart);
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const timer of restarts) clearTimeout(timer);
  for (const child of children) {
    try { child.kill(); } catch { /* already gone */ }
  }
  setTimeout(() => process.exit(0), 1200).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const webEnv = {
  ...process.env,
  PORT: port,
  NODE_ENV: mode === "start" ? "production" : "development",
  MOBILECLOUD_REALTIME_PORT: realtimePort,
  MOBILECLOUD_NEXT_DIST_DIR: distDir,
};
const realtimeEnv = { ...webEnv };
delete realtimeEnv.MOBILECLOUD_BOOTSTRAP_PASSWORD;
const workerEnv = { ...realtimeEnv };
launch("web", nextBin, [mode, "--hostname", process.env.MOBILECLOUD_WEB_HOST ?? "127.0.0.1", "--port", port], webEnv);
launch("realtime", join(here, "realtime.mjs"), [], realtimeEnv);
launch("worker", join(here, "worker.ts"), [], workerEnv, 0, ["--experimental-strip-types"]);

// `next dev` rewrites `next-env.d.ts` for the instance it is serving, which
// leaves a tracked file dirty while the server runs. It is put back the way
// the repository holds it; the route types are in `tsconfig.json`'s include
// list either way.
const nextEnvTimer = setInterval(() => normalizeNextEnv(appRoot), 15_000);
nextEnvTimer.unref();
setTimeout(() => normalizeNextEnv(appRoot), 5_000).unref();

console.log("");
console.log(`  MobileCloud control plane`);
console.log(`  web app   http://localhost:${port}`);
console.log(`  realtime  ws://localhost:${realtimePort}/api/realtime`);
console.log(`  worker    webhook delivery queue`);
console.log(`  mode      ${mode}`);
console.log(`  build     ${distDir}`);
console.log(`  database  ${databasePath}`);
console.log("");
