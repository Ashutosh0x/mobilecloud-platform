#!/usr/bin/env node
// Take a consistent, verified backup of a MobileCloud database.
// Uses SQLite VACUUM INTO so the copy is a single consistent file even while
// other connections are in WAL mode.
//
//   node scripts/db/backup.mjs [--db file] [--out dir]
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..", "..");
function flag(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const dbFile = resolve(repoRoot, flag("--db") ?? process.env.MOBILECLOUD_DB ?? "apps/web-dashboard/data/mobilecloud.db");
const outDir = resolve(repoRoot, flag("--out") ?? "db/backups");
if (!existsSync(dbFile)) {
  console.error(`database not found: ${dbFile}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outFile = join(outDir, `${basename(dbFile, ".db")}-${stamp}.db`);

const db = new DatabaseSync(dbFile);
try {
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`VACUUM INTO '${outFile.replace(/'/g, "''")}'`);
} finally {
  db.close();
}

// Verify the copy before declaring success.
const check = new DatabaseSync(outFile, { readOnly: true });
try {
  const integrity = check.prepare("PRAGMA integrity_check").get();
  if (Object.values(integrity)[0] !== "ok") {
    console.error(`backup failed integrity check: ${JSON.stringify(integrity)}`);
    process.exit(1);
  }
  const tables = check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get();
  console.log(`backup ok: ${outFile} (${statSync(outFile).size} bytes, ${tables.n} tables)`);
} finally {
  check.close();
}

// Prune: keep the 10 most recent backups.
const all = readdirSync(outDir)
  .filter((f) => f.endsWith(".db"))
  .sort()
  .reverse();
for (const stale of all.slice(10)) {
  const { rmSync } = await import("node:fs");
  rmSync(join(outDir, stale), { force: true });
}
