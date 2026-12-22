// Shared types for @ramulus/mcp-client.
export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description?: string | undefined;
  mimeType?: string | undefined;
}

export interface McpContentBlock {
  type: string;
  text?: string | undefined;
  data?: string | undefined;
  mimeType?: string | undefined;
}

export interface McpToolCallResult {
  content: McpContentBlock[];
  isError: boolean;
  text: string;
  structuredContent?: unknown;
}

export interface McpServerInfo {
  name?: string | undefined;
  title?: string | undefined;
  version?: string | undefined;
  description?: string | undefined;
  instructions?: string | undefined;
}

export type McpServerConfig =
  | {
      transport: "stdio";
      command: string;
      args: readonly string[];
      env?: Record<string, string> | undefined;
      cwd?: string | undefined;
    }
  | {
      transport: "http";
      url: string;
      headers?: Record<string, string> | undefined;
    }
  | {
      transport: "sse";
      url: string;
      headers?: Record<string, string> | undefined;
    };

export interface McpConnectionOptions {
  /** Streamable HTTP transport for requests and session cleanup. */
  httpFetch?: typeof fetch | undefined;
  clientName?: string | undefined;
  clientVersion?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  baseEnv?: NodeJS.ProcessEnv | undefined;
  /** Optional tool names excluded when registering into McpClientPool. */
  disabledTools?: ReadonlySet<string> | undefined;
}

export interface McpServerConnection {
  readonly serverName: string;
  readonly protocolVersion: string;
  readonly serverInfo?: McpServerInfo | undefined;
  listTools(signal?: AbortSignal): Promise<McpToolDefinition[]>;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolCallResult>;
  listResources(signal?: AbortSignal): Promise<McpResourceDefinition[]>;
  readResource(uri: string, signal?: AbortSignal): Promise<string>;
  close(): Promise<void>;
}

export interface McpProbeResult {
  status: "ok" | "needs_auth" | "timeout" | "error";
  step: "connect" | "initialize" | "tools/list" | "done";
  latencyMs: number;
  serverInfo?: McpServerInfo | undefined;
  tools: McpToolDefinition[];
  error: string | null;
  httpStatus?: number | undefined;
}

export class McpHttpError extends Error {
  readonly status: number;
  readonly wwwAuthenticate: string | null;
  constructor(status: number, message: string, wwwAuthenticate: string | null = null) {
    super(message);
    this.name = "McpHttpError";
    this.status = status;
    this.wwwAuthenticate = wwwAuthenticate;
  }
}

export function extractContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const b = block as Record<string, unknown>;
      if (typeof b.text === "string") return b.text;
      if (typeof b.data === "string" && typeof b.mimeType === "string")
        return `[${b.mimeType}: ${b.data.length} bytes]`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}
