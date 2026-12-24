import { type RolloutHookMode, type RolloutMode, prisma } from "@magnemite/db";
import { bus } from "../bus.js";
import { log } from "../log.js";
import { isOnline } from "../registry.js";
import { announceRolloutStarted } from "./fleetEvents.js";
import { logJobEvent, recomputeRollout, rolloutSucceeded } from "./jobs.js";
import { inMaintenance } from "./maintenance.js";

export type CreateRolloutInput = {
  appVersionId: string;
  /** Explicit device selection. Omit (undefined) to target every approved device; an explicit empty array is refused. */
  deviceIds?: string[];
  /** Drop boxes that entered maintenance between selection and creation instead of refusing. */
  dropParked?: boolean;
  mode?: RolloutMode;
  forceClean?: boolean;
  /** Overrides the device group's hooks for this rollout only. */
  preInstallHook?: string | null;
  postInstallHook?: string | null;
  /** Which of the resolved hooks may run. Defaults to both. */
  hookMode?: RolloutHookMode;
  /** False leaves the group's MITM config alone. Defaults to writing it. */
  writeConfig?: boolean;
  /**
   * This rollout's MITM config, overriding the device group's for these
   * installs only. Null or absent falls back to the group's, like the hooks.
   */
  mitmConfig?: string | null;
  canaryCount?: number;
  soakMinutes?: number;
  maxConcurrency?: number | null;
  maxAttempts?: number;
  retryBackoffSeconds?: number;
  /** Devices already on the target version get a SKIPPED job instead of a real one. */
  skipUpToDate?: boolean;
  /**
   * No job is dispatched before this. The same hold a failed attempt's backoff
   * puts on a job, so the scheduler needs nothing new to honour it -- and the
   * Retry button overrides it the same way.
   */
  notBefore?: Date | null;
  /**
   * A rollout this one waits for: it is created PENDING and starts only once
   * that one has finished with every job a success. One that already has is
   * nothing to wait for.
   */
  waitsForId?: string | null;
  createdById?: string | null;
  note?: string | null;
};

