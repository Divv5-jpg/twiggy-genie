/** Minimal MCP Streamable-HTTP client used by the eval harness (JSON-RPC over POST /mcp). */

export type ToolCallResult = {
  isError: boolean;
  data: unknown;
  rawText: string;
};

export class McpHttpClient {
  private nextId = 1;
  toolCalls = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private async post(body: unknown): Promise<Response> {
    return fetch(`${this.baseUrl.replace(/\/$/, "")}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify(body),
    });
  }

  async rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    if (!res.ok) {
      throw new Error(`MCP ${method} failed: HTTP ${res.status} ${await res.text()}`);
    }
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("text/event-stream")) {
      const text = await res.text();
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        try {
          const msg = JSON.parse(line.slice(5).trim());
          if (msg.id === id) {
            if (msg.error) throw new Error(`MCP error ${msg.error.code}: ${msg.error.message}`);
            return msg.result as T;
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("MCP error")) throw err;
        }
      }
      throw new Error(`MCP ${method}: no JSON-RPC response in SSE stream`);
    }
    const msg = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (msg.error) throw new Error(`MCP error ${msg.error.code}: ${msg.error.message}`);
    return msg.result as T;
  }

  async initialize(): Promise<void> {
    await this.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "twiggy-eval", version: "1.0.0" },
    });
    // Notification (no id) — server replies 202.
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => {});
  }

  async listTools(): Promise<{ name: string; description?: string; inputSchema?: unknown; outputSchema?: unknown }[]> {
    const r = await this.rpc<{ tools: { name: string; description?: string; inputSchema?: unknown; outputSchema?: unknown }[] }>(
      "tools/list",
      {},
    );
    return r.tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
    this.toolCalls++;
    const r = await this.rpc<{
      isError?: boolean;
      content?: { type: string; text?: string }[];
      structuredContent?: unknown;
    }>("tools/call", { name, arguments: args });
    const rawText = (r.content ?? []).map((c) => c.text ?? "").join("\n");
    let data: unknown = r.structuredContent;
    if (data === undefined && rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = rawText;
      }
    }
    return { isError: r.isError === true, data, rawText };
  }
}
