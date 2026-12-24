import {
  type Prisma,
  SCHEDULE_ROLLOUT_NOTE,
  type Schedule,
  type ScheduleOutcome,
  type ScheduleRunState,
  getScheduleSettings,
  nextOccurrence,
  prisma,
  serialize,
} from "@magnemite/db";
import { bus } from "../bus.js";
import { log } from "../log.js";
import { getConnection, sendTo } from "../registry.js";
import { agentUpdateInFlight } from "./agentRelease.js";
import { cacheVersion } from "./artifacts.js";
import { execOnDevice } from "./deviceCommands.js";
import { announceScheduleFailed } from "./fleetEvents.js";
import { getMonitorSettings } from "./hubSettings.js";
import { ACTIVE_STATES, cancelActiveJobs } from "./jobs.js";
import { inMaintenance } from "./maintenance.js";
import {
  CONVERGE_STALE_MS,
  addInstances,
  clampError,
  convergeHost,
  setInstanceCount,
} from "./redroid.js";
import { createRollout } from "./rollouts.js";
import { nudge } from "./scheduler.js";
import {
  REBOOT_BATCH_DELAY_MS,
  REBOOT_BATCH_SIZE,
  RUN_DEADLINE_MS,
  SHELL_POOL_SIZE,
  clampRunOutput,
  computeInstanceTarget,
  decideFiring,
  dropDowngrades,
  failureIsNews,
  formatRunSummary,
  resolveNeverWidens,
  settleRun,
} from "./scheduleRules.js";
import { compareVersions } from "./sources/types.js";

/**
 * Schedules loop & executors.
 *
 * Runs on its own 5-second interval — deliberately separate from `scheduler.ts`
 * so a long monitoring evaluation cannot delay a due schedule, and so
 * `schedules.ts` can call `nudge()` without creating an import cycle.
 */

const POLL_MS = 5_000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const RUN_RETENTION_DAYS = 30;
const PRUNE_BATCH = 500;

const hubStartedAt = Date.now();
let timer: NodeJS.Timeout | null = null;
let running = false;
let lastPruneAt = 0;

type ActiveRun = {
  runId: string;
  abort: AbortController;
  deadline: number;
};

/** Currently executing runs, keyed by `scheduleId` so a schedule never overlaps itself. */
const activeBySchedule = new Map<string, ActiveRun>();
const activeByRunId = new Map<string, { scheduleId: string; active: ActiveRun }>();

export function startSchedules(): void {
  if (timer) return;
  timer = setInterval(() => void tick(), POLL_MS);
  log.info("schedules loop started");
  void tick();
}

export function stopSchedules(): void {
  if (timer) clearInterval(timer);
  timer = null;
  for (const entry of activeBySchedule.values()) {
    entry.abort.abort("hub shutting down");
  }
}

/**
 * Any run still marked RUNNING at boot belonged to a hub process that is gone.
 * Mark it FAILED and never retry — shell commands are not idempotent, and the
 * agent finishes whatever it already received.
 */
export async function reapOrphanedScheduleRuns(): Promise<number> {
  const result = await prisma.scheduleRun.updateMany({
    where: { state: "RUNNING" },
    data: {
      state: "FAILED",
      finishedAt: new Date(),
      error: "Hub restarted while this run was in progress.",
    },
  });
  if (result.count > 0) {
    log.warn({ count: result.count }, "reaped orphaned schedule runs");
  }
  return result.count;
}

function isUniqueError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2002"
  );
}

function buildSpecSnapshot(schedule: Schedule): Prisma.InputJsonValue {
  return serialize({
    appliesTo: schedule.appliesTo,
    action: schedule.action,
    command: schedule.command,
    timeoutSeconds: schedule.timeoutSeconds,
    count: schedule.count,
    deployMode: schedule.deployMode,
    appVersionId: schedule.appVersionId,
    appTargetId: schedule.appTargetId,
    forceClean: schedule.forceClean,
    target: schedule.target,
    groupId: schedule.groupId,
    hostId: schedule.hostId,
    deviceIds: schedule.deviceIds,
    cron: schedule.cron,
    runAt: schedule.runAt,
    timezone: schedule.timezone,
  }) as Prisma.InputJsonValue;
}

