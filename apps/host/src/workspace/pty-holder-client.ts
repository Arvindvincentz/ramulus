// Host-side client and detached spawner for the independent PTY Execution Holder daemon.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { probeUnixSocketLiveness } from "@ramulus/host-service/ipc-endpoint";
import {
  computePtyHolderClientProof,
  computePtyHolderServerProof,
  DEFAULT_PTY_HOLDER_IDLE_EXIT_MS,
  ensurePtyHolderKey,
  type HolderAdoptedTerminal,
  type HolderPingResult,
  type HolderRestartParams,
  type HolderSpawnParams,
  type HolderTerminalSnapshot,
  PTY_HOLDER_MAX_FRAME_BYTES,
  PTY_HOLDER_PROTOCOL_VERSION,
  type PtyHolderClientMessage,
  type PtyHolderServerMessage,
  resolvePtyHolderPaths,
  verifyHexProof,
} from "@ramulus/host-service/pty-holder";
import { stripHostInternalChildEnv } from "../util/child-env.ts";

const CONNECT_TIMEOUT_MS = 3_000;
const SPAWN_READY_TIMEOUT_MS = 6_000;
const RPC_TIMEOUT_MS = 15_000;

export type PtyHolderEvent = Extract<PtyHolderServerMessage, { type: "event" }>;

export interface PtyHolderClientOptions {
  serviceDir: string;
  hostId: string;
  dataEpoch: string;
  instanceId: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Override daemon entry script path (defaults to sibling `pty-holder.mjs` or `pty-holder-daemon.ts`). */
  entryPath?: string;
  /** Override `/tmp` root for isolated tests. */
  tmpRoot?: string;
  idleExitMs?: number;
  onEvent?: (event: PtyHolderEvent) => void;
  onDisconnect?: (reason: string) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export function resolvePtyHolderEntryPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RAMULUS_PTY_HOLDER_ENTRY?.trim();
  if (override) return override;
  const sibling = import.meta.url.endsWith(".mjs") ? "./pty-holder.mjs" : "./pty-holder-daemon.ts";
  return fileURLToPath(new URL(sibling, import.meta.url));
}

function buildSpawnEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Strip per-Host transient IPC/auth/maintenance env vars so the Holder never inherits a departing Host's state.
  const clean = stripHostInternalChildEnv(baseEnv, ["RAMULUS_AGENT_TOKEN", "RAMULUS_HOST_SOCKET"]);
  // When running under packaged Electron (`ELECTRON_RUN_AS_NODE=1`), the detached Holder needs the same flag.
  if (process.versions.electron || baseEnv.ELECTRON_RUN_AS_NODE === "1") {
    clean.ELECTRON_RUN_AS_NODE = "1";
  }
  return clean;
}

export class PtyHolderClient {
  readonly endpointPath: string;
  readonly keyPath: string;
  private readonly isPipe: boolean;
  private readonly options: PtyHolderClientOptions;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly idleExitMs: number;

  private socket: Socket | null = null;
  private pending = new Map<string, PendingRpc>();
  private connectPromise: Promise<void> | null = null;
  private detaching = false;

  holderPid: number | null = null;
  protocolVersion: number | null = null;
  timelineReset = false;

