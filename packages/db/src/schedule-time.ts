import { Cron } from "croner";

/**
 * Browser-safe cron & timezone utilities for Schedules (`@magnemite/db/schedule-time`).
 *
 * Imports nothing from Prisma or Node built-ins so both the hub and client
 * components can validate cron expressions, preview upcoming runs, and convert
 * local wall-clock timestamps into instants using the exact same rules.
 */

export type ScheduleTimeSpec =
  | { kind: "cron"; cron: string; timezone: string }
  | { kind: "once"; runAt: Date; timezone: string };

export type ScheduleMatrixInput = {
  appliesTo: "BOX" | "HOST";
  action: "SHELL" | "REBOOT" | "SET_INSTANCES" | "ADD_INSTANCES" | "REMOVE_INSTANCES" | "DEPLOY";
  target: "FLEET" | "GROUP" | "HOST" | "DEVICES";
  deployMode?: "PINNED" | "LATEST" | null;
  recurring: boolean;
};

const ALLOWED_NICKNAMES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
};

export type CronPreset = {
  label: string;
  cron: string;
  hint: string;
};

export const CRON_PRESETS: readonly CronPreset[] = [
  { label: "Daily at 04:00", cron: "0 4 * * *", hint: "Every day at 04:00" },
  { label: "Every 6 hours", cron: "0 */6 * * *", hint: "At 00:00, 06:00, 12:00, 18:00" },
  { label: "Every 12 hours", cron: "0 */12 * * *", hint: "At 00:00 and 12:00" },
  { label: "Weekly (Sun 04:00)", cron: "0 4 * * 0", hint: "Every Sunday at 04:00" },
  { label: "Weekdays at 04:00", cron: "0 4 * * 1-5", hint: "Monday to Friday at 04:00" },
  { label: "Monthly (1st 04:00)", cron: "0 4 1 * *", hint: "1st of every month at 04:00" },
];

