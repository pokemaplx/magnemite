"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { AlertTriangle, CalendarClock, Clock, Search } from "lucide-react";
import type { DeviceKind, ScheduleAction, ScheduleDeploy, ScheduleTarget } from "@magnemite/db";
import {
  CRON_PRESETS,
  describeCron,
  instantToLocal,
  localToInstant,
  minIntervalSecondsForAction,
  upcoming,
  validateSpec,
} from "@magnemite/db/schedule-time";
import { createSchedule, updateSchedule, type ScheduleInput } from "@/actions/schedules";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DateTimePicker } from "@/components/ui/date-time-picker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  BOX_SHELL_PRESETS,
  HOST_SHELL_PRESETS,
  SCHEDULE_ACTION_META,
} from "@/lib/schedule-vocabulary";

export type ScheduleDialogCatalog = {
  groups: { id: string; name: string; approvedBoxes: number; maintenanceBoxes: number }[];
  hosts: {
    id: string;
    name: string;
    instanceCount: number;
    maintenanceBoxes: number;
    online: boolean;
  }[];
  boxes: {
    id: string;
    name: string;
    serial: string;
    groupId: string | null;
    hostId: string | null;
    online: boolean;
    inMaintenance: boolean;
  }[];
  appTargets: { id: string; displayName: string; packageName: string }[];
  readyVersions: { id: string; version: string; appLabel: string; packageName: string }[];
  totalApprovedBoxes: number;
  totalMaintenanceBoxes: number;
  notifyChannelsLabel: string;
};

export type EditableSchedule = {
  id: string;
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
  cron: string | null;
  runAt: string | null;
  timezone: string;
  notifyOnFailure: boolean;
};

const COMMON_TIMEZONES = [
  "UTC",
  "Europe/Lisbon",
  "Europe/London",
  "Europe/Madrid",
  "Europe/Berlin",
  "Europe/Paris",
  "America/Sao_Paulo",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "Asia/Tokyo",
  "Australia/Sydney",
];

