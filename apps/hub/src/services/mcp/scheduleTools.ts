import { z } from "zod";
import {
  type McpPermissionId,
  type Prisma,
  describeCron,
  getScheduleSettings,
  localToInstant,
  minIntervalSecondsForAction,
  nextOccurrence,
  prisma,
  serialize,
  upcoming,
  updateScheduleSettings,
  validateScheduleMatrix,
  validateSpec,
} from "@magnemite/db";
import { bus } from "../../bus.js";
import { runScheduleNow, stopActiveForSchedule, stopScheduleRun } from "../schedules.js";
import { permissionForScheduleAction } from "./policy.js";
import { type McpToolDefinition, textResult } from "./protocol.js";

function parseArgs<T extends z.ZodType>(schema: T, raw: Record<string, unknown>): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid arguments: ${details}`);
  }
  return parsed.data;
}

const scheduleActionSchema = z.enum([
  "SHELL",
  "REBOOT",
  "SET_INSTANCES",
  "ADD_INSTANCES",
  "REMOVE_INSTANCES",
  "DEPLOY",
]);

const scheduleTargetSchema = z.enum(["FLEET", "GROUP", "HOST", "DEVICES"]);

function parseRunAt(raw: string, timezone: string): Date {
  const trimmed = raw.trim();
  // Accept either explicit ISO with offset/Z or local YYYY-MM-DDTHH:mm in `timezone`.
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    const d = new Date(trimmed);
    if (Number.isNaN(d.getTime())) throw new Error(`Invalid ISO timestamp: "${raw}"`);
    return d;
  }
  const converted = localToInstant(trimmed, timezone);
  if (!converted.ok) throw new Error(converted.error);
  return converted.date;
}

export const MCP_SCHEDULE_TOOLS: McpToolDefinition[] = [
  {
    name: "list_schedules",
    description:
      "List all configured schedules (one-shot and recurring), whether schedules are globally paused, next run time, and latest run status.",
    permission: "schedules.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean", description: "Optional filter by enabled state." },
        action: {
          type: "string",
          enum: ["SHELL", "REBOOT", "SET_INSTANCES", "ADD_INSTANCES", "REMOVE_INSTANCES", "DEPLOY"],
        },
      },
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          enabled: z.boolean().optional(),
          action: scheduleActionSchema.optional(),
        }),
        raw,
      );
      const [settings, rows] = await Promise.all([
        getScheduleSettings(),
        prisma.schedule.findMany({
          where: {
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
            ...(args.action ? { action: args.action } : {}),
          },
          orderBy: [{ enabled: "desc" }, { nextRunAt: "asc" }, { name: "asc" }],
          include: {
            group: { select: { id: true, name: true } },
            host: { select: { id: true, name: true } },
            appVersion: {
              select: {
                id: true,
                version: true,
                appTarget: { select: { displayName: true, packageName: true } },
              },
            },
            appTarget: { select: { id: true, displayName: true, packageName: true } },
            runs: {
              orderBy: { startedAt: "desc" },
              take: 1,
              select: { id: true, state: true, startedAt: true, finishedAt: true, summary: true },
            },
          },
        }),
      ]);

      return textResult(
        serialize({
          paused: settings.paused,
          count: rows.length,
          schedules: rows.map((s) => ({
            id: s.id,
            name: s.name,
            enabled: s.enabled,
            appliesTo: s.appliesTo,
            action: s.action,
            command: s.command,
            timeoutSeconds: s.timeoutSeconds,
            count: s.count,
            deployMode: s.deployMode,
            appVersion: s.appVersion,
            appTarget: s.appTarget,
            forceClean: s.forceClean,
            target: s.target,
            group: s.group,
            host: s.host,
            deviceCount: Array.isArray(s.deviceIds) ? s.deviceIds.length : null,
            cron: s.cron,
            cronSummary: s.cron ? describeCron(s.cron) : null,
            runAt: s.runAt,
            timezone: s.timezone,
            nextRunAt: s.nextRunAt,
            lastRunAt: s.lastRunAt,
            notifyOnFailure: s.notifyOnFailure,
            lastRun: s.runs[0] ?? null,
          })),
        }),
      );
    },
  },

  {
    name: "get_schedule",
    description:
      "Inspect a single schedule in detail: configuration, next 5 upcoming firing instants, and recent runs with per-target outcomes.",
    permission: "schedules.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        scheduleId: { type: "string" },
        runsLimit: { type: "integer", minimum: 1, maximum: 50, description: "Defaults to 10." },
      },
      required: ["scheduleId"],
      additionalProperties: false,
    },
    handler: async (raw, ctx) => {
      const args = parseArgs(
        z.object({
          scheduleId: z.string().min(1),
          runsLimit: z.number().int().min(1).max(50).optional(),
        }),
        raw,
      );
      const schedule = await prisma.schedule.findUnique({
        where: { id: args.scheduleId },
        include: {
          group: { select: { id: true, name: true } },
          host: { select: { id: true, name: true } },
          appVersion: {
            select: {
              id: true,
              version: true,
              appTarget: { select: { displayName: true, packageName: true } },
            },
          },
          appTarget: { select: { id: true, displayName: true, packageName: true } },
          runs: {
            orderBy: { startedAt: "desc" },
            take: args.runsLimit ?? 10,
            include: {
              targets: {
                orderBy: { id: "asc" },
                take: 100,
              },
            },
          },
        },
      });
      if (!schedule) throw new Error(`Schedule not found: ${args.scheduleId}`);

      const canSeeOutput =
        ctx.tokenPermissions.includes("devices.exec") ||
        ctx.tokenPermissions.includes("schedules.manage");

      const nextFive = schedule.enabled
        ? schedule.cron
          ? upcoming({ kind: "cron", cron: schedule.cron, timezone: schedule.timezone }, 5)
          : schedule.runAt
            ? upcoming({ kind: "once", runAt: schedule.runAt, timezone: schedule.timezone }, 1)
            : []
        : [];

      return textResult(
        serialize({
          ...schedule,
          cronSummary: schedule.cron ? describeCron(schedule.cron) : null,
          upcomingRuns: nextFive,
          runs: schedule.runs.map((r) => ({
            ...r,
            targets: r.targets.map((t) => ({
              ...t,
              output: canSeeOutput ? t.output : null,
            })),
          })),
        }),
      );
    },
  },

  {
    name: "create_schedule",
    description:
      "Create a one-shot or recurring schedule for SHELL, REBOOT, SET_INSTANCES, ADD_INSTANCES, REMOVE_INSTANCES, or DEPLOY (PINNED/LATEST). Also requires the permission for the underlying action (e.g. devices.exec for SHELL).",
    permission: "schedules.manage",
    resolvePermissions: (args) => {
      const perms: McpPermissionId[] = ["schedules.manage"];
      const actionPerm =
        typeof args.action === "string" ? permissionForScheduleAction(args.action) : null;
      if (actionPerm) perms.push(actionPerm);
      return perms;
    },
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 120 },
        enabled: { type: "boolean", description: "Defaults to true." },
        appliesTo: { type: "string", enum: ["BOX", "HOST"] },
        action: {
          type: "string",
          enum: ["SHELL", "REBOOT", "SET_INSTANCES", "ADD_INSTANCES", "REMOVE_INSTANCES", "DEPLOY"],
        },
        command: { type: "string", description: "Required for SHELL (<= 4096 chars)." },
        timeoutSeconds: {
          type: "integer",
          minimum: 1,
          maximum: 600,
          description: "Optional timeout for SHELL (default 60).",
        },
        count: {
          type: "integer",
          minimum: 0,
          maximum: 64,
          description: "Required for *_INSTANCES.",
        },
        deployMode: {
          type: "string",
          enum: ["PINNED", "LATEST"],
          description: "Required for DEPLOY.",
        },
        appVersionId: { type: "string", description: "Required for DEPLOY PINNED." },
        appTargetId: { type: "string", description: "Required for DEPLOY LATEST." },
        forceClean: { type: "boolean" },
        target: { type: "string", enum: ["FLEET", "GROUP", "HOST", "DEVICES"] },
        groupId: { type: "string", description: "Required when target is GROUP." },
        hostId: { type: "string", description: "Required when target is HOST." },
        deviceIds: {
          type: "array",
          items: { type: "string" },
          description: "Required when target is DEVICES (<= 1000 ids).",
        },
        cron: {
          type: "string",
          description:
            "5-field cron expression (or @hourly/@daily/@weekly/@monthly/@yearly). Provide either cron or runAt.",
        },
        runAt: {
          type: "string",
          description:
            "One-shot execution time (ISO with offset/Z, or local YYYY-MM-DDTHH:mm in timezone). Provide either cron or runAt.",
        },
        timezone: {
          type: "string",
          description: "Explicit IANA timezone, e.g. 'Europe/Lisbon', 'UTC', 'America/Sao_Paulo'.",
        },
        notifyOnFailure: { type: "boolean", description: "Defaults to false." },
      },
      required: ["name", "appliesTo", "action", "target", "timezone"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          name: z.string().trim().min(1).max(120),
          enabled: z.boolean().optional(),
          appliesTo: z.enum(["BOX", "HOST"]),
          action: scheduleActionSchema,
          command: z.string().max(4096).optional(),
          timeoutSeconds: z.number().int().min(1).max(600).optional(),
          count: z.number().int().min(0).max(64).optional(),
          deployMode: z.enum(["PINNED", "LATEST"]).optional(),
          appVersionId: z.string().min(1).optional(),
          appTargetId: z.string().min(1).optional(),
          forceClean: z.boolean().optional(),
          target: scheduleTargetSchema,
          groupId: z.string().min(1).optional(),
          hostId: z.string().min(1).optional(),
          deviceIds: z.array(z.string().min(1)).max(1000).optional(),
          cron: z.string().trim().min(1).optional(),
          runAt: z.string().trim().min(1).optional(),
          timezone: z.string().trim().min(1),
          notifyOnFailure: z.boolean().optional(),
        }),
        raw,
      );

      if (Boolean(args.cron) === Boolean(args.runAt)) {
        throw new Error("Provide exactly one of 'cron' (recurring) or 'runAt' (one-shot).");
      }

      const recurring = Boolean(args.cron);
      const matrixErr = validateScheduleMatrix({
        appliesTo: args.appliesTo,
        action: args.action,
        target: args.target,
        deployMode: args.deployMode ?? null,
        recurring,
      });
      if (matrixErr) throw new Error(matrixErr);

      if (args.action === "SHELL" && !args.command?.trim()) {
        throw new Error("command is required for SHELL schedules.");
      }
      if (
        (args.action === "SET_INSTANCES" ||
          args.action === "ADD_INSTANCES" ||
          args.action === "REMOVE_INSTANCES") &&
        args.count === undefined
      ) {
        throw new Error("count is required for instance scaling schedules.");
      }
      if (
        (args.action === "ADD_INSTANCES" || args.action === "REMOVE_INSTANCES") &&
        (args.count ?? 0) < 1
      ) {
        throw new Error("count must be at least 1 for ADD_INSTANCES / REMOVE_INSTANCES.");
      }
      if (args.action === "DEPLOY") {
        if (args.deployMode === "PINNED" && !args.appVersionId) {
          throw new Error("appVersionId is required for DEPLOY PINNED.");
        }
        if (args.deployMode === "LATEST" && !args.appTargetId) {
          throw new Error("appTargetId is required for DEPLOY LATEST.");
        }
      }

      if (args.target === "GROUP" && !args.groupId)
        throw new Error("groupId is required for target GROUP.");
      if (args.target === "HOST" && !args.hostId)
        throw new Error("hostId is required for target HOST.");
      if (args.target === "DEVICES" && (!args.deviceIds || args.deviceIds.length === 0)) {
        throw new Error("deviceIds must contain at least one device for target DEVICES.");
      }

      const runAtDate = args.runAt ? parseRunAt(args.runAt, args.timezone) : null;
      const spec = args.cron
        ? ({ kind: "cron", cron: args.cron, timezone: args.timezone } as const)
        : ({ kind: "once", runAt: runAtDate!, timezone: args.timezone } as const);

      const minGap = minIntervalSecondsForAction(args.action, args.deployMode ?? null);
      const check = validateSpec(spec, { minIntervalSeconds: minGap });
      if (!check.ok) throw new Error(check.error);

      const enabled = args.enabled ?? true;
      const created = await prisma.schedule.create({
        data: {
          name: args.name,
          enabled,
          appliesTo: args.appliesTo,
          action: args.action,
          command: args.action === "SHELL" ? args.command!.trim() : null,
          timeoutSeconds: args.action === "SHELL" ? (args.timeoutSeconds ?? 60) : null,
          count:
            args.action === "SET_INSTANCES" ||
            args.action === "ADD_INSTANCES" ||
            args.action === "REMOVE_INSTANCES"
              ? args.count!
              : null,
          deployMode: args.action === "DEPLOY" ? args.deployMode! : null,
          appVersionId:
            args.action === "DEPLOY" && args.deployMode === "PINNED" ? args.appVersionId! : null,
          appTargetId:
            args.action === "DEPLOY" && args.deployMode === "LATEST" ? args.appTargetId! : null,
          forceClean: args.action === "DEPLOY" ? Boolean(args.forceClean) : false,
          target: args.target,
          groupId: args.target === "GROUP" ? args.groupId! : null,
          hostId: args.target === "HOST" ? args.hostId! : null,
          deviceIds:
            args.target === "DEVICES"
              ? (args.deviceIds! as unknown as Prisma.InputJsonValue)
              : undefined,
          cron: args.cron ?? null,
          runAt: runAtDate,
          timezone: args.timezone,
          nextRunAt: enabled ? check.next : null,
          notifyOnFailure: Boolean(args.notifyOnFailure),
        },
      });
      bus.publish({ kind: "schedule", scheduleId: created.id });

      return textResult(
        serialize({
          id: created.id,
          name: created.name,
          enabled: created.enabled,
          nextRunAt: created.nextRunAt,
        }),
      );
    },
  },

  {
    name: "set_schedule_enabled",
    description:
      "Enable or disable an existing schedule. Disabling clears nextRunAt; enabling recomputes nextRunAt from now.",
    permission: "schedules.manage",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        scheduleId: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["scheduleId", "enabled"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({ scheduleId: z.string().min(1), enabled: z.boolean() }),
        raw,
      );
      const existing = await prisma.schedule.findUnique({ where: { id: args.scheduleId } });
      if (!existing) throw new Error(`Schedule not found: ${args.scheduleId}`);

      let nextRunAt: Date | null = null;
      if (args.enabled) {
        if (existing.cron) {
          nextRunAt = nextOccurrence({
            kind: "cron",
            cron: existing.cron,
            timezone: existing.timezone,
          });
        } else if (existing.runAt) {
          if (existing.runAt.getTime() <= Date.now()) {
            throw new Error(
              "This one-shot schedule's runAt is in the past — edit its time before re-enabling.",
            );
          }
          nextRunAt = existing.runAt;
        }
      }

      const updated = await prisma.schedule.update({
        where: { id: existing.id },
        data: { enabled: args.enabled, nextRunAt },
        select: { id: true, name: true, enabled: true, nextRunAt: true },
      });
      bus.publish({ kind: "schedule", scheduleId: updated.id });
      return textResult(serialize(updated));
    },
  },

  {
    name: "delete_schedule",
    description:
      "Stop any active run and delete a schedule. Historical runs are preserved with their snapshots.",
    permission: "schedules.manage",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        scheduleId: { type: "string" },
      },
      required: ["scheduleId"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const { scheduleId } = parseArgs(z.object({ scheduleId: z.string().min(1) }), raw);
      const existing = await prisma.schedule.findUnique({
        where: { id: scheduleId },
        select: { id: true, name: true },
      });
      if (!existing) throw new Error(`Schedule not found: ${scheduleId}`);

      stopActiveForSchedule(existing.id);
      await prisma.schedule.delete({ where: { id: existing.id } });
      bus.publish({ kind: "schedule", scheduleId: existing.id });
      return textResult({ ok: true, deletedId: existing.id, name: existing.name });
    },
  },

  {
    name: "set_schedules_paused",
    description:
      "Globally pause or resume all scheduled firings. While paused, due schedules record SKIPPED and advance their cursor.",
    permission: "schedules.manage",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        paused: { type: "boolean" },
      },
      required: ["paused"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const { paused } = parseArgs(z.object({ paused: z.boolean() }), raw);
      await updateScheduleSettings({ paused });
      bus.publish({ kind: "schedule", scheduleId: "global" });
      return textResult({ ok: true, paused });
    },
  },

  {
    name: "run_schedule_now",
    description:
      "Trigger a schedule to run immediately without waiting for its next cron/runAt instant. Also requires the underlying action's permission (e.g. devices.exec for SHELL).",
    permission: "schedules.run",
    resolvePermissions: async (args) => {
      const perms: McpPermissionId[] = ["schedules.run"];
      const scheduleId = typeof args.scheduleId === "string" ? args.scheduleId : "";
      if (scheduleId) {
        const s = await prisma.schedule.findUnique({
          where: { id: scheduleId },
          select: { action: true },
        });
        if (s) {
          const actionPerm = permissionForScheduleAction(s.action);
          if (actionPerm) perms.push(actionPerm);
        }
      }
      return perms;
    },
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        scheduleId: { type: "string" },
      },
      required: ["scheduleId"],
      additionalProperties: false,
    },
    handler: async (raw, ctx) => {
      const { scheduleId } = parseArgs(z.object({ scheduleId: z.string().min(1) }), raw);
      const res = await runScheduleNow(scheduleId, {
        requestedById: null,
        requestedByEmail: `mcp:${ctx.tokenLabel}`,
      });
      return textResult({ ok: true, scheduleId, runId: res.runId });
    },
  },

  {
    name: "stop_schedule_run",
    description: "Abort an in-flight schedule run.",
    permission: "schedules.run",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
      },
      required: ["runId"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const { runId } = parseArgs(z.object({ runId: z.string().min(1) }), raw);
      const stopped = stopScheduleRun(runId);
      return textResult({ ok: true, runId, stopped });
    },
  },
];
