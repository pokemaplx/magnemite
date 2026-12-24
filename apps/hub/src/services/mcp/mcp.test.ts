import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALL_MCP_PERMISSIONS,
  DEFAULT_GLOBAL_MCP_PERMISSIONS,
  READ_ONLY_MCP_PERMISSIONS,
  type McpPermissionId,
  type McpSettingsValues,
  deriveLegacyGuardrails,
  resolveTokenPermissions,
} from "@magnemite/db";
import { checkPermissions, permissionForScheduleAction, requiresAudit } from "./policy.js";
import {
  DEFAULT_PROTOCOL_VERSION,
  JSON_RPC_ERRORS,
  type McpAuthContext,
  type McpServerConfig,
  handleMcpPayload,
  textResult,
} from "./protocol.js";

function makeSettings(permissions: readonly McpPermissionId[], enabled = true): McpSettingsValues {
  return {
    enabled,
    permissions: [...permissions],
    ...deriveLegacyGuardrails(permissions),
  };
}

const ALL_ON = makeSettings(ALL_MCP_PERMISSIONS, true);
const DEFAULT_ENABLED = makeSettings(DEFAULT_GLOBAL_MCP_PERMISSIONS, true);

function makeCtx(
  tokenPermissions: readonly McpPermissionId[],
  settings: McpSettingsValues = DEFAULT_ENABLED,
  scope: "READ_ONLY" | "OPERATOR" = "OPERATOR",
): McpAuthContext {
  return {
    tokenId: "tok_1",
    tokenLabel: "test-client",
    tokenPrefix: "mgm_12345678",
    scope,
    tokenPermissions: [...tokenPermissions],
    settings,
  };
}

function makeServer(
  auditLog: { tool: string; permissions: readonly McpPermissionId[]; ok: boolean }[],
): McpServerConfig {
  return {
    name: "magnemite",
    version: "test",
    instructions: "test server",
    tools: [
      {
        name: "fleet_summary",
        description: "read summary",
        permission: "devices.read",
        inputSchema: { type: "object", properties: {} },
        handler: async () => textResult({ online: 5 }),
      },
      {
        name: "rotom_device_action",
        description: "rotom action",
        permission: "monitoring.rotom",
        resolvePermissions: (args) =>
          args.action === "reboot" ? ["devices.reboot"] : ["monitoring.rotom"],
        inputSchema: { type: "object", properties: { action: { type: "string" } } },
        handler: async (args) => textResult({ ran: args.action }),
      },
      {
        name: "create_schedule",
        description: "create schedule",
        permission: "schedules.manage",
        resolvePermissions: (args) => {
          const perms: McpPermissionId[] = ["schedules.manage"];
          const actionPerm =
            typeof args.action === "string" ? permissionForScheduleAction(args.action) : null;
          if (actionPerm) perms.push(actionPerm);
          return perms;
        },
        inputSchema: { type: "object", properties: { action: { type: "string" } } },
        handler: async (args) => textResult({ scheduled: args.action }),
      },
      {
        name: "exec_device",
        description: "run shell",
        permission: "devices.exec",
        inputSchema: { type: "object", properties: { command: { type: "string" } } },
        handler: async (args) => textResult({ output: `ran:${String(args.command)}` }),
      },
      {
        name: "failing_tool",
        description: "throws",
        permission: "devices.manage",
        inputSchema: { type: "object", properties: {} },
        handler: async () => {
          throw new Error("box is offline");
        },
      },
    ],
    resources: [
      {
        uri: "magnemite://fleet/summary",
        permission: "devices.read",
        name: "Fleet summary",
        description: "summary",
        mimeType: "application/json",
        read: async () => JSON.stringify({ online: 5 }),
      },
    ],
    onToolCall: ({ tool, permissions, ok }) => {
      auditLog.push({ tool: tool.name, permissions, ok });
    },
  };
}

// ---------------------------------------------------------------------------
// Policy & granular permissions
// ---------------------------------------------------------------------------

test("master switch off refuses every permission", () => {
  const off = makeSettings(ALL_MCP_PERMISSIONS, false);
  for (const perm of ALL_MCP_PERMISSIONS) {
    assert.equal(checkPermissions(perm, ALL_MCP_PERMISSIONS, off).allowed, false);
  }
});

test("effective permissions are the intersection of global ceiling and token checkboxes", () => {
  // Globally enabled, token only has devices.read + schedules.read.
  const customToken: McpPermissionId[] = ["devices.read", "schedules.read"];
  assert.equal(checkPermissions("devices.read", customToken, ALL_ON).allowed, true);
  assert.equal(checkPermissions("schedules.read", customToken, ALL_ON).allowed, true);
  assert.equal(checkPermissions("devices.reboot", customToken, ALL_ON).allowed, false);

  // Token has devices.exec, but global ceiling does not (default).
  assert.equal(
    checkPermissions("devices.exec", ALL_MCP_PERMISSIONS, DEFAULT_ENABLED).allowed,
    false,
  );
  assert.equal(checkPermissions("devices.exec", ALL_MCP_PERMISSIONS, ALL_ON).allowed, true);
});

test("legacy tokens without explicit permissions fall back to scope", () => {
  assert.deepEqual(resolveTokenPermissions("READ_ONLY", null), [...READ_ONLY_MCP_PERMISSIONS]);
  assert.deepEqual(resolveTokenPermissions("OPERATOR", null), [...ALL_MCP_PERMISSIONS]);
  assert.deepEqual(resolveTokenPermissions("OPERATOR", ["devices.read", "schedules.read"]), [
    "devices.read",
    "schedules.read",
  ]);
});

