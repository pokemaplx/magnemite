import type { FastifyInstance } from "fastify";
import { env } from "../env.js";
import { log } from "../log.js";
import { authenticateMcpRequest, processMcpRequest } from "../services/mcp/index.js";
import { DEFAULT_PROTOCOL_VERSION, JSON_RPC_ERRORS } from "../services/mcp/protocol.js";

/**
 * Streamable HTTP MCP endpoint on the hub, reached through the dashboard's
 * `/api/mcp` route (just like `/api/events` proxies `/internal/events`).
 *
 * Two layers of authentication:
 *  - `x-magnemite-secret` proves the request came through the dashboard's proxy
 *  - `Authorization: Bearer mgm_...` authenticates the external MCP client
 *    against `McpToken` and enforces `Settings -> MCP`.
 */
export async function mcpRoutes(app: FastifyInstance) {
  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/internal/mcp")) return;
    const secret = request.headers["x-magnemite-secret"];
    if (secret !== env.HUB_INTERNAL_SECRET) {
      log.warn({ url: request.url, ip: request.ip }, "internal MCP call rejected");
      return reply.status(401).send({ error: "unauthorized" });
    }
  });

  app.post("/internal/mcp", async (request, reply) => {
    const auth = await authenticateMcpRequest(request.headers.authorization);
    if (!auth.ok) {
      if (auth.status === 401) {
        reply.header("WWW-Authenticate", 'Bearer realm="magnemite-mcp"');
      }
      return reply.status(auth.status).send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: auth.error },
      });
    }

    let body: unknown = request.body;
    if (Buffer.isBuffer(body)) {
      try {
        body = JSON.parse(body.toString("utf8"));
      } catch {
        return reply.status(400).send({
          jsonrpc: "2.0",
          id: null,
          error: { code: JSON_RPC_ERRORS.PARSE_ERROR, message: "Invalid JSON body" },
        });
      }
    }

    const result = await processMcpRequest(body, auth.ctx);
    reply.header("MCP-Protocol-Version", DEFAULT_PROTOCOL_VERSION);

    if (result.status === 202) {
      return reply.status(202).send();
    }

    return reply.status(200).header("Content-Type", "application/json").send(result.body);
  });

  // Stateless Streamable HTTP server: no standalone server-initiated SSE stream
  // on GET. Per the MCP specification, returning 405 Method Not Allowed tells
  // clients to stay on POST request/response mode.
  app.get("/internal/mcp", async (_request, reply) => {
    return reply
      .status(405)
      .header("Allow", "POST, DELETE")
      .send({ error: "This MCP server uses stateless Streamable HTTP; send JSON-RPC via POST." });
  });

  // Stateless server has no sessions to tear down; acknowledge DELETE cleanly.
  app.delete("/internal/mcp", async (request, reply) => {
    const auth = await authenticateMcpRequest(request.headers.authorization);
    if (!auth.ok) {
      if (auth.status === 401) {
        reply.header("WWW-Authenticate", 'Bearer realm="magnemite-mcp"');
      }
      return reply.status(auth.status).send({ error: auth.error });
    }
    return reply.status(200).send({ ok: true });
  });
}