function computeNextAfter(schedule: Schedule, after: Date): Date | null {
  if (!schedule.cron) return null;
  return nextOccurrence({ kind: "cron", cron: schedule.cron, timezone: schedule.timezone }, after);
}

async function advanceCursor(schedule: Schedule, due: Date, now: Date): Promise<void> {
  const next = computeNextAfter(schedule, now.getTime() > due.getTime() ? now : due);
  // Compare-and-set on `nextRunAt`: if an operator edited the schedule from the
  // dashboard while we were claiming it, leave their new cursor intact.
  await prisma.schedule.updateMany({
    where: { id: schedule.id, nextRunAt: due },
    data: { nextRunAt: next, lastRunAt: now },
  });
}

async function pruneOldRuns(now: Date): Promise<void> {
  if (now.getTime() - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now.getTime();
  const cutoff = new Date(now.getTime() - RUN_RETENTION_DAYS * 86_400_000);
  try {
    const old = await prisma.scheduleRun.findMany({
      where: { startedAt: { lt: cutoff }, state: { not: "RUNNING" } },
      select: { id: true },
      take: PRUNE_BATCH,
    });
    if (old.length === 0) return;
    const deleted = await prisma.scheduleRun.deleteMany({
      where: { id: { in: old.map((r) => r.id) } },
    });
    log.info({ deleted: deleted.count }, "pruned old schedule runs");
  } catch (err) {
    log.warn({ err }, "failed to prune old schedule runs");
  }
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    await pruneOldRuns(now);

    // Abort any run past its 30-minute deadline.
    for (const active of activeBySchedule.values()) {
      if (now.getTime() >= active.deadline && !active.abort.signal.aborted) {
        active.abort.abort("deadline");
      }
    }

    const due = await prisma.schedule.findMany({
      where: { enabled: true, nextRunAt: { lte: now } },
      orderBy: { nextRunAt: "asc" },
      take: 50,
    });
    if (due.length === 0) return;

    const [monitor, scheduleSettings] = await Promise.all([
      getMonitorSettings(),
      getScheduleSettings(),
    ]);

    for (const schedule of due) {
      const dueAt = schedule.nextRunAt;
      if (!dueAt) continue;

      const decision = decideFiring({
        dueAt,
        now,
        hubStartedAt,
        startupGraceSeconds: monitor.startupGraceSeconds,
        paused: scheduleSettings.paused,
      });

      if (decision === "hold") continue;

      if (decision === "missed") {
        await recordNonRunningClaim(schedule, dueAt, now, "MISSED", "Missed while hub was offline");
        continue;
      }

      if (decision === "paused") {
        await recordNonRunningClaim(schedule, dueAt, now, "SKIPPED", "Schedules are paused");
        continue;
      }

      if (activeBySchedule.has(schedule.id)) {
        await recordNonRunningClaim(
          schedule,
          dueAt,
          now,
          "SKIPPED",
          "Previous run is still in progress",
        );
        continue;
      }

      // Claim by inserting ScheduleRun with unique `(scheduleId, dueAt)`.
      let runId: string;
      try {
        const created = await prisma.scheduleRun.create({
          data: {
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            spec: buildSpecSnapshot(schedule),
            dueAt,
            state: "RUNNING",
          },
          select: { id: true },
        });
        runId = created.id;
      } catch (err) {
        if (isUniqueError(err)) {
          // Already claimed — just advance the cursor.
          await advanceCursor(schedule, dueAt, now);
          continue;
        }
        throw err;
      }

      await advanceCursor(schedule, dueAt, now);
      launchExecution(schedule, runId);
    }
  } catch (err) {
    log.error({ err }, "schedules tick failed");
  } finally {
    running = false;
  }
}

async function recordNonRunningClaim(
  schedule: Schedule,
  dueAt: Date,
  now: Date,
  state: "MISSED" | "SKIPPED",
  summary: string,
): Promise<void> {
  const prevState = await lastSettledState(schedule.id);
  let runId: string | null = null;
  try {
    const created = await prisma.scheduleRun.create({
      data: {
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        spec: buildSpecSnapshot(schedule),
        dueAt,
        state,
        startedAt: now,
        finishedAt: now,
        summary,
      },
      select: { id: true },
    });
    runId = created.id;
  } catch (err) {
    if (!isUniqueError(err)) throw err;
  }

  await advanceCursor(schedule, dueAt, now);

  if (runId) {
    bus.publish({ kind: "schedule", scheduleId: schedule.id, runId });
    if (schedule.notifyOnFailure && failureIsNews(state, prevState)) {
      announceScheduleFailed({
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        runId,
        state,
        summary,
        error: null,
      });
    }
  }
}

