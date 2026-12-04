#!/usr/bin/env node
// Restore a MobileCloud database from a verified backup. The current database
// is first copied aside (so a restore is itself reversible), then replaced.
//
//   node scripts/db/restore.mjs db/backups/mobilecloud-<stamp>.db [--db file]
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..", "..");
function flag(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const backupFile = process.argv[2];
if (!backupFile) {
  console.error("usage: node scripts/db/restore.mjs <backup.db> [--db target.db]");
  process.exit(1);
}
const backupPath = resolve(repoRoot, backupFile);
if (!existsSync(backupPath)) {
  console.error(`backup not found: ${backupPath}`);
  process.exit(1);
}
const dbFile = resolve(repoRoot, flag("--db") ?? process.env.MOBILECLOUD_DB ?? "apps/web-dashboard/data/mobilecloud.db");

// Verify the backup before touching the live file.
const check = new DatabaseSync(backupPath, { readOnly: true });
try {
  const integrity = check.prepare("PRAGMA integrity_check").get();
  if (Object.values(integrity)[0] !== "ok") {
    console.error(`refusing to restore a corrupt backup: ${JSON.stringify(integrity)}`);
    process.exit(1);
  }
} finally {
  check.close();
}

// Preserve the current database as a pre-restore safety copy.
if (existsSync(dbFile)) {
  const safetyDir = resolve(repoRoot, "db/backups");
  mkdirSync(safetyDir, { recursive: true });
  const safety = join(safetyDir, `${basename(dbFile, ".db")}-pre-restore-${Date.now()}.db`);
  copyFileSync(dbFile, safety);
  console.log(`current database saved to ${safety}`);
}

mkdirSync(dirname(dbFile), { recursive: true });
copyFileSync(backupPath, dbFile);
// A stale WAL/SHM pair from the replaced database must not be replayed.
for (const suffix of ["-wal", "-shm"]) rmSync(dbFile + suffix, { force: true });
console.log(`restored ${dbFile} from ${backupPath}`);

void readdirSync;
