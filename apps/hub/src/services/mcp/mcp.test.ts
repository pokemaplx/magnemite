import assert from "node:assert/strict";
import { test } from "node:test";
import type { McpSettingsValues } from "@magnemite/db";
import { checkToolAccess, requiresAudit, type ToolAccess } from "./policy.js";
import {
  DEFAULT_PROTOCOL_VERSION,
  JSON_RPC_ERRORS,
  type McpAuthContext,
  type McpServerConfig,
  handleMcpPayload,
  textResult,
} from "./protocol.js";

const ALL_ON: McpSettingsValues = {
  enabled: true,
  allowShellExec: true,
  allowReboot: true,
  allowRollouts: true,
  allowHostScaling: true,
};

const DEFAULT_ENABLED: McpSettingsValues = {
  enabled: true,
  allowShellExec: false,
  allowReboot: true,
  allowRollouts: true,
  allowHostScaling: true,
};

function makeCtx(
  scope: "READ_ONLY" | "OPERATOR",
  settings: McpSettingsValues = DEFAULT_ENABLED,
): McpAuthContext {
  return {
    tokenId: "tok_1",
    tokenLabel: "test-client",
    tokenPrefix: "mgm_12345678",
    scope,
    settings,
  };
}

function makeServer(
  auditLog: { tool: string; access: ToolAccess; ok: boolean }[],
): McpServerConfig {
  return {
    name: "magnemite",
    version: "test",
    instructions: "test server",
    tools: [
      {
        name: "fleet_summary",
        description: "read summary",
        access: "read",
        inputSchema: { type: "object", properties: {} },
        handler: async () => textResult({ online: 5 }),
      },
      {
        name: "rotom_device_action",
        description: "rotom action",
        access: "operator",
        resolveAccess: (args) => (args.action === "reboot" ? "operator:reboot" : "operator"),
        inputSchema: { type: "object", properties: { action: { type: "string" } } },
        handler: async (args) => textResult({ ran: args.action }),
      },
      {
        name: "exec_device",
        description: "run shell",
        access: "operator:exec",
        inputSchema: { type: "object", properties: { command: { type: "string" } } },
        handler: async (args) => textResult({ output: `ran:${String(args.command)}` }),
      },
      {
        name: "failing_tool",
        description: "throws",
        access: "operator",
        inputSchema: { type: "object", properties: {} },
        handler: async () => {
          throw new Error("box is offline");
        },
      },
    ],
    resources: [
      {
        uri: "magnemite://fleet/summary",
        name: "Fleet summary",
        description: "summary",
        mimeType: "application/json",
        read: async () => JSON.stringify({ online: 5 }),
      },
    ],
    onToolCall: ({ tool, access, ok }) => {
      auditLog.push({ tool: tool.name, access, ok });
    },
  };
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

test("master switch off refuses every access tier", () => {
  const off: McpSettingsValues = { ...ALL_ON, enabled: false };
  for (const access of [
    "read",
    "operator",
    "operator:reboot",
    "operator:rollout",
    "operator:host_scale",
    "operator:exec",
  ] as const) {
    assert.equal(checkToolAccess(access, "READ_ONLY", off).allowed, false);
    assert.equal(checkToolAccess(access, "OPERATOR", off).allowed, false);
  }
});

test("read-only tokens only pass read access even when all guardrails are on", () => {
  assert.equal(checkToolAccess("read", "READ_ONLY", ALL_ON).allowed, true);
  for (const access of [
    "operator",
    "operator:reboot",
    "operator:rollout",
    "operator:host_scale",
    "operator:exec",
  ] as const) {
    assert.equal(checkToolAccess(access, "READ_ONLY", ALL_ON).allowed, false);
  }
});

test("operator tokens obey each individual guardrail toggle", () => {
  assert.equal(checkToolAccess("operator", "OPERATOR", DEFAULT_ENABLED).allowed, true);
  assert.equal(checkToolAccess("operator:exec", "OPERATOR", DEFAULT_ENABLED).allowed, false);
  assert.equal(checkToolAccess("operator:exec", "OPERATOR", ALL_ON).allowed, true);

  assert.equal(
    checkToolAccess("operator:reboot", "OPERATOR", { ...ALL_ON, allowReboot: false }).allowed,
    false,
  );
  assert.equal(
    checkToolAccess("operator:rollout", "OPERATOR", { ...ALL_ON, allowRollouts: false }).allowed,
    false,
  );
  assert.equal(
    checkToolAccess("operator:host_scale", "OPERATOR", { ...ALL_ON, allowHostScaling: false })
      .allowed,
    false,
  );
});

test("every non-read access tier requires auditing", () => {
  assert.equal(requiresAudit("read"), false);
  assert.equal(requiresAudit("operator"), true);
  assert.equal(requiresAudit("operator:reboot"), true);
  assert.equal(requiresAudit("operator:rollout"), true);
  assert.equal(requiresAudit("operator:host_scale"), true);
  assert.equal(requiresAudit("operator:exec"), true);
});

// ---------------------------------------------------------------------------
// Protocol dispatcher
// ---------------------------------------------------------------------------

test("initialize negotiates supported versions and falls back on unknown ones", async () => {
  const server = makeServer([]);
  const ctx = makeCtx("READ_ONLY");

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
    makeCtx("READ_ONLY"),
  );
  assert.equal(res.status, 202);
});

