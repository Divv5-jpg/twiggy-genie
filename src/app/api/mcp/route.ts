import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { findUserByToken } from "@/lib/auth";
import { createTwiggyMcpServer } from "@/lib/mcp-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function rpcError(status: number, code: number, message: string, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function unauthorized(message = "Missing or invalid bearer token. Get one from POST /api/eval/token or your profile page.") {
  return rpcError(401, -32001, message, { "www-authenticate": 'Bearer realm="twiggy-mcp"' });
}

function bearer(req: Request): string | null {
  const h = (req.headers.get("authorization") || "").trim();
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}

/**
 * Twiggy MCP server — Streamable HTTP, stateless, one server instance per request,
 * authenticated per user via `Authorization: Bearer <mcp token>`.
 * Public endpoint: /mcp (rewritten here from next.config.ts).
 */
export async function POST(req: Request) {
  const token = bearer(req);
  if (!token) return unauthorized();
  const user = await findUserByToken(token);
  if (!user) return unauthorized("Invalid bearer token.");

  const server = createTwiggyMcpServer(user);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(req);
  } catch (err) {
    console.error("[mcp] request failed", err);
    return rpcError(500, -32603, "Internal server error");
  } finally {
    // Transport is stateless (fresh per request); let it clean up after itself.
    void server.close().catch(() => {});
  }
}

export async function GET() {
  return rpcError(405, -32000, "Method not allowed. Use POST /mcp with Streamable HTTP.", { allow: "POST" });
}

export async function DELETE() {
  return rpcError(405, -32000, "Method not allowed. This MCP server is stateless.", { allow: "POST" });
}
