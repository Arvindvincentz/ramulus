// Stdio NDJSON JSON-RPC 2.0 MCP client with process-group isolation.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { normalizeWindowsEnv, type PreparedSpawn, preparePathSpawn } from "@ramulus/agents/launch";
import { inferManagedRuntimeForCommand } from "@ramulus/core";
import {
  extractContentText,
  type McpConnectionOptions,
  type McpContentBlock,
  type McpResourceDefinition,
  type McpServerConfig,
  type McpServerConnection,
  type McpServerInfo,
  type McpToolCallResult,
  type McpToolDefinition,
} from "./types.ts";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_TOOL_PAGES = 20;

function mergeProcessEnv(baseEnv: NodeJS.ProcessEnv, overrides?: Record<string, string>): NodeJS.ProcessEnv {
  if (process.platform === "win32") {
    return { ...normalizeWindowsEnv(baseEnv), ...normalizeWindowsEnv(overrides ?? {}) };
  }
  return { ...baseEnv, ...overrides };
}

function missingCommand(serverName: string, command: string): string {
  const runtimeId = inferManagedRuntimeForCommand(command);
  const hint = runtimeId ? ` (managed runtime "${runtimeId}" is missing from PATH)` : "";
  return `MCP server ${serverName} command not found (ENOENT): "${command}"${hint}`;
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class StdioMcpConnection implements McpServerConnection {
  readonly serverName: string;
  protocolVersion = MCP_PROTOCOL_VERSION;
  serverInfo: McpServerInfo | undefined;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, PendingRequest>();
  #nextId = 1;
  #closed = false;
  #closeReason: string | null = null;
  #stderr = "";
  readonly #defaultTimeoutMs: number;

  constructor(
    serverName: string,
    config: Extract<McpServerConfig, { transport: "stdio" }>,
    options: McpConnectionOptions,
    launch: PreparedSpawn,
  ) {
    this.serverName = serverName;
    this.#defaultTimeoutMs = options.timeoutMs ?? 20_000;
    this.#child = spawn(launch.binary, [...launch.args], {
      cwd: config.cwd,
      env: launch.env,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    this.#child.stderr.setEncoding("utf8");
    this.#child.stderr.on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-8192);
    });
    this.#child.stdin.on("error", () => {});

    const rl = createInterface({ input: this.#child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof frame.id === "number" && !("method" in frame)) {
        const waiter = this.#pending.get(frame.id);
        if (!waiter) return;
        this.#pending.delete(frame.id);
        clearTimeout(waiter.timer);
        if (frame.error && typeof frame.error === "object") {
          const err = frame.error as Record<string, unknown>;
          waiter.reject(new Error(typeof err.message === "string" ? err.message : "MCP JSON-RPC error"));
        } else {
          waiter.resolve(
            (frame.result && typeof frame.result === "object" ? frame.result : {}) as Record<string, unknown>,
          );
        }
      }
    });

    const failAll = (reason: string) => {
      this.#closed = true;
      this.#closeReason ??= reason;
      for (const waiter of this.#pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
      }
      this.#pending.clear();
    };
    this.#child.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        failAll(missingCommand(serverName, config.command));
        return;
      }
      failAll(`MCP server ${serverName} spawn error (${config.command}): ${err.message}`);
    });
    this.#child.once("close", (code, sig) =>
      failAll(
        `MCP server ${serverName} closed (${code ?? sig ?? "eof"})${this.#stderr ? `: ${this.#stderr.slice(-240)}` : ""}`,
      ),
    );
  }

  #sendRaw(payload: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#closed || !this.#child.stdin.writable) {
        reject(new Error(this.#closeReason ?? `MCP server ${this.serverName} stdin is closed`));
        return;
      }
      this.#child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (!err) {
          resolve();
          return;
        }
        // If the child failed to spawn (e.g. ENOENT), give the child's "error" event a tick so
        // callers receive the actionable missing-command message rather than a secondary EPIPE.
        setImmediate(() => {
          reject(this.#closeReason ? new Error(this.#closeReason) : err);
        });
      });
    });
  }

  request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) return Promise.reject(new Error("MCP request aborted"));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error(`MCP request ${method} aborted`));
      };
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`MCP request ${this.serverName}.${method} timed out`));
      }, this.#defaultTimeoutMs);
      timer.unref();
      this.#pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      void this.#sendRaw({ jsonrpc: "2.0", id, method, params }).catch((err: unknown) => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        clearTimeout(entry.timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  async initialize(options: McpConnectionOptions): Promise<void> {
    const res = await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: options.clientName ?? "ramulus", version: options.clientVersion ?? "0.0.0" },
      },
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
    await this.#sendRaw({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDefinition[]> {
    const out: McpToolDefinition[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const res = await this.request("tools/list", cursor ? { cursor } : {}, signal);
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
    const res = await this.request("tools/call", { name, arguments: args }, signal);
    const content = Array.isArray(res.content) ? (res.content as McpContentBlock[]) : [];
    return {
      content,
      isError: res.isError === true,
      text: extractContentText(content),
      ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
    };
  }

  async listResources(signal?: AbortSignal): Promise<McpResourceDefinition[]> {
    const res = await this.request("resources/list", {}, signal);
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
    const res = await this.request("resources/read", { uri }, signal);
    return extractContentText(res.contents);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#child.stdin.end();
    const killGroup = (sig: NodeJS.Signals) => {
      if (this.#child.pid === undefined) return;
      try {
        if (process.platform === "win32") this.#child.kill(sig);
        else process.kill(-this.#child.pid, sig);
      } catch {
        try {
          this.#child.kill(sig);
        } catch {
          // gone
        }
      }
    };
    killGroup("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        killGroup("SIGKILL");
        resolve();
      }, 1_500);
      timer.unref();
      this.#child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export async function connectStdioMcp(
  serverName: string,
  config: Extract<McpServerConfig, { transport: "stdio" }>,
  options: McpConnectionOptions = {},
): Promise<McpServerConnection> {
  const env = mergeProcessEnv(options.baseEnv ?? process.env, config.env);
  const launch = await preparePathSpawn(config.command, config.args, env, config.cwd);
  if (!launch) throw new Error(missingCommand(serverName, config.command));
  options.signal?.throwIfAborted();
  const conn = new StdioMcpConnection(serverName, config, options, launch);
  try {
    await conn.initialize(options);
    return conn;
  } catch (error) {
    await conn.close().catch(() => undefined);
    throw error;
  }
}