  constructor(options: PtyHolderClientOptions) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    const rawIdle = options.idleExitMs ?? Number(this.env.RAMULUS_PTY_HOLDER_IDLE_EXIT_MS);
    this.idleExitMs = Number.isFinite(rawIdle) && rawIdle >= 0 ? Math.floor(rawIdle) : DEFAULT_PTY_HOLDER_IDLE_EXIT_MS;
    const paths = resolvePtyHolderPaths(options.serviceDir, {
      platform: this.platform,
      ...(options.tmpRoot ? { tmpRoot: options.tmpRoot } : {}),
    });
    this.endpointPath = paths.endpoint.path;
    this.isPipe = paths.endpoint.isPipe;
    this.keyPath = paths.keyPath;
  }

  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed && this.socket.writable;
  }

  /**
   * Probes whether an existing Holder is already running for this product home and connects to it
   * without spawning a new daemon if absent. Returns `true` when connected to a live Holder.
   */
  async connectIfRunning(): Promise<boolean> {
    if (this.isConnected()) return true;
    if (!this.isPipe) {
      if (!existsSync(this.endpointPath)) return false;
      const verdict = await probeUnixSocketLiveness(this.endpointPath, { timeoutMs: 300 });
      if (verdict !== "live") return false;
    }
    if (!existsSync(this.keyPath)) return false;
    try {
      await this.connectOnly();
      return true;
    } catch {
      return false;
    }
  }

  /** Ensures a Holder daemon is running and authenticated, spawning lazily if needed. */
  async ensureConnected(): Promise<void> {
    if (this.isConnected()) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.ensureConnectedInternal().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async ensureConnectedInternal(): Promise<void> {
    const keyHex = ensurePtyHolderKey(this.keyPath);
    // 1. Try connecting to an already-running Holder first.
    try {
      await this.openAuthenticatedSocket(keyHex);
      return;
    } catch {
      // Not running yet or stale socket; spawn a fresh detached daemon.
    }

    const entryPath = this.options.entryPath ?? resolvePtyHolderEntryPath(this.env);
    if (!existsSync(entryPath)) {
      throw new Error(`PTY holder entry not found: ${entryPath}`);
    }

    const child = spawn(
      process.execPath,
      [
        entryPath,
        "--endpoint",
        this.endpointPath,
        "--key-file",
        this.keyPath,
        "--idle-exit-ms",
        String(this.idleExitMs),
      ],
      {
        env: buildSpawnEnv(this.env),
        detached: true,
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      },
    );

    let stderrTail = "";
    const exitState: { exited: { code: number | null; signal: NodeJS.Signals | null } | null } = { exited: null };
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrTail.length < 4096) {
        stderrTail += chunk.toString("utf8").slice(0, 4096 - stderrTail.length);
      }
    });
    child.once("exit", (code, signal) => {
      exitState.exited = { code, signal };
    });

    const deadline = Date.now() + SPAWN_READY_TIMEOUT_MS;
    let lastError: unknown = null;
    while (Date.now() < deadline) {
      if (exitState.exited && exitState.exited.code !== 0) {
        child.stderr?.destroy();
        throw new Error(
          `PTY holder exited during startup (code=${exitState.exited.code}, signal=${exitState.exited.signal ?? "none"}): ${stderrTail.trim() || "no stderr"}`,
        );
      }
      try {
        await this.openAuthenticatedSocket(keyHex);
        // Detach cleanly so the Host process can exit without waiting for the Holder daemon.
        child.stderr?.destroy();
        child.unref();
        return;
      } catch (err) {
        lastError = err;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 40);
          timer.unref?.();
        });
      }
    }

    child.stderr?.destroy();
    child.unref();
    throw new Error(
      `Timed out waiting for PTY holder readiness: ${lastError instanceof Error ? lastError.message : String(lastError)}${stderrTail.trim() ? ` (${stderrTail.trim()})` : ""}`,
    );
  }

  private async connectOnly(): Promise<void> {
    const keyHex = ensurePtyHolderKey(this.keyPath);
    await this.openAuthenticatedSocket(keyHex);
  }

  private openAuthenticatedSocket(keyHex: string): Promise<void> {
    return new Promise<void>((resolveConnect, rejectConnect) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (err) {
          socket.destroy();
          rejectConnect(err);
        } else {
          resolveConnect();
        }
      };

      const socket = createConnection(this.endpointPath);
      const decoder = new StringDecoder("utf8");
      let buffer = "";
      let clientNonce: string | null = null;
      let serverNonce: string | null = null;

      const connectTimer = setTimeout(() => {
        finish(new Error("PTY holder handshake timed out"));
      }, CONNECT_TIMEOUT_MS);
      connectTimer.unref?.();

      const handleMessage = (msg: PtyHolderServerMessage) => {
        if (!settled) {
          if (msg.type === "challenge") {
            if (msg.protocolVersion !== PTY_HOLDER_PROTOCOL_VERSION) {
              finish(new Error(`Incompatible PTY holder protocol version: ${msg.protocolVersion}`));
              return;
            }
            serverNonce = msg.nonce;
            clientNonce = randomBytes(32).toString("hex");
            const proof = computePtyHolderClientProof(keyHex, {
              protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
              serverNonce,
              clientNonce,
              hostId: this.options.hostId,
              dataEpoch: this.options.dataEpoch,
              instanceId: this.options.instanceId,
            });
            const reply: PtyHolderClientMessage = {
              type: "auth",
              protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
              clientNonce,
              hostId: this.options.hostId,
              dataEpoch: this.options.dataEpoch,
              instanceId: this.options.instanceId,
              proof,
            };
            socket.write(`${JSON.stringify(reply)}\n`);
            return;
          }
          if (msg.type === "auth_error") {
            finish(new Error(`PTY holder auth error (${msg.code}): ${msg.message}`));
            return;
          }
          if (msg.type === "auth_ok") {
            if (!clientNonce || !serverNonce) {
              finish(new Error("PTY holder sent auth_ok before challenge"));
              return;
            }
            const expectedServer = computePtyHolderServerProof(keyHex, {
              protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
              clientNonce,
              serverNonce,
            });
            if (!verifyHexProof(msg.serverProof, expectedServer)) {
              finish(new Error("PTY holder server authentication proof mismatch"));
              return;
            }
            this.socket = socket;
            this.holderPid = msg.holderPid;
            this.protocolVersion = msg.protocolVersion;
            this.timelineReset = msg.timelineReset;
            this.detaching = false;
            finish();
            return;
          }
          return;
        }

        if (msg.type === "idle") {
          if (this.socket === socket && this.pending.size === 0) void this.detach();
          return;
        }
        if (msg.type === "res") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.error));
          return;
        }

        if (msg.type === "event") {
          // Defer events onto the microtask queue so any RPC `res` (adoptAll/spawn/restart) resolved
          // earlier in the same TCP read chunk populates `this.terms` before events for it run.
          queueMicrotask(() => {
            try {
              this.options.onEvent?.(msg);
            } catch {
              // Never let event observer errors tear down the holder socket.
            }
          });
        }
      };

      socket.on("data", (chunk: Buffer) => {
        buffer += decoder.write(chunk);
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) {
            if (Buffer.byteLength(line, "utf8") > PTY_HOLDER_MAX_FRAME_BYTES) {
              socket.destroy();
              return;
            }
            try {
              handleMessage(JSON.parse(line) as PtyHolderServerMessage);
            } catch {
              socket.destroy();
              return;
            }
          }
          idx = buffer.indexOf("\n");
        }
        if (Buffer.byteLength(buffer, "utf8") > PTY_HOLDER_MAX_FRAME_BYTES) {
          socket.destroy();
          return;
        }
      });

      socket.once("error", (err) => {
        if (!settled) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });

      socket.once("close", () => {
        if (!settled) {
          finish(new Error("PTY holder socket closed during handshake"));
          return;
        }
        if (this.socket === socket) {
          this.socket = null;
          const wasDetaching = this.detaching;
          this.rejectAllPending(new Error(wasDetaching ? "PTY holder detached" : "PTY holder disconnected"));
          if (!wasDetaching) {
            this.options.onDisconnect?.("socket_closed");
          }
        }
      });
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  private request<T>(method: Extract<PtyHolderClientMessage, { type: "req" }>["method"], params?: unknown): Promise<T> {
    const socket = this.socket;
    if (!socket || socket.destroyed || !socket.writable) {
      return Promise.reject(new Error("PTY holder is not connected"));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`PTY holder RPC timed out: ${method}`));
      }, RPC_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      const msg: PtyHolderClientMessage = { type: "req", id, method, ...(params !== undefined ? { params } : {}) };
      try {
        socket.write(`${JSON.stringify(msg)}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Fire-and-forget request over the open socket (used by synchronous write/resize/signal/pause/resume). */
  private sendOneWay(method: Extract<PtyHolderClientMessage, { type: "req" }>["method"], params: unknown): boolean {
    const socket = this.socket;
    if (!socket || socket.destroyed || !socket.writable) return false;
    const msg: PtyHolderClientMessage = { type: "req", id: randomUUID(), method, params };
    try {
      socket.write(`${JSON.stringify(msg)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  ping(): Promise<HolderPingResult> {
    return this.request<HolderPingResult>("ping");
  }

  list(): Promise<HolderTerminalSnapshot[]> {
    return this.request<HolderTerminalSnapshot[]>("list");
  }

  adoptAll(): Promise<HolderAdoptedTerminal[]> {
    return this.request<HolderAdoptedTerminal[]>("adoptAll");
  }

  readReplay(
    id: string,
  ): Promise<{ replay: string; cursor: number; modes?: HolderAdoptedTerminal["snapshot"]["modes"] } | null> {
    return this.request<{ replay: string; cursor: number; modes?: HolderAdoptedTerminal["snapshot"]["modes"] } | null>(
      "readReplay",
      { id },
    );
  }

  spawn(params: HolderSpawnParams): Promise<HolderTerminalSnapshot> {
    return this.request<HolderTerminalSnapshot>("spawn", params);
  }

  restart(params: HolderRestartParams): Promise<HolderTerminalSnapshot | null> {
    return this.request<HolderTerminalSnapshot | null>("restart", params);
  }

  write(id: string, data: string): boolean {
    return this.sendOneWay("write", { id, data });
  }

  resize(id: string, cols: number, rows: number): boolean {
    return this.sendOneWay("resize", { id, cols, rows });
  }

  signal(id: string, signal: "SIGINT" | "SIGTERM" | "SIGKILL"): boolean {
    return this.sendOneWay("signal", { id, signal });
  }

  pause(id: string): boolean {
    return this.sendOneWay("pause", { id });
  }

  resume(id: string): boolean {
    return this.sendOneWay("resume", { id });
  }

  updateMeta(
    id: string,
    patch: {
      customTitle?: string | null;
      name?: string | null;
      activity?: HolderAdoptedTerminal["snapshot"]["info"]["activity"];
    },
  ): boolean {
    return this.sendOneWay("updateMeta", { id, ...patch });
  }

  closeTerminal(id: string): boolean {
    return this.sendOneWay("close", { id });
  }

  pruneExited(maxAgeMs?: number): boolean {
    return this.sendOneWay("pruneExited", maxAgeMs !== undefined ? { maxAgeMs } : {});
  }

  /** Cleanly disconnects from the Holder WITHOUT killing any live PTYs (used on Host restart/upgrade). */
  async detach(): Promise<void> {
    this.detaching = true;
    const socket = this.socket;
    this.socket = null;
    this.rejectAllPending(new Error("PTY holder detached"));
    if (!socket || socket.destroyed) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        socket.destroy();
        finish();
      }, 500);
      timer.unref?.();
      socket.once("close", finish);
      socket.end();
    });
  }

  /** Explicitly asks the Holder daemon to terminate all held PTYs and exit (e.g. test teardown). */
  async shutdownHolder(killAll = true): Promise<void> {
    this.detaching = true;
    if (this.isConnected()) {
      try {
        await this.request("shutdown", { killAll });
      } catch {
        // Holder may already be closing.
      }
    }
    await this.detach();
  }
}