export function isValidTimezone(timezone: string): boolean {
  if (!timezone || typeof timezone !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalises and checks a 5-field cron expression (or one of the five
 * standard nicknames). Refuses 6/7-field expressions (seconds/year) and
 * `@reboot` so schedules stay classic crontab syntax.
 */
export function parseCronPattern(
  raw: string,
): { ok: true; pattern: string } | { ok: false; error: string } {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return { ok: false, error: "Enter a cron expression." };

  const lower = trimmed.toLowerCase();
  if (lower === "@reboot") {
    return { ok: false, error: "@reboot is not supported — use a 5-field schedule instead." };
  }
  if (lower.startsWith("@")) {
    const expanded = ALLOWED_NICKNAMES[lower];
    if (!expanded) {
      return {
        ok: false,
        error: "Only @hourly, @daily, @weekly, @monthly, and @yearly nicknames are supported.",
      };
    }
    return { ok: true, pattern: expanded };
  }

  const fields = trimmed.split(" ");
  if (fields.length !== 5) {
    return {
      ok: false,
      error: `Expected 5 cron fields (minute hour day-of-month month day-of-week), got ${fields.length}. Seconds and year fields are not supported.`,
    };
  }

  return { ok: true, pattern: trimmed };
}

function buildCron(rawPattern: string, timezone: string): Cron {
  if (!isValidTimezone(timezone)) {
    throw new Error(`Invalid IANA timezone: "${timezone}"`);
  }
  const parsed = parseCronPattern(rawPattern);
  if (!parsed.ok) throw new Error(parsed.error);

  // Classic crontab OR between day-of-month and day-of-week (`domAndDow: false`),
  // always paused with no callback so Cron never arms its own internal timer.
  return new Cron(parsed.pattern, {
    timezone,
    paused: true,
    domAndDow: false,
  });
}

/**
 * Minimum allowed interval between recurring runs, in seconds, per action.
 * Returns `null` for actions that may only run once (relative instance counts
 * and pinned builds).
 */
export function minIntervalSecondsForAction(
  action: ScheduleMatrixInput["action"],
  deployMode?: ScheduleMatrixInput["deployMode"],
): number | null {
  switch (action) {
    case "SHELL":
      return 5 * 60; // 5 minutes
    case "REBOOT":
    case "SET_INSTANCES":
      return 60 * 60; // 1 hour
    case "DEPLOY":
      return deployMode === "LATEST" ? 60 * 60 : null;
    case "ADD_INSTANCES":
    case "REMOVE_INSTANCES":
      return null;
  }
}

/**
 * Validates the `(appliesTo, action, target, deployMode, recurring)` matrix
 * shared by the dashboard form, server actions, hub executor, and MCP tools.
 */
export function validateScheduleMatrix(input: ScheduleMatrixInput): string | null {
  const { appliesTo, action, target, deployMode, recurring } = input;

  if (appliesTo === "BOX") {
    if (action !== "SHELL" && action !== "REBOOT" && action !== "DEPLOY") {
      return `${action} only applies to Redroid hosts, not boxes.`;
    }
    if (action === "DEPLOY") {
      if (deployMode !== "PINNED" && deployMode !== "LATEST") {
        return "Choose whether to deploy a pinned build or the latest approved build.";
      }
      if (deployMode === "PINNED" && recurring) {
        return "Deploying a pinned build can only be scheduled once — recurring would downgrade boxes after future updates.";
      }
    }
    return null;
  }

  // HOST
  if (action === "SHELL") {
    if (target !== "HOST" && target !== "FLEET") {
      return "Host shell schedules can only target a single host or all hosts.";
    }
    return null;
  }
  if (action === "SET_INSTANCES") {
    if (target !== "HOST") return "Instance scaling schedules must target a single host.";
    return null;
  }
  if (action === "ADD_INSTANCES" || action === "REMOVE_INSTANCES") {
    if (target !== "HOST") return "Instance scaling schedules must target a single host.";
    if (recurring) {
      return "Adding or removing relative instances can only be scheduled once — use Set instances for a recurring schedule.";
    }
    return null;
  }

  return `${action} only applies to boxes, not Redroid hosts.`;
}

export function nextOccurrence(spec: ScheduleTimeSpec, after: Date = new Date()): Date | null {
  if (!isValidTimezone(spec.timezone)) return null;
  if (spec.kind === "once") {
    return spec.runAt.getTime() > after.getTime() ? spec.runAt : null;
  }
  try {
    const job = buildCron(spec.cron, spec.timezone);
    return job.nextRun(after) ?? null;
  } catch {
    return null;
  }
}

export function upcoming(spec: ScheduleTimeSpec, count: number, after: Date = new Date()): Date[] {
  if (count <= 0 || !isValidTimezone(spec.timezone)) return [];
  if (spec.kind === "once") {
    return spec.runAt.getTime() > after.getTime() ? [spec.runAt] : [];
  }
  try {
    const job = buildCron(spec.cron, spec.timezone);
    return job.nextRuns(count, after);
  } catch {
    return [];
  }
}

/**
 * Estimates the shortest gap in seconds across the next 20 occurrences of a
 * cron expression, used to enforce per-action minimum intervals (5 min for
 * SHELL, 1 hour for REBOOT / SET_INSTANCES / DEPLOY LATEST).
 */
export function minGapSeconds(
  cron: string,
  timezone: string,
  from: Date = new Date(),
): number | null {
  try {
    const job = buildCron(cron, timezone);
    const runs = job.nextRuns(20, from);
    if (runs.length < 2) return null;
    let smallest = Infinity;
    for (let i = 1; i < runs.length; i += 1) {
      const gap = (runs[i]!.getTime() - runs[i - 1]!.getTime()) / 1000;
      if (gap < smallest) smallest = gap;
    }
    return Number.isFinite(smallest) ? smallest : null;
  } catch {
    return null;
  }
}

export function validateSpec(
  spec: ScheduleTimeSpec,
  options?: { minIntervalSeconds?: number | null; now?: Date },
): { ok: true; next: Date } | { ok: false; error: string } {
  const now = options?.now ?? new Date();
  if (!isValidTimezone(spec.timezone)) {
    return { ok: false, error: `Unknown timezone "${spec.timezone}".` };
  }

  if (spec.kind === "once") {
    if (Number.isNaN(spec.runAt.getTime())) {
      return { ok: false, error: "Invalid date/time." };
    }
    if (spec.runAt.getTime() <= now.getTime()) {
      return { ok: false, error: "One-shot run time must be in the future." };
    }
    return { ok: true, next: spec.runAt };
  }

  const parsed = parseCronPattern(spec.cron);
  if (!parsed.ok) return parsed;

  let next: Date | null = null;
  try {
    const job = buildCron(parsed.pattern, spec.timezone);
    next = job.nextRun(now) ?? null;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid cron expression." };
  }

  if (!next) {
    return { ok: false, error: "This cron expression never matches any future date." };
  }

  if (options?.minIntervalSeconds) {
    const gap = minGapSeconds(parsed.pattern, spec.timezone, now);
    if (gap !== null && gap < options.minIntervalSeconds) {
      const mins = Math.round(options.minIntervalSeconds / 60);
      const label = mins >= 60 ? `${mins / 60} hour${mins === 60 ? "" : "s"}` : `${mins} minutes`;
      return {
        ok: false,
        error: `This schedule runs too frequently — minimum interval for this action is ${label}.`,
      };
    }
  }

  return { ok: true, next };
}

type LocalParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

function partsInTimezone(date: Date, timezone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  const hour = Number(map.hour ?? "0");
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    // Some locales emit 24 for midnight despite h23.
    hour: hour === 24 ? 0 : hour,
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

const LOCAL_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * Converts a local wall-clock timestamp (`YYYY-MM-DDTHH:mm` or `:ss`) in an
 * explicit IANA timezone into a UTC `Date`.
 *
 * Performs a two-pass offset adjustment and then round-trips through `Intl` so
 * a nonexistent DST spring-forward wall time (e.g. `2026-03-29T01:30` in
 * `Europe/Lisbon`) is rejected cleanly instead of silently shifting an hour.
 */
export function localToInstant(
  localIso: string,
  timezone: string,
): { ok: true; date: Date } | { ok: false; error: string } {
  if (!isValidTimezone(timezone)) {
    return { ok: false, error: `Unknown timezone "${timezone}".` };
  }
  const match = LOCAL_ISO_RE.exec(localIso.trim());
  if (!match) {
    return { ok: false, error: "Expected local date and time as YYYY-MM-DDTHH:mm." };
  }

  const target: LocalParts = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? "0"),
  };

  const targetAsUtc = Date.UTC(
    target.year,
    target.month - 1,
    target.day,
    target.hour,
    target.minute,
    target.second,
  );
  // Check calendar overflow (e.g. Feb 30).
  const check = new Date(targetAsUtc);
  if (
    check.getUTCFullYear() !== target.year ||
    check.getUTCMonth() + 1 !== target.month ||
    check.getUTCDate() !== target.day ||
    target.hour > 23 ||
    target.minute > 59 ||
    target.second > 59
  ) {
    return { ok: false, error: "That calendar date or time does not exist." };
  }

  // Two-pass fixed-point iteration to find the UTC instant whose wall-clock
  // representation in `timezone` equals `target`.
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const rendered = partsInTimezone(new Date(guess), timezone);
    const renderedAsUtc = Date.UTC(
      rendered.year,
      rendered.month - 1,
      rendered.day,
      rendered.hour,
      rendered.minute,
      rendered.second,
    );
    const diff = targetAsUtc - renderedAsUtc;
    if (diff === 0) break;
    guess += diff;
  }

  const result = new Date(guess);
  const verified = partsInTimezone(result, timezone);
  if (
    verified.year !== target.year ||
    verified.month !== target.month ||
    verified.day !== target.day ||
    verified.hour !== target.hour ||
    verified.minute !== target.minute ||
    verified.second !== target.second
  ) {
    return {
      ok: false,
      error: `${localIso} does not exist in ${timezone} (skipped by daylight saving time).`,
    };
  }

  return { ok: true, date: result };
}

