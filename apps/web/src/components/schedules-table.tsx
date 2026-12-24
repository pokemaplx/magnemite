"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  CalendarClock,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { describeCron } from "@magnemite/db/schedule-time";
import type {
  DeviceKind,
  ScheduleAction,
  ScheduleDeploy,
  ScheduleRunState,
  ScheduleTarget,
} from "@magnemite/db";
import {
  deleteSchedule,
  runScheduleNowAction,
  setScheduleEnabled,
  setSchedulesPaused,
} from "@/actions/schedules";
import {
  type EditableSchedule,
  ScheduleDialog,
  type ScheduleDialogCatalog,
} from "@/components/schedule-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatUntil } from "@/lib/format";
import { RUN_STATE_BADGE, actionSummary, targetSummary } from "@/lib/schedule-vocabulary";
import { cn } from "@/lib/utils";

export type ScheduleListRow = EditableSchedule & {
  nextRunAt: string | null;
  lastRunAt: string | null;
  groupName: string | null;
  hostName: string | null;
  appLabel: string | null;
  versionLabel: string | null;
  lastRunState: ScheduleRunState | null;
};

export function SchedulesTable({
  schedules,
  paused,
  catalog,
  canOperate,
}: {
  schedules: ScheduleListRow[];
  paused: boolean;
  catalog: ScheduleDialogCatalog;
  canOperate: boolean;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<EditableSchedule | null>(null);
  const [confirmRun, setConfirmRun] = useState<ScheduleListRow | null>(null);
  const [confirmTyped, setConfirmTyped] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<ScheduleListRow | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const [optimisticEnabled, setOptimisticEnabled] = useState<Record<string, boolean>>({});
  const [optimisticPaused, setOptimisticPaused] = useState<boolean | null>(null);
  const [justResumed, setJustResumed] = useState(false);

  const effectivePaused = optimisticPaused ?? paused;

  useEffect(() => {
    if (optimisticPaused !== null && paused === optimisticPaused) {
      setOptimisticPaused(null);
    }
  }, [paused, optimisticPaused]);

  useEffect(() => {
    if (!justResumed) return;
    const timer = setTimeout(() => setJustResumed(false), 4000);
    return () => clearTimeout(timer);
  }, [justResumed]);

  const toggleEnabled = (row: ScheduleListRow, next: boolean) => {
    setOptimisticEnabled((prev) => ({ ...prev, [row.id]: next }));
    setFeedback(null);
    startTransition(async () => {
      const res = await setScheduleEnabled(row.id, next);
      if (res.error) {
        setOptimisticEnabled((prev) => ({ ...prev, [row.id]: row.enabled }));
        setFeedback({ kind: "err", text: res.error });
      }
    });
  };

  const handleTogglePause = () => {
    const nextPaused = !effectivePaused;
    setFeedback(null);
    setOptimisticPaused(nextPaused);
    setJustResumed(!nextPaused);
    startTransition(async () => {
      const res = await setSchedulesPaused(nextPaused);
      if (res.error) {
        setOptimisticPaused(null);
        setJustResumed(false);
        setFeedback({ kind: "err", text: res.error });
      }
    });
  };

  const executeRunNow = (row: ScheduleListRow) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await runScheduleNowAction(row.id);
      if (res.error) setFeedback({ kind: "err", text: res.error });
      else setFeedback({ kind: "ok", text: `Started "${row.name}".` });
    });
  };

  const executeDelete = (row: ScheduleListRow) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await deleteSchedule(row.id);
      if (res.error) setFeedback({ kind: "err", text: res.error });
      else if (res.message) setFeedback({ kind: "ok", text: res.message });
    });
  };

  const maintenanceBoxesFor = (row: ScheduleListRow) => {
    const parked = catalog.boxes.filter((b) => b.inMaintenance);
    if (parked.length === 0) return [];
    if (row.appliesTo === "HOST") {
      if (row.target === "HOST") return parked.filter((b) => b.hostId === row.hostId);
      return parked.filter((b) => b.hostId !== null);
    }
    if (row.target === "FLEET") return parked;
    if (row.target === "GROUP") return parked.filter((b) => b.groupId === row.groupId);
    if (row.target === "HOST") return parked.filter((b) => b.hostId === row.hostId);
    const ids = new Set(row.deviceIds);
    return parked.filter((b) => ids.has(b.id));
  };

  const confirmRunParked = confirmRun ? maintenanceBoxesFor(confirmRun) : [];

  const statusKey = effectivePaused ? "paused" : justResumed ? "resumed" : "active";
  const statusLabel = effectivePaused
    ? "All schedules paused"
    : justResumed
      ? "Schedules resumed"
      : "Schedules active";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant={effectivePaused ? "warning" : "success"}
            className={cn(
              "gap-1.5 border px-2.5 py-0.5 transition-all duration-300 ease-out",
              effectivePaused ? "border-warning/25" : "border-success/25",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "h-1.5 w-1.5 rounded-full transition-colors duration-300",
                effectivePaused ? "bg-warning" : "pulse-dot bg-success",
              )}
            />
            <span key={statusKey} className="status-swap">
              {statusLabel}
            </span>
          </Badge>

          {feedback ? (
            <Badge
              variant={feedback.kind === "err" ? "danger" : "success"}
              className="status-swap px-2.5 py-0.5"
            >
              {feedback.text}
            </Badge>
          ) : null}
        </div>

        {canOperate ? (
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={handleTogglePause}
              className={cn(
                "transition-colors duration-200",
                effectivePaused &&
                  "border-warning/35 text-warning hover:bg-warning/10 hover:text-warning",
              )}
            >
              <span
                key={effectivePaused ? "resume-btn" : "pause-btn"}
                className="status-swap inline-flex items-center gap-1.5"
              >
                {effectivePaused ? (
                  <Play className="h-3.5 w-3.5" />
                ) : (
                  <Pause className="h-3.5 w-3.5" />
                )}
                {effectivePaused ? "Resume all" : "Pause all"}
              </span>
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setEditing(null);
                setDialogOpen(true);
              }}
            >
              <Plus className="h-4 w-4" />
              New schedule
            </Button>
          </div>
        ) : null}
      </div>

      {schedules.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border px-6 py-12 text-center">
          <CalendarClock className="h-7 w-7 text-muted-foreground" />
          <p className="text-sm font-medium">No schedules yet</p>
          <p className="max-w-md text-xs text-muted-foreground">
            Schedule recurring reboots, shell commands, container scaling, or app rollouts in an
            explicit timezone.
          </p>
          {canOperate ? (
            <Button
              size="sm"
              onClick={() => {
                setEditing(null);
                setDialogOpen(true);
              }}
            >
              <Plus className="h-4 w-4" />
              New schedule
            </Button>
          ) : null}
        </div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-14">On</TableHead>
              <TableHead>Name</TableHead>
              <TableHead>Action</TableHead>
              <TableHead>Target</TableHead>
              <TableHead>Cadence</TableHead>
              <TableHead>Next run</TableHead>
              <TableHead>Last</TableHead>
              {canOperate ? <TableHead className="w-12" /> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {schedules.map((row) => {
              const isEnabled = optimisticEnabled[row.id] ?? row.enabled;
              const lastBadge = row.lastRunState ? RUN_STATE_BADGE[row.lastRunState] : null;
              return (
                <TableRow key={row.id}>
                  <TableCell>
                    <Switch
                      checked={isEnabled}
                      disabled={!canOperate || pending}
                      onCheckedChange={(v) => toggleEnabled(row, v)}
                      aria-label={`Toggle ${row.name}`}
                    />
                  </TableCell>
                  <TableCell className="font-medium">
                    <Link
                      href={`/schedule/${row.id}`}
                      className="hover:underline underline-offset-2"
                    >
                      {row.name}
                    </Link>
                  </TableCell>
                  <TableCell className="max-w-xs truncate font-mono text-xs text-muted-foreground">
                    {actionSummary({
                      action: row.action,
                      command: row.command,
                      count: row.count,
                      deployMode: row.deployMode,
                      appLabel: row.appLabel,
                      versionLabel: row.versionLabel,
                    })}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {targetSummary({
                      appliesTo: row.appliesTo,
                      target: row.target,
                      groupName: row.groupName,
                      hostName: row.hostName,
                      deviceCount: row.deviceIds.length,
                    })}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    <span className="block">{row.cron ? describeCron(row.cron) : "Once"}</span>
                    <span className="font-mono text-[11px] opacity-75">{row.timezone}</span>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {!isEnabled ? "off" : effectivePaused ? "paused" : formatUntil(row.nextRunAt)}
                  </TableCell>
                  <TableCell>
                    {lastBadge ? (
                      <Badge variant={lastBadge.variant}>{lastBadge.label}</Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  {canOperate ? (
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="sm" aria-label={`Actions for ${row.name}`}>
                            <MoreHorizontal className="h-4 w-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => setConfirmRun(row)}>
                            <Play className="h-3.5 w-3.5" />
                            Run now
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() => {
                              setEditing(row);
                              setDialogOpen(true);
                            }}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                            Edit
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() => setConfirmDelete(row)}
                            className="text-destructive focus:text-destructive"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  ) : null}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      <ScheduleDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        catalog={catalog}
        editing={editing}
      />

      <ConfirmDialog
        open={Boolean(confirmRun)}
        onOpenChange={(v) => {
          if (!v) {
            setConfirmRun(null);
            setConfirmTyped("");
          }
        }}
        title={confirmRun ? `Run "${confirmRun.name}" now?` : "Run schedule?"}
        description={
          confirmRun
            ? `This immediately executes ${actionSummary({
                action: confirmRun.action,
                command: confirmRun.command,
                count: confirmRun.count,
                deployMode: confirmRun.deployMode,
                appLabel: confirmRun.appLabel,
                versionLabel: confirmRun.versionLabel,
              })} on ${targetSummary({
                appliesTo: confirmRun.appliesTo,
                target: confirmRun.target,
                groupName: confirmRun.groupName,
                hostName: confirmRun.hostName,
                deviceCount: confirmRun.deviceIds.length,
              })}.`
            : ""
        }
        confirmLabel="Run now"
        pendingLabel="Starting…"
        pending={pending}
        disabled={Boolean(
          confirmRun &&
          (confirmRun.action === "REBOOT" || confirmRun.action === "SHELL") &&
          confirmRun.target === "FLEET" &&
          confirmTyped.trim() !== confirmRun.name,
        )}
        onConfirm={() => {
          if (confirmRun) executeRunNow(confirmRun);
          setConfirmRun(null);
          setConfirmTyped("");
        }}
      >
        {confirmRun && confirmRunParked.length > 0 ? (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              <strong>
                {confirmRunParked.length} box{confirmRunParked.length === 1 ? "" : "es"} in
                maintenance:
              </strong>{" "}
              {confirmRunParked
                .slice(0, 5)
                .map((b) => b.name)
                .join(", ")}
              {confirmRunParked.length > 5 ? ` +${confirmRunParked.length - 5} more` : ""}.{" "}
              {confirmRun.action === "SET_INSTANCES" || confirmRun.action === "REMOVE_INSTANCES"
                ? "Scaling down across a parked container will be refused."
                : confirmRun.appliesTo === "HOST"
                  ? "Be careful if this host command restarts containers."
                  : "They will be skipped automatically."}
            </span>
          </div>
        ) : null}

        {confirmRun &&
        (confirmRun.action === "REBOOT" || confirmRun.action === "SHELL") &&
        confirmRun.target === "FLEET" ? (
          <div className="mt-3 flex flex-col gap-1.5">
            <p className="text-xs text-muted-foreground">
              Type <span className="font-mono font-medium text-foreground">{confirmRun.name}</span>{" "}
              to confirm running this fleet-wide action now.
            </p>
            <Input
              value={confirmTyped}
              onChange={(e) => setConfirmTyped(e.target.value)}
              placeholder={confirmRun.name}
            />
          </div>
        ) : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        onOpenChange={(v) => {
          if (!v) setConfirmDelete(null);
        }}
        title={confirmDelete ? `Delete "${confirmDelete.name}"?` : "Delete schedule?"}
        description="Any in-flight run will be stopped. Past runs stay in history."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={pending}
        onConfirm={() => {
          if (confirmDelete) executeDelete(confirmDelete);
          setConfirmDelete(null);
        }}
      />
    </div>
  );
}
