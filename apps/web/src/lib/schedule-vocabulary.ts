import type {
  DeviceKind,
  ScheduleAction,
  ScheduleDeploy,
  ScheduleOutcome,
  ScheduleRunState,
  ScheduleTarget,
} from "@magnemite/db";

export const SCHEDULE_ACTION_META: Record<
  ScheduleAction,
  { label: string; shortLabel: string; hint: string; appliesTo: DeviceKind }
> = {
  SHELL: {
    label: "Run shell command",
    shortLabel: "Shell",
    hint: "Run a root shell command (pool of 8 concurrent targets).",
    appliesTo: "BOX",
  },
  REBOOT: {
    label: "Reboot boxes",
    shortLabel: "Reboot",
    hint: "Staggered box reboot (batches of 10 every 5s); skips busy/maintenance boxes.",
    appliesTo: "BOX",
  },
  DEPLOY: {
    label: "Deploy app version",
    shortLabel: "Deploy",
    hint: "Roll out the latest approved build (recurring) or a pinned build (once); never downgrades.",
    appliesTo: "BOX",
  },
  SET_INSTANCES: {
    label: "Set container count",
    shortLabel: "Set instances",
    hint: "Bring a Redroid host to an exact number of containers (0–64) and converge.",
    appliesTo: "HOST",
  },
  ADD_INSTANCES: {
    label: "Add containers",
    shortLabel: "Add instances",
    hint: "One-shot: add N containers to a Redroid host (max 64) and converge.",
    appliesTo: "HOST",
  },
  REMOVE_INSTANCES: {
    label: "Remove containers",
    shortLabel: "Remove instances",
    hint: "One-shot: remove N containers from the tail of a Redroid host and converge.",
    appliesTo: "HOST",
  },
};

export const RUN_STATE_BADGE: Record<
  ScheduleRunState,
  { label: string; variant: "info" | "success" | "warning" | "danger" | "secondary" | "outline" }
> = {
  RUNNING: { label: "Running", variant: "info" },
  DONE: { label: "Done", variant: "success" },
  PARTIAL: { label: "Partial", variant: "warning" },
  FAILED: { label: "Failed", variant: "danger" },
  SKIPPED: { label: "Skipped", variant: "secondary" },
  MISSED: { label: "Missed", variant: "warning" },
  STOPPED: { label: "Stopped", variant: "outline" },
};

export const OUTCOME_BADGE: Record<
  ScheduleOutcome,
  { label: string; variant: "success" | "danger" | "secondary" | "warning" | "outline" }
> = {
  OK: { label: "OK", variant: "success" },
  FAILED: { label: "Failed", variant: "danger" },
  OFFLINE: { label: "Offline", variant: "secondary" },
  MAINTENANCE: { label: "Maintenance", variant: "outline" },
  BUSY: { label: "Busy", variant: "warning" },
  SKIPPED: { label: "Skipped", variant: "secondary" },
};

export function targetSummary(schedule: {
  appliesTo: DeviceKind;
  target: ScheduleTarget;
  groupName?: string | null;
  hostName?: string | null;
  deviceCount?: number | null;
}): string {
  const noun = schedule.appliesTo === "HOST" ? "hosts" : "boxes";
  switch (schedule.target) {
    case "FLEET":
      return `All ${noun}`;
    case "GROUP":
      return schedule.groupName ? `Group: ${schedule.groupName}` : "Group";
    case "HOST":
      return schedule.hostName
        ? schedule.appliesTo === "HOST"
          ? `Host: ${schedule.hostName}`
          : `Boxes on ${schedule.hostName}`
        : "Host";
    case "DEVICES":
      return `${schedule.deviceCount ?? 0} selected ${noun}`;
  }
}

export function actionSummary(schedule: {
  action: ScheduleAction;
  command?: string | null;
  count?: number | null;
  deployMode?: ScheduleDeploy | null;
  appLabel?: string | null;
  versionLabel?: string | null;
}): string {
  switch (schedule.action) {
    case "SHELL":
      return schedule.command
        ? schedule.command.length > 48
          ? `${schedule.command.slice(0, 47)}…`
          : schedule.command
        : "Shell";
    case "REBOOT":
      return "Reboot boxes";
    case "SET_INSTANCES":
      return `Set to ${schedule.count ?? 0} containers`;
    case "ADD_INSTANCES":
      return `Add ${schedule.count ?? 0} containers`;
    case "REMOVE_INSTANCES":
      return `Remove ${schedule.count ?? 0} containers`;
    case "DEPLOY":
      if (schedule.deployMode === "PINNED") {
        return `Deploy ${schedule.appLabel ?? "build"} ${schedule.versionLabel ?? ""}`.trim();
      }
      return `Deploy latest ${schedule.appLabel ?? "app"}`;
  }
}

export const HOST_SHELL_PRESETS = [
  { label: "Docker containers", command: "docker ps --format 'table {{.Names}}\\t{{.Status}}'" },
  { label: "Prune unused images", command: "docker image prune -f" },
  { label: "Disk usage", command: "df -h /" },
  { label: "Memory & swap", command: "free -h" },
];

export const BOX_SHELL_PRESETS = [
  { label: "Clear logcat", command: "logcat -c" },
  { label: "Free storage", command: "df -h /data" },
  { label: "Check memory", command: "free -m" },
  { label: "List running apps", command: "ps -A | grep -E 'niantic|pokemod|atlas|zoroark|cosmog'" },
];
