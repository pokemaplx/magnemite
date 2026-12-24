-- Schedules (one-shot & recurring fleet actions) + granular per-token MCP permissions.
--
-- Entirely additive: one nullable JSON column on McpToken and three new tables.
-- Existing tokens with `permissions IS NULL` keep working based on their `scope`,
-- and schedules do nothing until an operator creates one.

-- AlterTable
ALTER TABLE `McpToken` ADD COLUMN `permissions` JSON NULL;

-- CreateTable
CREATE TABLE `Schedule` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `appliesTo` ENUM('BOX', 'HOST') NOT NULL DEFAULT 'BOX',
    `action` ENUM('SHELL', 'REBOOT', 'SET_INSTANCES', 'ADD_INSTANCES', 'REMOVE_INSTANCES', 'DEPLOY') NOT NULL,
    `command` TEXT NULL,
    `timeoutSeconds` INTEGER NULL,
    `count` INTEGER NULL,
    `deployMode` ENUM('PINNED', 'LATEST') NULL,
    `appVersionId` VARCHAR(191) NULL,
    `appTargetId` VARCHAR(191) NULL,
    `forceClean` BOOLEAN NOT NULL DEFAULT false,
    `target` ENUM('FLEET', 'GROUP', 'HOST', 'DEVICES') NOT NULL,
    `groupId` VARCHAR(191) NULL,
    `hostId` VARCHAR(191) NULL,
    `deviceIds` JSON NULL,
    `cron` VARCHAR(191) NULL,
    `runAt` DATETIME(3) NULL,
    `timezone` VARCHAR(191) NOT NULL,
    `nextRunAt` DATETIME(3) NULL,
    `lastRunAt` DATETIME(3) NULL,
    `notifyOnFailure` BOOLEAN NOT NULL DEFAULT false,
    `createdById` VARCHAR(191) NULL,
    `updatedById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Schedule_enabled_nextRunAt_idx`(`enabled`, `nextRunAt`),
    INDEX `Schedule_appVersionId_idx`(`appVersionId`),
    INDEX `Schedule_appTargetId_idx`(`appTargetId`),
    INDEX `Schedule_groupId_idx`(`groupId`),
    INDEX `Schedule_hostId_idx`(`hostId`),
    INDEX `Schedule_createdById_idx`(`createdById`),
    INDEX `Schedule_updatedById_idx`(`updatedById`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ScheduleRun` (
    `id` VARCHAR(191) NOT NULL,
    `scheduleId` VARCHAR(191) NULL,
    `scheduleName` VARCHAR(191) NOT NULL,
    `spec` JSON NOT NULL,
    `dueAt` DATETIME(3) NULL,
    `state` ENUM('RUNNING', 'DONE', 'PARTIAL', 'FAILED', 'SKIPPED', 'MISSED', 'STOPPED') NOT NULL DEFAULT 'RUNNING',
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `finishedAt` DATETIME(3) NULL,
    `summary` TEXT NULL,
    `error` TEXT NULL,
    `rolloutId` VARCHAR(191) NULL,
    `requestedById` VARCHAR(191) NULL,
    `requestedByEmail` VARCHAR(191) NULL,

    UNIQUE INDEX `ScheduleRun_scheduleId_dueAt_key`(`scheduleId`, `dueAt`),
    INDEX `ScheduleRun_startedAt_idx`(`startedAt`),
    INDEX `ScheduleRun_state_idx`(`state`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ScheduleRunTarget` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `runId` VARCHAR(191) NOT NULL,
    `deviceId` VARCHAR(191) NULL,
    `deviceName` VARCHAR(191) NOT NULL,
    `outcome` ENUM('OK', 'FAILED', 'OFFLINE', 'MAINTENANCE', 'BUSY', 'SKIPPED') NOT NULL,
    `output` TEXT NULL,
    `error` TEXT NULL,
    `hard` BOOLEAN NOT NULL DEFAULT false,
    `at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ScheduleRunTarget_runId_idx`(`runId`),
    INDEX `ScheduleRunTarget_deviceId_at_idx`(`deviceId`, `at`),
    INDEX `ScheduleRunTarget_hard_at_idx`(`hard`, `at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Schedule` ADD CONSTRAINT `Schedule_appVersionId_fkey` FOREIGN KEY (`appVersionId`) REFERENCES `AppVersion`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Schedule` ADD CONSTRAINT `Schedule_appTargetId_fkey` FOREIGN KEY (`appTargetId`) REFERENCES `AppTarget`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Schedule` ADD CONSTRAINT `Schedule_groupId_fkey` FOREIGN KEY (`groupId`) REFERENCES `DeviceGroup`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Schedule` ADD CONSTRAINT `Schedule_hostId_fkey` FOREIGN KEY (`hostId`) REFERENCES `Device`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Schedule` ADD CONSTRAINT `Schedule_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `user`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Schedule` ADD CONSTRAINT `Schedule_updatedById_fkey` FOREIGN KEY (`updatedById`) REFERENCES `user`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ScheduleRun` ADD CONSTRAINT `ScheduleRun_scheduleId_fkey` FOREIGN KEY (`scheduleId`) REFERENCES `Schedule`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ScheduleRunTarget` ADD CONSTRAINT `ScheduleRunTarget_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `ScheduleRun`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
