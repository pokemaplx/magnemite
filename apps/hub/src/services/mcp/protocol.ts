import type { McpPermissionId, McpSettingsValues, McpTokenScope } from "@magnemite/db";
import { checkPermissions } from "./policy.js";

/**
 * Stateless Streamable HTTP JSON-RPC 2.0 dispatcher for Model Context Protocol.
 *
 * Implements the MCP Streamable HTTP wire format (2025-03-26 / 2025-06-18 /
 * 2025-11-25, plus 2024-11-05 fallback) without pulling an external transport
 * server into the Fastify hub. Everything here is pure data in / data out,
 * which makes both unit testing and granular permission enforcement straightforward.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export type JsonRpcId = string | number | null;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
};

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type McpContentBlock =
  { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export type McpToolResult = {
  content: McpContentBlock[];
  isError?: boolean;
};

export type McpAuthContext = {
  tokenId: string;
  tokenLabel: string;
  tokenPrefix: string;
  scope: McpTokenScope;
  tokenPermissions: McpPermissionId[];
  settings: McpSettingsValues;
};

export type McpToolDefinition = {
  name: string;
  description: string;
  /** Base permission required to see and invoke this tool. */
  permission: McpPermissionId;
  /** JSON Schema for the tool's input object. */
  inputSchema: Record<string, unknown>;
  /**
   * Optional dynamic permission resolver for tools whose required permissions
   * depend on arguments or database state (e.g. `rotom_device_action` reboot,
   * or creating/running a SHELL schedule requiring `devices.exec`).
   */
  resolvePermissions?: (
    args: Record<string, unknown>,
    ctx: McpAuthContext,
  ) => readonly McpPermissionId[] | Promise<readonly McpPermissionId[]>;
  /** Hints for MCP clients (readOnlyHint, destructiveHint, idempotentHint). */
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  handler: (args: Record<string, unknown>, ctx: McpAuthContext) => Promise<McpToolResult>;
};

export type McpResourceDefinition = {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  permission: McpPermissionId;
  read: (ctx: McpAuthContext) => Promise<string>;
};