async function lastSettledState(
  scheduleId: string,
  excludeRunId?: string,
): Promise<ScheduleRunState | null> {
  const prev = await prisma.scheduleRun.findFirst({
    where: {
      scheduleId,
      state: { not: "RUNNING" },
      ...(excludeRunId ? { id: { not: excludeRunId } } : {}),
    },
    orderBy: { startedAt: "desc" },
    select: { state: true },
  });
  return prev?.state ?? null;
}

/**
 * Trigger a schedule immediately ("Run now"). Returns `{ runId }` right away;
 * execution proceeds asynchronously so callers never hold an HTTP request open.
 */
export async function runScheduleNow(
  scheduleId: string,
  actor?: { requestedById?: string | null; requestedByEmail?: string | null },
): Promise<{ runId: string }> {
  const schedule = await prisma.schedule.findUnique({ where: { id: scheduleId } });
  if (!schedule) throw new Error("Schedule not found.");
  if (activeBySchedule.has(schedule.id)) {
    const err = new Error("This schedule already has a run in progress.");
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }

  const created = await prisma.scheduleRun.create({
    data: {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      spec: buildSpecSnapshot(schedule),
      dueAt: null,
      state: "RUNNING",
      requestedById: actor?.requestedById ?? null,
      requestedByEmail: actor?.requestedByEmail ?? null,
    },
    select: { id: true },
  });

  await prisma.schedule.update({
    where: { id: schedule.id },
    data: { lastRunAt: new Date() },
  });

  launchExecution(schedule, created.id);
  return { runId: created.id };
}

/**
 * Request an in-flight run to stop. Only aborts in memory (zero DB write here)
 * so the owning promise settles the run cleanly without MariaDB 1020 lock
 * conflicts.
 */
export function stopScheduleRun(runId: string): boolean {
  const entry = activeByRunId.get(runId);
  if (!entry) return false;
  entry.active.abort.abort("stopped");
  return true;
}

/** Abort any running execution for a schedule before deleting it. */
export function stopActiveForSchedule(scheduleId: string): boolean {
  const active = activeBySchedule.get(scheduleId);
  if (!active) return false;
  active.abort.abort("stopped");
  return true;
}

function launchExecution(schedule: Schedule, runId: string): void {
  const active: ActiveRun = {
    runId,
    abort: new AbortController(),
    deadline: Date.now() + RUN_DEADLINE_MS,
  };
  activeBySchedule.set(schedule.id, active);
  activeByRunId.set(runId, { scheduleId: schedule.id, active });
  bus.publish({ kind: "schedule", scheduleId: schedule.id, runId });

  void executeRun(schedule, runId, active).finally(() => {
    activeBySchedule.delete(schedule.id);
    activeByRunId.delete(runId);
  });
}

// ---------------------------------------------------------------------------
// Target resolution & per-action execution
// ---------------------------------------------------------------------------

type TargetDevice = {
  id: string;
  name: string;
  kind: "BOX" | "HOST";
  approved: boolean;
  maintenanceUntil: Date | null;
};

async function resolveTargetDevices(
  schedule: Schedule,
): Promise<
  { ok: true; devices: TargetDevice[] } | { ok: false; kind: "failed" | "skipped"; message: string }
