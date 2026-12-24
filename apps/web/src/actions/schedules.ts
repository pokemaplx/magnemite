"use server";

import { revalidatePath } from "next/cache";
import {
  type DeviceKind,
  type Prisma,
  type ScheduleAction,
  type ScheduleDeploy,
  type ScheduleTarget,
  localToInstant,
  minIntervalSecondsForAction,
  nextOccurrence,
  prisma,
  updateScheduleSettings,
  validateScheduleMatrix,
  validateSpec,
} from "@magnemite/db";
import { hub } from "@/lib/hub";
import { requireOperator } from "@/lib/session";
import type { ActionState } from "./rollouts";

export type ScheduleInput = {
  id?: string;
  name: string;
  enabled: boolean;
  appliesTo: DeviceKind;
  action: ScheduleAction;
  command: string | null;
  timeoutSeconds: number | null;
  count: number | null;
  deployMode: ScheduleDeploy | null;
  appVersionId: string | null;
  appTargetId: string | null;
  forceClean: boolean;
  target: ScheduleTarget;
  groupId: string | null;
  hostId: string | null;
  deviceIds: string[];
  mode: "cron" | "once";
  cron: string | null;
  /** Local wall-clock YYYY-MM-DDTHH:mm in `timezone`. */
  runAtLocal: string | null;
  timezone: string;
  notifyOnFailure: boolean;
};

/**
 * Single-retry wrapper for MariaDB error 1020 ("Record has changed since last
 * read"), matching `lib/session.ts`.
 */
async function retryOn1020<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("1020") || msg.includes("Record has changed")) {
      return await fn();
    }
    throw err;
  }
}

type ParsedSchedule = {
  name: string;
  enabled: boolean;
  appliesTo: DeviceKind;
  action: ScheduleAction;
  command: string | null;
  timeoutSeconds: number | null;
  count: number | null;
  deployMode: ScheduleDeploy | null;
  appVersionId: string | null;
  appTargetId: string | null;
  forceClean: boolean;
  target: ScheduleTarget;
  groupId: string | null;
  hostId: string | null;
  deviceIds: string[] | null;
  cron: string | null;
  runAt: Date | null;
  timezone: string;
  notifyOnFailure: boolean;
  computedNext: Date | null;
};

function parseSchedule(
  input: ScheduleInput,
  opts?: { allowPastOnceWhenDisabled?: boolean },
): { ok: true; data: ParsedSchedule } | { ok: false; error: string } {
  const name = input.name.trim();
  if (!name) return { ok: false, error: "Give the schedule a name." };
  if (name.length > 120) return { ok: false, error: "Keep the name under 120 characters." };

  const recurring = input.mode === "cron";
  const matrixErr = validateScheduleMatrix({
    appliesTo: input.appliesTo,
    action: input.action,
    target: input.target,
    deployMode: input.deployMode,
    recurring,
  });
  if (matrixErr) return { ok: false, error: matrixErr };

  let command: string | null = null;
  let timeoutSeconds: number | null = null;
  if (input.action === "SHELL") {
    command = (input.command ?? "").trim();
    if (!command) return { ok: false, error: "Enter a shell command." };
    if (command.length > 4096) {
      return { ok: false, error: "Shell command cannot exceed 4096 characters." };
    }
    const t = input.timeoutSeconds ?? 60;
    if (!Number.isInteger(t) || t < 1 || t > 600) {
      return { ok: false, error: "Command timeout must be between 1 and 600 seconds." };
    }
    timeoutSeconds = t;
  }

  let count: number | null = null;
  if (
    input.action === "SET_INSTANCES" ||
    input.action === "ADD_INSTANCES" ||
    input.action === "REMOVE_INSTANCES"
  ) {
    const c = input.count;
    if (c === null || !Number.isInteger(c)) {
      return { ok: false, error: "Enter a whole number of containers." };
    }
    if (input.action === "SET_INSTANCES" && (c < 0 || c > 64)) {
      return { ok: false, error: "Container count must be between 0 and 64." };
    }
    if (input.action !== "SET_INSTANCES" && (c < 1 || c > 64)) {
      return { ok: false, error: "Enter between 1 and 64 containers." };
    }
    count = c;
  }

  let deployMode: ScheduleDeploy | null = null;
  let appVersionId: string | null = null;
  let appTargetId: string | null = null;
  let forceClean = false;
  if (input.action === "DEPLOY") {
    deployMode = input.deployMode;
    forceClean = Boolean(input.forceClean);
    if (deployMode === "PINNED") {
      if (!input.appVersionId) return { ok: false, error: "Pick a build to deploy." };
      appVersionId = input.appVersionId;
    } else if (deployMode === "LATEST") {
      if (!input.appTargetId) return { ok: false, error: "Pick an app target." };
      appTargetId = input.appTargetId;
    } else {
      return { ok: false, error: "Choose pinned build or latest approved build." };
    }
  }

  const groupId = input.target === "GROUP" ? input.groupId : null;
  const hostId = input.target === "HOST" ? input.hostId : null;
  const deviceIds =
    input.target === "DEVICES"
      ? [...new Set(input.deviceIds.map((s) => s.trim()).filter(Boolean))]
      : null;

  if (input.target === "GROUP" && !groupId) return { ok: false, error: "Pick a device group." };
  if (input.target === "HOST" && !hostId) return { ok: false, error: "Pick a Redroid host." };
  if (input.target === "DEVICES") {
    if (!deviceIds || deviceIds.length === 0) {
      return { ok: false, error: "Pick at least one device." };
    }
    if (deviceIds.length > 1000) {
      return { ok: false, error: "At most 1000 individual devices per schedule." };
    }
  }

  const timezone = input.timezone.trim();
  const minInterval = minIntervalSecondsForAction(input.action, deployMode);

  let cron: string | null = null;
  let runAt: Date | null = null;
  let computedNext: Date | null = null;

  if (recurring) {
    cron = (input.cron ?? "").trim();
    const specCheck = validateSpec(
      { kind: "cron", cron, timezone },
      { minIntervalSeconds: minInterval },
    );
    if (!specCheck.ok) return { ok: false, error: specCheck.error };
    computedNext = input.enabled ? specCheck.next : null;
  } else {
    if (!input.runAtLocal?.trim()) {
      return { ok: false, error: "Pick a date and time for this one-shot schedule." };
    }
    const converted = localToInstant(input.runAtLocal, timezone);
    if (!converted.ok) return { ok: false, error: converted.error };
    runAt = converted.date;
    if (input.enabled || !opts?.allowPastOnceWhenDisabled) {
      const specCheck = validateSpec({ kind: "once", runAt, timezone });
      if (!specCheck.ok) return { ok: false, error: specCheck.error };
      computedNext = input.enabled ? specCheck.next : null;
    }
  }

  return {
    ok: true,
    data: {
      name,
      enabled: input.enabled,
      appliesTo: input.appliesTo,
      action: input.action,
      command,
      timeoutSeconds,
      count,
      deployMode,
      appVersionId,
      appTargetId,
      forceClean,
      target: input.target,
      groupId,
      hostId,
      deviceIds,
      cron,
      runAt,
      timezone,
      notifyOnFailure: input.notifyOnFailure,
      computedNext,
    },
  };
}

