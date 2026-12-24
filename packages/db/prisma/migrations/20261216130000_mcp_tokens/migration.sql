-- MCP (Model Context Protocol) access tokens, managed from Settings -> MCP.
--
-- Entirely additive: one new enum and one new table. The server itself ships
-- switched off (`mcp.enabled = false`), so upgrading changes nothing until an
-- operator enables it and mints a token.

-- CreateEnum
CREATE TYPE "McpTokenScope" AS ENUM ('READ_ONLY', 'OPERATOR');

-- CreateTable
CREATE TABLE "McpToken" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "scope" "McpTokenScope" NOT NULL DEFAULT 'READ_ONLY',
    "revoked" BOOLEAN NOT NULL DEFAULT false,
    "lastUsedAt" TIMESTAMP(3),
    "useCount" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpToken_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "McpToken_tokenHash_key" ON "McpToken"("tokenHash");

-- CreateIndex
CREATE INDEX "McpToken_revoked_idx" ON "McpToken"("revoked");