export type McpServerConfig = {
  name: string;
  version: string;
  instructions: string;
  tools: McpToolDefinition[];
  resources: McpResourceDefinition[];
  onToolCall?: (event: {
    tool: McpToolDefinition;
    permissions: readonly McpPermissionId[];
    args: Record<string, unknown>;
    ctx: McpAuthContext;
    ok: boolean;
    error?: string;
  }) => Promise<void> | void;
};

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export function textResult(payload: unknown, isError = false): McpToolResult {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function negotiateVersion(requested: unknown): string {
  if (
    typeof requested === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function errorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

/**
 * Handles a single JSON-RPC 2.0 message. Returns `null` for notifications (no
 * `id` field), which the HTTP layer answers with `202 Accepted`.
 */
export async function dispatchMessage(
  raw: unknown,
  server: McpServerConfig,
  ctx: McpAuthContext,
): Promise<JsonRpcResponse | null> {
  if (!isObject(raw) || raw.jsonrpc !== "2.0" || typeof raw.method !== "string") {
    return errorResponse(null, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid JSON-RPC 2.0 request");
  }

  const hasId = "id" in raw && raw.id !== undefined;
  const id: JsonRpcId = hasId ? (raw.id as JsonRpcId) : null;
  const params = isObject(raw.params) ? raw.params : {};

  if (!hasId || raw.method.startsWith("notifications/")) {
    return null;
  }

  switch (raw.method) {
    case "initialize": {
      const protocolVersion = negotiateVersion(params.protocolVersion);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: server.name,
            version: server.version,
          },
          instructions: server.instructions,
        },
      };
    }

    case "ping": {
      return { jsonrpc: "2.0", id, result: {} };
    }

    case "tools/list": {
      // Only advertise tools allowed by both the global Settings ceiling and
      // this token's own checked permissions.
      const visible = server.tools
        .filter(
          (tool) => checkPermissions(tool.permission, ctx.tokenPermissions, ctx.settings).allowed,
        )
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        }));
      return { jsonrpc: "2.0", id, result: { tools: visible } };
    }

    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      if (!name) {
        return errorResponse(id, JSON_RPC_ERRORS.INVALID_PARAMS, "Missing tool name");
      }

      const tool = server.tools.find((entry) => entry.name === name);
      if (!tool) {
        return errorResponse(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool: ${name}`);
      }

      const args = isObject(params.arguments) ? params.arguments : {};
      let requiredPermissions: readonly McpPermissionId[] = [tool.permission];
      try {
        if (tool.resolvePermissions) {
          requiredPermissions = await tool.resolvePermissions(args, ctx);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: textResult({ error: message }, true),
        };
      }

      const decision = checkPermissions(requiredPermissions, ctx.tokenPermissions, ctx.settings);

      if (!decision.allowed) {
        await server.onToolCall?.({
          tool,
          permissions: requiredPermissions,
          args,
          ctx,
          ok: false,
          error: decision.reason,
        });
        return {
          jsonrpc: "2.0",
          id,
          result: textResult({ error: decision.reason }, true),
        };
      }

      try {
        const result = await tool.handler(args, ctx);
        await server.onToolCall?.({
          tool,
          permissions: requiredPermissions,
          args,
          ctx,
          ok: !result.isError,
          error: result.isError ? "tool returned error" : undefined,
        });
        return { jsonrpc: "2.0", id, result };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await server.onToolCall?.({
          tool,
          permissions: requiredPermissions,
          args,
          ctx,
          ok: false,
          error: message,
        });
        return {
          jsonrpc: "2.0",
          id,
          result: textResult({ error: message }, true),
        };
      }
    }

    case "resources/list": {
      const visible = server.resources
        .filter((r) => checkPermissions(r.permission, ctx.tokenPermissions, ctx.settings).allowed)
        .map((resource) => ({
          uri: resource.uri,
          name: resource.name,
          description: resource.description,
          mimeType: resource.mimeType,
        }));
      return { jsonrpc: "2.0", id, result: { resources: visible } };
    }

    case "resources/templates/list": {
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    }

    case "resources/read": {
      const uri = typeof params.uri === "string" ? params.uri : "";
      const resource = server.resources.find((entry) => entry.uri === uri);
      if (!resource) {
        return errorResponse(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown resource: ${uri}`);
      }
      const decision = checkPermissions(resource.permission, ctx.tokenPermissions, ctx.settings);
      if (!decision.allowed) {
        return errorResponse(id, JSON_RPC_ERRORS.INVALID_PARAMS, decision.reason);
      }
      try {
        const text = await resource.read(ctx);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [{ uri: resource.uri, mimeType: resource.mimeType, text }],
          },
        };
      } catch (err) {
        return errorResponse(
          id,
          JSON_RPC_ERRORS.INTERNAL_ERROR,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    case "prompts/list": {
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    }

    default: {
      return errorResponse(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${raw.method}`);
    }
  }
}

export async function handleMcpPayload(
  payload: unknown,
  server: McpServerConfig,
  ctx: McpAuthContext,
): Promise<{ status: 200; body: JsonRpcResponse | JsonRpcResponse[] } | { status: 202 }> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return {
        status: 200,
        body: errorResponse(null, JSON_RPC_ERRORS.INVALID_REQUEST, "Empty JSON-RPC batch"),
      };
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      const reply = await dispatchMessage(item, server, ctx);
      if (reply !== null) responses.push(reply);
    }
    if (responses.length === 0) return { status: 202 };
    return { status: 200, body: responses };
  }

  const reply = await dispatchMessage(payload, server, ctx);
  if (reply === null) return { status: 202 };
  return { status: 200, body: reply };
}
