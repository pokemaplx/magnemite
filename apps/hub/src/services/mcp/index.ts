import { hashToken, type Prisma, prisma, serialize } from "@magnemite/db";
import { log } from "../../log.js";
import { HUB_VERSION } from "../../version.js";
import { getMcpSettings } from "../hubSettings.js";
import { requiresAudit } from "./policy.js";
import { type McpAuthContext, type McpServerConfig, handleMcpPayload } from "./protocol.js";
import { MCP_RESOURCES, MCP_TOOLS } from "./tools.js";

/**
 * Redact fields that carry credentials or large templates before persisting to
 * `AuditLog`, keeping the audit trail useful without storing MITM bearer
 * tokens in plain text.
 */
function sanitizeAuditArgs(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (toolName === "push_device_config" && typeof args.content === "string") {
    return { ...args, content: `<${args.content.length} bytes>` };
  }
  return args;
}

const mcpServer: McpServerConfig = {
  name: "magnemite",
  version: HUB_VERSION,
  instructions:
    "Magnemite manages a fleet of rooted Android boxes and Redroid Linux hosts. " +
    "Use read tools (fleet_summary, list_devices, get_device, list_hosts, list_rollouts, list_monitor_rules) " +
    "to inspect state before taking control actions. Control tools require an Operator token and obey the guardrails in Settings -> MCP.",
  tools: MCP_TOOLS,
  resources: MCP_RESOURCES,
  onToolCall: async ({ tool, access, args, ctx, ok, error }) => {
    if (!requiresAudit(access)) return;
    try {
      await prisma.auditLog.create({
        data: {
          userId: null,
          userEmail: `mcp:${ctx.tokenLabel}`,
          action: `mcp.${tool.name}`,
          targetType: "McpToken",
          targetId: ctx.tokenId,
          meta: serialize({
            tokenPrefix: ctx.tokenPrefix,
            scope: ctx.scope,
            access,
            ok,
            ...(error ? { error } : {}),
            args: sanitizeAuditArgs(tool.name, args),
          }) as Prisma.InputJsonValue,
        },
      });
    } catch (err) {
      log.warn({ err, tool: tool.name }, "failed to record MCP audit log");
    }
  },
};

export type McpAuthOutcome =
  { ok: true; ctx: McpAuthContext } | { ok: false; status: 401 | 403; error: string };

/**
 * Authenticates an MCP request from its `Authorization: Bearer <token>` header.
 *
 * Checks the master switch first so disabling MCP in Settings immediately cuts
 * off every token — even before a database lookup for the token row.
 */
export async function authenticateMcpRequest(
  authorizationHeader: string | undefined,
): Promise<McpAuthOutcome> {
  const settings = await getMcpSettings();
  if (!settings.enabled) {
    return {
      ok: false,
      status: 403,
      error: "MCP server is disabled in Settings -> MCP.",
    };
  }

  const header = authorizationHeader?.trim() ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const rawToken = match?.[1]?.trim();
  if (!rawToken) {
    return {
      ok: false,
      status: 401,
      error: "Missing Authorization: Bearer <token> header.",
    };
  }

  const tokenHash = hashToken(rawToken);
  const row = await prisma.mcpToken.findUnique({
    where: { tokenHash },
    select: { id: true, label: true, prefix: true, scope: true, revoked: true },
  });

  if (!row || row.revoked) {
    return {
      ok: false,
      status: 401,
      error: "Invalid or revoked MCP token.",
    };
  }

  // Record usage asynchronously so a burst of MCP calls does not add latency.
  void prisma.mcpToken
    .update({
      where: { id: row.id },
      data: { lastUsedAt: new Date(), useCount: { increment: 1 } },
    })
    .catch((err) => log.debug({ err, tokenId: row.id }, "failed to update MCP token usage"));

  return {
    ok: true,
    ctx: {
      tokenId: row.id,
      tokenLabel: row.label,
      tokenPrefix: row.prefix,
      scope: row.scope,
      settings,
    },
  };
}

export async function processMcpRequest(payload: unknown, ctx: McpAuthContext) {
  return handleMcpPayload(payload, mcpServer, ctx);
}
