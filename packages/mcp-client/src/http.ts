// Streamable HTTP JSON-RPC 2.0 MCP client (2025-03-26 spec) with Mcp-Session-Id support.
import {
  extractContentText,
  type McpConnectionOptions,
  type McpContentBlock,
  McpHttpError,
  type McpResourceDefinition,
  type McpServerConfig,
  type McpServerConnection,
  type McpServerInfo,
  type McpToolCallResult,
  type McpToolDefinition,
} from "./types.ts";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_TOOL_PAGES = 20;

function parseSseJsonResponse(body: string, expectedId: number): Record<string, unknown> {
  let lastData: Record<string, unknown> | null = null;
  for (const rawBlock of body.split(/\r?\n\r?\n/)) {
    const dataLines = rawBlock
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) continue;
    try {
      const parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
      if (parsed.id === expectedId) return parsed;
      lastData = parsed;
    } catch {
      // ignore non-json SSE comments/keepalives
    }
  }
  if (lastData) return lastData;
  throw new Error("MCP Streamable HTTP SSE response contained no JSON-RPC payload");
}

class HttpMcpConnection implements McpServerConnection {
  readonly serverName: string;
  protocolVersion = MCP_PROTOCOL_VERSION;
  serverInfo: McpServerInfo | undefined;
  readonly #url: string;
  readonly #fetch: typeof fetch;
  readonly #headers: Record<string, string>;
  readonly #timeoutMs: number;
  #sessionId: string | null = null;
  #nextId = 1;

  constructor(
    serverName: string,
    config: Extract<McpServerConfig, { transport: "http" }>,
    options: McpConnectionOptions,
  ) {
    this.serverName = serverName;
    this.#url = config.url;
    this.#fetch = options.httpFetch ?? fetch;
    this.#headers = { ...(config.headers ?? {}) };
    this.#timeoutMs = options.timeoutMs ?? 20_000;
  }

  #buildHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.#headers,
      ...(this.#sessionId ? { "Mcp-Session-Id": this.#sessionId } : {}),
    };
  }

  async #post(
    payload: Record<string, unknown>,
    expectedId?: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.#fetch(this.#url, {
      method: "POST",
      headers: this.#buildHeaders(),
      body: JSON.stringify(payload),
      signal: combined,
    });
    const sessionHeader = response.headers.get("mcp-session-id");
    if (sessionHeader) this.#sessionId = sessionHeader;

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new McpHttpError(
        response.status,
        `MCP HTTP ${response.status}: ${errText.slice(0, 240) || response.statusText}`,
        response.headers.get("www-authenticate"),
      );
    }
    if (response.status === 202 || expectedId === undefined) {
      await response.body?.cancel().catch(() => undefined);
      return {};
    }

    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    const frame = contentType.includes("text/event-stream")
      ? parseSseJsonResponse(text, expectedId)
      : (JSON.parse(text) as Record<string, unknown>);

    if (frame.error && typeof frame.error === "object") {
      const err = frame.error as Record<string, unknown>;
      throw new Error(typeof err.message === "string" ? err.message : "MCP JSON-RPC error");
    }
    return (frame.result && typeof frame.result === "object" ? frame.result : {}) as Record<string, unknown>;
  }

  async initialize(options: McpConnectionOptions): Promise<void> {
    const id = this.#nextId++;
    const res = await this.#post(
      {
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: options.clientName ?? "ramulus", version: options.clientVersion ?? "0.0.0" },
        },
      },
      id,
      options.signal,
    );
    if (typeof res.protocolVersion === "string" && res.protocolVersion) {
      this.protocolVersion = res.protocolVersion;
    }
    const info =
      res.serverInfo && typeof res.serverInfo === "object" ? (res.serverInfo as Record<string, unknown>) : null;
    this.serverInfo = {
      ...(typeof info?.name === "string" ? { name: info.name } : {}),
      ...(typeof info?.title === "string" ? { title: info.title } : {}),
      ...(typeof info?.version === "string" ? { version: info.version } : {}),
      ...(typeof info?.description === "string" ? { description: info.description } : {}),
      ...(typeof res.instructions === "string" ? { instructions: res.instructions } : {}),
    };
    await this.#post(
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      undefined,
      options.signal,
    ).catch(() => undefined);
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDefinition[]> {
    const out: McpToolDefinition[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const id = this.#nextId++;
      const res = await this.#post(
        { jsonrpc: "2.0", id, method: "tools/list", params: cursor ? { cursor } : {} },
        id,
        signal,
      );
      const list = Array.isArray(res.tools) ? res.tools : [];
      for (const t of list) {
        if (!t || typeof t !== "object") continue;
        const rec = t as Record<string, unknown>;
        const name = String(rec.name ?? "");
        if (!name) continue;
        out.push({
          name,
          description: typeof rec.description === "string" ? rec.description : "",
          inputSchema:
            rec.inputSchema && typeof rec.inputSchema === "object"
              ? (rec.inputSchema as Record<string, unknown>)
              : { type: "object", properties: {} },
        });
      }
      if (typeof res.nextCursor === "string" && res.nextCursor) cursor = res.nextCursor;
      else break;
    }
    return out;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolCallResult> {
    const id = this.#nextId++;
    const res = await this.#post(
      { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
      id,
      signal,
    );
    const content = Array.isArray(res.content) ? (res.content as McpContentBlock[]) : [];
    return {
      content,
      isError: res.isError === true,
      text: extractContentText(content),
      ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
    };
  }

  async listResources(signal?: AbortSignal): Promise<McpResourceDefinition[]> {
    const id = this.#nextId++;
    const res = await this.#post({ jsonrpc: "2.0", id, method: "resources/list", params: {} }, id, signal);
    const list = Array.isArray(res.resources) ? res.resources : [];
    return list
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
      .map((r) => ({
        uri: String(r.uri ?? ""),
        name: String(r.name ?? r.uri ?? ""),
        description: typeof r.description === "string" ? r.description : undefined,
        mimeType: typeof r.mimeType === "string" ? r.mimeType : undefined,
      }))
      .filter((r) => Boolean(r.uri));
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<string> {
    const id = this.#nextId++;
    const res = await this.#post({ jsonrpc: "2.0", id, method: "resources/read", params: { uri } }, id, signal);
    return extractContentText(res.contents);
  }

  async close(): Promise<void> {
    if (!this.#sessionId) return;
    const session = this.#sessionId;
    this.#sessionId = null;
    await this.#fetch(this.#url, {
      method: "DELETE",
      headers: { ...this.#headers, "Mcp-Session-Id": session },
      signal: AbortSignal.timeout(3_000),
    }).catch(() => undefined);
  }
}

export async function connectHttpMcp(
  serverName: string,
  config: Extract<McpServerConfig, { transport: "http" }>,
  options: McpConnectionOptions = {},
): Promise<McpServerConnection> {
  const conn = new HttpMcpConnection(serverName, config, options);
  await conn.initialize(options);
  return conn;
}