export async function createSchedule(input: ScheduleInput): Promise<ActionState & { id?: string }> {
  const user = await requireOperator();
  const parsed = parseSchedule(input);
  if (!parsed.ok) return { error: parsed.error };
  const d = parsed.data;

  const created = await retryOn1020(() =>
    prisma.schedule.create({
      data: {
        name: d.name,
        enabled: d.enabled,
        appliesTo: d.appliesTo,
        action: d.action,
        command: d.command,
        timeoutSeconds: d.timeoutSeconds,
        count: d.count,
        deployMode: d.deployMode,
        appVersionId: d.appVersionId,
        appTargetId: d.appTargetId,
        forceClean: d.forceClean,
        target: d.target,
        groupId: d.groupId,
        hostId: d.hostId,
        deviceIds: d.deviceIds ? (d.deviceIds as unknown as Prisma.InputJsonValue) : undefined,
        cron: d.cron,
        runAt: d.runAt,
        timezone: d.timezone,
        nextRunAt: d.computedNext,
        notifyOnFailure: d.notifyOnFailure,
        createdById: user.id,
        updatedById: user.id,
      },
      select: { id: true },
    }),
  );

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: "schedule.create",
      targetType: "Schedule",
      targetId: created.id,
      meta: {
        name: d.name,
        appliesTo: d.appliesTo,
        action: d.action,
        target: d.target,
        command: d.command,
        cron: d.cron,
        runAt: d.runAt?.toISOString() ?? null,
        timezone: d.timezone,
      },
    },
  });

  revalidatePath("/schedule");
  return { ok: true, id: created.id, message: "Schedule created." };
}

