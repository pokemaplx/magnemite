import fsp from "node:fs/promises";
import { z } from "zod";
import { getRedroidSettings, planCapacity, prisma, serialize } from "@magnemite/db";
import { connectionCount, isOnline, sendTo } from "../../registry.js";
import { cacheVersion, pruneArtifacts } from "../artifacts.js";
import { previewConfig, pushConfig } from "../configPush.js";
import { execOnDevice } from "../deviceCommands.js";
import { broadcastWelcome } from "../devices.js";
import { requestBundle } from "../deviceLogs.js";
import { requestScreenshot, screenshotPath } from "../deviceScreenshots.js";
import { collectHealth } from "../health.js";
import { cancelJob, retryFailedJobs, retryJob } from "../jobs.js";
import { queueJoinInstalls } from "../joinInstalls.js";
import {
  MAX_MAINTENANCE_MINUTES,
  enterMaintenance,
  inMaintenance,
  releaseMaintenance,
} from "../maintenance.js";
import { evaluate } from "../monitor.js";
import {
  addInstances,
  adoptHost,
  convergeHost,
  setHostMemLimit,
  setHostWorkers,
  setInstanceCount,
} from "../redroid.js";
import { cancelRollout, createRollout, resumeRollout } from "../rollouts.js";
import {
  type RotomAction,
  cachedWorkers,
  deviceAction,
  rotomEnabled,
  syncDevices,
} from "../rotom.js";
import { nudge } from "../scheduler.js";
import { pollAllSources } from "../sources/poller.js";
import { type McpResourceDefinition, type McpToolDefinition, textResult } from "./protocol.js";
import { MCP_SCHEDULE_TOOLS } from "./scheduleTools.js";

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

/**
 * Look up a device by its cuid, serial, or exact name.
 *
 * Operators and AI clients routinely know a box by its human name (`box-04`)
 * rather than its cuid; resolving all three here saves a lookup round-trip on
 * every tool call while refusing ambiguous names loudly.
 */
async function resolveDevice(ref: string, expectedKind?: "BOX" | "HOST") {
  const trimmed = ref.trim();
  if (!trimmed) throw new Error("device is required");

  const byIdOrSerial = await prisma.device.findFirst({
    where: { OR: [{ id: trimmed }, { serial: trimmed }] },
  });
  if (byIdOrSerial) {
    if (expectedKind && byIdOrSerial.kind !== expectedKind) {
      throw new Error(
        `"${byIdOrSerial.name}" is a ${byIdOrSerial.kind.toLowerCase()}, not a ${expectedKind.toLowerCase()}.`,
      );
    }
    return byIdOrSerial;
  }

  const byName = await prisma.device.findMany({
    where: { name: trimmed, ...(expectedKind ? { kind: expectedKind } : {}) },
    take: 5,
  });
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new Error(
      `Multiple devices are named "${trimmed}" (${byName.map((d) => d.id).join(", ")}). Pass the device id instead.`,
    );
  }
  throw new Error(`Device not found: "${trimmed}"`);
}

