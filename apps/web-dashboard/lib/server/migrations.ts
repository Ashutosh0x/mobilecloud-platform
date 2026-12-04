// Centralized migration engine for the MobileCloud data plane.
//
// Design contract (see docs/DATABASE-MIGRATIONS.md):
//   * db/migrations/ is the single ordered history. Files are named
//     `NNNN_name.up.sql` with an optional `NNNN_name.down.sql`.
//   * Every applied migration is recorded in `schema_migrations` with the
//     SHA-256 of its up-SQL, so a file edited after it was applied fails loudly
//     instead of silently diverging across environments.
//   * Each migration runs inside its own BEGIN IMMEDIATE transaction: either
//     the whole file applies, or nothing does.
//   * The pre-existing inline ledger (`control_plane_migrations`, versions
//     1–20) is preserved for backward compatibility; its effect is captured in
//     the `0001_baseline` snapshot. New schema changes MUST be new files here,
//     never edits to lib/server/db.ts.
//
// This module is written so it can be called from the app (after openDb) and
// from scripts/db/*.mjs via Node's TypeScript stripping.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
/** Repository `db/migrations` directory (four levels above lib/server). */
export const DEFAULT_MIGRATIONS_DIR = resolve(here, "..", "..", "..", "..", "db", "migrations");

export interface MigrationFile {
  version: number;
  name: string;
  upPath: string;
  downPath: string | null;
  upSql: string;
  downSql: string | null;
  checksum: string;
}

export interface MigrationResult {
  applied: number[];
  skipped: number[];
  current: number;
}

export interface MigrationStatus {
  version: number;
  name: string;
  applied: boolean;
  checksum: string;
  appliedChecksum: string | null;
  drift: boolean;
}

const FILE_RE = /^(\d{4,})_([a-z0-9_]+)\.(up|down)\.sql$/i;

/** The version of the generated full-schema snapshot (`0001_baseline`). */
const BASELINE_VERSION = 1;

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Read and validate every migration file in the directory, ordered by version. */
export function discoverMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): MigrationFile[] {
  if (!existsSync(dir)) return [];
  const up = new Map<number, { name: string; path: string }>();
  const down = new Map<number, string>();
  for (const file of readdirSync(dir)) {
    const match = FILE_RE.exec(file);
    if (!match) continue;
    const version = Number(match[1]);
    const name = match[2];
    const kind = match[3].toLowerCase();
    const full = join(dir, file);
    if (kind === "up") {
      if (up.has(version)) throw new Error(`duplicate up-migration for version ${version}`);
      up.set(version, { name, path: full });
    } else {
      if (down.has(version)) throw new Error(`duplicate down-migration for version ${version}`);
      down.set(version, full);
    }
  }
  const versions = [...up.keys()].sort((a, b) => a - b);
  return versions.map((version) => {
    const entry = up.get(version)!;
    const downPath = down.get(version) ?? null;
    const upSql = readFileSync(entry.path, "utf8");
    return {
      version,
      name: entry.name,
      upPath: entry.path,
      downPath,
      upSql,
      downSql: downPath ? readFileSync(downPath, "utf8") : null,
      checksum: sha256(upSql),
    };
  });
}

function ledgerExists(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get(),
  );
}

/**
 * True when the database was created by an install that predates the
 * file-based ledger — evidenced by rows in the legacy `control_plane_migrations`
 * table. On such databases the `0001_baseline` snapshot is *adopted* (recorded
 * as applied) rather than executed, because the inline schema already produced
 * that exact state and re-running it could reference columns that a partial
 * fixture never created.
 */
function hasLegacyInstall(db: DatabaseSync): boolean {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='control_plane_migrations'")
    .get();
  if (!table) return false;
  const row = db.prepare("SELECT COUNT(*) AS n FROM control_plane_migrations").get() as
    | { n: number | bigint }
    | undefined;
  return Number(row?.n ?? 0) > 0;
}

