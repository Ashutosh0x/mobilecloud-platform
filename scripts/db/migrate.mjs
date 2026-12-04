#!/usr/bin/env node
// Apply, roll back, or inspect MobileCloud migrations.
//
//   node scripts/db/migrate.mjs                     # apply all pending
//   node scripts/db/migrate.mjs --to 3              # apply up to version 3
//   node scripts/db/migrate.mjs --down 2            # roll back everything above 2
//   node scripts/db/migrate.mjs --status            # show applied/pending/drift
//   node scripts/db/migrate.mjs --db path/x.db      # target a specific file
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  runMigrations,
  rollbackMigrations,
  migrationStatus,
} from "../../apps/web-dashboard/lib/server/migrations.ts";

const repoRoot = resolve(import.meta.dirname, "..", "..");
function flag(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const dbFile = resolve(repoRoot, flag("--db") ?? process.env.MOBILECLOUD_DB ?? "apps/web-dashboard/data/mobilecloud.db");
const dir = flag("--dir");
mkdirSync(dirname(dbFile), { recursive: true });

const db = new DatabaseSync(dbFile);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
try {
  if (process.argv.includes("--status")) {
    const rows = migrationStatus(db, dir ?? undefined);
    for (const row of rows) {
      const state = row.drift ? "DRIFT" : row.applied ? "applied" : "pending";
      console.log(`${String(row.version).padStart(4, "0")}  ${state.padEnd(8)} ${row.name}`);
    }
    console.log(`${rows.filter((r) => r.applied && !r.drift).length}/${rows.length} applied`);
    if (rows.some((r) => r.drift)) process.exitCode = 2;
  } else if (process.argv.includes("--down")) {
    const to = Number(flag("--down") ?? "0");
    const result = rollbackMigrations(db, { dir: dir ?? undefined, to });
    console.log(`rolled back: [${result.rolledBack.join(", ")}]`);
    if (result.skippedNoDown.length) console.warn(`no down-file, kept: [${result.skippedNoDown.join(", ")}]`);
    console.log(`schema now at version ${result.current}`);
  } else {
    const to = flag("--to");
    const result = runMigrations(db, { dir: dir ?? undefined, to: to ? Number(to) : undefined });
    console.log(`applied: [${result.applied.join(", ")}]`);
    console.log(`${result.skipped.length} already applied; schema at version ${result.current}`);
  }
} finally {
  db.close();
}
