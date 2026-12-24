import assert from "node:assert/strict";
import { test } from "node:test";
import {
  instantToLocal,
  localToInstant,
  parseCronPattern,
  upcoming,
  validateScheduleMatrix,
  validateSpec,
} from "@magnemite/db";
import {
  MISFIRE_GRACE_MS,
  clampRunOutput,
  computeInstanceTarget,
  decideFiring,
  dropDowngrades,
  failureIsNews,
  resolveNeverWidens,
  settleRun,
} from "./scheduleRules.js";
import { compareVersions } from "./sources/types.js";

// ---------------------------------------------------------------------------
// Cron & timezone (`schedule-time`)
// ---------------------------------------------------------------------------

test("rejects 6-field, 7-field, and @reboot cron expressions", () => {
  assert.equal(parseCronPattern("0 0 4 * * *").ok, false);
  assert.equal(parseCronPattern("0 0 4 * * * 2026").ok, false);
  assert.equal(parseCronPattern("@reboot").ok, false);
  assert.equal(parseCronPattern("0 4 * * *").ok, true);
  assert.equal(parseCronPattern("@daily").ok, true);
});

test("cron day-of-month and day-of-week combine with classic crontab OR", () => {
  // 15th of month OR Monday at 04:00 UTC, starting 2026-12-24.
  const dates = upcoming(
    { kind: "cron", cron: "0 4 15 * 1", timezone: "UTC" },
    4,
    new Date("2026-12-24T00:00:00Z"),
  );
  assert.deepEqual(
    dates.map((d) => d.toISOString()),
    [
      "2026-12-28T04:00:00.000Z", // Monday
      "2027-01-04T04:00:00.000Z", // Monday
      "2027-01-11T04:00:00.000Z", // Monday
      "2027-01-15T04:00:00.000Z", // 15th (Friday)
    ],
  );
});

test("Europe/Lisbon DST spring-forward gap is rejected and fall-back resolves cleanly", () => {
  // 2026-03-29: Europe/Lisbon jumps from 01:00 WET to 02:00 WEST — 01:30 does not exist.
  const gap = localToInstant("2026-03-29T01:30", "Europe/Lisbon");
  assert.equal(gap.ok, false);

  // Normal time round-trips cleanly.
  const normal = localToInstant("2026-03-29T04:30", "Europe/Lisbon");
  assert.equal(normal.ok, true);
  if (normal.ok) {
    assert.equal(instantToLocal(normal.date, "Europe/Lisbon"), "2026-03-29T04:30");
  }

  // 2026-10-25: fall-back overlap at 01:30 runs once on cron.
  const overlapRuns = upcoming(
    { kind: "cron", cron: "30 1 25 10 *", timezone: "Europe/Lisbon" },
    2,
    new Date("2026-10-24T00:00:00Z"),
  );
  assert.equal(overlapRuns[0]!.getUTCFullYear(), 2026);
  assert.equal(overlapRuns[1]!.getUTCFullYear(), 2027);
});

test("validateSpec enforces minimum intervals and rejects past one-shot times", () => {
  const now = new Date("2026-12-24T12:00:00Z");
  const past = validateSpec(
    { kind: "once", runAt: new Date("2026-12-24T11:59:00Z"), timezone: "UTC" },
    { now },
  );
  assert.equal(past.ok, false);

  // Every minute fails 5-minute SHELL minimum.
  const tooFast = validateSpec(
    { kind: "cron", cron: "* * * * *", timezone: "UTC" },
    { minIntervalSeconds: 300, now },
  );
  assert.equal(tooFast.ok, false);

  // Every 5 minutes passes 5-minute minimum, fails 1-hour REBOOT minimum.
  assert.equal(
    validateSpec(
      { kind: "cron", cron: "*/5 * * * *", timezone: "UTC" },
      { minIntervalSeconds: 300, now },
    ).ok,
    true,
  );
  assert.equal(
    validateSpec(
      { kind: "cron", cron: "*/5 * * * *", timezone: "UTC" },
      { minIntervalSeconds: 3600, now },
    ).ok,
    false,
  );
});

test("action/target matrix refuses invalid combinations", () => {
  assert.ok(
    validateScheduleMatrix({
      appliesTo: "HOST",
      action: "REBOOT",
      target: "HOST",
      recurring: true,
    }),
  );
  assert.ok(
    validateScheduleMatrix({
      appliesTo: "HOST",
      action: "ADD_INSTANCES",
      target: "HOST",
      recurring: true,
    }),
  );
  assert.equal(
    validateScheduleMatrix({
      appliesTo: "HOST",
      action: "ADD_INSTANCES",
      target: "HOST",
      recurring: false,
    }),
    null,
  );
  assert.ok(
    validateScheduleMatrix({
      appliesTo: "BOX",
      action: "DEPLOY",
      deployMode: "PINNED",
      target: "GROUP",
      recurring: true,
    }),
  );
  assert.equal(
    validateScheduleMatrix({
      appliesTo: "BOX",
      action: "DEPLOY",
      deployMode: "LATEST",
      target: "GROUP",
      recurring: true,
    }),
    null,
  );
});