export function ensureLedger(db: DatabaseSync): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version    INTEGER PRIMARY KEY,
       name       TEXT    NOT NULL,
       checksum   TEXT    NOT NULL,
       applied_at INTEGER NOT NULL
     );`,
  );
}

function appliedMap(db: DatabaseSync): Map<number, { name: string; checksum: string }> {
  const rows = db
    .prepare("SELECT version, name, checksum FROM schema_migrations")
    .all() as Array<{ version: number; name: string; checksum: string }>;
  return new Map(rows.map((r) => [r.version, { name: r.name, checksum: r.checksum }]));
}

/**
 * Apply all pending migrations up to (and including) `to`.
 * Throws on a checksum mismatch for an already-applied migration.
 */
export function runMigrations(
  db: DatabaseSync,
  options: { dir?: string; to?: number } = {},
): MigrationResult {
  const dir = options.dir ?? DEFAULT_MIGRATIONS_DIR;
  if (!existsSync(dir)) return { applied: [], skipped: [], current: 0 };
  ensureLedger(db);
  const files = discoverMigrations(dir);
  const applied = appliedMap(db);
  const result: MigrationResult = { applied: [], skipped: [], current: 0 };
  // Adopt the baseline on a database that predates the file-based ledger.
  if (hasLegacyInstall(db) && !applied.has(BASELINE_VERSION)) {
    const baseline = files.find((f) => f.version === BASELINE_VERSION);
    if (baseline) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(
          "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
        ).run(baseline.version, baseline.name, baseline.checksum, Date.now());
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw new Error(`adopting baseline ${baseline.version} failed: ${(error as Error).message}`);
      }
      applied.set(baseline.version, { name: baseline.name, checksum: baseline.checksum });
    }
  }
  for (const file of files) {
    if (options.to !== undefined && file.version > options.to) break;
    const previous = applied.get(file.version);
    if (previous) {
      if (previous.checksum !== file.checksum) {
        throw new Error(
          `migration ${file.version}_${file.name} changed after it was applied ` +
            `(recorded ${previous.checksum.slice(0, 12)}, on disk ${file.checksum.slice(0, 12)})`,
        );
      }
      result.skipped.push(file.version);
      result.current = file.version;
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(file.upSql);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(file.version, file.name, file.checksum, Date.now());
      db.exec("COMMIT");
      result.applied.push(file.version);
      result.current = file.version;
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`migration ${file.version}_${file.name} failed: ${(error as Error).message}`);
    }
  }
  return result;
}

/**
 * Roll back applied migrations above `to` using their down-SQL, most recent
 * first. A migration without a down file cannot be rolled back and is reported.
 */
export function rollbackMigrations(
  db: DatabaseSync,
  options: { dir?: string; to?: number },
): { rolledBack: number[]; skippedNoDown: number[]; current: number } {
  const dir = options.dir ?? DEFAULT_MIGRATIONS_DIR;
  const target = options.to ?? 0;
  ensureLedger(db);
  const files = discoverMigrations(dir).sort((a, b) => b.version - a.version);
  const applied = appliedMap(db);
  const rolledBack: number[] = [];
  const skippedNoDown: number[] = [];
  let current = target;
  for (const file of files) {
    if (file.version <= target) {
      current = file.version;
      continue;
    }
    if (!applied.has(file.version)) continue;
    if (!file.downSql) {
      skippedNoDown.push(file.version);
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(file.downSql);
      db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(file.version);
      db.exec("COMMIT");
      rolledBack.push(file.version);
      current = Math.min(current, file.version - 1);
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`rollback of ${file.version}_${file.name} failed: ${(error as Error).message}`);
    }
  }
  return { rolledBack, skippedNoDown, current };
}

/** Status of every migration file versus the ledger, including checksum drift. */
export function migrationStatus(db: DatabaseSync, dir: string = DEFAULT_MIGRATIONS_DIR): MigrationStatus[] {
  ensureLedger(db);
  const files = discoverMigrations(dir);
  const applied = appliedMap(db);
  return files.map((file) => {
    const record = applied.get(file.version);
    return {
      version: file.version,
      name: file.name,
      applied: Boolean(record),
      checksum: file.checksum,
      appliedChecksum: record?.checksum ?? null,
      drift: Boolean(record && record.checksum !== file.checksum),
    };
  });
}

/** True when every discovered migration is applied with a matching checksum. */
export function isFullyMigrated(db: DatabaseSync, dir: string = DEFAULT_MIGRATIONS_DIR): boolean {
  const status = migrationStatus(db, dir);
  return status.every((s) => s.applied && !s.drift);
}