test("read-only permissions skip audit while write/sensitive permissions require audit", () => {
  for (const perm of READ_ONLY_MCP_PERMISSIONS) {
    assert.equal(requiresAudit(perm), false);
  }
  assert.equal(requiresAudit("devices.exec"), true);
  assert.equal(requiresAudit("rollouts.config_read"), true);
  assert.equal(requiresAudit(["schedules.read", "schedules.manage"]), true);
});

// ---------------------------------------------------------------------------
// Protocol dispatcher
// ---------------------------------------------------------------------------

test("initialize negotiates supported versions and falls back on unknown ones", async () => {
  const server = makeServer([]);
  const ctx = makeCtx(READ_ONLY_MCP_PERMISSIONS);

  const supported = await handleMcpPayload(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    server,
    ctx,
  );
  assert.equal(supported.status, 200);
  assert.equal(
    (supported.body as { result: { protocolVersion: string } }).result.protocolVersion,
    "2025-06-18",
  );

  const fallback = await handleMcpPayload(
    { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } },
    server,
    ctx,
  );
  assert.equal(fallback.status, 200);
  assert.equal(
    (fallback.body as { result: { protocolVersion: string } }).result.protocolVersion,
    DEFAULT_PROTOCOL_VERSION,
  );
});

test("notifications return 202 with no response body", async () => {
  const server = makeServer([]);
  const res = await handleMcpPayload(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    server,
    makeCtx(READ_ONLY_MCP_PERMISSIONS),
  );
  assert.equal(res.status, 202);
});

test("tools/list filters tools by granular global and per-token permissions", async () => {
  const server = makeServer([]);

  const readOnly = await handleMcpPayload(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    server,
    makeCtx(READ_ONLY_MCP_PERMISSIONS, ALL_ON, "READ_ONLY"),
  );
  assert.equal(readOnly.status, 200);
  const roNames = (readOnly.body as { result: { tools: { name: string }[] } }).result.tools.map(
    (t) => t.name,
  );
  assert.deepEqual(roNames, ["fleet_summary"]);

  // Default global settings exclude devices.exec, so exec_device is hidden.
  const opNoShell = await handleMcpPayload(
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    server,
    makeCtx(ALL_MCP_PERMISSIONS, DEFAULT_ENABLED),
  );
  assert.equal(opNoShell.status, 200);
  const opNoShellNames = (
    opNoShell.body as { result: { tools: { name: string }[] } }
  ).result.tools.map((t) => t.name);
  assert.deepEqual(opNoShellNames, [
    "fleet_summary",
    "rotom_device_action",
    "create_schedule",
    "failing_tool",
  ]);
});

test("creating a SHELL schedule cannot bypass disabled devices.exec", async () => {
  const audit: { tool: string; permissions: readonly McpPermissionId[]; ok: boolean }[] = [];
  const server = makeServer(audit);

  // Token has schedules.manage, but global ceiling omits devices.exec.
  const denied = await handleMcpPayload(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_schedule", arguments: { action: "SHELL" } },
    },
    server,
    makeCtx(ALL_MCP_PERMISSIONS, DEFAULT_ENABLED),
  );
  assert.equal(denied.status, 200);
  assert.equal((denied.body as { result: { isError?: boolean } }).result.isError, true);

  // Reboot schedule is allowed because both schedules.manage and devices.reboot are ticked.
  const allowed = await handleMcpPayload(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "create_schedule", arguments: { action: "REBOOT" } },
    },
    server,
    makeCtx(ALL_MCP_PERMISSIONS, DEFAULT_ENABLED),
  );
  assert.equal(allowed.status, 200);
  assert.equal((allowed.body as { result: { isError?: boolean } }).result.isError, undefined);

  assert.deepEqual(audit, [
    { tool: "create_schedule", permissions: ["schedules.manage", "devices.exec"], ok: false },
    { tool: "create_schedule", permissions: ["schedules.manage", "devices.reboot"], ok: true },
  ]);
});

test("handler exceptions surface as MCP tool errors without crashing the request", async () => {
  const audit: { tool: string; permissions: readonly McpPermissionId[]; ok: boolean }[] = [];
  const server = makeServer(audit);

  const res = await handleMcpPayload(
    {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "failing_tool", arguments: {} },
    },
    server,
    makeCtx(ALL_MCP_PERMISSIONS, ALL_ON),
  );
  assert.equal(res.status, 200);
  const body = res.body as { result: { isError?: boolean; content: { text: string }[] } };
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0]!.text, /box is offline/);
  assert.equal(audit[0]?.ok, false);
});

test("resources/read respects permissions and batches follow JSON-RPC 2.0", async () => {
  const server = makeServer([]);
  const ctx = makeCtx(READ_ONLY_MCP_PERMISSIONS);

  const batch = await handleMcpPayload(
    [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: "r1",
        method: "resources/read",
        params: { uri: "magnemite://fleet/summary" },
      },
      { jsonrpc: "2.0", id: "r2", method: "unknown/method" },
    ],
    server,
    ctx,
  );
  assert.equal(batch.status, 200);
  const items = batch.body as { id: string; result?: unknown; error?: { code: number } }[];
  assert.equal(items.length, 2);
  assert.equal(items[0]!.id, "r1");
  assert.ok(items[0]!.result);
  assert.equal(items[1]!.id, "r2");
  assert.equal(items[1]!.error?.code, JSON_RPC_ERRORS.METHOD_NOT_FOUND);
});
