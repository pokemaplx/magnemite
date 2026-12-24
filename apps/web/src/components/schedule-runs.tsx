"use client";

import { Fragment, useState, useTransition } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, ExternalLink, Square } from "lucide-react";
import type { ScheduleOutcome, ScheduleRunState } from "@magnemite/db";
import { stopScheduleRunAction } from "@/actions/schedules";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDuration } from "@/lib/format";
import { OUTCOME_BADGE, RUN_STATE_BADGE } from "@/lib/schedule-vocabulary";

export type ScheduleRunTargetRow = {
  id: number;
  deviceId: string | null;
  deviceName: string;
  outcome: ScheduleOutcome;
  output: string | null;
  error: string | null;
  at: string;
};

export type ScheduleRunRow = {
  id: string;
  scheduleId: string | null;
  scheduleName: string;
  dueAt: string | null;
  state: ScheduleRunState;
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  error: string | null;
  rolloutId: string | null;
  requestedByEmail: string | null;
  targets: ScheduleRunTargetRow[];
};

export function ScheduleRuns({
  runs,
  canOperate,
  showScheduleName = true,
}: {
  runs: ScheduleRunRow[];
  canOperate: boolean;
  showScheduleName?: boolean;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [pending, startTransition] = useTransition();

  const toggle = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (runs.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
        No runs recorded yet.
      </p>
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-8" />
          {showScheduleName ? <TableHead>Schedule</TableHead> : null}
          <TableHead>State</TableHead>
          <TableHead>Started</TableHead>
          <TableHead>Duration</TableHead>
          <TableHead>Summary</TableHead>
          <TableHead className="w-28 text-right">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((run) => {
          const isOpen = expanded.has(run.id);
          const badge = RUN_STATE_BADGE[run.state];
          const hasDetails = run.targets.length > 0 || Boolean(run.error);

          return (
            <Fragment key={run.id}>
              <TableRow>
                <TableCell className="pr-0">
                  {hasDetails ? (
                    <button
                      type="button"
                      onClick={() => toggle(run.id)}
                      aria-label={isOpen ? "Collapse run details" : "Expand run details"}
                      className="rounded p-1 text-muted-foreground hover:bg-subtle hover:text-foreground"
                    >
                      {isOpen ? (
                        <ChevronDown className="h-4 w-4" />
                      ) : (
                        <ChevronRight className="h-4 w-4" />
                      )}
                    </button>
                  ) : null}
                </TableCell>

                {showScheduleName ? (
                  <TableCell className="font-medium">
                    {run.scheduleId ? (
                      <Link
                        href={`/schedule/${run.scheduleId}`}
                        className="hover:underline underline-offset-2"
                      >
                        {run.scheduleName}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">{run.scheduleName} (deleted)</span>
                    )}
                    {run.dueAt === null ? (
                      <span className="ml-2 text-xs font-normal text-muted-foreground">
                        manual{run.requestedByEmail ? ` · ${run.requestedByEmail}` : ""}
                      </span>
                    ) : null}
                  </TableCell>
                ) : null}

                <TableCell>
                  <Badge variant={badge.variant}>{badge.label}</Badge>
                </TableCell>

                <TableCell className="text-xs text-muted-foreground">
                  <RelativeTime value={run.startedAt} />
                </TableCell>

                <TableCell className="font-mono text-xs text-muted-foreground">
                  {formatDuration(
                    new Date(run.startedAt),
                    run.finishedAt ? new Date(run.finishedAt) : null,
                  )}
                </TableCell>

                <TableCell className="max-w-md truncate text-xs text-muted-foreground">
                  {run.error ? (
                    <span className="text-destructive">{run.error}</span>
                  ) : (
                    (run.summary ?? "—")
                  )}
                </TableCell>

                <TableCell className="text-right">
                  <div className="flex items-center justify-end gap-1.5">
                    {run.rolloutId ? (
                      <Link
                        href={`/rollouts/${run.rolloutId}`}
                        className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
                      >
                        Rollout
                        <ExternalLink className="h-3 w-3" />
                      </Link>
                    ) : null}
                    {run.state === "RUNNING" && canOperate ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending}
                        onClick={() => startTransition(() => void stopScheduleRunAction(run.id))}
                      >
                        <Square className="h-3 w-3" />
                        Stop
                      </Button>
                    ) : null}
                  </div>
                </TableCell>
              </TableRow>

              {isOpen ? (
                <TableRow className="bg-subtle/40 hover:bg-subtle/40">
                  <TableCell colSpan={showScheduleName ? 7 : 6} className="p-3">
                    {run.error ? (
                      <p className="mb-2 rounded border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                        {run.error}
                      </p>
                    ) : null}
                    {run.targets.length > 0 ? (
                      <div className="flex flex-col gap-1.5">
                        {run.targets.map((t) => {
                          const ob = OUTCOME_BADGE[t.outcome];
                          return (
                            <div
                              key={t.id}
                              className="flex flex-col gap-1 rounded-md border border-border bg-card px-3 py-2 text-xs"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium">
                                  {t.deviceId ? (
                                    <Link
                                      href={`/devices/${t.deviceId}`}
                                      className="hover:underline underline-offset-2"
                                    >
                                      {t.deviceName}
                                    </Link>
                                  ) : (
                                    t.deviceName
                                  )}
                                </span>
                                <Badge variant={ob.variant}>{ob.label}</Badge>
                              </div>
                              {t.error ? <p className="text-destructive">{t.error}</p> : null}
                              {t.output ? (
                                <pre className="max-h-36 overflow-auto rounded bg-subtle p-2 font-mono text-[11px] whitespace-pre-wrap">
                                  {t.output}
                                </pre>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </TableCell>
                </TableRow>
              ) : null}
            </Fragment>
          );
        })}
      </TableBody>
    </Table>
  );
}
