import { HUB_BASE_URL, HUB_SECRET } from "@/lib/hub";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Streamable HTTP MCP proxy.
 *
 * External MCP clients connect here (on the dashboard's own origin, so it works
 * identically in local dev, docker-compose, and Coolify without a separate
 * domain or port) with an `Authorization: Bearer mgm_...` token minted in
 * Settings -> MCP. No dashboard session cookie is required; the hub validates
 * the bearer token and enforces `mcp.enabled` and every guardrail.
 */
async function proxyToHub(request: Request): Promise<Response> {
  const headers = new Headers({
    "x-magnemite-secret": HUB_SECRET,
  });

  for (const name of [
    "authorization",
    "content-type",
    "accept",
    "mcp-protocol-version",
    "mcp-session-id",
    "x-forwarded-for",
  ]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body = hasBody ? await request.arrayBuffer() : undefined;

  const upstream = await fetch(`${HUB_BASE_URL}/internal/mcp`, {
    method: request.method,
    headers,
    body: body && body.byteLength > 0 ? body : undefined,
    signal: request.signal,
    cache: "no-store",
  }).catch(() => null);

  if (!upstream) {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: "Magnemite hub is unreachable." },
      }),
      { status: 502, headers: { "Content-Type": "application/json" } },
    );
  }

  const responseHeaders = new Headers();
  for (const name of [
    "content-type",
    "www-authenticate",
    "mcp-protocol-version",
    "mcp-session-id",
    "allow",
  ]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  responseHeaders.set("Cache-Control", "no-store");

  if (upstream.status === 202 || upstream.status === 204) {
    return new Response(null, { status: upstream.status, headers: responseHeaders });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export async function POST(request: Request) {
  return proxyToHub(request);
}

export async function GET(request: Request) {
  return proxyToHub(request);
}

export async function DELETE(request: Request) {
  return proxyToHub(request);
}
