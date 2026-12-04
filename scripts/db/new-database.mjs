#!/usr/bin/env node
// Create a fresh, fully-migrated MobileCloud SQLite database by invoking the
// application's own schema bootstrap (lib/server/db.ts). Used by
// scripts/db/build-baseline.mjs and by the database test-suite to prove a
// brand-new install produces the canonical schema.
//
// Usage: node scripts/db/new-database.mjs [outFile]
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const target = process.argv[2] ?? resolve(repoRoot, ".tmp", `fresh-${Date.now()}.db`);

const { openDb } = await import("../../apps/web-dashboard/lib/server/db.ts");
const db = openDb(target);
db.close();
process.stdout.write(String(target) + "\n");
