-- Schedules (one-shot & recurring fleet actions) + granular per-token MCP permissions.
--
-- Entirely additive: one nullable JSON column on McpToken, five new enums and
-- three new tables. Existing tokens with `permissions IS NULL` keep working
-- based on their `scope`, and schedules do nothing until an operator creates one.

-- AlterTable
ALTER TABLE "McpToken" ADD COLUMN     "permissions" JSONB;

-- CreateEnum
CREATE TYPE "ScheduleAction" AS ENUM ('SHELL', 'REBOOT', 'SET_INSTANCES', 'ADD_INSTANCES', 'REMOVE_INSTANCES', 'DEPLOY');

-- CreateEnum
CREATE TYPE "ScheduleTarget" AS ENUM ('FLEET', 'GROUP', 'HOST', 'DEVICES');

-- CreateEnum
CREATE TYPE "ScheduleDeploy" AS ENUM ('PINNED', 'LATEST');

-- CreateEnum
CREATE TYPE "ScheduleRunState" AS ENUM ('RUNNING', 'DONE', 'PARTIAL', 'FAILED', 'SKIPPED', 'MISSED', 'STOPPED');

-- CreateEnum
CREATE TYPE "ScheduleOutcome" AS ENUM ('OK', 'FAILED', 'OFFLINE', 'MAINTENANCE', 'BUSY', 'SKIPPED');

-- CreateTable
CREATE TABLE "Schedule" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "appliesTo" "DeviceKind" NOT NULL DEFAULT 'BOX',
    "action" "ScheduleAction" NOT NULL,
    "command" TEXT,
    "timeoutSeconds" INTEGER,
    "count" INTEGER,
    "deployMode" "ScheduleDeploy",
    "appVersionId" TEXT,
    "appTargetId" TEXT,
    "forceClean" BOOLEAN NOT NULL DEFAULT false,
    "target" "ScheduleTarget" NOT NULL,
    "groupId" TEXT,
    "hostId" TEXT,
    "deviceIds" JSONB,
    "cron" TEXT,
    "runAt" TIMESTAMP(3),
    "timezone" TEXT NOT NULL,
    "nextRunAt" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "notifyOnFailure" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Schedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScheduleRun" (
    "id" TEXT NOT NULL,
    "scheduleId" TEXT,
    "scheduleName" TEXT NOT NULL,
    "spec" JSONB NOT NULL,
    "dueAt" TIMESTAMP(3),
    "state" "ScheduleRunState" NOT NULL DEFAULT 'RUNNING',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "summary" TEXT,
    "error" TEXT,
    "rolloutId" TEXT,
    "requestedById" TEXT,
    "requestedByEmail" TEXT,

    CONSTRAINT "ScheduleRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScheduleRunTarget" (
    "id" SERIAL NOT NULL,
    "runId" TEXT NOT NULL,
    "deviceId" TEXT,
    "deviceName" TEXT NOT NULL,
    "outcome" "ScheduleOutcome" NOT NULL,
    "output" TEXT,
    "error" TEXT,
    "hard" BOOLEAN NOT NULL DEFAULT false,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ScheduleRunTarget_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Schedule_enabled_nextRunAt_idx" ON "Schedule"("enabled", "nextRunAt");

-- CreateIndex
CREATE INDEX "Schedule_appVersionId_idx" ON "Schedule"("appVersionId");

-- CreateIndex
CREATE INDEX "Schedule_appTargetId_idx" ON "Schedule"("appTargetId");

-- CreateIndex
CREATE INDEX "Schedule_groupId_idx" ON "Schedule"("groupId");

-- CreateIndex
CREATE INDEX "Schedule_hostId_idx" ON "Schedule"("hostId");

-- CreateIndex
CREATE INDEX "Schedule_createdById_idx" ON "Schedule"("createdById");

-- CreateIndex
CREATE INDEX "Schedule_updatedById_idx" ON "Schedule"("updatedById");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduleRun_scheduleId_dueAt_key" ON "ScheduleRun"("scheduleId", "dueAt");

-- CreateIndex
CREATE INDEX "ScheduleRun_startedAt_idx" ON "ScheduleRun"("startedAt");

-- CreateIndex
CREATE INDEX "ScheduleRun_state_idx" ON "ScheduleRun"("state");

-- CreateIndex
CREATE INDEX "ScheduleRunTarget_runId_idx" ON "ScheduleRunTarget"("runId");

-- CreateIndex
CREATE INDEX "ScheduleRunTarget_deviceId_at_idx" ON "ScheduleRunTarget"("deviceId", "at");

-- CreateIndex
CREATE INDEX "ScheduleRunTarget_hard_at_idx" ON "ScheduleRunTarget"("hard", "at");

-- AddForeignKey
ALTER TABLE "Schedule" ADD CONSTRAINT "Schedule_appVersionId_fkey" FOREIGN KEY ("appVersionId") REFERENCES "AppVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Schedule" ADD CONSTRAINT "Schedule_appTargetId_fkey" FOREIGN KEY ("appTargetId") REFERENCES "AppTarget"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Schedule" ADD CONSTRAINT "Schedule_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "DeviceGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Schedule" ADD CONSTRAINT "Schedule_hostId_fkey" FOREIGN KEY ("hostId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Schedule" ADD CONSTRAINT "Schedule_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Schedule" ADD CONSTRAINT "Schedule_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduleRun" ADD CONSTRAINT "ScheduleRun_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "Schedule"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduleRunTarget" ADD CONSTRAINT "ScheduleRunTarget_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ScheduleRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
