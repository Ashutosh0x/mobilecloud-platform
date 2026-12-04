#!/usr/bin/env node
// Verify a MobileCloud database: SQLite integrity, foreign-key enforcement,
// foreign-key violations, object counts, and migration checksum drift.
// Exits non-zero on any failure so it can gate CI.
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { migrationStatus } from "../../apps/web-dashboard/lib/server/migrations.ts";

const repoRoot = resolve(import.meta.dirname, "..", "..");
function flag(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const dbFile = resolve(repoRoot, flag("--db") ?? process.env.MOBILECLOUD_DB ?? "apps/web-dashboard/data/mobilecloud.db");
if (!existsSync(dbFile)) {
  console.error(`database not found: ${dbFile}`);
  process.exit(1);
}

const db = new DatabaseSync(dbFile, { readOnly: true });
let failed = false;
try {
  const integrity = db.prepare("PRAGMA integrity_check").get();
  const ok = Object.values(integrity)[0] === "ok";
  console.log(`integrity_check: ${ok ? "ok" : JSON.stringify(integrity)}`);
  failed ||= !ok;

  const fk = db.prepare("PRAGMA foreign_keys").get();
  console.log(`foreign_keys pragma: ${Object.values(fk)[0]}`);
  // The pragma is per-connection and off for a fresh read-only handle; report,
  // do not fail, and rely on foreign_key_check below for real violations.

  const violations = db.prepare("PRAGMA foreign_key_check").all();
  console.log(`foreign_key_check: ${violations.length} violation(s)`);
  failed ||= violations.length > 0;

  const counts = db
    .prepare("SELECT type, COUNT(*) AS n FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' GROUP BY type")
    .all();
  console.log(`objects: ${counts.map((c) => `${c.n} ${c.type}`).join(", ")}`);

  const status = migrationStatus(db, flag("--dir") ?? undefined);
  const drift = status.filter((s) => s.drift);
  const pending = status.filter((s) => !s.applied);
  console.log(`migrations: ${status.length - pending.length}/${status.length} applied, ${drift.length} drift, ${pending.length} pending`);
  failed ||= drift.length > 0;
} finally {
  db.close();
}
process.exit(failed ? 1 : 0);