> {
  if (schedule.target === "GROUP") {
    if (!schedule.groupId) {
      return { ok: false, kind: "failed", message: "Target group is missing." };
    }
    const devices = await prisma.device.findMany({
      where: { kind: schedule.appliesTo, approved: true, groupId: schedule.groupId },
      select: { id: true, name: true, kind: true, approved: true, maintenanceUntil: true },
      orderBy: { name: "asc" },
    });
    if (!resolveNeverWidens(devices)) {
      return { ok: false, kind: "skipped", message: "Group has no approved devices." };
    }
    return { ok: true, devices };
  }

  if (schedule.target === "HOST") {
    if (!schedule.hostId) {
      return { ok: false, kind: "failed", message: "Target host is missing." };
    }
    if (schedule.appliesTo === "HOST") {
      const host = await prisma.device.findUnique({
        where: { id: schedule.hostId },
        select: { id: true, name: true, kind: true, approved: true, maintenanceUntil: true },
      });
      if (!host || host.kind !== "HOST") {
        return { ok: false, kind: "failed", message: "Target host no longer exists." };
      }
      return { ok: true, devices: [host] };
    }
    // BOXes hosted on this Redroid machine.
    const instances = await prisma.redroidInstance.findMany({
      where: {
        hostId: schedule.hostId,
        present: true,
        device: { kind: "BOX", approved: true },
      },
      select: {
        device: {
          select: { id: true, name: true, kind: true, approved: true, maintenanceUntil: true },
        },
      },
      orderBy: { index: "asc" },
    });
    const devices = instances.map((i) => i.device).filter((d): d is TargetDevice => d !== null);
    if (!resolveNeverWidens(devices)) {
      return { ok: false, kind: "skipped", message: "Host has no approved containers." };
    }
    return { ok: true, devices };
  }

  if (schedule.target === "DEVICES") {
    const rawIds = Array.isArray(schedule.deviceIds)
      ? schedule.deviceIds.filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    if (rawIds.length === 0) {
      return { ok: false, kind: "skipped", message: "No devices selected." };
    }
    const devices = await prisma.device.findMany({
      where: { kind: schedule.appliesTo, approved: true, id: { in: rawIds } },
      select: { id: true, name: true, kind: true, approved: true, maintenanceUntil: true },
      orderBy: { name: "asc" },
    });
    if (!resolveNeverWidens(devices)) {
      return { ok: false, kind: "skipped", message: "None of the selected devices exist anymore." };
    }
    return { ok: true, devices };
  }

  // FLEET
  const devices = await prisma.device.findMany({
    where: {
      kind: schedule.appliesTo,
      ...(schedule.appliesTo === "BOX" ? { approved: true } : {}),
    },
    select: { id: true, name: true, kind: true, approved: true, maintenanceUntil: true },
    orderBy: { name: "asc" },
  });
  if (!resolveNeverWidens(devices)) {
    return {
      ok: false,
      kind: "skipped",
      message: schedule.appliesTo === "HOST" ? "No hosts enrolled." : "No approved boxes in fleet.",
    };
  }
  return { ok: true, devices };
}

