"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Calendar, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { instantToLocal } from "@magnemite/db/schedule-time";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SELECT_FIELD } from "@/components/ui/select";
import { cn } from "@/lib/utils";

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"] as const;
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

type ParsedLocal = {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseLocal(value: string): ParsedLocal | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  return { year, month, day, hour, minute };
}

function formatLocal(p: ParsedLocal): string {
  return `${String(p.year).padStart(4, "0")}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
}

function buildCalendarCells(viewYear: number, viewMonth: number) {
  const firstDow = (new Date(Date.UTC(viewYear, viewMonth - 1, 1)).getUTCDay() + 6) % 7; // Mon=0
  const daysInMonth = new Date(Date.UTC(viewYear, viewMonth, 0)).getUTCDate();
  const prevMonthDays = new Date(Date.UTC(viewYear, viewMonth - 1, 0)).getUTCDate();

  const cells: { year: number; month: number; day: number; inMonth: boolean }[] = [];

  for (let i = firstDow - 1; i >= 0; i--) {
    const pm = viewMonth === 1 ? 12 : viewMonth - 1;
    const py = viewMonth === 1 ? viewYear - 1 : viewYear;
    cells.push({ year: py, month: pm, day: prevMonthDays - i, inMonth: false });
  }

  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ year: viewYear, month: viewMonth, day: d, inMonth: true });
  }

  let nextDay = 1;
  const nm = viewMonth === 12 ? 1 : viewMonth + 1;
  const ny = viewMonth === 12 ? viewYear + 1 : viewYear;
  while (cells.length < 42) {
    cells.push({ year: ny, month: nm, day: nextDay++, inMonth: false });
  }

  return cells;
}

export function DateTimePicker({
  id,
  value,
  onChange,
  timezone = "UTC",
  disabled,
  className,
}: {
  id?: string;
  value: string;
  onChange: (next: string) => void;
  timezone?: string;
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);

  const parsed = useMemo(() => parseLocal(value), [value]);
  const today = useMemo(() => parseLocal(instantToLocal(new Date(), timezone)), [timezone]);

  const initialYear = parsed?.year ?? today?.year ?? new Date().getUTCFullYear();
  const initialMonth = parsed?.month ?? today?.month ?? new Date().getUTCMonth() + 1;
  const [viewYear, setViewYear] = useState(initialYear);
  const [viewMonth, setViewMonth] = useState(initialMonth);

  const hourListRef = useRef<HTMLDivElement>(null);
  const minuteListRef = useRef<HTMLDivElement>(null);

  const scrollSelectedIntoView = () => {
    requestAnimationFrame(() => {
      const activeHour = hourListRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
      activeHour?.scrollIntoView({ block: "center" });
      const activeMinute =
        minuteListRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
      activeMinute?.scrollIntoView({ block: "center" });
    });
  };

  useEffect(() => {
    if (!open) return;
    if (parsed) {
      setViewYear(parsed.year);
      setViewMonth(parsed.month);
    }
    const raf = requestAnimationFrame(() => {
      const activeHour = hourListRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
      activeHour?.scrollIntoView({ block: "center" });
      const activeMinute =
        minuteListRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
      activeMinute?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(raf);
    // Only snap the calendar view and time columns when the popover opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const cells = useMemo(() => buildCalendarCells(viewYear, viewMonth), [viewYear, viewMonth]);

  const base: ParsedLocal = parsed ??
    today ?? {
      year: new Date().getUTCFullYear(),
      month: new Date().getUTCMonth() + 1,
      day: new Date().getUTCDate(),
      hour: 12,
      minute: 0,
    };

  const pickDate = (year: number, month: number, day: number) => {
    onChange(formatLocal({ ...base, year, month, day }));
    setViewYear(year);
    setViewMonth(month);
  };

  const pickHour = (hour: number) => {
    onChange(formatLocal({ ...base, hour }));
  };

  const pickMinute = (minute: number) => {
    onChange(formatLocal({ ...base, minute }));
  };

  const pickOffsetMinutes = (minutesFromNow: number) => {
    const next = instantToLocal(new Date(Date.now() + minutesFromNow * 60_000), timezone);
    onChange(next);
    const nextParsed = parseLocal(next);
    if (nextParsed) {
      setViewYear(nextParsed.year);
      setViewMonth(nextParsed.month);
    }
    scrollSelectedIntoView();
  };

  const pickTomorrow0400 = () => {
    const tomorrow = instantToLocal(new Date(Date.now() + 86_400_000), timezone);
    const tp = parseLocal(tomorrow);
    if (!tp) return;
    onChange(formatLocal({ ...tp, hour: 4, minute: 0 }));
    setViewYear(tp.year);
    setViewMonth(tp.month);
    scrollSelectedIntoView();
  };

  const prevMonth = () => {
    if (viewMonth === 1) {
      setViewYear((y) => y - 1);
      setViewMonth(12);
    } else {
      setViewMonth((m) => m - 1);
    }
  };

  const nextMonth = () => {
    if (viewMonth === 12) {
      setViewYear((y) => y + 1);
      setViewMonth(1);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const displayDate = parsed
    ? `${pad2(parsed.day)}/${pad2(parsed.month)}/${parsed.year}`
    : "Pick date";
  const displayTime = parsed ? `${pad2(parsed.hour)}:${pad2(parsed.minute)}` : "--:--";

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          id={id}
          type="button"
          disabled={disabled}
          className={cn(SELECT_FIELD, "text-left", className)}
        >
          <span className="flex min-w-0 items-center gap-2 font-mono text-xs tabular-nums">
            <span className={parsed ? "text-foreground" : "text-muted-foreground"}>
              {displayDate}
            </span>
            <span className="text-muted-foreground/50">·</span>
            <span className={parsed ? "font-medium text-foreground" : "text-muted-foreground"}>
              {displayTime}
            </span>
          </span>
          <Calendar className="h-4 w-4 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="start"
        sideOffset={6}
        collisionPadding={12}
        className="popover-motion w-auto overflow-hidden rounded-xl border border-border bg-popover p-0 shadow-2xl"
      >
        <div
          onKeyDown={(e) => {
            if (e.key !== "Escape") e.stopPropagation();
          }}
        >
          <div className="flex flex-col sm:flex-row">
            {/* Calendar pane */}
            <div className="w-[260px] p-3">
              <div className="mb-2.5 flex items-center justify-between">
                <span className="text-xs font-semibold tracking-tight text-foreground">
                  {MONTH_NAMES[viewMonth - 1]} {viewYear}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={prevMonth}
                    aria-label="Previous month"
                    className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-subtle hover:text-foreground"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={nextMonth}
                    aria-label="Next month"
                    className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-subtle hover:text-foreground"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="mb-1 grid grid-cols-7 text-center">
                {WEEKDAYS.map((day) => (
                  <span
                    key={day}
                    className="py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground"
                  >
                    {day}
                  </span>
                ))}
              </div>

              <div className="grid grid-cols-7 gap-0.5">
                {cells.map((cell) => {
                  const isSelected =
                    parsed !== null &&
                    cell.year === parsed.year &&
                    cell.month === parsed.month &&
                    cell.day === parsed.day;
                  const isToday =
                    today !== null &&
                    cell.year === today.year &&
                    cell.month === today.month &&
                    cell.day === today.day;

                  return (
                    <button
                      key={`${cell.year}-${cell.month}-${cell.day}`}
                      type="button"
                      onClick={() => pickDate(cell.year, cell.month, cell.day)}
                      className={cn(
                        "flex h-7 w-full items-center justify-center rounded-md text-xs tabular-nums transition-colors",
                        isSelected
                          ? "bg-primary font-semibold text-primary-foreground shadow-xs"
                          : cell.inMonth
                            ? "text-foreground hover:bg-subtle"
                            : "text-muted-foreground/40 hover:bg-subtle hover:text-muted-foreground",
                        !isSelected && isToday && "font-medium ring-1 ring-inset ring-primary/60",
                      )}
                    >
                      {cell.day}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Time pane */}
            <div className="flex w-full flex-col border-t border-border p-3 sm:w-[136px] sm:border-l sm:border-t-0">
              <div className="mb-2 flex items-center justify-between">
                <span className="flex items-center gap-1 text-xs font-semibold text-foreground">
                  <Clock className="h-3 w-3 text-muted-foreground" />
                  Time
                </span>
                <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-foreground">
                  {displayTime}
                </span>
              </div>

              <div className="mb-1 grid grid-cols-2 gap-1 text-center text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                <span>Hr</span>
                <span>Min</span>
              </div>

              <div className="grid grid-cols-2 gap-1">
                <div
                  ref={hourListRef}
                  className="flex h-[184px] flex-col gap-0.5 overflow-y-auto overscroll-contain pr-0.5"
                >
                  {HOURS.map((h) => {
                    const selected = parsed?.hour === h;
                    return (
                      <button
                        key={h}
                        type="button"
                        data-selected={selected ? "true" : undefined}
                        onClick={() => pickHour(h)}
                        className={cn(
                          "shrink-0 rounded-md py-1 text-center font-mono text-xs tabular-nums transition-colors",
                          selected
                            ? "bg-primary font-semibold text-primary-foreground"
                            : "text-foreground hover:bg-subtle",
                        )}
                      >
                        {pad2(h)}
                      </button>
                    );
                  })}
                </div>

                <div
                  ref={minuteListRef}
                  className="flex h-[184px] flex-col gap-0.5 overflow-y-auto overscroll-contain pr-0.5"
                >
                  {MINUTES.map((m) => {
                    const selected = parsed?.minute === m;
                    return (
                      <button
                        key={m}
                        type="button"
                        data-selected={selected ? "true" : undefined}
                        onClick={() => pickMinute(m)}
                        className={cn(
                          "shrink-0 rounded-md py-1 text-center font-mono text-xs tabular-nums transition-colors",
                          selected
                            ? "bg-primary font-semibold text-primary-foreground"
                            : "text-foreground hover:bg-subtle",
                        )}
                      >
                        {pad2(m)}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Quick presets + Done */}
          <div className="flex items-center justify-between gap-2 border-t border-border bg-subtle/40 px-3 py-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => pickOffsetMinutes(15)}
                className="rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                +15m
              </button>
              <button
                type="button"
                onClick={() => pickOffsetMinutes(60)}
                className="rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                +1h
              </button>
              <button
                type="button"
                onClick={pickTomorrow0400}
                className="rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                04:00
              </button>
            </div>
            <Button
              type="button"
              size="sm"
              className="h-6 px-2.5 text-xs"
              onClick={() => setOpen(false)}
            >
              Done
            </Button>
          </div>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
