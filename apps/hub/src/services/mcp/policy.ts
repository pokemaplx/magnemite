import type { McpSettingsValues, McpTokenScope } from "@magnemite/db";

/**
 * What a tool needs from the caller's token and from Settings -> MCP before it
 * may run.
 *
 * Kept as a narrow discriminated union rather than ad-hoc booleans inside each
 * handler so `tools/list` and `tools/call` always agree on the exact same
 * decision — a tool the policy refuses is neither advertised nor executable.
 */
export type ToolAccess =
  | "read"
  | "operator"
  | "operator:reboot"
  | "operator:rollout"
  | "operator:host_scale"
  | "operator:exec";

export type PolicyDecision = { allowed: true } | { allowed: false; reason: string };

/**
 * Whether a token of `scope` may invoke a tool requiring `access` under the
 * fleet's current MCP settings.
 */
export function checkToolAccess(
  access: ToolAccess,
  scope: McpTokenScope,
  settings: McpSettingsValues,
): PolicyDecision {
  if (!settings.enabled) {
    return {
      allowed: false,
      reason: "MCP server is disabled in Settings -> MCP.",
    };
  }

  if (access === "read") return { allowed: true };

  if (scope !== "OPERATOR") {
    return {
      allowed: false,
      reason: "This tool requires an Operator MCP token (current token is Read-only).",
    };
  }

  switch (access) {
    case "operator":
      return { allowed: true };
    case "operator:reboot":
      return settings.allowReboot
        ? { allowed: true }
        : {
            allowed: false,
            reason: "Reboots over MCP are disabled in Settings -> MCP.",
          };
    case "operator:rollout":
      return settings.allowRollouts
        ? { allowed: true }
        : {
            allowed: false,
            reason: "Rollouts and config pushes over MCP are disabled in Settings -> MCP.",
          };
    case "operator:host_scale":
      return settings.allowHostScaling
        ? { allowed: true }
        : {
            allowed: false,
            reason: "Host scaling and converge over MCP are disabled in Settings -> MCP.",
          };
    case "operator:exec":
      return settings.allowShellExec
        ? { allowed: true }
        : {
            allowed: false,
            reason:
              "Shell commands over MCP are disabled in Settings -> MCP. Enable 'Allow shell commands' to run exec_device.",
          };
  }
}

/**
 * Every non-read tool writes an AuditLog entry with the token's label so an
 * operator can always see what an AI client touched.
 */
export function requiresAudit(access: ToolAccess): boolean {
  return access !== "read";
}