async function recordTarget(
  scheduleId: string,
  runId: string,
  entry: {
    deviceId: string | null;
    deviceName: string;
    outcome: ScheduleOutcome;
    output?: string | null;
    error?: string | null;
    hard?: boolean;
  },
): Promise<void> {
  await prisma.scheduleRunTarget.create({
    data: {
      runId,
      deviceId: entry.deviceId,
      deviceName: entry.deviceName,
      outcome: entry.outcome,
      output: entry.output ?? null,
      error: entry.error ? clampError(entry.error) : null,
      hard: entry.hard ?? false,
    },
  });
  bus.publish({ kind: "schedule", scheduleId, runId });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function executeRun(schedule: Schedule, runId: string, active: ActiveRun): Promise<void> {
  const outcomes: ScheduleOutcome[] = [];
  let runError: string | null = null;
  let summaryOverride: string | null = null;
  let rolloutId: string | null = null;
  let emptySkipped = false;

  try {
    if (
      schedule.action === "SET_INSTANCES" ||
      schedule.action === "ADD_INSTANCES" ||
      schedule.action === "REMOVE_INSTANCES"
    ) {
      const res = await runInstancesAction(schedule, runId, outcomes);
      runError = res.runError;
      summaryOverride = res.summary;
    } else if (schedule.action === "DEPLOY") {
      const res = await runDeployAction(schedule, runId, outcomes);
      runError = res.runError;
      summaryOverride = res.summary;
      rolloutId = res.rolloutId;
      emptySkipped = res.emptySkipped;
    } else if (schedule.action === "REBOOT") {
      const res = await runRebootAction(schedule, runId, active, outcomes);
      runError = res.runError;
      summaryOverride = res.summary;
      emptySkipped = res.emptySkipped;
    } else if (schedule.action === "SHELL") {
      const res = await runShellAction(schedule, runId, active, outcomes);
      runError = res.runError;
      summaryOverride = res.summary;
      emptySkipped = res.emptySkipped;
    }
  } catch (err) {
    runError = err instanceof Error ? err.message : String(err);
    log.error({ err, scheduleId: schedule.id, runId }, "schedule execution failed");
  }

  const abortedReason = active.abort.signal.aborted ? String(active.abort.signal.reason ?? "") : "";
  const stopped = abortedReason === "stopped";
  const deadlineHit = abortedReason === "deadline";

  const state = settleRun(outcomes, { runError, stopped, emptySkipped });
  const baseSummary = summaryOverride ?? formatRunSummary(outcomes);
  const summary = deadlineHit ? `${baseSummary} (deadline reached)` : baseSummary;

  const prevState = await lastSettledState(schedule.id, runId);

  await prisma.scheduleRun.update({
    where: { id: runId },
    data: {
      state,
      finishedAt: new Date(),
      summary,
      error: runError ? clampError(runError) : null,
      rolloutId,
    },
  });

  bus.publish({ kind: "schedule", scheduleId: schedule.id, runId });

  if (schedule.notifyOnFailure && failureIsNews(state, prevState)) {
    announceScheduleFailed({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      runId,
      state,
      summary,
      error: runError,
    });
  }
}

async function runShellAction(
  schedule: Schedule,
  runId: string,
  active: ActiveRun,
  outcomes: ScheduleOutcome[],
): Promise<{ runError: string | null; summary: string | null; emptySkipped: boolean }> {
  const command = schedule.command?.trim();
  if (!command)
    return { runError: "Schedule has no shell command.", summary: null, emptySkipped: false };
  const timeoutSeconds = schedule.timeoutSeconds ?? 60;

  const resolved = await resolveTargetDevices(schedule);
  if (!resolved.ok) {
    return {
      runError: resolved.kind === "failed" ? resolved.message : null,
      summary: resolved.message,
      emptySkipped: resolved.kind === "skipped",
    };
  }

  let cursor = 0;
  const devices = resolved.devices;

  const worker = async () => {
    while (cursor < devices.length) {
      const idx = cursor;
      cursor += 1;
      const device = devices[idx]!;

      if (active.abort.signal.aborted) {
        const reason =
          String(active.abort.signal.reason ?? "") === "deadline" ? "deadline" : "stopped";
        outcomes.push("SKIPPED");
        await recordTarget(schedule.id, runId, {
          deviceId: device.id,
          deviceName: device.name,
          outcome: "SKIPPED",
          error: reason,
        });
        continue;
      }

      if (device.kind === "BOX" && inMaintenance(device)) {
        outcomes.push("MAINTENANCE");
        await recordTarget(schedule.id, runId, {
          deviceId: device.id,
          deviceName: device.name,
          outcome: "MAINTENANCE",
        });
        continue;
      }

      try {
        const result = await execOnDevice(device.id, command, timeoutSeconds);
        const outcome: ScheduleOutcome = result.ok ? "OK" : "FAILED";
        outcomes.push(outcome);
        await recordTarget(schedule.id, runId, {
          deviceId: device.id,
          deviceName: device.name,
          outcome,
          output: clampRunOutput(result.output, result.ok),
          error: result.error,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const outcome: ScheduleOutcome = msg === "device is offline" ? "OFFLINE" : "FAILED";
        outcomes.push(outcome);
        await recordTarget(schedule.id, runId, {
          deviceId: device.id,
          deviceName: device.name,
          outcome,
          error: outcome === "OFFLINE" ? null : msg,
        });
      }
    }
  };

  const workers = Array.from({ length: Math.min(SHELL_POOL_SIZE, devices.length) }, () => worker());
  await Promise.all(workers);
  return { runError: null, summary: null, emptySkipped: false };
}

async function runRebootAction(
  schedule: Schedule,
  runId: string,
  active: ActiveRun,
  outcomes: ScheduleOutcome[],
): Promise<{ runError: string | null; summary: string | null; emptySkipped: boolean }> {
  if (schedule.appliesTo !== "BOX") {
    return {
      runError: "Scheduled reboots are only allowed on boxes, never on Linux hosts.",
      summary: null,
      emptySkipped: false,
    };
  }

  const resolved = await resolveTargetDevices(schedule);
  if (!resolved.ok) {
    return {
      runError: resolved.kind === "failed" ? resolved.message : null,
      summary: resolved.message,
      emptySkipped: resolved.kind === "skipped",
    };
  }

  const devices = resolved.devices.filter((d) => d.kind === "BOX");
  const activeJobRows = await prisma.job.findMany({
    where: { deviceId: { in: devices.map((d) => d.id) }, state: { in: ACTIVE_STATES } },
    select: { deviceId: true },
  });
  const activeJobDevices = new Set(activeJobRows.map((r) => r.deviceId));

  let sentInBatch = 0;

  for (const device of devices) {
    if (active.abort.signal.aborted) {
      const reason =
        String(active.abort.signal.reason ?? "") === "deadline" ? "deadline" : "stopped";
      outcomes.push("SKIPPED");
      await recordTarget(schedule.id, runId, {
        deviceId: device.id,
        deviceName: device.name,
        outcome: "SKIPPED",
        error: reason,
      });
      continue;
    }

    if (inMaintenance(device)) {
      outcomes.push("MAINTENANCE");
      await recordTarget(schedule.id, runId, {
        deviceId: device.id,
        deviceName: device.name,
        outcome: "MAINTENANCE",
      });
      continue;
    }

    const conn = getConnection(device.id);
    if (!conn) {
      outcomes.push("OFFLINE");
      await recordTarget(schedule.id, runId, {
        deviceId: device.id,
        deviceName: device.name,
        outcome: "OFFLINE",
      });
      continue;
    }

    const isBusy =
      activeJobDevices.has(device.id) ||
      Boolean(conn.currentJobId) ||
      agentUpdateInFlight(conn) ||
      Boolean(conn.pushingConfig);
    if (isBusy) {
      outcomes.push("BUSY");
      await recordTarget(schedule.id, runId, {
        deviceId: device.id,
        deviceName: device.name,
        outcome: "BUSY",
        error: "Device is busy with an install, agent update, or config push.",
      });
      continue;
    }

    const sent = sendTo(device.id, { type: "reboot" });
    if (!sent) {
      outcomes.push("OFFLINE");
      await recordTarget(schedule.id, runId, {
        deviceId: device.id,
        deviceName: device.name,
        outcome: "OFFLINE",
      });
      continue;
    }

    outcomes.push("OK");
    await recordTarget(schedule.id, runId, {
      deviceId: device.id,
      deviceName: device.name,
      outcome: "OK",
      hard: true,
    });

    sentInBatch += 1;
    if (sentInBatch >= REBOOT_BATCH_SIZE) {
      sentInBatch = 0;
      await sleep(REBOOT_BATCH_DELAY_MS, active.abort.signal);
    }
  }

  return { runError: null, summary: null, emptySkipped: false };
}

async function runInstancesAction(
  schedule: Schedule,
  runId: string,
  outcomes: ScheduleOutcome[],
): Promise<{ runError: string | null; summary: string | null }> {
  if (!schedule.hostId) return { runError: "Target host is missing.", summary: null };
  if (schedule.count === null || schedule.count === undefined) {
    return { runError: "Instance count is missing.", summary: null };
  }

  const hostDevice = await prisma.device.findUnique({
    where: { id: schedule.hostId },
    include: {
      redroidHost: {
        include: {
          instances: {
            where: { present: true },
            orderBy: { index: "asc" },
            include: { device: { select: { id: true, name: true, maintenanceUntil: true } } },
          },
        },
      },
    },
  });

  if (!hostDevice || hostDevice.kind !== "HOST" || !hostDevice.redroidHost) {
    return { runError: "Target Redroid host was not found.", summary: null };
  }
  const rh = hostDevice.redroidHost;
  if (!rh.adoptedAt) {
    return { runError: `Host "${hostDevice.name}" has not been adopted yet.`, summary: null };
  }
  if (rh.convergingSince && Date.now() - rh.convergingSince.getTime() < CONVERGE_STALE_MS) {
    return {
      runError: `Host "${hostDevice.name}" is already converging — skipped to avoid rewriting compose mid-flight.`,
      summary: null,
    };
  }

  const currentCount = rh.instances.length;
  const calc = computeInstanceTarget(
    schedule.action as "SET_INSTANCES" | "ADD_INSTANCES" | "REMOVE_INSTANCES",
    currentCount,
    schedule.count,
  );
  if (!calc.ok) return { runError: calc.error, summary: null };

  // Refuse before writing any row if scaling down would remove a box in maintenance.
  if (calc.nextCount < currentCount) {
    const doomed = rh.instances.slice(calc.nextCount);
    const parked = doomed.filter((inst) => inst.device && inMaintenance(inst.device));
    if (parked.length > 0) {
      const names = parked.map((p) => p.device?.name ?? `#${p.index}`).join(", ");
      return {
        runError: `Refused: removing instances would drop box(es) in maintenance (${names}).`,
        summary: null,
      };
    }
  }

  let removedDeviceIds: string[] = [];
  if (schedule.action === "ADD_INSTANCES") {
    await addInstances(hostDevice.id, schedule.count, null);
  } else {
    const res = await setInstanceCount(hostDevice.id, calc.nextCount);
    removedDeviceIds = res.removedDeviceIds;
  }

  if (removedDeviceIds.length > 0) {
    await cancelActiveJobs(removedDeviceIds);
  }

  const converge = await convergeHost(hostDevice.id);
  const note = converge.sent
    ? `${currentCount} → ${calc.nextCount} containers (converge sent)`
    : `${currentCount} → ${calc.nextCount} containers (host offline — will converge on reconnect)`;

  outcomes.push("OK");
  await recordTarget(schedule.id, runId, {
    deviceId: hostDevice.id,
    deviceName: hostDevice.name,
    outcome: "OK",
    output: note,
  });

  return { runError: null, summary: note };
}

async function runDeployAction(
  schedule: Schedule,
  runId: string,
  outcomes: ScheduleOutcome[],
): Promise<{
  runError: string | null;
  summary: string | null;
  rolloutId: string | null;
  emptySkipped: boolean;
}> {
  const note = `${SCHEDULE_ROLLOUT_NOTE}${schedule.name}`;

  // Skip if a previous rollout from this same schedule is still active.
  const activeRollout = await prisma.rollout.findFirst({
    where: {
      note,
      status: { in: ["PENDING", "CANARY", "SOAKING", "RUNNING", "PAUSED"] },
    },
    select: { id: true, status: true },
  });
  if (activeRollout) {
    return {
      runError: null,
      summary: `Skipped — previous rollout ${activeRollout.id} is still ${activeRollout.status.toLowerCase()}.`,
      rolloutId: activeRollout.id,
      emptySkipped: true,
    };
  }

  // Resolve target version (PINNED or LATEST approved).
  let version = null as null | {
    id: string;
    version: string;
    status: string;
    appTarget: {
      id: string;
      packageName: string;
      displayName: string;
      canaryCount: number;
      soakMinutes: number;
      maxConcurrency: number | null;
      maxAttempts: number;
      retryBackoffSeconds: number;
    };
  };

  if (schedule.deployMode === "PINNED") {
    if (!schedule.appVersionId) {
      return {
        runError: "Pinned build no longer exists (appVersionId is null).",
        summary: null,
        rolloutId: null,
        emptySkipped: false,
      };
    }
    version = await prisma.appVersion.findUnique({
      where: { id: schedule.appVersionId },
      select: {
        id: true,
        version: true,
        status: true,
        appTarget: {
          select: {
            id: true,
            packageName: true,
            displayName: true,
            canaryCount: true,
            soakMinutes: true,
            maxConcurrency: true,
            maxAttempts: true,
            retryBackoffSeconds: true,
          },
        },
      },
    });
    if (!version) {
      return {
        runError: "Pinned build was deleted.",
        summary: null,
        rolloutId: null,
        emptySkipped: false,
      };
    }
  } else {
    if (!schedule.appTargetId) {
      return {
        runError: "App target no longer exists (appTargetId is null).",
        summary: null,
        rolloutId: null,
        emptySkipped: false,
      };
    }
    const candidates = await prisma.appVersion.findMany({
      where: {
        appTargetId: schedule.appTargetId,
        approved: true,
        status: { in: ["DISCOVERED", "CACHING", "READY"] },
      },
      select: {
        id: true,
        version: true,
        status: true,
        appTarget: {
          select: {
            id: true,
            packageName: true,
            displayName: true,
            canaryCount: true,
            soakMinutes: true,
            maxConcurrency: true,
            maxAttempts: true,
            retryBackoffSeconds: true,
          },
        },
      },
    });
    candidates.sort((a, b) => compareVersions(b.version, a.version));
    version = candidates[0] ?? null;
    if (!version) {
      return {
        runError: null,
        summary: "No approved build available for this app target.",
        rolloutId: null,
        emptySkipped: true,
      };
    }
  }

  if (version.status !== "READY") {
    await cacheVersion(version.id);
  }

  const resolved = await resolveTargetDevices(schedule);
  if (!resolved.ok) {
    return {
      runError: resolved.kind === "failed" ? resolved.message : null,
      summary: resolved.message,
      rolloutId: null,
      emptySkipped: resolved.kind === "skipped",
    };
  }

  const deviceIds = resolved.devices.map((d) => d.id);
  const [pkgRows, activeSameApp] = await Promise.all([
    prisma.devicePackage.findMany({
      where: {
        deviceId: { in: deviceIds },
        packageName: version.appTarget.packageName,
        installed: true,
      },
      select: { deviceId: true, versionName: true },
    }),
    prisma.job.findMany({
      where: {
        deviceId: { in: deviceIds },
        state: { in: ["QUEUED", ...ACTIVE_STATES] },
        rollout: { appVersion: { appTargetId: version.appTarget.id } },
      },
      select: { deviceId: true },
    }),
  ]);

  const installedByDevice = new Map(pkgRows.map((p) => [p.deviceId, p.versionName]));
  const busySameApp = new Set(activeSameApp.map((j) => j.deviceId));

  const eligibleForCheck: { device: TargetDevice; installedVersion: string | null }[] = [];
  for (const device of resolved.devices) {
    if (inMaintenance(device)) {
      outcomes.push("MAINTENANCE");
      await recordTarget(schedule.id, runId, {
        deviceId: device.id,
        deviceName: device.name,
        outcome: "MAINTENANCE",
      });
      continue;
    }
    if (busySameApp.has(device.id)) {
      outcomes.push("BUSY");
      await recordTarget(schedule.id, runId, {
        deviceId: device.id,
        deviceName: device.name,
        outcome: "BUSY",
        error: "Active install job already queued for this app.",
      });
      continue;
    }
    eligibleForCheck.push({
      device,
      installedVersion: installedByDevice.get(device.id) ?? null,
    });
  }

  // Never downgrade a box on a newer version.
  const { kept, dropped } = dropDowngrades(eligibleForCheck, version.version, compareVersions);
  for (const item of dropped) {
    outcomes.push("SKIPPED");
    await recordTarget(schedule.id, runId, {
      deviceId: item.device.id,
      deviceName: item.device.name,
      outcome: "SKIPPED",
      error: `Already on newer version ${item.installedVersion} (refusing downgrade to ${version.version}).`,
    });
  }

  const finalIds = kept.map((k) => k.device.id);
  if (!resolveNeverWidens(finalIds)) {
    return {
      runError: null,
      summary: `Skipped — no eligible boxes to deploy ${version.appTarget.displayName} ${version.version}.`,
      rolloutId: null,
      emptySkipped: true,
    };
  }

  const rollout = await createRollout({
    appVersionId: version.id,
    deviceIds: finalIds,
    dropParked: true,
    mode: "MANUAL",
    forceClean: schedule.forceClean,
    canaryCount: version.appTarget.canaryCount,
    soakMinutes: version.appTarget.soakMinutes,
    maxConcurrency: version.appTarget.maxConcurrency,
    maxAttempts: version.appTarget.maxAttempts,
    retryBackoffSeconds: version.appTarget.retryBackoffSeconds,
    skipUpToDate: true,
    createdById: schedule.createdById,
    note,
  });
  nudge();

  for (const item of kept) {
    outcomes.push("OK");
    await recordTarget(schedule.id, runId, {
      deviceId: item.device.id,
      deviceName: item.device.name,
      outcome: "OK",
      output: `Queued in rollout ${rollout.id} (${version.appTarget.displayName} ${version.version})`,
    });
  }

  return {
    runError: null,
    summary: `Started rollout for ${version.appTarget.displayName} ${version.version} (${rollout.jobs.length} boxes)`,
    rolloutId: rollout.id,
    emptySkipped: false,
  };
}
