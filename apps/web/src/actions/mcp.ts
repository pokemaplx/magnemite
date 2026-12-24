"use server";

import { revalidatePath } from "next/cache";
import {
  type McpPermissionId,
  type McpTokenScope,
  type Prisma,
  deriveLegacyGuardrails,
  generateMcpToken,
  hashToken,
  isReadOnlyPermission,
  mcpTokenPrefix,
  parseMcpPermissions,
  prisma,
  updateMcpSettings as updateMcpSettingsInDb,
} from "@magnemite/db";
import { hub } from "@/lib/hub";
import { requireOperator } from "@/lib/session";
import type { ActionState } from "./rollouts";

/**
 * Settings -> MCP: master switch, granular global permission checkboxes, and
 * per-token permissions for external MCP clients.
 */

async function tellHub(): Promise<boolean> {
  try {
    await hub.refreshSettings();
    return true;
  } catch {
    return false;
  }
}

export async function updateMcpSettings(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireOperator();

  const enabled = formData.get("enabled") === "on";
  const rawPerms = formData.getAll("permissions").map(String);
  const permissions = parseMcpPermissions(rawPerms) ?? [];

  await updateMcpSettingsInDb({
    enabled,
    permissions,
    ...deriveLegacyGuardrails(permissions),
  });

  const told = await tellHub();
  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: "settings.mcp",
      meta: { enabled, permissions, hubNotified: told },
    },
  });

  revalidatePath("/settings");
  return {
    ok: true,
    message: told
      ? "Saved."
      : "Saved, but the hub could not be told, so it is still running on the old values. Restart it, or save again once it is back.",
  };
}

export type CreateMcpTokenState = ActionState & {
  token?: string;
  scope?: McpTokenScope;
  label?: string;
};

/**
 * Mints an MCP bearer token with an explicit granular permission list.
 * Plaintext is returned once and never stored — only its sha256 hash goes in
 * `McpToken`.
 */
export async function createMcpToken(
  _prev: CreateMcpTokenState,
  formData: FormData,
): Promise<CreateMcpTokenState> {
  const user = await requireOperator();

  const label = String(formData.get("label") ?? "").trim();
  if (!label) {
    return { error: "Give the token a label so you can recognise it in the audit log." };
  }
  if (label.length > 80) {
    return { error: "Keep the label under 80 characters." };
  }

  const permissions = parseMcpPermissions(formData.getAll("permissions").map(String)) ?? [];
  if (permissions.length === 0) {
    return { error: "Pick at least one permission for this token." };
  }

  const hasOperatorPerm = permissions.some((p) => !isReadOnlyPermission(p));
  const scope: McpTokenScope = hasOperatorPerm ? "OPERATOR" : "READ_ONLY";

  const token = generateMcpToken();
  const prefix = mcpTokenPrefix(token);

  const created = await prisma.mcpToken.create({
    data: {
      label,
      tokenHash: hashToken(token),
      prefix,
      scope,
      permissions: permissions as unknown as Prisma.InputJsonValue,
      createdById: user.id,
    },
    select: { id: true },
  });

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: "mcpToken.create",
      targetType: "McpToken",
      targetId: created.id,
      meta: { label, prefix, scope, permissions },
    },
  });

  revalidatePath("/settings");
  return {
    ok: true,
    token,
    scope,
    label,
    message: "Copy this now — it is not shown again.",
  };
}

/** Update an active token's granular permissions in place (no rotation needed). */
export async function updateMcpTokenPermissions(
  id: string,
  rawPermissions: McpPermissionId[],
): Promise<ActionState> {
  const user = await requireOperator();
  const existing = await prisma.mcpToken.findUnique({
    where: { id },
    select: { id: true, label: true, prefix: true, revoked: true },
  });
  if (!existing) return { error: "That token is already gone." };
  if (existing.revoked) return { error: "Cannot edit permissions on a revoked token." };

  const permissions = parseMcpPermissions(rawPermissions) ?? [];
  if (permissions.length === 0) {
    return { error: "Pick at least one permission — or revoke the token instead." };
  }
  const hasOperatorPerm = permissions.some((p) => !isReadOnlyPermission(p));
  const scope: McpTokenScope = hasOperatorPerm ? "OPERATOR" : "READ_ONLY";

  await prisma.mcpToken.update({
    where: { id },
    data: {
      scope,
      permissions: permissions as unknown as Prisma.InputJsonValue,
    },
  });

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: "mcpToken.updatePermissions",
      targetType: "McpToken",
      targetId: id,
      meta: { label: existing.label, prefix: existing.prefix, scope, permissions },
    },
  });

  revalidatePath("/settings");
  return { ok: true, message: "Token permissions updated." };
}

export async function revokeMcpToken(id: string): Promise<ActionState> {
  const user = await requireOperator();
  const existing = await prisma.mcpToken.findUnique({
    where: { id },
    select: { id: true, label: true, prefix: true, revoked: true },
  });
  if (!existing) return { error: "That token is already gone." };
  if (existing.revoked) return { ok: true };

  await prisma.mcpToken.update({
    where: { id },
    data: { revoked: true },
  });

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: "mcpToken.revoke",
      targetType: "McpToken",
      targetId: id,
      meta: { label: existing.label, prefix: existing.prefix },
    },
  });

  revalidatePath("/settings");
  return { ok: true };
}
