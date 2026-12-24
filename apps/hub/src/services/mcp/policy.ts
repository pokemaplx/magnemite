import {
  type McpPermissionId,
  type McpSettingsValues,
  isReadOnlyPermission,
  permissionLabel,
} from "@magnemite/db";

/**
 * Granular permission enforcement for MCP tools.
 *
 * Effective access is the intersection of:
 *   1. `settings.enabled` (master switch in Settings -> MCP)
 *   2. `settings.permissions` (global permission ceiling ticked in Settings -> MCP)
 *   3. `tokenPermissions` (per-token checkboxes, or scope defaults for legacy tokens)
 *
 * A single call may require multiple permissions (for example, creating a SHELL
 * schedule requires both `schedules.manage` and `devices.exec` so disabling
 * shell execution cannot be bypassed by scheduling a command).
 */

export type PolicyDecision = { allowed: true } | { allowed: false; reason: string };

export function checkPermissions(
  required: McpPermissionId | readonly McpPermissionId[],
  tokenPermissions: readonly McpPermissionId[],
  settings: Pick<McpSettingsValues, "enabled" | "permissions">,
): PolicyDecision {
  if (!settings.enabled) {
    return {
      allowed: false,
      reason: "MCP server is disabled in Settings -> MCP.",
    };
  }

  const list = Array.isArray(required) ? required : [required];
  const globalSet = new Set<McpPermissionId>(settings.permissions);
  const tokenSet = new Set<McpPermissionId>(tokenPermissions);

  for (const perm of list) {
    if (!globalSet.has(perm)) {
      return {
        allowed: false,
        reason: `Permission "${perm}" (${permissionLabel(perm)}) is disabled globally in Settings -> MCP.`,
      };
    }
    if (!tokenSet.has(perm)) {
      return {
        allowed: false,
        reason: `This MCP token does not have the "${perm}" (${permissionLabel(perm)}) permission.`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Every call requiring at least one non-read permission writes an AuditLog
 * entry with the token's label so operators can see every action an AI took.
 */
export function requiresAudit(required: McpPermissionId | readonly McpPermissionId[]): boolean {
  const list = Array.isArray(required) ? required : [required];
  return list.some((perm) => !isReadOnlyPermission(perm));
}

/** Maps a ScheduleAction to the underlying capability permission it exercises. */
export function permissionForScheduleAction(action: string): McpPermissionId | null {
  switch (action) {
    case "SHELL":
      return "devices.exec";
    case "REBOOT":
      return "devices.reboot";
    case "DEPLOY":
      return "rollouts.deploy";
    case "SET_INSTANCES":
    case "ADD_INSTANCES":
    case "REMOVE_INSTANCES":
      return "hosts.scale";
    default:
      return null;
  }
}