test("tools/list filters tools by token scope and active guardrails", async () => {
  const server = makeServer([]);

  const readOnly = await handleMcpPayload(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    server,
    makeCtx("READ_ONLY", ALL_ON),
  );
  assert.equal(readOnly.status, 200);
  const roNames = (readOnly.body as { result: { tools: { name: string }[] } }).result.tools.map(
    (t) => t.name,
  );
  assert.deepEqual(roNames, ["fleet_summary"]);

  const opNoShell = await handleMcpPayload(
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    server,
    makeCtx("OPERATOR", DEFAULT_ENABLED),
  );
  assert.equal(opNoShell.status, 200);
  const opNoShellNames = (
    opNoShell.body as { result: { tools: { name: string }[] } }
  ).result.tools.map((t) => t.name);
  assert.deepEqual(opNoShellNames, ["fleet_summary", "rotom_device_action", "failing_tool"]);

  const opAll = await handleMcpPayload(
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    server,
    makeCtx("OPERATOR", ALL_ON),
  );
  assert.equal(opAll.status, 200);
  const opAllNames = (opAll.body as { result: { tools: { name: string }[] } }).result.tools.map(
    (t) => t.name,
  );
  assert.deepEqual(opAllNames, [
    "fleet_summary",
    "rotom_device_action",
    "exec_device",
    "failing_tool",
  ]);
});

test("tools/call enforces policy, resolveAccess, and audits both allowed and denied calls", async () => {
  const audit: { tool: string; access: ToolAccess; ok: boolean }[] = [];
  const server = makeServer(audit);

  // Calling exec_device when allowShellExec is false is refused even by an Operator token.
  const deniedShell = await handleMcpPayload(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "exec_device", arguments: { command: "id" } },
    },
    server,
    makeCtx("OPERATOR", DEFAULT_ENABLED),
  );
  assert.equal(deniedShell.status, 200);
  assert.equal((deniedShell.body as { result: { isError?: boolean } }).result.isError, true);

  // rotom_device_action with action: "reboot" checks allowReboot, while "restart" does not.
  const noReboot = { ...ALL_ON, allowReboot: false };
  const deniedReboot = await handleMcpPayload(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "rotom_device_action", arguments: { action: "reboot" } },
    },
    server,
    makeCtx("OPERATOR", noReboot),
  );
  assert.equal(deniedReboot.status, 200);
  assert.equal((deniedReboot.body as { result: { isError?: boolean } }).result.isError, true);

  const allowedRestart = await handleMcpPayload(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "rotom_device_action", arguments: { action: "restart" } },
    },
    server,
    makeCtx("OPERATOR", noReboot),
  );
  assert.equal(allowedRestart.status, 200);
  assert.equal(
    (allowedRestart.body as { result: { isError?: boolean } }).result.isError,
    undefined,
  );

  assert.deepEqual(audit, [
    { tool: "exec_device", access: "operator:exec", ok: false },
    { tool: "rotom_device_action", access: "operator:reboot", ok: false },
    { tool: "rotom_device_action", access: "operator", ok: true },
  ]);
});

test("handler exceptions surface as MCP tool errors without crashing the request", async () => {
  const audit: { tool: string; access: ToolAccess; ok: boolean }[] = [];
  const server = makeServer(audit);

  const res = await handleMcpPayload(
    {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "failing_tool", arguments: {} },
    },
    server,
    makeCtx("OPERATOR", ALL_ON),
  );
  assert.equal(res.status, 200);
  const body = res.body as { result: { isError?: boolean; content: { text: string }[] } };
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0]!.text, /box is offline/);
  assert.equal(audit[0]?.ok, false);
});

test("resources/list, resources/read, batches, and unknown methods follow JSON-RPC 2.0", async () => {
  const server = makeServer([]);
  const ctx = makeCtx("READ_ONLY");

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
