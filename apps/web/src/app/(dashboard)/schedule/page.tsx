import Link from "next/link";
import { Wrench } from "lucide-react";
import { getNotifyRoutes, getScheduleSettings, prisma } from "@magnemite/db";
import { LiveRefresh } from "@/components/live-refresh";
import type { ScheduleDialogCatalog } from "@/components/schedule-dialog";
import { ScheduleRuns, type ScheduleRunRow } from "@/components/schedule-runs";
import { SchedulesTable, type ScheduleListRow } from "@/components/schedules-table";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CHANNEL_LABELS } from "@/lib/monitor-vocabulary";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function SchedulePage() {
  const user = await requireUser();
  const canOperate = user.role !== "VIEWER";

  const [
    scheduleSettings,
    notifyRoutes,
    schedules,
    recentRuns,
    groups,
    hosts,
    boxes,
    appTargets,
    readyVersions,
  ] = await Promise.all([
    getScheduleSettings(),
    getNotifyRoutes(),
    prisma.schedule.findMany({
      orderBy: [{ enabled: "desc" }, { nextRunAt: "asc" }, { name: "asc" }],
      include: {
        group: { select: { name: true } },
        host: { select: { name: true } },
        appTarget: { select: { displayName: true } },
        appVersion: {
          select: { version: true, appTarget: { select: { displayName: true } } },
        },
        runs: {
          orderBy: { startedAt: "desc" },
          take: 1,
          select: { state: true },
        },
      },
    }),
    prisma.scheduleRun.findMany({
      orderBy: { startedAt: "desc" },
      take: 30,
      include: {
        targets: {
          orderBy: { id: "asc" },
          take: 100,
        },
      },
    }),
    prisma.deviceGroup.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        _count: { select: { devices: { where: { kind: "BOX", approved: true } } } },
      },
    }),
    prisma.device.findMany({
      where: { kind: "HOST" },
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        status: true,
        redroidHost: {
          select: { _count: { select: { instances: { where: { present: true } } } } },
        },
      },
    }),
    prisma.device.findMany({
      where: { kind: "BOX", approved: true },
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        serial: true,
        groupId: true,
        status: true,
        maintenanceUntil: true,
        redroidInstance: { select: { hostId: true } },
      },
    }),
    prisma.appTarget.findMany({
      where: { manual: false },
      orderBy: { displayName: "asc" },
      select: { id: true, displayName: true, packageName: true },
    }),
    prisma.appVersion.findMany({
      where: { status: "READY" },
      orderBy: { discoveredAt: "desc" },
      take: 100,
      select: {
        id: true,
        version: true,
        appTarget: { select: { displayName: true, packageName: true } },
      },
    }),
  ]);

  const routeChannels = notifyRoutes.scheduleFailed ?? [];
  const notifyChannelsLabel =
    routeChannels.length > 0
      ? routeChannels.map((c) => CHANNEL_LABELS[c]).join(", ")
      : "no channels routed";

  const now = new Date();
  const inMaintenanceBoxes = boxes.filter(
    (b) => b.maintenanceUntil !== null && b.maintenanceUntil > now,
  );
  const maintByGroup = new Map<string, number>();
  const maintByHost = new Map<string, number>();
  for (const b of inMaintenanceBoxes) {
    if (b.groupId) maintByGroup.set(b.groupId, (maintByGroup.get(b.groupId) ?? 0) + 1);
    const hId = b.redroidInstance?.hostId;
    if (hId) maintByHost.set(hId, (maintByHost.get(hId) ?? 0) + 1);
  }

  const catalog: ScheduleDialogCatalog = {
    groups: groups.map((g) => ({
      id: g.id,
      name: g.name,
      approvedBoxes: g._count.devices,
      maintenanceBoxes: maintByGroup.get(g.id) ?? 0,
    })),
    hosts: hosts.map((h) => ({
      id: h.id,
      name: h.name,
      instanceCount: h.redroidHost?._count.instances ?? 0,
      maintenanceBoxes: maintByHost.get(h.id) ?? 0,
      online: h.status === "ONLINE",
    })),
    boxes: boxes.map((b) => ({
      id: b.id,
      name: b.name,
      serial: b.serial,
      groupId: b.groupId,
      hostId: b.redroidInstance?.hostId ?? null,
      online: b.status === "ONLINE",
      inMaintenance: b.maintenanceUntil !== null && b.maintenanceUntil > now,
    })),
    appTargets,
    readyVersions: readyVersions.map((v) => ({
      id: v.id,
      version: v.version,
      appLabel: v.appTarget.displayName,
      packageName: v.appTarget.packageName,
    })),
    totalApprovedBoxes: boxes.length,
    totalMaintenanceBoxes: inMaintenanceBoxes.length,
    notifyChannelsLabel,
  };

  const rows: ScheduleListRow[] = schedules.map((s) => ({
    id: s.id,
    name: s.name,
    enabled: s.enabled,
    appliesTo: s.appliesTo,
    action: s.action,
    command: s.command,
    timeoutSeconds: s.timeoutSeconds,
    count: s.count,
    deployMode: s.deployMode,
    appVersionId: s.appVersionId,
    appTargetId: s.appTargetId,
    forceClean: s.forceClean,
    target: s.target,
    groupId: s.groupId,
    hostId: s.hostId,
    deviceIds: Array.isArray(s.deviceIds)
      ? s.deviceIds.filter((x): x is string => typeof x === "string")
      : [],
    cron: s.cron,
    runAt: s.runAt?.toISOString() ?? null,
    timezone: s.timezone,
    notifyOnFailure: s.notifyOnFailure,
    nextRunAt: s.nextRunAt?.toISOString() ?? null,
    lastRunAt: s.lastRunAt?.toISOString() ?? null,
    groupName: s.group?.name ?? null,
    hostName: s.host?.name ?? null,
    appLabel: s.appTarget?.displayName ?? s.appVersion?.appTarget.displayName ?? null,
    versionLabel: s.appVersion?.version ?? null,
    lastRunState: s.runs[0]?.state ?? null,
  }));

  const runRows: ScheduleRunRow[] = recentRuns.map((r) => ({
    id: r.id,
    scheduleId: r.scheduleId,
    scheduleName: r.scheduleName,
    dueAt: r.dueAt?.toISOString() ?? null,
    state: r.state,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    summary: r.summary,
    error: r.error,
    rolloutId: r.rolloutId,
    requestedByEmail: r.requestedByEmail,
    targets: r.targets.map((t) => ({
      id: t.id,
      deviceId: t.deviceId,
      deviceName: t.deviceName,
      outcome: t.outcome,
      // Command outputs can contain credentials; keep them withheld from viewers.
      output: canOperate ? t.output : null,
      error: t.error,
      at: t.at.toISOString(),
    })),
  }));

  return (
    <div className="flex flex-col gap-6">
      <LiveRefresh />

      <header>
        <h1 className="font-display text-xl font-semibold tracking-tight">Schedule</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          One-shot and recurring commands, box reboots, container scaling, and app deploys across
          the fleet.
        </p>
      </header>

      {inMaintenanceBoxes.length > 0 ? (
        <div
          role="status"
          className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm"
        >
          <Wrench className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <p className="font-medium text-warning">
              {inMaintenanceBoxes.length} box{inMaintenanceBoxes.length === 1 ? "" : "es"} currently
              in maintenance
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Scheduled shell commands, reboots, and deploys automatically skip boxes in
              maintenance, and host scale-downs that would remove them are refused. Parked:{" "}
              {inMaintenanceBoxes.slice(0, 6).map((b, i) => (
                <span key={b.id}>
                  {i > 0 ? ", " : ""}
                  <Link
                    href={`/devices/${b.id}`}
                    className="font-medium text-foreground underline underline-offset-2"
                  >
                    {b.name}
                  </Link>
                </span>
              ))}
              {inMaintenanceBoxes.length > 6 ? ` and ${inMaintenanceBoxes.length - 6} more` : ""}.
            </p>
          </div>
        </div>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Schedules</CardTitle>
          <CardDescription>
            Each schedule runs in an explicit IANA timezone. Missed runs past 15 minutes are
            recorded once as missed and never run late.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <SchedulesTable
            schedules={rows}
            paused={scheduleSettings.paused}
            catalog={catalog}
            canOperate={canOperate}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Recent runs</CardTitle>
          <CardDescription>
            History is kept for 30 days and survives deleting a schedule. Expand a row to inspect
            per-target results.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ScheduleRuns runs={runRows} canOperate={canOperate} />
        </CardContent>
      </Card>
    </div>
  );
}
