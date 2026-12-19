// Host-side IPC client & detached lifecycle supervisor for the Phase 2 Agent Process Relay daemon.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  AGENT_HOLDER_MAX_FRAME_BYTES,
  AGENT_HOLDER_PROTOCOL_VERSION,
  type AgentHolderAckParams,
  type AgentHolderClientMessage,
  type AgentHolderPingResult,
  type AgentHolderReplayResult,
  type AgentHolderServerMessage,
  type AgentHolderSpawnParams,
  computeAgentHolderClientProof,
  computeAgentHolderServerProof,
  DEFAULT_AGENT_HOLDER_IDLE_EXIT_MS,
  ensureAgentHolderKey,
  type HeldAgentProcessSnapshot,
  resolveAgentHolderPaths,
  verifyAgentHolderProof,
} from "@ramulus/host-service/agent-relay";
import { stripHostInternalChildEnv } from "../util/child-env.ts";

const CONNECT_TIMEOUT_MS = 2_500;
const SPAWN_READY_TIMEOUT_MS = 6_000;
const REQUEST_TIMEOUT_MS = 10_000;

export type AgentHolderEvent = Extract<AgentHolderServerMessage, { type: "event" }>;

export interface AgentHolderClientOptions {
  serviceDir: string;
  hostId: string;
  dataEpoch: string;
  instanceId: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  entryPath?: string;
  tmpRoot?: string;
  idleExitMs?: number;
  onEvent?: (event: AgentHolderEvent) => void;
  onDisconnect?: (reason: string) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export function resolveAgentHolderEntry(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.RAMULUS_AGENT_HOLDER_ENTRY?.trim();
  if (explicit) return explicit;
  const selfDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(selfDir, "agent-holder.mjs"),
    join(selfDir, "..", "agent-holder.mjs"),
    join(selfDir, "agent-holder-daemon.ts"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return join(selfDir, "agent-holder-daemon.ts");
}

function buildSpawnRuntimeArgs(
  entryPath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { execPath: string; args: string[]; env: NodeJS.ProcessEnv } {
  const env = stripHostInternalChildEnv(baseEnv, [
    "VITEST",
    "VITEST_WORKER_ID",
    "VITEST_POOL_ID",
    "RAMULUS_AGENT_TOKEN",
    "RAMULUS_HOST_SOCKET",
  ]);
  if (process.versions.electron || baseEnv.ELECTRON_RUN_AS_NODE === "1") {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  return { execPath: process.execPath, args: [entryPath], env };
}

export class AgentHolderClient {
  private readonly options: AgentHolderClientOptions;
  private readonly paths: ReturnType<typeof resolveAgentHolderPaths>;
  private readonly idleExitMs: number;
  private socket: Socket | null = null;
  private connecting: Promise<void> | null = null;
  private pending = new Map<string, PendingRequest>();
  private reqSeq = 0;
  private closed = false;

  holderPid: number | null = null;
  protocolVersion: number | null = null;
  timelineReset = false;

  constructor(options: AgentHolderClientOptions) {
    this.options = options;
    this.idleExitMs = options.idleExitMs ?? DEFAULT_AGENT_HOLDER_IDLE_EXIT_MS;
    this.paths = resolveAgentHolderPaths(options.serviceDir, {
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.tmpRoot ? { tmpRoot: options.tmpRoot } : {}),
    });
  }

  get endpointPath(): string {
    return this.paths.endpoint.path;
  }

  isConnected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && this.socket.writable);
  }

  async connectIfRunning(): Promise<boolean> {
    if (this.closed) return false;
    if (this.isConnected()) return true;
    if (this.connecting) {
      try {
        await this.connecting;
        return this.isConnected();
      } catch {
        return false;
      }
    }
    const keyHex = ensureAgentHolderKey(this.paths.keyPath);
    let ok = false;
    this.connecting = (async () => {
      try {
        await this.connectOnce(keyHex);
        ok = this.isConnected();
      } catch {
        ok = false;
      }
    })().finally(() => {
      this.connecting = null;
    });
    await this.connecting;
    return ok;
  }

  async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error("Agent holder client is closed");
    if (this.isConnected()) return;
    if (this.connecting) {
      await this.connecting;
      if (!this.isConnected()) return this.ensureConnected();
      return;
    }

    this.connecting = (async () => {
      const keyHex = ensureAgentHolderKey(this.paths.keyPath);
      try {
        await this.connectOnce(keyHex);
        return;
      } catch {
        // Spawn detached daemon and retry until ready.
      }
      if (this.closed) throw new Error("Agent holder client is closed");
      const spawned = this.spawnDetachedDaemon();
      const deadline = Date.now() + SPAWN_READY_TIMEOUT_MS;
      let lastError: unknown = new Error("Agent holder did not become ready in time");
      let backoffMs = 40;
      try {
        while (Date.now() < deadline && !this.closed) {
          if (spawned.getExited() && spawned.getStderr()) {
            throw new Error(`Agent holder exited early: ${spawned.getStderr().trim()}`);
          }
          await new Promise((r) => setTimeout(r, backoffMs));
          backoffMs = Math.min(200, Math.round(backoffMs * 1.5));
          try {
            await this.connectOnce(keyHex);
            return;
          } catch (err) {
            lastError = err;
          }
        }
        const detail = spawned.getStderr().trim();
        const baseMsg = lastError instanceof Error ? lastError.message : String(lastError);
        throw new Error(detail ? `${baseMsg} (${detail})` : baseMsg);
      } finally {
        spawned.detachStderr();
      }
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private spawnDetachedDaemon(): {
    getStderr: () => string;
    getExited: () => boolean;
    detachStderr: () => void;
  } {
    const entry = this.options.entryPath ?? resolveAgentHolderEntry(this.options.env ?? process.env);
    if (!existsSync(entry)) {
      throw new Error(`Agent holder entry not found: ${entry}`);
    }
    const { execPath, args, env } = buildSpawnRuntimeArgs(entry, this.options.env ?? process.env);
    const child = spawn(
      execPath,
      [
        ...args,
        "--endpoint",
        this.paths.endpoint.path,
        "--key-file",
        this.paths.keyPath,
        "--idle-exit-ms",
        String(this.idleExitMs),
      ],
      {
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        env,
        windowsHide: true,
      },
    );
    let stderrTail = "";
    let exited = false;
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrTail.length < 4096) stderrTail += chunk.toString("utf8").slice(0, 4096 - stderrTail.length);
    });
    child.once("exit", () => {
      exited = true;
    });
    child.unref();
    return {
      getStderr: () => stderrTail,
      getExited: () => exited,
      detachStderr: () => {
        try {
          child.stderr?.removeAllListeners("data");
          child.stderr?.destroy();
        } catch {
          // Ignore stderr teardown error.
        }
      },
    };
  }

