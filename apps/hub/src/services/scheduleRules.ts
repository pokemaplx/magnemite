import type { ScheduleAction, ScheduleOutcome, ScheduleRunState } from "@magnemite/db";

/**
 * Pure decision & settlement rules for Schedules.
 *
 * Kept free of Prisma and sockets so every refusal (misfire grace, startup
 * hold, empty targets never widening, no downgrades, instance bounds, failure
 * deduplication) can be unit-tested deterministically.
 */

export const MISFIRE_GRACE_MS = 15 * 60 * 1000;
export const RUN_DEADLINE_MS = 30 * 60 * 1000;
export const REBOOT_BATCH_SIZE = 10;
export const REBOOT_BATCH_DELAY_MS = 5_000;
export const SHELL_POOL_SIZE = 8;
export const MAX_INSTANCES_PER_HOST = 64;

export type FiringDecision = "hold" | "run" | "missed" | "paused";

/**
 * Decides what the loop should do with a due schedule (`dueAt <= now`):
 *  - During startup hold (hub just booted under `tsx watch` or deploy), wait
 *    without firing or marking missed (unless already past MISFIRE_GRACE_MS).
 *  - Past `MISFIRE_GRACE_MS` (15 min): record one `MISSED` run and advance the
 *    cursor — a missed firing NEVER runs late.
 *  - Global pause on: record `SKIPPED` ("paused") and advance.
 *  - Otherwise: claim and run.
 */
export function decideFiring(input: {
  dueAt: Date;
  now: Date;
  hubStartedAt: number;
  startupGraceSeconds: number;
  paused: boolean;
}): FiringDecision {
  const lagMs = input.now.getTime() - input.dueAt.getTime();
  if (lagMs > MISFIRE_GRACE_MS) return "missed";

  const uptimeMs = input.now.getTime() - input.hubStartedAt;
  if (uptimeMs < input.startupGraceSeconds * 1000) return "hold";

  if (input.paused) return "paused";
  return "run";
}

/**
 * Computes the final verdict for a run from its per-target outcomes.
 *
 * - `STOPPED` if aborted by an operator.
 * - `FAILED` if a top-level run error occurred or zero targets succeeded
 *   (including "every box was offline" when targets existed).
 * - `SKIPPED` when no targets were eligible at all (e.g. empty group or all
 *   skipped before dispatch).
 * - `PARTIAL` when both `FAILED` and `OK` occurred.
 * - `DONE` otherwise (`OFFLINE` / `MAINTENANCE` / `BUSY` alone do NOT make
 *   a run PARTIAL when at least one target succeeded).
 */
export function settleRun(
  outcomes: readonly ScheduleOutcome[],
  opts?: { runError?: string | null; stopped?: boolean; emptySkipped?: boolean },
): ScheduleRunState {
  if (opts?.stopped) return "STOPPED";
  if (opts?.runError) return "FAILED";
  if (opts?.emptySkipped && outcomes.length === 0) return "SKIPPED";
  if (outcomes.length === 0) return "SKIPPED";

  let ok = 0;
  let failed = 0;
  for (const outcome of outcomes) {
    if (outcome === "OK") ok += 1;
    else if (outcome === "FAILED") failed += 1;
  }

  if (ok === 0) {
    // If every single target was explicitly skipped (e.g. all up-to-date or
    // in maintenance on a deploy), treat as SKIPPED rather than FAILED unless
    // something actively failed or everything was offline/busy.
    if (failed === 0 && outcomes.every((o) => o === "SKIPPED" || o === "MAINTENANCE")) {
      return "SKIPPED";
    }
    return "FAILED";
  }
  if (failed > 0) return "PARTIAL";
  return "DONE";
}

const FAILURE_STATES: ReadonlySet<ScheduleRunState> = new Set(["FAILED", "PARTIAL", "MISSED"]);

/**
 * Recurring schedules need memory: only announce a failure when the previous
 * settled run for this schedule was NOT already a failure.
 */
export function failureIsNews(
  current: ScheduleRunState,
  previous: ScheduleRunState | null | undefined,
): boolean {
  if (!FAILURE_STATES.has(current)) return false;
  if (!previous) return true;
  return !FAILURE_STATES.has(previous);
}