/** Formats a UTC `Date` as `YYYY-MM-DDTHH:mm` in the given IANA timezone. */
export function instantToLocal(date: Date, timezone: string): string {
  const p = partsInTimezone(date, timezone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Short human-readable summary of common 5-field cron expressions. */
export function describeCron(raw: string): string {
  const parsed = parseCronPattern(raw);
  if (!parsed.ok) return raw;
  const [min, hour, dom, mon, dow] = parsed.pattern.split(" ") as [
    string,
    string,
    string,
    string,
    string,
  ];
  const pad = (s: string) => s.padStart(2, "0");

  if (min.startsWith("*/") && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `Every ${min.slice(2)} min`;
  }
  if (/^\d+$/.test(min) && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `Hourly at :${pad(min)}`;
  }
  if (/^\d+$/.test(min) && hour.startsWith("*/") && dom === "*" && mon === "*" && dow === "*") {
    return `Every ${hour.slice(2)}h at :${pad(min)}`;
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*") {
    const time = `${pad(hour)}:${pad(min)}`;
    if (dow === "*") return `Daily at ${time}`;
    if (dow === "1-5") return `Weekdays at ${time}`;
    if (dow === "0,6" || dow === "6,0") return `Weekends at ${time}`;
    if (/^[0-7]$/.test(dow)) {
      const idx = Number(dow) % 7;
      return `Every ${WEEKDAYS[idx]} at ${time}`;
    }
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && /^\d+$/.test(dom) && mon === "*" && dow === "*") {
    return `Day ${dom} monthly at ${pad(hour)}:${pad(min)}`;
  }
  return parsed.pattern;
}