// ---------------------------------------------------------------------------
// Schedule rules
// ---------------------------------------------------------------------------

test("decideFiring respects misfire grace, startup hold, and global pause", () => {
  const now = new Date("2026-12-24T12:00:00Z");
  const hubStartedLongAgo = now.getTime() - 600_000;
  const hubJustStarted = now.getTime() - 30_000;

  assert.equal(
    decideFiring({
      dueAt: new Date(now.getTime() - MISFIRE_GRACE_MS - 1_000),
      now,
      hubStartedAt: hubStartedLongAgo,
      startupGraceSeconds: 180,
      paused: false,
    }),
    "missed",
  );
  assert.equal(
    decideFiring({
      dueAt: new Date(now.getTime() - 10_000),
      now,
      hubStartedAt: hubJustStarted,
      startupGraceSeconds: 180,
      paused: false,
    }),
    "hold",
  );
  assert.equal(
    decideFiring({
      dueAt: new Date(now.getTime() - 10_000),
      now,
      hubStartedAt: hubStartedLongAgo,
      startupGraceSeconds: 180,
      paused: true,
    }),
    "paused",
  );
  assert.equal(
    decideFiring({
      dueAt: new Date(now.getTime() - 10_000),
      now,
      hubStartedAt: hubStartedLongAgo,
      startupGraceSeconds: 180,
      paused: false,
    }),
    "run",
  );
});

test("settleRun computes DONE, PARTIAL, FAILED, SKIPPED, and STOPPED accurately", () => {
  assert.equal(settleRun(["OK", "OFFLINE", "MAINTENANCE", "BUSY"]), "DONE");
  assert.equal(settleRun(["OK", "FAILED"]), "PARTIAL");
  assert.equal(settleRun(["OFFLINE", "OFFLINE"]), "FAILED");
  assert.equal(settleRun(["FAILED"]), "FAILED");
  assert.equal(settleRun(["MAINTENANCE", "SKIPPED"]), "SKIPPED");
  assert.equal(settleRun(["OK"], { stopped: true }), "STOPPED");
  assert.equal(settleRun(["OK"], { runError: "boom" }), "FAILED");
});

test("failureIsNews suppresses repeated failure alerts until recovery", () => {
  assert.equal(failureIsNews("FAILED", null), true);
  assert.equal(failureIsNews("FAILED", "DONE"), true);
  assert.equal(failureIsNews("FAILED", "FAILED"), false);
  assert.equal(failureIsNews("PARTIAL", "MISSED"), false);
  assert.equal(failureIsNews("DONE", "FAILED"), false);
});

test("resolveNeverWidens returns null on empty lists", () => {
  assert.equal(resolveNeverWidens([]), null);
  assert.deepEqual(resolveNeverWidens(["a"]), ["a"]);
});

test("computeInstanceTarget enforces 0..64 bounds", () => {
  assert.deepEqual(computeInstanceTarget("SET_INSTANCES", 4, 8), {
    ok: true,
    nextCount: 8,
    delta: 4,
  });
  assert.equal(computeInstanceTarget("SET_INSTANCES", 4, 65).ok, false);
  assert.equal(computeInstanceTarget("ADD_INSTANCES", 60, 5).ok, false);
  assert.deepEqual(computeInstanceTarget("REMOVE_INSTANCES", 3, 10), {
    ok: true,
    nextCount: 0,
    delta: -3,
  });
});

test("dropDowngrades removes devices on a strictly newer version", () => {
  const { kept, dropped } = dropDowngrades(
    [
      { id: "old", installedVersion: "0.350.0" },
      { id: "same", installedVersion: "0.351.0" },
      { id: "newer", installedVersion: "0.352.0" },
      { id: "none", installedVersion: null },
    ],
    "0.351.0",
    compareVersions,
  );
  assert.deepEqual(
    kept.map((x) => x.id),
    ["old", "same", "none"],
  );
  assert.deepEqual(
    dropped.map((x) => x.id),
    ["newer"],
  );
});

test("clampRunOutput caps success at 500 chars and failure at ~4 KB", () => {
  const big = "x".repeat(10_000);
  const okOut = clampRunOutput(big, true)!;
  assert.equal(okOut.length, 500);
  const errOut = clampRunOutput(big, false)!;
  assert.ok(errOut.length <= 4200);
  assert.match(errOut, /chars omitted/);
});