/**
 * Explicit guard proving an empty target set is never silently widened to the
 * whole fleet. Returns `null` when nothing matched so the caller records
 * `SKIPPED` instead of calling `createRollout` with an open filter.
 */
export function resolveNeverWidens<T>(resolved: readonly T[]): T[] | null {
  return resolved.length === 0 ? null : [...resolved];
}

/**
 * Computes the desired total container count for host scaling actions, enforcing
 * `0..64` bounds (ADD refuses exceeding 64; REMOVE floors at 0).
 */
export function computeInstanceTarget(
  action: Extract<ScheduleAction, "SET_INSTANCES" | "ADD_INSTANCES" | "REMOVE_INSTANCES">,
  currentCount: number,
  amount: number,
): { ok: true; nextCount: number; delta: number } | { ok: false; error: string } {
  if (!Number.isInteger(amount) || amount < 0) {
    return { ok: false, error: "Instance count must be a non-negative integer." };
  }
  if (action === "SET_INSTANCES") {
    if (amount > MAX_INSTANCES_PER_HOST) {
      return { ok: false, error: `Maximum ${MAX_INSTANCES_PER_HOST} instances per host.` };
    }
    return { ok: true, nextCount: amount, delta: amount - currentCount };
  }
  if (action === "ADD_INSTANCES") {
    if (amount < 1) return { ok: false, error: "Must add at least 1 instance." };
    const next = currentCount + amount;
    if (next > MAX_INSTANCES_PER_HOST) {
      return {
        ok: false,
        error: `Adding ${amount} to ${currentCount} exceeds the ${MAX_INSTANCES_PER_HOST}-instance ceiling.`,
      };
    }
    return { ok: true, nextCount: next, delta: amount };
  }
  // REMOVE_INSTANCES
  if (amount < 1) return { ok: false, error: "Must remove at least 1 instance." };
  const next = Math.max(0, currentCount - amount);
  return { ok: true, nextCount: next, delta: next - currentCount };
}

/**
 * Drops boxes already running a version strictly newer than `targetVersion`,
 * preventing an automated schedule from ever downgrading a device (the agent
 * installs with `pm install -d` and wipes app data on downgrade refusal).
 */
export function dropDowngrades<T extends { installedVersion: string | null }>(
  candidates: readonly T[],
  targetVersion: string,
  compare: (a: string, b: string) => number,
): { kept: T[]; dropped: T[] } {
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const item of candidates) {
    if (item.installedVersion && compare(item.installedVersion, targetVersion) > 0) {
      dropped.push(item);
    } else {
      kept.push(item);
    }
  }
  return { kept, dropped };
}

/**
 * Clamps command output for `@db.Text` storage (MariaDB TEXT caps at 64 KB
 * and throws instead of truncating): 500 chars on success; head + tail up to
 * 4 KB on failure so both the opening error and final stack/exit lines survive.
 */
export function clampRunOutput(text: string | null | undefined, ok: boolean): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (ok) {
    return trimmed.length <= 500 ? trimmed : `${trimmed.slice(0, 499)}…`;
  }
  const max = 4096;
  if (trimmed.length <= max) return trimmed;
  const half = Math.floor((max - 32) / 2);
  return `${trimmed.slice(0, half)}\n… (${trimmed.length - half * 2} chars omitted) …\n${trimmed.slice(-half)}`;
}

export function formatRunSummary(outcomes: readonly ScheduleOutcome[]): string {
  const counts = new Map<ScheduleOutcome, number>();
  for (const o of outcomes) counts.set(o, (counts.get(o) ?? 0) + 1);
  const order: ScheduleOutcome[] = ["OK", "FAILED", "OFFLINE", "MAINTENANCE", "BUSY", "SKIPPED"];
  const parts: string[] = [];
  for (const key of order) {
    const n = counts.get(key) ?? 0;
    if (n > 0) parts.push(`${n} ${key.toLowerCase()}`);
  }
  return parts.join(", ") || "no targets";
}