async function buildFleetSummary() {
  const now = new Date();
  const [
    boxesTotal,
    boxesOnline,
    boxesPending,
    boxesMaintenance,
    boxesRotomConnected,
    boxesRotomInUse,
    hostsTotal,
    hostsOnline,
    activeRollouts,
    enabledRules,
    firingStates,
    recentAlerts,
  ] = await Promise.all([
    prisma.device.count({ where: { kind: "BOX", approved: true } }),
    prisma.device.count({ where: { kind: "BOX", approved: true, status: "ONLINE" } }),
    prisma.device.count({ where: { kind: "BOX", approved: false } }),
    prisma.device.count({
      where: { kind: "BOX", approved: true, maintenanceUntil: { gt: now } },
    }),
    prisma.device.count({
      where: { kind: "BOX", approved: true, rotomConnected: true },
    }),
    prisma.device.count({
      where: { kind: "BOX", approved: true, rotomInUse: true },
    }),
    prisma.device.count({ where: { kind: "HOST" } }),
    prisma.device.count({ where: { kind: "HOST", status: "ONLINE" } }),
    prisma.rollout.findMany({
      where: { status: { in: ["PENDING", "CANARY", "SOAKING", "RUNNING", "PAUSED"] } },
      select: {
        id: true,
        status: true,
        mode: true,
        note: true,
        createdAt: true,
        appVersion: {
          select: {
            version: true,
            appTarget: { select: { displayName: true, packageName: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    prisma.monitorRule.count({ where: { enabled: true } }),
    prisma.monitorState.count({ where: { failures: { gt: 0 } } }),
    prisma.monitorEvent.findMany({
      where: { recovery: false },
      orderBy: { at: "desc" },
      take: 10,
      select: {
        id: true,
        at: true,
        signal: true,
        level: true,
        message: true,
        action: true,
        actionOk: true,
        device: { select: { id: true, name: true } },
      },
    }),
  ]);

  return serialize({
    at: now.toISOString(),
    liveSockets: connectionCount(),
    rotomEnabled: rotomEnabled(),
    boxes: {
      approved: boxesTotal,
      online: boxesOnline,
      offline: boxesTotal - boxesOnline,
      pendingApproval: boxesPending,
      inMaintenance: boxesMaintenance,
      rotomConnected: boxesRotomConnected,
      rotomInUse: boxesRotomInUse,
    },
    hosts: {
      total: hostsTotal,
      online: hostsOnline,
      offline: hostsTotal - hostsOnline,
    },
    monitoring: {
      enabledRules,
      activeFaultStates: firingStates,
      recentEvents: recentAlerts,
    },
    activeRollouts,
  });
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export const MCP_TOOLS: McpToolDefinition[] = [
  // --- Read & Diagnostics --------------------------------------------------
  {
    name: "fleet_summary",
    description:
      "Get a high-level summary of the Magnemite fleet: online/offline boxes, pending approvals, boxes in maintenance, Rotom connectivity, Redroid hosts, active rollouts, and recent monitor events.",
    permission: "devices.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => textResult(await buildFleetSummary()),
  },

  {
    name: "get_health",
    description:
      "Run or read the hub's live integration health checks (database, edge, Rotom, version sources, notifications).",
    permission: "devices.read",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        force: {
          type: "boolean",
          description: "Bypass the hub health cache and re-probe integrations immediately.",
        },
      },
      additionalProperties: false,
    },
    handler: async (raw) => {
      const { force } = parseArgs(z.object({ force: z.boolean().optional() }), raw);
      const health = await collectHealth(force === true);
      return textResult(serialize(health));
    },
  },

  {
    name: "list_devices",
    description:
      "List boxes or hosts in the fleet with optional filters (kind, status, group, approval, maintenance, Rotom status, text search).",
    permission: "devices.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["BOX", "HOST"], description: "Defaults to BOX." },
        status: { type: "string", enum: ["ONLINE", "OFFLINE"] },
        groupId: { type: "string", description: "Filter by device group id." },
        groupName: { type: "string", description: "Filter by device group exact name." },
        approved: { type: "boolean", description: "Filter by approval status." },
        inMaintenance: { type: "boolean", description: "Filter by active maintenance window." },
        rotomConnected: { type: "boolean", description: "Filter by Rotom connectivity." },
        search: {
          type: "string",
          description: "Case-insensitive substring match against name, serial, model, or localIp.",
        },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Defaults to 100." },
      },
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          kind: z.enum(["BOX", "HOST"]).optional(),
          status: z.enum(["ONLINE", "OFFLINE"]).optional(),
          groupId: z.string().optional(),
          groupName: z.string().optional(),
          approved: z.boolean().optional(),
          inMaintenance: z.boolean().optional(),
          rotomConnected: z.boolean().optional(),
          search: z.string().optional(),
          limit: z.number().int().min(1).max(500).optional(),
        }),
        raw,
      );

      const now = new Date();
      let groupId = args.groupId;
      if (!groupId && args.groupName) {
        const group = await prisma.deviceGroup.findUnique({
          where: { name: args.groupName },
          select: { id: true },
        });
        if (!group) return textResult({ count: 0, devices: [] });
        groupId = group.id;
      }

      const devices = await prisma.device.findMany({
        where: {
          kind: args.kind ?? "BOX",
          ...(args.status ? { status: args.status } : {}),
          ...(groupId ? { groupId } : {}),
          ...(args.approved !== undefined ? { approved: args.approved } : {}),
          ...(args.rotomConnected !== undefined ? { rotomConnected: args.rotomConnected } : {}),
          ...(args.inMaintenance === true
            ? { maintenanceUntil: { gt: now } }
            : args.inMaintenance === false
              ? { OR: [{ maintenanceUntil: null }, { maintenanceUntil: { lte: now } }] }
              : {}),
        },
        include: {
          group: { select: { id: true, name: true, mitmPackageName: true } },
          packages: {
            where: { installed: true },
            select: { packageName: true, versionName: true },
          },
          redroidInstance: {
            select: {
              index: true,
              hostId: true,
              workers: true,
              host: { select: { device: { select: { name: true } } } },
            },
          },
        },
        orderBy: { name: "asc" },
      });

      const needle = args.search?.trim().toLowerCase();
      const filtered = needle
        ? devices.filter((d) =>
            [d.name, d.serial, d.model ?? "", d.localIp ?? "", d.rotomOrigin ?? ""]
              .join(" ")
              .toLowerCase()
              .includes(needle),
          )
        : devices;

      const limit = args.limit ?? 100;
      const rows = filtered.slice(0, limit).map((d) => ({
        id: d.id,
        name: d.name,
        serial: d.serial,
        kind: d.kind,
        status: d.status,
        liveSocket: isOnline(d.id),
        approved: d.approved,
        group: d.group ? { id: d.group.id, name: d.group.name } : null,
        host: d.redroidInstance
          ? { id: d.redroidInstance.hostId, name: d.redroidInstance.host.device.name }
          : null,
        model: d.model,
        localIp: d.localIp,
        agentVersion: d.agentVersion,
        lastSeenAt: d.lastSeenAt,
        beatStaleSince: d.beatStaleSince,
        foregroundPackage: d.foregroundPackage,
        inMaintenance: inMaintenance(d),
        maintenanceUntil: d.maintenanceUntil,
        cpuPercent: d.cpuPercent,
        cpuTempC: d.cpuTempC,
        memAvailableBytes: d.memAvailableBytes,
        memTotalBytes: d.memTotalBytes,
        freeBytes: d.freeBytes,
        totalBytes: d.totalBytes,
        rotom: {
          origin: d.rotomOrigin,
          connected: d.rotomConnected,
          enabled: d.rotomEnabled,
          inUse: d.rotomInUse,
          workers: d.rotomWorkerCount,
          workersInUse: d.rotomWorkersInUse,
          requestRate: d.rotomRequestRate,
        },
        packages: Object.fromEntries(d.packages.map((p) => [p.packageName, p.versionName])),
      }));

      return textResult(
        serialize({
          totalMatched: filtered.length,
          returned: rows.length,
          devices: rows,
        }),
      );
    },
  },

  {
    name: "get_device",
    description:
      "Inspect a single device (box or host) by id, name, or serial: hardware, status, installed packages, active monitor states, recent jobs, recent connection episodes, recent screenshots/logs, and live Rotom workers.",
    permission: "devices.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Device id, serial, or exact name." },
      },
      required: ["device"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const { device: ref } = parseArgs(z.object({ device: z.string().min(1) }), raw);
      const base = await resolveDevice(ref);

      const full = await prisma.device.findUniqueOrThrow({
        where: { id: base.id },
        include: {
          group: {
            select: {
              id: true,
              name: true,
              mitmPackageName: true,
              mitmLabel: true,
              mitmConfigPath: true,
            },
          },
          packages: { orderBy: { packageName: "asc" } },
          jobs: {
            orderBy: { queuedAt: "desc" },
            take: 10,
            select: {
              id: true,
              rolloutId: true,
              state: true,
              fromVersion: true,
              toVersion: true,
              attempt: true,
              lastError: true,
              queuedAt: true,
              finishedAt: true,
            },
          },
          connectionEvents: {
            orderBy: { startedAt: "desc" },
            take: 10,
            select: {
              id: true,
              startedAt: true,
              endedAt: true,
              durationSeconds: true,
              cause: true,
              bootReason: true,
              closeReason: true,
            },
          },
          monitorStates: {
            where: { failures: { gt: 0 } },
            include: { rule: { select: { id: true, name: true, signal: true } } },
          },
          monitorEvents: {
            orderBy: { at: "desc" },
            take: 10,
            select: {
              id: true,
              at: true,
              signal: true,
              level: true,
              message: true,
              action: true,
              actionOk: true,
              recovery: true,
              detail: true,
            },
          },
          screenshots: {
            orderBy: { requestedAt: "desc" },
            take: 5,
            select: { id: true, state: true, sizeBytes: true, error: true, requestedAt: true },
          },
          logBundles: {
            orderBy: { requestedAt: "desc" },
            take: 5,
            select: {
              id: true,
              state: true,
              reason: true,
              sizeBytes: true,
              error: true,
              requestedAt: true,
            },
          },
          redroidInstance: {
            select: {
              index: true,
              serial: true,
              hostId: true,
              workers: true,
              configWorkers: true,
              present: true,
              containerState: true,
              restartCount: true,
            },
          },
        },
      });

      const workers = full.rotomDeviceId ? cachedWorkers(full.id) : null;
      // Never expose tokenHash.
      const { tokenHash: _hidden, ...safe } = full;
      return textResult(
        serialize({
          ...safe,
          liveSocket: isOnline(full.id),
          inMaintenance: inMaintenance(full),
          rotomWorkers: workers
            ? { readAt: new Date(workers.at).toISOString(), workers: workers.workers }
            : null,
        }),
      );
    },
  },

  {
    name: "get_device_metrics",
    description:
      "Read recent CPU, memory, storage, temperature, and optional Rotom metric history samples for a device.",
    permission: "devices.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Device id, serial, or exact name." },
        hours: {
          type: "number",
          minimum: 0.25,
          maximum: 168,
          description: "Hours of history to return (default 6, max 168).",
        },
        includeRotom: {
          type: "boolean",
          description: "Also include Rotom scanner history samples (default false).",
        },
        limit: {
          type: "integer",
          minimum: 10,
          maximum: 500,
          description: "Maximum samples returned per series (default 120).",
        },
      },
      required: ["device"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          device: z.string().min(1),
          hours: z.number().min(0.25).max(168).optional(),
          includeRotom: z.boolean().optional(),
          limit: z.number().int().min(10).max(500).optional(),
        }),
        raw,
      );
      const device = await resolveDevice(args.device);
      const hours = args.hours ?? 6;
      const limit = args.limit ?? 120;
      const since = new Date(Date.now() - hours * 3_600_000);

      const samples = await prisma.deviceMetricSample.findMany({
        where: { deviceId: device.id, at: { gte: since } },
        orderBy: { at: "desc" },
        take: limit,
        select: {
          at: true,
          cpuPercent: true,
          loadAvg1: true,
          memAvailableBytes: true,
          memTotalBytes: true,
          freeBytes: true,
          totalBytes: true,
          cpuTempC: true,
          batteryTempC: true,
        },
      });

      const rotomSamples = args.includeRotom
        ? await prisma.rotomSample.findMany({
            where: { deviceId: device.id, at: { gte: since } },
            orderBy: { at: "desc" },
            take: limit,
            select: {
              at: true,
              connected: true,
              enabled: true,
              canBeUsed: true,
              inUse: true,
              workerCount: true,
              workersInUse: true,
              requestRate: true,
              requestMs: true,
            },
          })
        : undefined;

      return textResult(
        serialize({
          deviceId: device.id,
          deviceName: device.name,
          since,
          samples: samples.reverse(),
          ...(rotomSamples ? { rotomSamples: rotomSamples.reverse() } : {}),
        }),
      );
    },
  },

  {
    name: "list_groups",
    description:
      "List device groups, their device counts, concurrency caps, MITM package/path metadata (without secret config contents), and join installs.",
    permission: "devices.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      const groups = await prisma.deviceGroup.findMany({
        orderBy: { name: "asc" },
        include: {
          _count: { select: { devices: true } },
          joinInstalls: {
            include: {
              appVersion: {
                select: {
                  id: true,
                  version: true,
                  appTarget: { select: { packageName: true, displayName: true } },
                },
              },
            },
          },
        },
      });
      return textResult(
        serialize(
          groups.map((g) => ({
            id: g.id,
            name: g.name,
            deviceCount: g._count.devices,
            maxConcurrency: g.maxConcurrency,
            hasPreInstallHook: Boolean(g.preInstallHook),
            hasPostInstallHook: Boolean(g.postInstallHook),
            mitmPackageName: g.mitmPackageName,
            mitmLabel: g.mitmLabel,
            mitmConfigPath: g.mitmConfigPath,
            hasMitmConfig: Boolean(g.mitmConfig),
            joinInstalls: g.joinInstalls.map((j) => ({
              appVersionId: j.appVersion.id,
              packageName: j.appVersion.appTarget.packageName,
              displayName: j.appVersion.appTarget.displayName,
              version: j.appVersion.version,
            })),
          })),
        ),
      );
    },
  },

  {
    name: "list_hosts",
    description:
      "List Redroid Linux hosts with architecture, kernel, Docker status, container count, capacity recommendation, and converge state.",
    permission: "hosts.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      const [hosts, redroidSettings] = await Promise.all([
        prisma.device.findMany({
          where: { kind: "HOST" },
          orderBy: { name: "asc" },
          include: {
            redroidHost: {
              include: {
                defaultGroup: { select: { id: true, name: true } },
                _count: { select: { instances: { where: { present: true } } } },
              },
            },
          },
        }),
        getRedroidSettings(),
      ]);

      return textResult(
        serialize(
          hosts.map((h) => {
            const rh = h.redroidHost;
            const capacity = planCapacity(redroidSettings, h.cpuCount, h.memTotalBytes);
            return {
              id: h.id,
              name: h.name,
              serial: h.serial,
              status: h.status,
              liveSocket: isOnline(h.id),
              localIp: h.localIp,
              agentVersion: h.agentVersion,
              cpuCount: h.cpuCount,
              cpuPercent: h.cpuPercent,
              memAvailableBytes: h.memAvailableBytes,
              memTotalBytes: h.memTotalBytes,
              freeBytes: h.freeBytes,
              totalBytes: h.totalBytes,
              redroid: rh
                ? {
                    arch: rh.arch,
                    kernel: rh.kernel,
                    dockerVersion: rh.dockerVersion,
                    binderOk: rh.binderOk,
                    adopted: Boolean(rh.adoptedAt),
                    convergingSince: rh.convergingSince,
                    convergeOwedAt: rh.convergeOwedAt,
                    appliedAt: rh.appliedAt,
                    lastError: rh.lastError,
                    instanceCount: rh._count.instances,
                    workersOverride: rh.workers,
                    memLimitBytesOverride: rh.memLimitBytes,
                    defaultGroup: rh.defaultGroup,
                    capacity,
                  }
                : null,
            };
          }),
        ),
      );
    },
  },

  {
    name: "get_host",
    description: "Inspect a single Redroid host and all of its configured container instances.",
    permission: "hosts.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Host device id, serial, or exact name." },
      },
      required: ["host"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const { host: ref } = parseArgs(z.object({ host: z.string().min(1) }), raw);
      const device = await resolveDevice(ref, "HOST");
      const [rh, redroidSettings] = await Promise.all([
        prisma.redroidHost.findUnique({
          where: { deviceId: device.id },
          include: {
            defaultGroup: { select: { id: true, name: true } },
            instances: {
              orderBy: { index: "asc" },
              include: {
                device: {
                  select: {
                    id: true,
                    name: true,
                    status: true,
                    rotomConnected: true,
                    rotomInUse: true,
                    maintenanceUntil: true,
                  },
                },
              },
            },
          },
        }),
        getRedroidSettings(),
      ]);

      return textResult(
        serialize({
          id: device.id,
          name: device.name,
          serial: device.serial,
          status: device.status,
          liveSocket: isOnline(device.id),
          cpuCount: device.cpuCount,
          memTotalBytes: device.memTotalBytes,
          memAvailableBytes: device.memAvailableBytes,
          capacity: planCapacity(redroidSettings, device.cpuCount, device.memTotalBytes),
          redroidHost: rh,
        }),
      );
    },
  },

  {
    name: "list_rollouts",
    description:
      "List recent app rollouts with their status, mode, target version, and job counts.",
    permission: "rollouts.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["PENDING", "CANARY", "SOAKING", "RUNNING", "PAUSED", "COMPLETED", "CANCELLED"],
        },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Defaults to 20." },
      },
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          status: z
            .enum(["PENDING", "CANARY", "SOAKING", "RUNNING", "PAUSED", "COMPLETED", "CANCELLED"])
            .optional(),
          limit: z.number().int().min(1).max(100).optional(),
        }),
        raw,
      );

      const rollouts = await prisma.rollout.findMany({
        where: args.status ? { status: args.status } : undefined,
        orderBy: { createdAt: "desc" },
        take: args.limit ?? 20,
        include: {
          appVersion: {
            select: {
              id: true,
              version: true,
              appTarget: { select: { packageName: true, displayName: true } },
            },
          },
          jobs: { select: { state: true } },
        },
      });

      return textResult(
        serialize(
          rollouts.map((r) => {
            const counts: Record<string, number> = {};
            for (const j of r.jobs) counts[j.state] = (counts[j.state] ?? 0) + 1;
            return {
              id: r.id,
              status: r.status,
              mode: r.mode,
              note: r.note,
              forceClean: r.forceClean,
              canaryCount: r.canaryCount,
              soakMinutes: r.soakMinutes,
              createdAt: r.createdAt,
              startedAt: r.startedAt,
              finishedAt: r.finishedAt,
              appVersion: r.appVersion,
              totalJobs: r.jobs.length,
              jobCounts: counts,
            };
          }),
        ),
      );
    },
  },

  {
    name: "get_rollout",
    description:
      "Inspect a single rollout in detail, including job status counts and individual jobs (optionally filtered by job state).",
    permission: "rollouts.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        rolloutId: { type: "string" },
        jobState: {
          type: "string",
          enum: [
            "QUEUED",
            "DISPATCHED",
            "DOWNLOADING",
            "EXTRACTING",
            "INSTALLING",
            "VERIFYING",
            "SUCCESS",
            "FAILED",
            "CANCELLED",
            "SKIPPED",
          ],
        },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Defaults to 100." },
      },
      required: ["rolloutId"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          rolloutId: z.string().min(1),
          jobState: z
            .enum([
              "QUEUED",
              "DISPATCHED",
              "DOWNLOADING",
              "EXTRACTING",
              "INSTALLING",
              "VERIFYING",
              "SUCCESS",
              "FAILED",
              "CANCELLED",
              "SKIPPED",
            ])
            .optional(),
          limit: z.number().int().min(1).max(500).optional(),
        }),
        raw,
      );

      const rollout = await prisma.rollout.findUnique({
        where: { id: args.rolloutId },
        include: {
          appVersion: {
            select: {
              id: true,
              version: true,
              status: true,
              appTarget: { select: { packageName: true, displayName: true } },
            },
          },
          jobs: {
            where: args.jobState ? { state: args.jobState } : undefined,
            orderBy: { queuedAt: "asc" },
            take: args.limit ?? 100,
            select: {
              id: true,
              deviceId: true,
              device: { select: { name: true, status: true } },
              state: true,
              isCanary: true,
              attempt: true,
              fromVersion: true,
              toVersion: true,
              lastError: true,
              startedAt: true,
              finishedAt: true,
            },
          },
        },
      });
      if (!rollout) throw new Error(`Rollout not found: ${args.rolloutId}`);

      const allStates = await prisma.job.groupBy({
        by: ["state"],
        where: { rolloutId: rollout.id },
        _count: { _all: true },
      });

      const { mitmConfig: _hidden, ...safeRollout } = rollout;
      return textResult(
        serialize({
          ...safeRollout,
          jobCounts: Object.fromEntries(allStates.map((s) => [s.state, s._count._all])),
        }),
      );
    },
  },

  {
    name: "list_versions",
    description:
      "List tracked app targets and their discovered/cached APK versions (filter by packageName, status, or approved).",
    permission: "rollouts.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        packageName: { type: "string" },
        status: { type: "string", enum: ["DISCOVERED", "CACHING", "READY", "FAILED"] },
        approved: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Defaults to 30." },
      },
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          packageName: z.string().optional(),
          status: z.enum(["DISCOVERED", "CACHING", "READY", "FAILED"]).optional(),
          approved: z.boolean().optional(),
          limit: z.number().int().min(1).max(100).optional(),
        }),
        raw,
      );

      const versions = await prisma.appVersion.findMany({
        where: {
          ...(args.packageName ? { appTarget: { packageName: args.packageName } } : {}),
          ...(args.status ? { status: args.status } : {}),
          ...(args.approved !== undefined ? { approved: args.approved } : {}),
        },
        orderBy: { discoveredAt: "desc" },
        take: args.limit ?? 30,
        select: {
          id: true,
          version: true,
          versionCode: true,
          arch: true,
          source: true,
          status: true,
          approved: true,
          sizeBytes: true,
          error: true,
          discoveredAt: true,
          publishedAt: true,
          appTarget: { select: { id: true, packageName: true, displayName: true } },
        },
      });

      return textResult(serialize({ count: versions.length, versions }));
    },
  },

  {
    name: "list_monitor_rules",
    description:
      "List configured monitoring rules, their escalation steps, active failure counts, and recent monitor events.",
    permission: "monitoring.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        recentEventsLimit: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          description: "Number of recent monitor events to include (default 20).",
        },
      },
      additionalProperties: false,
    },
    handler: async (raw) => {
      const { recentEventsLimit } = parseArgs(
        z.object({ recentEventsLimit: z.number().int().min(0).max(100).optional() }),
        raw,
      );

      const [rules, recentEvents] = await Promise.all([
        prisma.monitorRule.findMany({
          orderBy: { position: "asc" },
          include: {
            group: { select: { id: true, name: true } },
            steps: { orderBy: { atFailure: "asc" } },
            _count: { select: { states: { where: { failures: { gt: 0 } } } } },
          },
        }),
        recentEventsLimit === 0
          ? []
          : prisma.monitorEvent.findMany({
              orderBy: { at: "desc" },
              take: recentEventsLimit ?? 20,
              select: {
                id: true,
                at: true,
                signal: true,
                level: true,
                message: true,
                action: true,
                actionOk: true,
                recovery: true,
                detail: true,
                device: { select: { id: true, name: true } },
              },
            }),
      ]);

      return textResult(
        serialize({
          rules: rules.map((r) => ({
            id: r.id,
            name: r.name,
            enabled: r.enabled,
            appliesTo: r.appliesTo,
            signal: r.signal,
            packageName: r.packageName,
            group: r.group,
            threshold: r.threshold,
            cooldownSeconds: r.cooldownSeconds,
            windowStart: r.windowStart,
            windowEnd: r.windowEnd,
            notifyLevel: r.notifyLevel,
            firingDevices: r._count.states,
            steps: r.steps.map((s) => ({
              atFailure: s.atFailure,
              action: s.action,
              command: s.command,
            })),
          })),
          recentEvents,
        }),
      );
    },
  },

  {
    name: "list_audit_logs",
    description: "Read recent AuditLog entries (including actions taken via dashboard and MCP).",
    permission: "rollouts.read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        actionPrefix: {
          type: "string",
          description: "Optional prefix filter on action (e.g. 'mcp.', 'rollout.', 'device.').",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Defaults to 50." },
      },
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          actionPrefix: z.string().optional(),
          limit: z.number().int().min(1).max(200).optional(),
        }),
        raw,
      );
      const rows = await prisma.auditLog.findMany({
        where: args.actionPrefix ? { action: { startsWith: args.actionPrefix } } : undefined,
        orderBy: { createdAt: "desc" },
        take: args.limit ?? 50,
      });
      return textResult(serialize({ count: rows.length, entries: rows }));
    },
  },

  // --- Operational Controls (OPERATOR) -------------------------------------
  {
    name: "set_device_maintenance",
    description:
      "Put a box into maintenance for N minutes (stops scanner via group pre-install hook) or release it with minutes: 0 (restarts scanner via post-install hook).",
    permission: "devices.maintenance",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Box id, serial, or exact name." },
        minutes: {
          type: "integer",
          minimum: 0,
          maximum: MAX_MAINTENANCE_MINUTES,
          description: "Minutes to park the box, or 0 to release it from maintenance.",
        },
      },
      required: ["device", "minutes"],
      additionalProperties: false,
    },
    handler: async (raw, ctx) => {
      const args = parseArgs(
        z.object({
          device: z.string().min(1),
          minutes: z.number().int().min(0).max(MAX_MAINTENANCE_MINUTES),
        }),
        raw,
      );
      const device = await resolveDevice(args.device, "BOX");
      const actor = `mcp:${ctx.tokenLabel}`;
      const outcome =
        args.minutes > 0
          ? await enterMaintenance(device.id, args.minutes, actor)
          : await releaseMaintenance(device.id, actor);
      if (args.minutes === 0) nudge();
      return textResult(
        serialize({
          deviceId: device.id,
          deviceName: outcome.deviceName,
          until: outcome.until,
          hook: outcome.hook,
        }),
      );
    },
  },

  {
    name: "approve_device",
    description:
      "Approve or unapprove a box. Approving a box optionally queues its group's configured join installs.",
    permission: "devices.manage",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Box id, serial, or exact name." },
        approved: { type: "boolean" },
        queueJoinInstalls: {
          type: "boolean",
          description: "When approving, also queue the group's join installs (default true).",
        },
      },
      required: ["device", "approved"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          device: z.string().min(1),
          approved: z.boolean(),
          queueJoinInstalls: z.boolean().optional(),
        }),
        raw,
      );
      const device = await resolveDevice(args.device, "BOX");
      await prisma.device.update({
        where: { id: device.id },
        data: { approved: args.approved },
      });
      let queued = 0;
      if (args.approved && args.queueJoinInstalls !== false) {
        queued = await queueJoinInstalls(device.id);
      }
      return textResult({
        ok: true,
        deviceId: device.id,
        deviceName: device.name,
        approved: args.approved,
        joinInstallsQueued: queued,
      });
    },
  },

  {
    name: "update_device",
    description: "Update a device's display name, assigned device group, or operator notes.",
    permission: "devices.manage",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Device id, serial, or exact name." },
        name: { type: "string", minLength: 1, maxLength: 120 },
        groupId: {
          type: ["string", "null"],
          description: "Device group id, or null to unassign.",
        },
        notes: { type: ["string", "null"], maxLength: 2000 },
      },
      required: ["device"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          device: z.string().min(1),
          name: z.string().trim().min(1).max(120).optional(),
          groupId: z.string().nullable().optional(),
          notes: z.string().max(2000).nullable().optional(),
        }),
        raw,
      );
      const device = await resolveDevice(args.device);
      if (args.groupId) {
        const group = await prisma.deviceGroup.findUnique({
          where: { id: args.groupId },
          select: { id: true },
        });
        if (!group) throw new Error(`Device group not found: ${args.groupId}`);
      }
      const updated = await prisma.device.update({
        where: { id: device.id },
        data: {
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.groupId !== undefined ? { groupId: args.groupId } : {}),
          ...(args.notes !== undefined ? { notes: args.notes } : {}),
        },
        select: { id: true, name: true, groupId: true, notes: true },
      });
      return textResult(updated);
    },
  },

  {
    name: "capture_screenshot",
    description:
      "Capture a live PNG screenshot from an online box and return it as an image so you can visually inspect what is on its screen.",
    permission: "devices.diagnostics",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Box id, serial, or exact name." },
      },
      required: ["device"],
      additionalProperties: false,
    },
    handler: async (raw, ctx) => {
      const { device: ref } = parseArgs(z.object({ device: z.string().min(1) }), raw);
      const device = await resolveDevice(ref, "BOX");
      const { screenshotId } = await requestScreenshot(device.id, `mcp:${ctx.tokenId}`);
      const file = screenshotPath(device.id, screenshotId);
      const bytes = await fsp.readFile(file);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                deviceId: device.id,
                deviceName: device.name,
                screenshotId,
                sizeBytes: bytes.length,
              },
              null,
              2,
            ),
          },
          {
            type: "image",
            data: bytes.toString("base64"),
            mimeType: "image/png",
          },
        ],
      };
    },
  },

  {
    name: "collect_device_logs",
    description:
      "Ask an online box to collect and upload a diagnostic log bundle zip, waiting until the upload completes.",
    permission: "devices.diagnostics",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Box id, serial, or exact name." },
      },
      required: ["device"],
      additionalProperties: false,
    },
    handler: async (raw, ctx) => {
      const { device: ref } = parseArgs(z.object({ device: z.string().min(1) }), raw);
      const device = await resolveDevice(ref, "BOX");
      const { bundleId } = await requestBundle(device.id, `mcp:${ctx.tokenId}`);
      const row = await prisma.deviceLogBundle.findUnique({
        where: { id: bundleId },
        select: { id: true, state: true, sizeBytes: true, completedAt: true },
      });
      return textResult(
        serialize({
          deviceId: device.id,
          deviceName: device.name,
          bundleId,
          ...row,
          downloadPath: `/api/devices/${device.id}/logs/${bundleId}`,
        }),
      );
    },
  },

  {
    name: "rotom_device_action",
    description:
      "Send a control action to a Rotom-matched box through Rotom (restart, reboot, enable, disable, disconnect). Note: action 'reboot' requires the Reboots guardrail to be enabled.",
    permission: "monitoring.rotom",
    resolvePermissions: (args) =>
      args.action === "reboot" ? ["devices.reboot"] : ["monitoring.rotom"],
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Box id, serial, or exact name." },
        action: {
          type: "string",
          enum: ["restart", "reboot", "enable", "disable", "disconnect"],
        },
      },
      required: ["device", "action"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      if (!rotomEnabled()) throw new Error("Rotom integration is off.");
      const args = parseArgs(
        z.object({
          device: z.string().min(1),
          action: z.enum(["restart", "reboot", "enable", "disable", "disconnect"]),
        }),
        raw,
      );
      const device = await resolveDevice(args.device, "BOX");
      if (!device.rotomDeviceId) {
        throw new Error(`"${device.name}" is not matched to a Rotom device.`);
      }
      const ok = await deviceAction(device.rotomDeviceId, args.action as RotomAction);
      if (!ok) throw new Error(`Rotom refused the ${args.action} action.`);
      return textResult({
        ok: true,
        deviceId: device.id,
        deviceName: device.name,
        action: args.action,
      });
    },
  },

  {
    name: "sync_rotom",
    description: "Trigger an immediate Rotom fleet sync.",
    permission: "monitoring.rotom",
    annotations: { idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      if (!rotomEnabled()) throw new Error("Rotom integration is off.");
      const result = await syncDevices();
      return textResult({ ok: true, ...result });
    },
  },

  {
    name: "poll_sources",
    description: "Poll all enabled version source feeds immediately for new APK builds.",
    permission: "rollouts.versions",
    annotations: { idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => textResult(await pollAllSources()),
  },

  {
    name: "run_monitor",
    description: "Trigger an immediate monitoring evaluation pass across the fleet.",
    permission: "monitoring.manage",
    annotations: { idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      await evaluate();
      return textResult({ ok: true });
    },
  },

  {
    name: "set_monitor_rule_enabled",
    description:
      "Enable or disable a monitoring rule by id and push updated probe specs to connected boxes.",
    permission: "monitoring.manage",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        ruleId: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["ruleId", "enabled"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(z.object({ ruleId: z.string().min(1), enabled: z.boolean() }), raw);
      const rule = await prisma.monitorRule.update({
        where: { id: args.ruleId },
        data: { enabled: args.enabled },
        select: { id: true, name: true, enabled: true },
      });
      const pushed = await broadcastWelcome();
      return textResult({ ...rule, welcomePushed: pushed });
    },
  },

  {
    name: "preview_device_config",
    description:
      "Preview the rendered MITM config that would be written to a box (contains credentials, so Operator scope is required and audited).",
    permission: "rollouts.config_read",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Box id, serial, or exact name." },
      },
      required: ["device"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const { device: ref } = parseArgs(z.object({ device: z.string().min(1) }), raw);
      const device = await resolveDevice(ref, "BOX");
      return textResult(await previewConfig(device.id));
    },
  },

  // --- Guardrailed High-Impact Controls ------------------------------------
  {
    name: "reboot_device",
    description:
      "Reboot an online box via its agent socket. Refuses Linux hosts (Redroid machines) to prevent taking down every container on a VPS. Requires the Reboots guardrail in Settings -> MCP.",
    permission: "devices.reboot",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Box id, serial, or exact name." },
      },
      required: ["device"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const { device: ref } = parseArgs(z.object({ device: z.string().min(1) }), raw);
      const device = await resolveDevice(ref, "BOX");
      const sent = sendTo(device.id, { type: "reboot" });
      if (!sent) throw new Error(`"${device.name}" is offline.`);
      return textResult({ ok: true, deviceId: device.id, deviceName: device.name });
    },
  },

  {
    name: "create_rollout",
    description:
      "Start a manual rollout of a cached (READY) app version. Must explicitly specify deviceIds, groupId, or targetAll: true — an empty selection never silently widens to the whole fleet. Requires the Rollouts guardrail in Settings -> MCP.",
    permission: "rollouts.deploy",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        appVersionId: { type: "string" },
        deviceIds: {
          type: "array",
          items: { type: "string" },
          description: "Explicit box ids to target.",
        },
        groupId: { type: "string", description: "Target all approved boxes in this group." },
        targetAll: {
          type: "boolean",
          description: "Set true to explicitly target every approved box in the fleet.",
        },
        forceClean: {
          type: "boolean",
          description: "Uninstall before installing (wipes app data).",
        },
        canaryCount: { type: "integer", minimum: 0 },
        soakMinutes: { type: "integer", minimum: 0 },
        maxConcurrency: { type: ["integer", "null"], minimum: 1 },
        skipUpToDate: { type: "boolean", description: "Defaults to true." },
        writeConfig: { type: "boolean", description: "Defaults to true." },
        hookMode: { type: "string", enum: ["NORMAL", "POST_ONLY", "NONE"] },
        note: { type: "string", maxLength: 240 },
      },
      required: ["appVersionId"],
      additionalProperties: false,
    },
    handler: async (raw, ctx) => {
      const args = parseArgs(
        z.object({
          appVersionId: z.string().min(1),
          deviceIds: z.array(z.string().min(1)).optional(),
          groupId: z.string().min(1).optional(),
          targetAll: z.boolean().optional(),
          forceClean: z.boolean().optional(),
          canaryCount: z.number().int().min(0).optional(),
          soakMinutes: z.number().int().min(0).optional(),
          maxConcurrency: z.number().int().positive().nullable().optional(),
          skipUpToDate: z.boolean().optional(),
          writeConfig: z.boolean().optional(),
          hookMode: z.enum(["NORMAL", "POST_ONLY", "NONE"]).optional(),
          note: z.string().max(240).optional(),
        }),
        raw,
      );

      let resolvedIds: string[] | undefined;
      if (args.deviceIds && args.deviceIds.length > 0) {
        resolvedIds = args.deviceIds;
      } else if (args.groupId) {
        const groupDevices = await prisma.device.findMany({
          where: { kind: "BOX", approved: true, groupId: args.groupId },
          select: { id: true },
        });
        if (groupDevices.length === 0) {
          throw new Error("That group has no approved boxes — rollout refused.");
        }
        resolvedIds = groupDevices.map((d) => d.id);
      } else if (args.targetAll === true) {
        resolvedIds = undefined;
      } else {
        throw new Error(
          "Specify deviceIds, groupId, or targetAll: true. An omitted target is refused so a fleet-wide rollout never starts by accident.",
        );
      }

      const rollout = await createRollout({
        appVersionId: args.appVersionId,
        deviceIds: resolvedIds,
        forceClean: args.forceClean,
        canaryCount: args.canaryCount,
        soakMinutes: args.soakMinutes,
        maxConcurrency: args.maxConcurrency,
        skipUpToDate: args.skipUpToDate,
        writeConfig: args.writeConfig,
        hookMode: args.hookMode,
        note: args.note
          ? `${args.note} (via MCP: ${ctx.tokenLabel})`
          : `via MCP: ${ctx.tokenLabel}`,
      });
      nudge();
      return textResult(
        serialize({
          id: rollout.id,
          status: rollout.status,
          jobs: rollout.jobs.length,
        }),
      );
    },
  },

  {
    name: "manage_rollout",
    description:
      "Resume a paused rollout, cancel a rollout, retry failed jobs in a rollout, or retry/cancel a single job. Requires the Rollouts guardrail in Settings -> MCP.",
    permission: "rollouts.deploy",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["resume", "cancel", "retry_failed", "retry_job", "cancel_job"],
        },
        rolloutId: {
          type: "string",
          description: "Required for resume, cancel, and retry_failed.",
        },
        jobId: {
          type: "string",
          description: "Required for retry_job and cancel_job.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          action: z.enum(["resume", "cancel", "retry_failed", "retry_job", "cancel_job"]),
          rolloutId: z.string().min(1).optional(),
          jobId: z.string().min(1).optional(),
        }),
        raw,
      );

      switch (args.action) {
        case "resume": {
          if (!args.rolloutId) throw new Error("rolloutId is required for resume");
          await resumeRollout(args.rolloutId);
          nudge();
          return textResult({ ok: true, action: "resume", rolloutId: args.rolloutId });
        }
        case "cancel": {
          if (!args.rolloutId) throw new Error("rolloutId is required for cancel");
          const cancelled = await cancelRollout(args.rolloutId);
          return textResult({ ok: true, action: "cancel", rolloutId: args.rolloutId, cancelled });
        }
        case "retry_failed": {
          if (!args.rolloutId) throw new Error("rolloutId is required for retry_failed");
          const retried = await retryFailedJobs(args.rolloutId);
          nudge();
          return textResult({
            ok: true,
            action: "retry_failed",
            rolloutId: args.rolloutId,
            retried,
          });
        }
        case "retry_job": {
          if (!args.jobId) throw new Error("jobId is required for retry_job");
          await retryJob(args.jobId);
          nudge();
          return textResult({ ok: true, action: "retry_job", jobId: args.jobId });
        }
        case "cancel_job": {
          if (!args.jobId) throw new Error("jobId is required for cancel_job");
          const job = await cancelJob(args.jobId);
          if (job) sendTo(job.deviceId, { type: "cancel_job", jobId: job.id });
          nudge();
          return textResult({ ok: true, action: "cancel_job", jobId: args.jobId });
        }
      }
    },
  },

  {
    name: "manage_version",
    description:
      "Cache a discovered app version onto the hub, approve/unapprove it for auto-updates, or prune old cached artifacts. Requires the Rollouts guardrail in Settings -> MCP.",
    permission: "rollouts.versions",
    annotations: { destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["cache", "approve", "unapprove", "prune"] },
        appVersionId: {
          type: "string",
          description: "Required for cache, approve, and unapprove.",
        },
        keepLatest: {
          type: "integer",
          minimum: 1,
          description: "For prune: number of newest builds to keep per target.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          action: z.enum(["cache", "approve", "unapprove", "prune"]),
          appVersionId: z.string().min(1).optional(),
          keepLatest: z.number().int().min(1).optional(),
        }),
        raw,
      );

      if (args.action === "prune") {
        const removed = await pruneArtifacts(args.keepLatest);
        return textResult({ ok: true, removed });
      }

      if (!args.appVersionId) {
        throw new Error(`appVersionId is required for ${args.action}`);
      }
      const version = await prisma.appVersion.findUnique({ where: { id: args.appVersionId } });
      if (!version) throw new Error(`App version not found: ${args.appVersionId}`);

      if (args.action === "cache") {
        void cacheVersion(version.id).catch(() => undefined);
        return textResult({
          ok: true,
          appVersionId: version.id,
          version: version.version,
          message: "Caching started in background.",
        });
      }

      const approved = args.action === "approve";
      await prisma.appVersion.update({ where: { id: version.id }, data: { approved } });
      return textResult({ ok: true, appVersionId: version.id, version: version.version, approved });
    },
  },

  {
    name: "push_device_config",
    description:
      "Rewrite a box's MITM config file (from its group template or custom content) and restart its MITM. Requires the Rollouts guardrail in Settings -> MCP.",
    permission: "rollouts.config_push",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Box id, serial, or exact name." },
        content: {
          type: ["string", "null"],
          description:
            "Optional custom config template. Omit or pass null to use the group's template.",
        },
      },
      required: ["device"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          device: z.string().min(1),
          content: z
            .string()
            .max(256 * 1024)
            .nullish(),
        }),
        raw,
      );
      const device = await resolveDevice(args.device, "BOX");
      const outcome = await pushConfig(device.id, args.content ?? null);
      return textResult({ deviceId: device.id, deviceName: device.name, ...outcome });
    },
  },

  {
    name: "scale_host",
    description:
      "Scale a Redroid host to a target container count (or add N instances with optional worker count), optionally overriding per-host workers or memory limit, and converge it. Requires the Host scaling guardrail in Settings -> MCP.",
    permission: "hosts.scale",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Host device id, serial, or exact name." },
        mode: {
          type: "string",
          enum: ["set", "add"],
          description:
            "'set' brings total instances to count (0..64); 'add' adds count new instances.",
        },
        count: { type: "integer", minimum: 0, maximum: 64 },
        workers: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: 50,
          description: "Optional worker override (1..50), or null to inherit fleet setting.",
        },
        memLimitBytes: {
          type: ["integer", "null"],
          minimum: 512 * 1024 * 1024,
          maximum: 64 * 1024 * 1024 * 1024,
          description: "For mode 'set': per-container memory cap in bytes, or null to inherit.",
        },
      },
      required: ["host", "count"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          host: z.string().min(1),
          mode: z.enum(["set", "add"]).optional(),
          count: z.number().int().min(0).max(64),
          workers: z.number().int().min(1).max(50).nullable().optional(),
          memLimitBytes: z
            .number()
            .int()
            .min(512 * 1024 * 1024)
            .max(64 * 1024 * 1024 * 1024)
            .nullable()
            .optional(),
        }),
        raw,
      );
      const device = await resolveDevice(args.host, "HOST");
      const rh = await prisma.redroidHost.findUnique({
        where: { deviceId: device.id },
        select: {
          adoptedAt: true,
          _count: { select: { instances: { where: { present: true } } } },
        },
      });
      if (!rh) throw new Error(`"${device.name}" has no Redroid host record.`);
      if (!rh.adoptedAt) throw new Error(`Adopt "${device.name}" first before scaling.`);

      if (args.mode === "add") {
        if (args.count < 1) throw new Error("count must be at least 1 for mode 'add'.");
        if (rh._count.instances + args.count > 64) {
          throw new Error("64 containers on one machine is the maximum.");
        }
        const changed = await addInstances(device.id, args.count, args.workers ?? null);
        const converge = await convergeHost(device.id);
        return textResult({ hostId: device.id, hostName: device.name, ...changed, ...converge });
      }

      if (args.memLimitBytes !== undefined) {
        await setHostMemLimit(
          device.id,
          args.memLimitBytes === null ? null : BigInt(args.memLimitBytes),
        );
      }
      if (args.workers !== undefined) {
        await setHostWorkers(device.id, args.workers);
      }
      const changed = await setInstanceCount(device.id, args.count);
      const converge = await convergeHost(device.id);
      return textResult({ hostId: device.id, hostName: device.name, ...changed, ...converge });
    },
  },

  {
    name: "converge_host",
    description:
      "Converge a Redroid host's docker-compose file, or adopt an unadopted host's existing containers. Requires the Host scaling guardrail in Settings -> MCP.",
    permission: "hosts.scale",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Host device id, serial, or exact name." },
        action: {
          type: "string",
          enum: ["converge", "adopt"],
          description: "Defaults to 'converge'.",
        },
        force: {
          type: "boolean",
          description: "Re-send the compose file even if its sha256 already matches.",
        },
      },
      required: ["host"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          host: z.string().min(1),
          action: z.enum(["converge", "adopt"]).optional(),
          force: z.boolean().optional(),
        }),
        raw,
      );
      const device = await resolveDevice(args.host, "HOST");
      if (args.action === "adopt") {
        const adopted = await adoptHost(device.id);
        return textResult({ hostId: device.id, hostName: device.name, ...adopted });
      }
      const result = await convergeHost(device.id, { force: args.force === true });
      return textResult({ hostId: device.id, hostName: device.name, ...result });
    },
  },

  {
    name: "exec_device",
    description:
      "Run a root shell command on an online box or host and return its output. Off by default — requires 'Allow shell commands' to be enabled in Settings -> MCP.",
    permission: "devices.exec",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Device id, serial, or exact name." },
        command: { type: "string", minLength: 1, maxLength: 4096 },
        timeoutSeconds: {
          type: "integer",
          minimum: 1,
          maximum: 600,
          description: "Command timeout in seconds (default 60, max 600).",
        },
      },
      required: ["device", "command"],
      additionalProperties: false,
    },
    handler: async (raw) => {
      const args = parseArgs(
        z.object({
          device: z.string().min(1),
          command: z.string().min(1).max(4096),
          timeoutSeconds: z.number().int().min(1).max(600).optional(),
        }),
        raw,
      );
      const device = await resolveDevice(args.device);
      const outcome = await execOnDevice(device.id, args.command, args.timeoutSeconds);
      return textResult({
        deviceId: device.id,
        deviceName: device.name,
        ...outcome,
      });
    },
  },
  ...MCP_SCHEDULE_TOOLS,
];

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