  private connectOnce(keyHex: string): Promise<void> {
    return new Promise<void>((resolveConnect, rejectConnect) => {
      const sock = createConnection(this.paths.endpoint.path);
      const decoder = new StringDecoder("utf8");
      let buffer = "";
      let settled = false;
      let authenticated = false;
      let clientNonce = "";
      let serverNonce = "";

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.destroy();
          rejectConnect(new Error("Agent holder connect timeout"));
        }
      }, CONNECT_TIMEOUT_MS);
      timer.unref?.();

      const failConnect = (err: Error) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          sock.destroy();
          rejectConnect(err);
        }
      };

      const handleLine = (line: string) => {
        if (!line.trim()) return;
        let msg: AgentHolderServerMessage;
        try {
          msg = JSON.parse(line) as AgentHolderServerMessage;
        } catch {
          return;
        }
        if (!authenticated) {
          if (msg.type === "challenge") {
            if (msg.protocolVersion !== AGENT_HOLDER_PROTOCOL_VERSION) {
              failConnect(new Error(`Agent holder protocol mismatch: ${msg.protocolVersion}`));
              return;
            }
            serverNonce = msg.nonce;
            clientNonce = randomBytes(32).toString("hex");
            const clientProof = computeAgentHolderClientProof(keyHex, {
              protocolVersion: AGENT_HOLDER_PROTOCOL_VERSION,
              serverNonce,
              clientNonce,
              hostId: this.options.hostId,
              dataEpoch: this.options.dataEpoch,
              instanceId: this.options.instanceId,
            });
            const authMsg: AgentHolderClientMessage = {
              type: "auth",
              protocolVersion: AGENT_HOLDER_PROTOCOL_VERSION,
              clientNonce,
              hostId: this.options.hostId,
              dataEpoch: this.options.dataEpoch,
              instanceId: this.options.instanceId,
              clientProof,
            };
            sock.write(`${JSON.stringify(authMsg)}\n`);
            return;
          }
          if (msg.type === "auth_error") {
            failConnect(new Error(`Agent holder auth failed (${msg.code}): ${msg.message}`));
            return;
          }
          if (msg.type === "auth_ok") {
            const expectedServerProof = computeAgentHolderServerProof(keyHex, {
              protocolVersion: msg.protocolVersion,
              clientNonce,
              serverNonce,
            });
            if (!verifyAgentHolderProof(msg.serverProof, expectedServerProof)) {
              failConnect(new Error("Agent holder failed mutual authentication"));
              return;
            }
            authenticated = true;
            clearTimeout(timer);
            if (this.closed) {
              failConnect(new Error("Agent holder client closed during handshake"));
              return;
            }
            this.socket = sock;
            this.holderPid = msg.holderPid;
            this.protocolVersion = msg.protocolVersion;
            this.timelineReset = msg.timelineReset;
            if (!settled) {
              settled = true;
              resolveConnect();
            }
            return;
          }
          return;
        }

        if (msg.type === "idle") {
          if (this.socket === sock && this.pending.size === 0) {
            this.socket = null;
            this.holderPid = null;
            sock.end();
          }
          return;
        }
        if (msg.type === "res") {
          const req = this.pending.get(msg.id);
          if (!req) return;
          this.pending.delete(msg.id);
          clearTimeout(req.timer);
          if (msg.ok) req.resolve(msg.result);
          else req.reject(new Error(msg.error));
          return;
        }
        if (msg.type === "event") {
          queueMicrotask(() => {
            if (!this.closed) this.options.onEvent?.(msg);
          });
        }
      };

      sock.on("data", (chunk: Buffer) => {
        buffer += decoder.write(chunk);
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (Buffer.byteLength(line, "utf8") > AGENT_HOLDER_MAX_FRAME_BYTES) {
            sock.destroy();
            return;
          }
          handleLine(line);
          nl = buffer.indexOf("\n");
        }
        if (Buffer.byteLength(buffer, "utf8") > AGENT_HOLDER_MAX_FRAME_BYTES) {
          sock.destroy();
          return;
        }
      });

      sock.on("error", (err) => {
        if (!authenticated) {
          failConnect(err);
          return;
        }
        this.handleSocketClosed(sock, err.message);
      });

      sock.on("close", () => {
        if (!authenticated) {
          failConnect(new Error("Agent holder closed connection before authentication"));
          return;
        }
        this.handleSocketClosed(sock, "disconnected");
      });
    });
  }

  private handleSocketClosed(sock: Socket, reason: string): void {
    if (this.socket !== sock) return;
    this.socket = null;
    this.holderPid = null;
    for (const [id, req] of [...this.pending.entries()]) {
      this.pending.delete(id);
      clearTimeout(req.timer);
      req.reject(new Error(`Agent holder connection closed (${reason})`));
    }
    if (!this.closed) {
      this.options.onDisconnect?.(reason);
    }
  }

  private request<T>(method: string, params?: unknown): Promise<T> {
    const sock = this.socket;
    if (!sock || sock.destroyed || !sock.writable) {
      return Promise.reject(new Error("Agent holder is not connected"));
    }
    const id = `ar-${++this.reqSeq}`;
    return new Promise<T>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`Agent holder RPC timed out: ${method}`));
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => resolveReq(v as T),
        reject: rejectReq,
        timer,
      });
      const frame: AgentHolderClientMessage = { type: "req", id, method, params };
      try {
        sock.write(`${JSON.stringify(frame)}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  ping(): Promise<AgentHolderPingResult> {
    return this.request<AgentHolderPingResult>("ping");
  }

  list(): Promise<HeldAgentProcessSnapshot[]> {
    return this.request<HeldAgentProcessSnapshot[]>("list");
  }

  async spawn(params: AgentHolderSpawnParams): Promise<HeldAgentProcessSnapshot> {
    if (!this.isConnected()) await this.ensureConnected();
    return this.request<HeldAgentProcessSnapshot>("spawn", params);
  }

  writeStdin(id: string, data: string): Promise<boolean> {
    return this.request<boolean>("writeStdin", { id, data });
  }

  closeStdin(id: string): Promise<boolean> {
    return this.request<boolean>("closeStdin", { id });
  }

  ack(params: AgentHolderAckParams): Promise<HeldAgentProcessSnapshot | null> {
    return this.request<HeldAgentProcessSnapshot | null>("ack", params);
  }

  replay(id: string, afterSeq?: number): Promise<AgentHolderReplayResult | null> {
    return this.request<AgentHolderReplayResult | null>("replay", {
      id,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
    });
  }

  signal(id: string, signal: NodeJS.Signals): Promise<boolean> {
    return this.request<boolean>("signal", { id, signal });
  }

  kill(id: string, remove = true): Promise<boolean> {
    return this.request<boolean>("kill", { id, remove });
  }

  async shutdownDaemon(killAll = true): Promise<void> {
    if (!this.isConnected()) return;
    try {
      await this.request("shutdown", { killAll });
    } catch {
      // Ignore disconnect races during daemon shutdown.
    }
    this.detach();
  }

  /** Disconnects from the daemon WITHOUT killing held agent child processes. */
  detach(): void {
    this.closed = true;
    const sock = this.socket;
    this.socket = null;
    this.holderPid = null;
    for (const [id, req] of [...this.pending.entries()]) {
      this.pending.delete(id);
      clearTimeout(req.timer);
      req.reject(new Error("Agent holder client detached"));
    }
    if (sock) {
      try {
        sock.destroy();
      } catch {
        // Ignore destroy error.
      }
    }
  }
}
