import { openDb } from "./db.ts";
import { RequestError } from "./errors.ts";

/**
 * The credential-consuming rate limiter.
 *
 * The counters live in the console's own database rather than in the
 * process, so a restart does not hand an attacker a fresh budget and every
 * instance of the console shares the budget it is pointed at.
 *
 * Two budgets apply to every call:
 *
 *   * an **operation-wide** budget, so one operation cannot be hammered from
 *     many addresses at once, and
 *   * a **per-target** budget, so one address cannot be hammered on its own.
 *
 * The two keys are namespaced (`login` and `login:<address>`), so a noisy
 * target cannot exhaust another operation's budget.
 */

/** Per-caller-IP operation budget per minute window. */
export const OPERATION_BUDGET = 240;

/** High global safety-valve ceiling across all callers combined. */
export const GLOBAL_EMERGENCY_BUDGET = 5000;

/** The budget one target gets within an operation. */
export const DEFAULT_TARGET_BUDGET = 12;

/** How long a budget lasts. */
const WINDOW_MS = 60_000;

/**
 * How often the expired rows are swept.
 *
 * The table is keyed by operation *and* target, and a target is an email
 * address, so a credential-stuffing run that uses a fresh address per
 * attempt would otherwise add one permanent row per attempt. Sweeping
 * removes the rows whose window has passed.
 */
const SWEEP_INTERVAL_MS = 60_000;

/** When the last sweep ran, per process. */
let lastSweep = 0;

/**
 * Removes the rows whose window has passed.
 *
 * Exported so the sweep can be exercised directly and so a caller can sweep
 * on a schedule of its own.
 */
export function sweepExpiredThrottleRows(now = Date.now()): number {
  const db = openDb();
  const result = db.prepare("DELETE FROM auth_throttle WHERE reset_at <= ?").run(now);
  lastSweep = now;
  return Number(result.changes ?? 0);
}

/**
 * Consumes one attempt from an operation's budget, and from a target's.
 *
 * Throws a `429` when either budget is exhausted.
 */
export function throttle(
  operation: string,
  target?: string,
  targetLimit: number = DEFAULT_TARGET_BUDGET,
  callerIp?: string | null,
): void {
  const now = Date.now();
  const db = openDb();

  // A sweep is a write, so it runs at most once per interval per process.
  // The counters themselves are correct without it; the sweep only keeps the
  // table from growing without bound.
  if (now - lastSweep >= SWEEP_INTERVAL_MS) {
    try {
      sweepExpiredThrottleRows(now);
    } catch {
      // A failed sweep must not refuse the request it was protecting.
    }
  }

  const consume = db.prepare(`
    INSERT INTO auth_throttle (key, n, reset_at) VALUES (?, 1, ?)
    ON CONFLICT(key) DO UPDATE SET
      n = CASE WHEN auth_throttle.reset_at <= ? THEN 1 ELSE auth_throttle.n + 1 END,
      reset_at = CASE WHEN auth_throttle.reset_at <= ? THEN excluded.reset_at ELSE auth_throttle.reset_at END
    RETURNING n
  `);

  function allow(key: string, allowance: number): boolean {
    const row = consume.get(key, now + WINDOW_MS, now, now) as { n: number } | undefined;
    return Number(row?.n ?? allowance + 1) <= allowance;
  }

  const scopedOp = callerIp ? `${operation}:ip:${callerIp}` : null;
  if (
    !allow(operation, GLOBAL_EMERGENCY_BUDGET) ||
    (scopedOp && !allow(scopedOp, OPERATION_BUDGET)) ||
    (target && !allow(`${operation}:${target}`, targetLimit))
  ) {
    throw new RequestError(429, "Too many attempts");
  }
}