export const MCP_RESOURCES: McpResourceDefinition[] = [
  {
    uri: "magnemite://fleet/summary",
    permission: "devices.read",
    name: "Fleet summary",
    description: "Live overview of boxes, hosts, Rotom connectivity, active rollouts, and faults.",
    mimeType: "application/json",
    read: async () => JSON.stringify(await buildFleetSummary(), null, 2),
  },
  {
    uri: "magnemite://fleet/health",
    permission: "devices.read",
    name: "Integration health",
    description: "Status of database, edge, Rotom, version sources, and notification channels.",
    mimeType: "application/json",
    read: async () => JSON.stringify(serialize(await collectHealth(false)), null, 2),
  },
  {
    uri: "magnemite://fleet/groups",
    permission: "devices.read",
    name: "Device groups",
    description: "Configured device groups and their non-secret MITM metadata.",
    mimeType: "application/json",
    read: async () => {
      const groups = await prisma.deviceGroup.findMany({
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          maxConcurrency: true,
          mitmPackageName: true,
          mitmLabel: true,
          mitmConfigPath: true,
          _count: { select: { devices: true } },
        },
      });
      return JSON.stringify(serialize(groups), null, 2);
    },
  },
  {
    uri: "magnemite://fleet/schedules",
    permission: "schedules.read",
    name: "Schedules",
    description: "Configured schedules and their next firing instants.",
    mimeType: "application/json",
    read: async () => {
      const rows = await prisma.schedule.findMany({
        orderBy: [{ enabled: "desc" }, { nextRunAt: "asc" }],
        select: {
          id: true,
          name: true,
          enabled: true,
          appliesTo: true,
          action: true,
          target: true,
          cron: true,
          runAt: true,
          timezone: true,
          nextRunAt: true,
          lastRunAt: true,
        },
      });
      return JSON.stringify(serialize(rows), null, 2);
    },
  },
];
