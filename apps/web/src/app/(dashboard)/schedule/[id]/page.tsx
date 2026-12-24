import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, CalendarClock, Wrench } from "lucide-react";
import { describeCron, prisma, upcoming } from "@magnemite/db";
import { LiveRefresh } from "@/components/live-refresh";
import { ScheduleRuns, type ScheduleRunRow } from "@/components/schedule-runs";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { actionSummary, targetSummary } from "@/lib/schedule-vocabulary";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function ScheduleDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const canOperate = user.role !== "VIEWER";
  const { id } = await params;

  const schedule = await prisma.schedule.findUnique({
    where: { id },
    include: {
      group: { select: { name: true } },
      host: { select: { name: true } },
      appTarget: { select: { displayName: true, packageName: true } },
      appVersion: {
        select: { version: true, appTarget: { select: { displayName: true, packageName: true } } },
      },
      runs: {
        orderBy: { startedAt: "desc" },
        take: 50,
        include: {
          targets: {
            orderBy: { id: "asc" },
            take: 200,
          },
        },
      },
    },
  });

  if (!schedule) notFound();

  const deviceIds = Array.isArray(schedule.deviceIds)
    ? schedule.deviceIds.filter((x): x is string => typeof x === "string")
    : [];

  const now = new Date();
  const parkedTargets = await prisma.device.findMany({
    where: {
      kind: "BOX",
      approved: true,
      maintenanceUntil: { gt: now },
      ...(schedule.target === "GROUP" && schedule.groupId
        ? { groupId: schedule.groupId }
        : schedule.target === "HOST" && schedule.hostId
          ? { redroidInstance: { hostId: schedule.hostId, present: true } }
          : schedule.target === "DEVICES"
            ? { id: { in: deviceIds.length > 0 ? deviceIds : ["__none__"] } }
            : {}),
    },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });

  const nextFive = schedule.enabled
    ? schedule.cron
      ? upcoming({ kind: "cron", cron: schedule.cron, timezone: schedule.timezone }, 5)
      : schedule.runAt
        ? upcoming({ kind: "once", runAt: schedule.runAt, timezone: schedule.timezone }, 1)
        : []
    : [];

  const formatTz = (d: Date) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: schedule.timezone,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(d);

  const runRows: ScheduleRunRow[] = schedule.runs.map((r) => ({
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
      output: canOperate ? t.output : null,
      error: t.error,
      at: t.at.toISOString(),
    })),
  }));

  return (
    <div className="flex flex-col gap-6">
      <LiveRefresh />

      <div>
        <Link
          href="/schedule"
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to schedules
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-2.5">
          <CalendarClock className="h-5 w-5 text-muted-foreground" />
          <h1 className="font-display text-xl font-semibold tracking-tight">{schedule.name}</h1>
          {schedule.enabled ? (
            <Badge variant="success">Enabled</Badge>
          ) : (
            <Badge variant="outline">Disabled</Badge>
          )}
        </div>
      </div>

      {parkedTargets.length > 0 ? (
        <div
          role="status"
          className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm"
        >
          <Wrench className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <p className="font-medium text-warning">
              {parkedTargets.length} target box{parkedTargets.length === 1 ? "" : "es"} currently in
              maintenance
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {schedule.action === "SET_INSTANCES" || schedule.action === "REMOVE_INSTANCES"
                ? "Scaling down across a parked container will be refused while maintenance is active."
                : schedule.appliesTo === "HOST"
                  ? "This schedule targets the host machine directly — ensure the command does not disrupt parked containers."
                  : "These boxes will be skipped with outcome MAINTENANCE if this schedule runs before their window closes."}{" "}
              (
              {parkedTargets.slice(0, 6).map((b, i) => (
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
              {parkedTargets.length > 6 ? ` +${parkedTargets.length - 6} more` : ""})
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Definition</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            <div className="flex justify-between gap-4 border-b border-border/60 py-1.5">
              <span className="text-muted-foreground">Action</span>
              <span className="font-mono text-xs">
                {actionSummary({
                  action: schedule.action,
                  command: schedule.command,
                  count: schedule.count,
                  deployMode: schedule.deployMode,
                  appLabel:
                    schedule.appTarget?.displayName ??
                    schedule.appVersion?.appTarget.displayName ??
                    null,
                  versionLabel: schedule.appVersion?.version ?? null,
                })}
              </span>
            </div>
            <div className="flex justify-between gap-4 border-b border-border/60 py-1.5">
              <span className="text-muted-foreground">Target</span>
              <span>
                {targetSummary({
                  appliesTo: schedule.appliesTo,
                  target: schedule.target,
                  groupName: schedule.group?.name ?? null,
                  hostName: schedule.host?.name ?? null,
                  deviceCount: deviceIds.length,
                })}
              </span>
            </div>
            <div className="flex justify-between gap-4 border-b border-border/60 py-1.5">
              <span className="text-muted-foreground">Cadence</span>
              <span className="font-mono text-xs">
                {schedule.cron ? `${describeCron(schedule.cron)} (${schedule.cron})` : "One-shot"}
              </span>
            </div>
            <div className="flex justify-between gap-4 border-b border-border/60 py-1.5">
              <span className="text-muted-foreground">Timezone</span>
              <span className="font-mono text-xs">{schedule.timezone}</span>
            </div>
            <div className="flex justify-between gap-4 py-1.5">
              <span className="text-muted-foreground">Failure alerts</span>
              <span>{schedule.notifyOnFailure ? "Enabled" : "Off"}</span>
            </div>
            {schedule.action === "SHELL" && schedule.command ? (
              <pre className="mt-2 overflow-x-auto rounded-lg border border-border bg-subtle p-3 font-mono text-xs">
                {schedule.command}
              </pre>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Upcoming runs</CardTitle>
            <CardDescription>Formatted in {schedule.timezone}.</CardDescription>
          </CardHeader>
          <CardContent>
            {nextFive.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {schedule.enabled ? "No future runs scheduled." : "Schedule is currently disabled."}
              </p>
            ) : (
              <ol className="flex flex-col gap-2 font-mono text-xs">
                {nextFive.map((d, i) => (
                  <li
                    key={d.toISOString()}
                    className="flex items-center justify-between rounded-md border border-border/70 bg-subtle/40 px-3 py-2"
                  >
                    <span>{formatTz(d)}</span>
                    {i === 0 ? <Badge variant="info">Next</Badge> : null}
                  </li>
                ))}
              </ol>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Run history</CardTitle>
          <CardDescription>Expand a row to inspect per-target outcomes and output.</CardDescription>
        </CardHeader>
        <CardContent>
          <ScheduleRuns runs={runRows} canOperate={canOperate} showScheduleName={false} />
        </CardContent>
      </Card>
    </div>
  );
}