export async function createRollout(input: CreateRolloutInput) {
  const appVersion = await prisma.appVersion.findUnique({
    where: { id: input.appVersionId },
    include: { appTarget: true },
  });
  if (!appVersion) throw new Error("app version not found");
  if (appVersion.status !== "READY" || !appVersion.artifactPath || !appVersion.sha256) {
    throw new Error(
      `version ${appVersion.version} is not cached yet (status ${appVersion.status}) — cache it before rolling out`,
    );
  }

  // An explicit empty list must never widen silently to the whole fleet.
  if (Array.isArray(input.deviceIds) && input.deviceIds.length === 0) {
    throw new Error("no devices selected — pass explicit deviceIds or omit to target the fleet");
  }

  const devices = await prisma.device.findMany({
    where: {
      // A host installs no APKs and has no `pm` to install them with, so it is
      // never a rollout target -- not even when an explicit id list names one,
      // which is why this sits outside the spread rather than inside it.
      kind: "BOX",
      approved: true,
      ...(input.deviceIds ? { id: { in: input.deviceIds } } : {}),
    },
    include: {
      packages: { where: { packageName: appVersion.appTarget.packageName } },
    },
    orderBy: { name: "asc" },
  });

  if (devices.length === 0) throw new Error("no approved devices matched the selection");

  // A box somebody is working on takes no installs, and *how* it is kept out
  // depends on how it got into the selection — which is the one place in this
  // file where naming a box and asking for "the fleet" mean different things.
  //
  // Named explicitly, the refusal is loud: you picked that box, and silently
  // dropping it would be the button doing less than it said. Picked up by a
  // fleet-wide or group rollout, it is dropped quietly, because "everything"
  // has always meant the boxes that can take it — refusing a 200-box rollout
  // over one parked box would be the opposite of useful.
  const parked = devices.filter((device) => inMaintenance(device));
  if (parked.length > 0 && input.deviceIds?.length && !input.dropParked) {
    const names = parked.map((d) => d.name).join(", ");
    throw new Error(
      parked.length === 1
        ? `${names} is in maintenance — take it out of maintenance, or leave it out of the selection`
        : `${parked.length} boxes are in maintenance (${names}) — take them out, or leave them out of the selection`,
    );
  }

  const targets = devices.filter((device) => !inMaintenance(device));
  if (targets.length === 0) {
    throw new Error("every box that matched is in maintenance");
  }

  const target = appVersion.appTarget;
  const canaryCount = input.canaryCount ?? 0;
  const skipUpToDate = input.skipUpToDate ?? true;

  // Canaries should be boxes that can actually start now, otherwise the whole
  // fleet sits behind an offline device waiting for a soak that never begins.
  const eligible = targets.filter(
    (d) => !skipUpToDate || d.packages[0]?.versionName !== appVersion.version,
  );
  const ordered = [...eligible].sort((a, b) => {
    const onlineDiff = Number(isOnline(b.id)) - Number(isOnline(a.id));
    return onlineDiff !== 0 ? onlineDiff : a.name.localeCompare(b.name);
  });
  const canaryIds = new Set(ordered.slice(0, canaryCount).map((d) => d.id));

  // Read here rather than trusted from the caller: a prerequisite whose only
  // job was SKIPPED completed the moment it was created, before anything could
  // wait for it, and would otherwise hold this one PENDING with nothing left
  // to release it.
  const waitsFor = input.waitsForId
    ? await prisma.rollout.findUnique({
        where: { id: input.waitsForId },
        select: { id: true, status: true, jobs: { select: { state: true } } },
      })
    : null;
  const waiting = waitsFor !== null && !rolloutSucceeded(waitsFor);

  const rollout = await prisma.rollout.create({
    data: {
      appVersionId: appVersion.id,
      mode: input.mode ?? "MANUAL",
      // With canaries the fleet waits behind them; without, everything is
      // free to dispatch immediately. Neither, while waiting on another.
      status: waiting ? "PENDING" : canaryIds.size > 0 ? "CANARY" : "RUNNING",
      waitsForId: waitsFor?.id ?? null,
      forceClean: input.forceClean ?? false,
      preInstallHook: input.preInstallHook?.trim() || null,
      postInstallHook: input.postInstallHook?.trim() || null,
      hookMode: input.hookMode ?? "NORMAL",
      writeConfig: input.writeConfig ?? true,
      mitmConfig: input.mitmConfig?.trim() || null,
      canaryCount: canaryIds.size,
      soakMinutes: input.soakMinutes ?? 0,
      maxConcurrency: input.maxConcurrency ?? null,
      maxAttempts: input.maxAttempts ?? target.maxAttempts,
      retryBackoffSeconds: input.retryBackoffSeconds ?? target.retryBackoffSeconds,
      createdById: input.createdById ?? null,
      note: input.note ?? null,
      startedAt: waiting ? null : new Date(),
      jobs: {
        create: targets.map((device) => {
          const current = device.packages[0]?.versionName ?? null;
          const upToDate = skipUpToDate && current === appVersion.version;
          return {
            deviceId: device.id,
            state: upToDate ? ("SKIPPED" as const) : ("QUEUED" as const),
            isCanary: canaryIds.has(device.id),
            fromVersion: current,
            toVersion: appVersion.version,
            finishedAt: upToDate ? new Date() : null,
            nextAttemptAt: upToDate ? null : (input.notBefore ?? null),
          };
        }),
      },
    },
    include: { jobs: true },
  });

  for (const job of rollout.jobs) {
    if (job.state === "SKIPPED") {
      await logJobEvent(job.id, `already on ${appVersion.version}`, { phase: "SKIPPED" });
    }
  }

  log.info(
    {
      rolloutId: rollout.id,
      version: appVersion.version,
      devices: rollout.jobs.length,
      canary: canaryIds.size,
    },
    "rollout created",
  );
  bus.publish({ kind: "rollout", rolloutId: rollout.id });
  await recomputeRollout(rollout.id);
  // After the recompute, so the message reads the status it really starts in
  // -- and so a rollout with nothing to do has already completed, which is
  // what keeps it from being announced at all.
  announceRolloutStarted(rollout);
  return rollout;
}

export async function cancelRollout(rolloutId: string) {
  const jobs = await prisma.job.findMany({
    where: { rolloutId, state: { notIn: ["SUCCESS", "FAILED", "CANCELLED", "SKIPPED"] } },
    select: { id: true },
  });

  await prisma.job.updateMany({
    where: { id: { in: jobs.map((j) => j.id) } },
    data: { state: "CANCELLED", finishedAt: new Date() },
  });
  await prisma.rollout.update({
    where: { id: rolloutId },
    data: { status: "CANCELLED", finishedAt: new Date() },
  });

  bus.publish({ kind: "rollout", rolloutId });
  return jobs.length;
}

/**
 * Operator overrides a canary failure, un-pauses a paused rollout, or starts
 * one that was waiting on another -- the MITM of a box whose game would not
 * install, sent anyway.
 */
export async function resumeRollout(rolloutId: string) {
  const rollout = await prisma.rollout.findUnique({ where: { id: rolloutId } });
  if (!rollout) throw new Error("rollout not found");
  if (rollout.status !== "PAUSED" && rollout.status !== "SOAKING" && rollout.status !== "PENDING") {
    throw new Error(`rollout is ${rollout.status}, nothing to resume`);
  }
  await prisma.rollout.update({
    where: { id: rolloutId },
    data: {
      status: "RUNNING",
      canaryPassedAt: rollout.canaryPassedAt ?? new Date(),
      startedAt: rollout.startedAt ?? new Date(),
    },
  });
  bus.publish({ kind: "rollout", rolloutId });
}
