import type { DatabaseSync } from "node:sqlite";
import { newId } from "./db.ts";

/**
 * The DNS change history.
 *
 * One append-only row per provider-touching action: what changed, when, and
 * how it was verified. The detail payload is JSON the caller built and must
 * never contain credentials, sealed or otherwise — connections live in their
 * own table, sealed, and the history is rendered in the console.
 */
export function dnsChange(
  db: DatabaseSync,
  owner: string,
  zoneId: string,
  recordId: string | null,
  action: "import" | "publish" | "verify" | "deploy",
  detail: Record<string, unknown>,
): string {
  const id = newId();
  db.prepare(
    "INSERT INTO dns_change_events (id, owner_id, zone_id, record_id, action, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, owner, zoneId, recordId, action, JSON.stringify(detail), Date.now());
  return id;
}
