-- MCP (Model Context Protocol) access tokens, managed from Settings -> MCP.
--
-- Entirely additive: one new table with its scope enum. The server itself
-- ships switched off (`mcp.enabled = false`), so upgrading changes nothing
-- until an operator enables it and mints a token.

-- CreateTable
CREATE TABLE `McpToken` (
    `id` VARCHAR(191) NOT NULL,
    `label` VARCHAR(191) NOT NULL,
    `tokenHash` VARCHAR(191) NOT NULL,
    `prefix` VARCHAR(191) NOT NULL,
    `scope` ENUM('READ_ONLY', 'OPERATOR') NOT NULL DEFAULT 'READ_ONLY',
    `revoked` BOOLEAN NOT NULL DEFAULT false,
    `lastUsedAt` DATETIME(3) NULL,
    `useCount` INTEGER NOT NULL DEFAULT 0,
    `createdById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `McpToken_tokenHash_key`(`tokenHash`),
    INDEX `McpToken_revoked_idx`(`revoked`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
