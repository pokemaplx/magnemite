import { prisma } from "@magnemite/db";

/**
 * Boxes that a schedule successfully rebooted within the last `seconds`.
 *
 * Lives in its own minimal module (importing only `@magnemite/db`) so
 * `monitor.ts` (`busyDeviceIds`) and `connectivity.ts` (`maybeCaptureLogs`)
 * can spare recently rebooted boxes without creating circular imports with
 * `schedules.ts`.
 */
export async function recentScheduledReboots(seconds: number): Promise<Set<string>> {
  if (seconds <= 0) return new Set();
  const since = new Date(Date.now() - seconds * 1000);
  const rows = await prisma.scheduleRunTarget.findMany({
    where: {
      hard: true,
      deviceId: { not: null },
      at: { gte: since },
    },
    select: { deviceId: true },
  });
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.deviceId) ids.add(row.deviceId);
  }
  return ids;
}