export async function updateSchedule(input: ScheduleInput): Promise<ActionState> {
  const user = await requireOperator();
  if (!input.id) return { error: "Missing schedule id." };

  const existing = await prisma.schedule.findUnique({ where: { id: input.id } });
  if (!existing) return { error: "That schedule no longer exists." };

  const parsed = parseSchedule(input, { allowPastOnceWhenDisabled: true });
  if (!parsed.ok) return { error: parsed.error };
  const d = parsed.data;

  // Only recalculate `nextRunAt` when timing, timezone, or enabled actually
  // changed — renaming a schedule at 03:00:02 must never skip its 03:00 run.
  const timingChanged =
    existing.cron !== d.cron ||
    (existing.runAt?.getTime() ?? null) !== (d.runAt?.getTime() ?? null) ||
    existing.timezone !== d.timezone ||
    existing.enabled !== d.enabled;

  const nextRunAt = d.enabled ? (timingChanged ? d.computedNext : existing.nextRunAt) : null;

  await retryOn1020(() =>
    prisma.schedule.update({
      where: { id: existing.id },
      data: {
        name: d.name,
        enabled: d.enabled,
        appliesTo: d.appliesTo,
        action: d.action,
        command: d.command,
        timeoutSeconds: d.timeoutSeconds,
        count: d.count,
        deployMode: d.deployMode,
        appVersionId: d.appVersionId,
        appTargetId: d.appTargetId,
        forceClean: d.forceClean,
        target: d.target,
        groupId: d.groupId,
        hostId: d.hostId,
        deviceIds: d.deviceIds ? (d.deviceIds as unknown as Prisma.InputJsonValue) : undefined,
        cron: d.cron,
        runAt: d.runAt,
        timezone: d.timezone,
        nextRunAt,
        notifyOnFailure: d.notifyOnFailure,
        updatedById: user.id,
      },
    }),
  );

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: "schedule.update",
      targetType: "Schedule",
      targetId: existing.id,
      meta: {
        name: d.name,
        action: d.action,
        target: d.target,
        command: d.command,
        cron: d.cron,
        runAt: d.runAt?.toISOString() ?? null,
        timezone: d.timezone,
        enabled: d.enabled,
      },
    },
  });

  revalidatePath("/schedule");
  revalidatePath(`/schedule/${existing.id}`);
  return { ok: true, message: "Saved." };
}

export async function setScheduleEnabled(id: string, enabled: boolean): Promise<ActionState> {
  const user = await requireOperator();
  const existing = await prisma.schedule.findUnique({ where: { id } });
  if (!existing) return { error: "That schedule is already gone." };

  let nextRunAt: Date | null = null;
  if (enabled) {
    if (existing.cron) {
      nextRunAt = nextOccurrence({
        kind: "cron",
        cron: existing.cron,
        timezone: existing.timezone,
      });
    } else if (existing.runAt) {
      if (existing.runAt.getTime() <= Date.now()) {
        return {
          error: "This one-shot time is in the past — edit it to pick a future time first.",
        };
      }
      nextRunAt = existing.runAt;
    }
  }

  await retryOn1020(() =>
    prisma.schedule.update({
      where: { id },
      data: { enabled, nextRunAt, updatedById: user.id },
    }),
  );

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: enabled ? "schedule.enable" : "schedule.disable",
      targetType: "Schedule",
      targetId: id,
      meta: { name: existing.name },
    },
  });

  revalidatePath("/schedule");
  revalidatePath(`/schedule/${id}`);
  return { ok: true };
}

export async function deleteSchedule(id: string): Promise<ActionState> {
  const user = await requireOperator();
  const existing = await prisma.schedule.findUnique({
    where: { id },
    select: { id: true, name: true },
  });
  if (!existing) return { error: "That schedule is already gone." };

  // Abort any in-flight run first, best-effort.
  await hub.stopSchedule(id).catch(() => undefined);
  await retryOn1020(() => prisma.schedule.delete({ where: { id } }));

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: "schedule.delete",
      targetType: "Schedule",
      targetId: id,
      meta: { name: existing.name },
    },
  });

  revalidatePath("/schedule");
  return { ok: true, message: `Deleted "${existing.name}".` };
}

export async function runScheduleNowAction(id: string): Promise<ActionState & { runId?: string }> {
  const user = await requireOperator();
  const existing = await prisma.schedule.findUnique({
    where: { id },
    select: { id: true, name: true, action: true, command: true },
  });
  if (!existing) return { error: "Schedule not found." };

  try {
    const res = await hub.runSchedule(id, {
      requestedById: user.id,
      requestedByEmail: user.email,
    });
    await prisma.auditLog.create({
      data: {
        userId: user.id,
        userEmail: user.email,
        action: "schedule.runNow",
        targetType: "Schedule",
        targetId: id,
        meta: {
          name: existing.name,
          action: existing.action,
          command: existing.command,
          runId: res.runId,
        },
      },
    });
    revalidatePath("/schedule");
    revalidatePath(`/schedule/${id}`);
    return { ok: true, runId: res.runId, message: "Started run." };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function stopScheduleRunAction(runId: string): Promise<ActionState> {
  const user = await requireOperator();
  try {
    await hub.stopScheduleRun(runId);
    await prisma.auditLog.create({
      data: {
        userId: user.id,
        userEmail: user.email,
        action: "schedule.stopRun",
        targetType: "ScheduleRun",
        targetId: runId,
      },
    });
    revalidatePath("/schedule");
    return { ok: true, message: "Stop requested." };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function setSchedulesPaused(paused: boolean): Promise<ActionState> {
  const user = await requireOperator();
  await updateScheduleSettings({ paused });
  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: paused ? "schedule.pauseAll" : "schedule.resumeAll",
      meta: { paused },
    },
  });
  revalidatePath("/schedule");
  return { ok: true, message: paused ? "All schedules paused." : "Schedules resumed." };
}