function formatInTz(date: Date, tz: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: tz,
      weekday: "short",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function ScheduleDialog({
  open,
  onOpenChange,
  catalog,
  editing,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  catalog: ScheduleDialogCatalog;
  editing: EditableSchedule | null;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const [browserTz, setBrowserTz] = useState("UTC");
  useEffect(() => {
    try {
      const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (detected) setBrowserTz(detected);
    } catch {
      // Fallback UTC
    }
  }, []);

  const [name, setName] = useState("");
  const [appliesTo, setAppliesTo] = useState<DeviceKind>("BOX");
  const [action, setAction] = useState<ScheduleAction>("REBOOT");
  const [command, setCommand] = useState("");
  const [timeoutSeconds, setTimeoutSeconds] = useState("60");
  const [count, setCount] = useState("1");
  const [deployMode, setDeployMode] = useState<ScheduleDeploy>("LATEST");
  const [appTargetId, setAppTargetId] = useState("");
  const [appVersionId, setAppVersionId] = useState("");
  const [forceClean, setForceClean] = useState(false);

  const [target, setTarget] = useState<ScheduleTarget>("GROUP");
  const [groupId, setGroupId] = useState("");
  const [hostId, setHostId] = useState("");
  const [selectedDevices, setSelectedDevices] = useState<string[]>([]);
  const [deviceQuery, setDeviceQuery] = useState("");

  const [mode, setMode] = useState<"cron" | "once">("cron");
  const [cron, setCron] = useState("0 4 * * *");
  const [runAtLocal, setRunAtLocal] = useState("");
  const [timezone, setTimezone] = useState("UTC");
  const [notifyOnFailure, setNotifyOnFailure] = useState(false);
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (editing) {
      setName(editing.name);
      setAppliesTo(editing.appliesTo);
      setAction(editing.action);
      setCommand(editing.command ?? "");
      setTimeoutSeconds(String(editing.timeoutSeconds ?? 60));
      setCount(String(editing.count ?? 1));
      setDeployMode(editing.deployMode ?? "LATEST");
      setAppTargetId(editing.appTargetId ?? catalog.appTargets[0]?.id ?? "");
      setAppVersionId(editing.appVersionId ?? catalog.readyVersions[0]?.id ?? "");
      setForceClean(editing.forceClean);
      setTarget(editing.target);
      setGroupId(editing.groupId ?? catalog.groups[0]?.id ?? "");
      setHostId(editing.hostId ?? catalog.hosts[0]?.id ?? "");
      setSelectedDevices(editing.deviceIds);
      setMode(editing.cron ? "cron" : "once");
      setCron(editing.cron ?? "0 4 * * *");
      setTimezone(editing.timezone);
      setRunAtLocal(editing.runAt ? instantToLocal(new Date(editing.runAt), editing.timezone) : "");
      setNotifyOnFailure(editing.notifyOnFailure);
      setEnabled(editing.enabled);
    } else {
      setName("");
      setAppliesTo("BOX");
      setAction("REBOOT");
      setCommand("");
      setTimeoutSeconds("60");
      setCount("1");
      setDeployMode("LATEST");
      setAppTargetId(catalog.appTargets[0]?.id ?? "");
      setAppVersionId(catalog.readyVersions[0]?.id ?? "");
      setForceClean(false);
      setTarget(catalog.groups.length > 0 ? "GROUP" : "FLEET");
      setGroupId(catalog.groups[0]?.id ?? "");
      setHostId(catalog.hosts[0]?.id ?? "");
      setSelectedDevices([]);
      setMode("cron");
      setCron("0 4 * * *");
      const inOneHour = new Date(Date.now() + 3_600_000);
      setTimezone(browserTz);
      setRunAtLocal(instantToLocal(inOneHour, browserTz));
      setNotifyOnFailure(false);
      setEnabled(true);
    }
    setDeviceQuery("");
  }, [open, editing, browserTz, catalog]);

  const mustBeOnce =
    action === "ADD_INSTANCES" ||
    action === "REMOVE_INSTANCES" ||
    (action === "DEPLOY" && deployMode === "PINNED");

  useEffect(() => {
    if (mustBeOnce && mode === "cron") setMode("once");
  }, [mustBeOnce, mode]);

  const handleAppliesToChange = (next: DeviceKind) => {
    setAppliesTo(next);
    if (next === "HOST") {
      if (action === "REBOOT" || action === "DEPLOY") setAction("SET_INSTANCES");
      if (target === "GROUP" || target === "DEVICES") setTarget("HOST");
    } else {
      if (
        action === "SET_INSTANCES" ||
        action === "ADD_INSTANCES" ||
        action === "REMOVE_INSTANCES"
      ) {
        setAction("REBOOT");
      }
    }
  };

  const handleActionChange = (next: ScheduleAction) => {
    setAction(next);
    if (next === "SET_INSTANCES" || next === "ADD_INSTANCES" || next === "REMOVE_INSTANCES") {
      setTarget("HOST");
    }
  };

  const actionOptions =
    appliesTo === "BOX"
      ? (["REBOOT", "SHELL", "DEPLOY"] as ScheduleAction[])
      : (["SET_INSTANCES", "ADD_INSTANCES", "REMOVE_INSTANCES", "SHELL"] as ScheduleAction[]);

  const targetOptions: { value: ScheduleTarget; label: string }[] =
    appliesTo === "BOX"
      ? [
          { value: "GROUP", label: "A device group" },
          { value: "HOST", label: "Boxes on one machine" },
          { value: "DEVICES", label: "Specific boxes" },
          { value: "FLEET", label: "All approved boxes" },
        ]
      : action === "SHELL"
        ? [
            { value: "HOST", label: "One machine" },
            { value: "FLEET", label: "All machines" },
          ]
        : [{ value: "HOST", label: "One machine" }];

  const matchedCount = useMemo(() => {
    if (appliesTo === "HOST") {
      return target === "FLEET" ? catalog.hosts.length : hostId ? 1 : 0;
    }
    if (target === "FLEET") return catalog.totalApprovedBoxes;
    if (target === "GROUP") {
      return catalog.groups.find((g) => g.id === groupId)?.approvedBoxes ?? 0;
    }
    if (target === "HOST") {
      return catalog.hosts.find((h) => h.id === hostId)?.instanceCount ?? 0;
    }
    return selectedDevices.length;
  }, [appliesTo, target, groupId, hostId, selectedDevices, catalog]);

  const matchedMaintenanceCount = useMemo(() => {
    if (appliesTo === "HOST") {
      if (target === "HOST") {
        return catalog.hosts.find((h) => h.id === hostId)?.maintenanceBoxes ?? 0;
      }
      return catalog.hosts.reduce((acc, h) => acc + h.maintenanceBoxes, 0);
    }
    if (target === "FLEET") return catalog.totalMaintenanceBoxes;
    if (target === "GROUP") {
      return catalog.groups.find((g) => g.id === groupId)?.maintenanceBoxes ?? 0;
    }
    if (target === "HOST") {
      return catalog.hosts.find((h) => h.id === hostId)?.maintenanceBoxes ?? 0;
    }
    const sel = new Set(selectedDevices);
    return catalog.boxes.filter((b) => sel.has(b.id) && b.inMaintenance).length;
  }, [appliesTo, target, groupId, hostId, selectedDevices, catalog]);

  const filteredBoxes = useMemo(() => {
    const q = deviceQuery.trim().toLowerCase();
    if (!q) return catalog.boxes.slice(0, 80);
    return catalog.boxes
      .filter((b) => `${b.name} ${b.serial}`.toLowerCase().includes(q))
      .slice(0, 80);
  }, [catalog.boxes, deviceQuery]);

  const preview = useMemo(() => {
    const minGap = minIntervalSecondsForAction(action, deployMode);
    if (mode === "cron") {
      const check = validateSpec({ kind: "cron", cron, timezone }, { minIntervalSeconds: minGap });
      if (!check.ok) return { error: check.error, dates: [] as Date[] };
      return {
        error: null,
        dates: upcoming({ kind: "cron", cron, timezone }, 5),
      };
    }
    if (!runAtLocal) return { error: "Pick a date and time.", dates: [] as Date[] };
    const converted = localToInstant(runAtLocal, timezone);
    if (!converted.ok) return { error: converted.error, dates: [] as Date[] };
    const check = validateSpec({ kind: "once", runAt: converted.date, timezone });
    if (!check.ok) return { error: check.error, dates: [] as Date[] };
    return { error: null, dates: [converted.date] };
  }, [mode, cron, runAtLocal, timezone, action, deployMode]);

  const shellHasReboot = action === "SHELL" && /\breboot\b/i.test(command);
  const timezoneOptions = useMemo(() => {
    const set = new Set<string>([browserTz, timezone, ...COMMON_TIMEZONES].filter(Boolean));
    return [...set].map((tz) => ({ value: tz, label: tz }));
  }, [browserTz, timezone]);

  const toggleBox = (id: string) => {
    setSelectedDevices((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const payload: ScheduleInput = {
      id: editing?.id,
      name,
      enabled,
      appliesTo,
      action,
      command: action === "SHELL" ? command : null,
      timeoutSeconds: action === "SHELL" ? Number(timeoutSeconds) : null,
      count:
        action === "SET_INSTANCES" || action === "ADD_INSTANCES" || action === "REMOVE_INSTANCES"
          ? Number(count)
          : null,
      deployMode: action === "DEPLOY" ? deployMode : null,
      appVersionId: action === "DEPLOY" && deployMode === "PINNED" ? appVersionId : null,
      appTargetId: action === "DEPLOY" && deployMode === "LATEST" ? appTargetId : null,
      forceClean: action === "DEPLOY" ? forceClean : false,
      target,
      groupId: target === "GROUP" ? groupId : null,
      hostId: target === "HOST" ? hostId : null,
      deviceIds: target === "DEVICES" ? selectedDevices : [],
      mode,
      cron: mode === "cron" ? cron : null,
      runAtLocal: mode === "once" ? runAtLocal : null,
      timezone,
      notifyOnFailure,
    };

    startTransition(async () => {
      const res = editing ? await updateSchedule(payload) : await createSchedule(payload);
      if (res.error) {
        setError(res.error);
        return;
      }
      onOpenChange(false);
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* The form owns the scrolling so the header and footer stay pinned
          inside the rounded frame even on short viewports. */}
      <DialogContent
        overlayClassName="dialog-overlay-motion"
        className="dialog-content-motion max-w-2xl overflow-hidden p-0"
      >
        <form onSubmit={handleSubmit} className="flex max-h-[calc(85dvh-2px)] flex-col">
          <DialogHeader className="mb-0 shrink-0 border-b border-border px-6 py-4 pr-12">
            <DialogTitle className="flex items-center gap-2">
              <CalendarClock className="h-4 w-4 text-muted-foreground" />
              {editing ? "Edit schedule" : "New schedule"}
            </DialogTitle>
            <DialogDescription>
              Schedule a one-shot or recurring action in an explicit timezone. Missed runs past 15
              minutes never fire late.
            </DialogDescription>
          </DialogHeader>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-6 py-4">
            {/* 1. Name */}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sched-name">Name</Label>
              <Input
                id="sched-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Nightly box reboot"
                required
              />
            </div>

            {/* 2. What */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sched-applies">Applies to</Label>
                <Select
                  id="sched-applies"
                  value={appliesTo}
                  onValueChange={(v) => handleAppliesToChange(v as DeviceKind)}
                  options={[
                    { value: "BOX", label: "Boxes (hardware & containers)" },
                    { value: "HOST", label: "Machines (Redroid hosts)" },
                  ]}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sched-action">Action</Label>
                <Select
                  id="sched-action"
                  value={action}
                  onValueChange={(v) => handleActionChange(v as ScheduleAction)}
                  options={actionOptions.map((a) => ({
                    value: a,
                    label: SCHEDULE_ACTION_META[a].label,
                  }))}
                />
              </div>
            </div>

            <p className="-mt-1.5 text-xs text-muted-foreground">
              {SCHEDULE_ACTION_META[action].hint}
            </p>

            {/* Action parameters */}
            {action === "SHELL" ? (
              <div className="flex flex-col gap-3 rounded-lg border border-border bg-subtle/40 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="sched-cmd">Command (runs as root)</Label>
                  <div className="flex flex-wrap gap-1.5">
                    {(appliesTo === "HOST" ? HOST_SHELL_PRESETS : BOX_SHELL_PRESETS).map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => setCommand(p.command)}
                        className="rounded-md border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
                <Textarea
                  id="sched-cmd"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder={appliesTo === "HOST" ? "docker image prune -f" : "logcat -c"}
                  rows={3}
                  required
                />
                {shellHasReboot ? (
                  <p className="flex items-center gap-1.5 text-xs text-warning">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    Use the dedicated <strong>Reboot boxes</strong> action for reboots — it staggers
                    batches, skips busy boxes, and notifies monitoring so alerts stay quiet.
                  </p>
                ) : null}
                <div className="flex items-center gap-3">
                  <Label htmlFor="sched-timeout" className="text-xs text-muted-foreground">
                    Timeout (seconds)
                  </Label>
                  <Input
                    id="sched-timeout"
                    type="number"
                    min={1}
                    max={600}
                    value={timeoutSeconds}
                    onChange={(e) => setTimeoutSeconds(e.target.value)}
                    className="w-24"
                  />
                </div>
              </div>
            ) : null}

            {action === "SET_INSTANCES" ||
            action === "ADD_INSTANCES" ||
            action === "REMOVE_INSTANCES" ? (
              <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-subtle/40 p-3.5">
                <Label htmlFor="sched-count">
                  {action === "SET_INSTANCES"
                    ? "Target container count (0–64)"
                    : action === "ADD_INSTANCES"
                      ? "Containers to add (1–64)"
                      : "Containers to remove from tail (1–64)"}
                </Label>
                <Input
                  id="sched-count"
                  type="number"
                  min={action === "SET_INSTANCES" ? 0 : 1}
                  max={64}
                  value={count}
                  onChange={(e) => setCount(e.target.value)}
                  className="w-32"
                />
              </div>
            ) : null}

            {action === "DEPLOY" ? (
              <div className="flex flex-col gap-3 rounded-lg border border-border bg-subtle/40 p-3.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="sched-deploy-mode">Version strategy</Label>
                    <Select
                      id="sched-deploy-mode"
                      value={deployMode}
                      onValueChange={(v) => setDeployMode(v as ScheduleDeploy)}
                      options={[
                        { value: "LATEST", label: "Latest approved build (recurring ok)" },
                        { value: "PINNED", label: "Pinned build (one-shot only)" },
                      ]}
                    />
                  </div>
                  {deployMode === "LATEST" ? (
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="sched-app-target">App target</Label>
                      <Select
                        id="sched-app-target"
                        value={appTargetId}
                        onValueChange={setAppTargetId}
                        options={catalog.appTargets.map((t) => ({
                          value: t.id,
                          label: `${t.displayName} (${t.packageName})`,
                        }))}
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="sched-app-version">Cached build</Label>
                      <Select
                        id="sched-app-version"
                        value={appVersionId}
                        onValueChange={setAppVersionId}
                        options={catalog.readyVersions.map((v) => ({
                          value: v.id,
                          label: `${v.appLabel} ${v.version}`,
                        }))}
                      />
                    </div>
                  )}
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs">
                  <Checkbox
                    checked={forceClean}
                    onCheckedChange={(v) => setForceClean(v === true)}
                  />
                  <span>Force clean install (uninstall first; wipes app data)</span>
                </label>
              </div>
            ) : null}

            {/* 3. Where */}
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="sched-target">Target</Label>
                <Badge variant="outline" className="font-mono text-[11px]">
                  Matches {matchedCount} {appliesTo === "HOST" ? "machine" : "box"}
                  {matchedCount === 1 ? "" : appliesTo === "HOST" ? "s" : "es"} now
                </Badge>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Select
                  id="sched-target"
                  value={target}
                  onValueChange={(v) => setTarget(v as ScheduleTarget)}
                  options={targetOptions}
                />

                {target === "GROUP" ? (
                  <Select
                    value={groupId}
                    onValueChange={setGroupId}
                    options={catalog.groups.map((g) => ({
                      value: g.id,
                      label: `${g.name} (${g.approvedBoxes})`,
                    }))}
                  />
                ) : null}

                {target === "HOST" ? (
                  <Select
                    value={hostId}
                    onValueChange={setHostId}
                    options={catalog.hosts.map((h) => ({
                      value: h.id,
                      label: `${h.name} (${h.instanceCount} containers)`,
                    }))}
                  />
                ) : null}
              </div>

              {target === "DEVICES" ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={deviceQuery}
                      onChange={(e) => setDeviceQuery(e.target.value)}
                      placeholder="Filter boxes by name or serial…"
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                  <div className="grid max-h-40 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
                    {filteredBoxes.map((b) => (
                      <label
                        key={b.id}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs hover:bg-subtle"
                      >
                        <Checkbox
                          checked={selectedDevices.includes(b.id)}
                          onCheckedChange={() => toggleBox(b.id)}
                        />
                        <span className="truncate font-medium">{b.name}</span>
                        {b.inMaintenance ? (
                          <Badge variant="warning" className="px-1 py-0 text-[9px]">
                            maint
                          </Badge>
                        ) : null}
                        <span className="ml-auto text-[10px] text-muted-foreground">
                          {b.online ? "online" : "offline"}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              ) : null}

              {matchedMaintenanceCount > 0 ? (
                <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    {appliesTo === "HOST"
                      ? action === "SET_INSTANCES" || action === "REMOVE_INSTANCES"
                        ? `${matchedMaintenanceCount} container${matchedMaintenanceCount === 1 ? "" : "s"} on this machine ${matchedMaintenanceCount === 1 ? "is" : "are"} currently in maintenance — scaling down across ${matchedMaintenanceCount === 1 ? "it" : "them"} will be refused while maintenance is active.`
                        : `${matchedMaintenanceCount} container${matchedMaintenanceCount === 1 ? "" : "s"} on the target machine(s) ${matchedMaintenanceCount === 1 ? "is" : "are"} currently in maintenance — avoid host commands that restart containers.`
                      : matchedMaintenanceCount >= matchedCount && matchedCount > 0
                        ? `All ${matchedMaintenanceCount} matching box${matchedMaintenanceCount === 1 ? "" : "es"} are currently in maintenance and will be skipped if this runs before their window expires.`
                        : `${matchedMaintenanceCount} of ${matchedCount} matching boxes ${matchedMaintenanceCount === 1 ? "is" : "are"} currently in maintenance and will be skipped until released.`}
                  </span>
                </div>
              ) : null}
            </div>

            {/* 4. When */}
            <div className="flex flex-col gap-3 rounded-lg border border-border p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label className="flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                  When
                </Label>
                <div className="flex gap-1 rounded-lg border border-border bg-subtle p-0.5 text-xs">
                  <button
                    type="button"
                    disabled={mustBeOnce}
                    onClick={() => setMode("cron")}
                    className={
                      mode === "cron"
                        ? "rounded-md bg-card px-2.5 py-1 font-medium text-foreground shadow-xs"
                        : "rounded-md px-2.5 py-1 text-muted-foreground disabled:opacity-40"
                    }
                  >
                    Recurring (cron)
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode("once")}
                    className={
                      mode === "once"
                        ? "rounded-md bg-card px-2.5 py-1 font-medium text-foreground shadow-xs"
                        : "rounded-md px-2.5 py-1 text-muted-foreground"
                    }
                  >
                    Once
                  </button>
                </div>
              </div>

              {mode === "cron" ? (
                <>
                  <div className="flex flex-wrap gap-1.5">
                    {CRON_PRESETS.map((p) => (
                      <button
                        key={p.cron}
                        type="button"
                        onClick={() => setCron(p.cron)}
                        className={
                          cron.trim() === p.cron
                            ? "rounded-md border border-primary bg-primary/15 px-2 py-1 text-xs font-medium text-foreground"
                            : "rounded-md border border-border bg-card px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
                        }
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="sched-cron" className="text-xs text-muted-foreground">
                        5-field cron ({describeCron(cron)})
                      </Label>
                      <Input
                        id="sched-cron"
                        value={cron}
                        onChange={(e) => setCron(e.target.value)}
                        placeholder="0 4 * * *"
                        className="font-mono text-xs"
                        required
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="sched-tz" className="text-xs text-muted-foreground">
                        Timezone (IANA)
                      </Label>
                      <Select
                        id="sched-tz"
                        value={timezone}
                        onValueChange={setTimezone}
                        options={timezoneOptions}
                      />
                    </div>
                  </div>
                </>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="sched-runat" className="text-xs text-muted-foreground">
                      Local date &amp; time
                    </Label>
                    <DateTimePicker
                      id="sched-runat"
                      value={runAtLocal}
                      onChange={setRunAtLocal}
                      timezone={timezone}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="sched-tz-once" className="text-xs text-muted-foreground">
                      Timezone (IANA)
                    </Label>
                    <Select
                      id="sched-tz-once"
                      value={timezone}
                      onValueChange={setTimezone}
                      options={timezoneOptions}
                    />
                  </div>
                </div>
              )}

              {preview.error ? (
                <p className="text-xs text-destructive">{preview.error}</p>
              ) : preview.dates.length > 0 ? (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-subtle/60 px-3 py-2 text-xs">
                  <span className="font-medium text-muted-foreground">
                    Next {preview.dates.length === 1 ? "run" : `${preview.dates.length} runs`} (
                    {timezone}):
                  </span>
                  {preview.dates.map((d, i) => (
                    <span key={d.getTime()} className="whitespace-nowrap font-mono text-foreground">
                      {i > 0 ? <span className="mr-2 text-muted-foreground">·</span> : null}
                      {formatInTz(d, timezone)}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>

            {/* 5. Notifications */}
            <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-3">
              <div>
                <Label htmlFor="sched-notify">Notify on failure or missed run</Label>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Routes through <strong>Settings → Notifications</strong> (
                  {catalog.notifyChannelsLabel}).
                </p>
              </div>
              <Switch
                id="sched-notify"
                checked={notifyOnFailure}
                onCheckedChange={setNotifyOnFailure}
              />
            </div>
          </div>

          <div className="shrink-0 border-t border-border bg-card px-6 py-3.5">
            {error ? <p className="mb-3 text-sm text-destructive">{error}</p> : null}

            <div className="flex flex-wrap items-center justify-between gap-4">
              <label
                htmlFor="sched-enabled"
                className="flex cursor-pointer items-center gap-2.5 text-sm"
              >
                <Switch id="sched-enabled" checked={enabled} onCheckedChange={setEnabled} />
                <span className="font-medium">Enabled</span>
                <span className="hidden text-xs text-muted-foreground sm:inline">
                  {enabled ? "Runs on schedule" : "Paused (Run now still works)"}
                </span>
              </label>

              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={pending || Boolean(preview.error)}>
                  {pending ? "Saving…" : editing ? "Save changes" : "Create schedule"}
                </Button>
              </div>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
