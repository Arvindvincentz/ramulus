// Standalone thin resident Phase 2 Agent Process Relay daemon (`agent-holder-daemon`).
// Holds long-lived stdio/NDJSON Agent child processes across Host restarts, buffers sequenced
// stdout/stderr lines in a bounded journal governed by Host ACK cursors (`keepFrom`), and replays
// uncommitted open items whole on Host reattachment — zero SQLite, zero authorization logic, zero network exposure.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import {
  AGENT_HOLDER_EXIT_ENDPOINT_OCCUPIED,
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
  type HeldAgentLine,
  type HeldAgentProcessSnapshot,
  readAgentHolderKey,
  verifyAgentHolderProof,
} from "@ramulus/host-service/agent-relay";
import { IpcEndpointOccupiedError, listenAtomicIpcServer } from "@ramulus/host-service/ipc-endpoint";
import { createHolderIdleTimer } from "../runtime/holder-idle.ts";

const MAX_HELD_AGENTS = 32;
const MAX_PARTIAL_LINE_CHARS = 512 * 1024;
const MAX_SINGLE_LINE_CHARS = 1024 * 1024;
const MAX_REPLAY_PAYLOAD_BYTES = 4 * 1024 * 1024;
const AUTH_TIMEOUT_MS = 5_000;
const PRUNE_INTERVAL_MS = 60_000;
const EXITED_PROCESS_TTL_MS = 15 * 60_000;
const DEFAULT_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const DEFAULT_HARD_CAP_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_BUFFERED_LINES = 16_384;

interface BufferedLine {
  readonly entry: HeldAgentLine;
  readonly bytes: number;
}

interface HeldAgentProcess {
  readonly id: string;
  readonly agentId: string;
  readonly executor: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  child: ChildProcess | null;
  pid: number | null;
  running: boolean;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  exitedAt: number | null;
  lastSeq: number;
  ackedSeq: number;
  keepFromSeq: number | null;
  journal: BufferedLine[];
  bufferedBytes: number;
  truncatedBefore: boolean;
  askAckSentThrough: number;
  stdoutPartial: string;
  stderrPartial: string;
  exited: Promise<void>;
}

function writeFrame(socket: Socket | null, msg: AgentHolderServerMessage): void {
  if (!socket || socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(msg)}\n`);
  } catch {
    // Ignore write error on closing client socket; child processes keep running.
  }
}

export interface AgentHolderDaemonOptions {
  endpointPath: string;
  keyHex: string;
  keyFilePath?: string;
  idleExitMs?: number;
  highWaterBytes?: number;
  hardCapBytes?: number;
  maxBufferedLines?: number;
  platform?: NodeJS.Platform;
  now?: () => number;
  onIdleExit?: () => void;
}

export interface AgentHolderDaemonHandle {
  readonly endpointPath: string;
  readonly startedAt: number;
  activeCount(): number;
  totalCount(): number;
  close(options?: { killAll?: boolean }): Promise<void>;
}

export async function startAgentHolderDaemon(options: AgentHolderDaemonOptions): Promise<AgentHolderDaemonHandle> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const idleExitMs = Math.max(0, options.idleExitMs ?? DEFAULT_AGENT_HOLDER_IDLE_EXIT_MS);
  const highWaterBytes = Math.max(4_096, options.highWaterBytes ?? DEFAULT_HIGH_WATER_BYTES);
  const hardCapBytes = Math.max(highWaterBytes, options.hardCapBytes ?? DEFAULT_HARD_CAP_BYTES);
  const maxBufferedLines = Math.max(64, options.maxBufferedLines ?? DEFAULT_MAX_BUFFERED_LINES);

  const procs = new Map<string, HeldAgentProcess>();
  let boundTimeline: { hostId: string; dataEpoch: string } | null = null;
  let activeClient: Socket | null = null;
  let clientSubscribed = false;
  let closed = false;
  const closing = new Set<HeldAgentProcess>();

  function activeCount(): number {
    let count = 0;
    for (const proc of procs.values()) {
      if (proc.running) count += 1;
    }
    return count;
  }

  const { clearIdleTimer, refreshIdleTimer, onClientDetached } = createHolderIdleTimer({
    idleExitMs,
    empty: () => !closed && procs.size === 0 && closing.size === 0,
    requestDetach: () => {
      if (!activeClient || activeClient.destroyed) return false;
      writeFrame(activeClient, { type: "idle" });
      return true;
    },
    exit: () => {
      void shutdownDaemon({ killAll: false }).finally(() => {
        options.onIdleExit?.();
      });
    },
  });

  function snapshotOf(proc: HeldAgentProcess): HeldAgentProcessSnapshot {
    const firstSeq = proc.journal[0]?.entry.seq ?? proc.lastSeq + 1;
    return {
      id: proc.id,
      agentId: proc.agentId,
      executor: proc.executor,
      command: proc.command,
      args: [...proc.args],
      cwd: proc.cwd,
      pid: proc.pid,
      running: proc.running,
      exitCode: proc.exitCode,
      signal: proc.signal,
      startedAt: proc.startedAt,
      exitedAt: proc.exitedAt,
      firstSeq,
      lastSeq: proc.lastSeq,
      ackedSeq: proc.ackedSeq,
      keepFromSeq: proc.keepFromSeq,
      bufferedLines: proc.journal.length,
      bufferedBytes: proc.bufferedBytes,
    };
  }

  function trimJournalToCap(proc: HeldAgentProcess): void {
    let dropped = false;
    while (proc.journal.length > 1 && (proc.bufferedBytes > hardCapBytes || proc.journal.length > maxBufferedLines)) {
      const oldest = proc.journal.shift();
      if (!oldest) break;
      proc.bufferedBytes = Math.max(0, proc.bufferedBytes - oldest.bytes);
      dropped = true;
    }
    if (dropped) {
      proc.truncatedBefore = true;
    }
  }

  function releaseJournalThrough(proc: HeldAgentProcess, releaseThroughSeq: number): void {
    while (proc.journal.length > 0) {
      const head = proc.journal[0];
      if (!head || head.entry.seq > releaseThroughSeq) break;
      proc.journal.shift();
      proc.bufferedBytes = Math.max(0, proc.bufferedBytes - head.bytes);
    }
    if (proc.bufferedBytes < Math.floor(highWaterBytes / 2)) {
      proc.askAckSentThrough = 0;
    }
  }

  function pushLine(proc: HeldAgentProcess, stream: "stdout" | "stderr", rawLine: string): void {
    const line =
      rawLine.length > MAX_SINGLE_LINE_CHARS ? `${rawLine.slice(0, MAX_SINGLE_LINE_CHARS)}…[truncated]` : rawLine;
    const seq = ++proc.lastSeq;
    const ts = now();
    const entry: HeldAgentLine = { seq, stream, line, ts };
    // Account for JSON envelope + escaping overhead conservatively so journal bytes match wire cost.
    const bytes = Buffer.byteLength(line, "utf8") + 96;
    proc.journal.push({ entry, bytes });
    proc.bufferedBytes += bytes;
    trimJournalToCap(proc);

    if (activeClient && clientSubscribed) {
      writeFrame(activeClient, {
        type: "event",
        event: "line",
        id: proc.id,
        seq,
        stream,
        line,
        ts,
      });
      // Latch askAck until bufferedBytes drops below half highWaterBytes to avoid per-line askAck floods.
      if (proc.bufferedBytes >= highWaterBytes && proc.askAckSentThrough === 0) {
        proc.askAckSentThrough = seq;
        writeFrame(activeClient, {
          type: "event",
          event: "askAck",
          id: proc.id,
          throughSeq: seq,
          bufferedBytes: proc.bufferedBytes,
        });
      }
    }
  }

  function ingestStreamChunk(proc: HeldAgentProcess, stream: "stdout" | "stderr", chunk: string): void {
    const partial = (stream === "stdout" ? proc.stdoutPartial : proc.stderrPartial) + chunk;
    let start = 0;
    let nl = partial.indexOf("\n", start);
    while (nl !== -1) {
      let rawLine = partial.slice(start, nl);
      if (rawLine.endsWith("\r")) rawLine = rawLine.slice(0, -1);
      pushLine(proc, stream, rawLine);
      start = nl + 1;
      nl = partial.indexOf("\n", start);
    }
    let trailing = start > 0 ? partial.slice(start) : partial;
    // Bound newline-free / CR-only partial output so progress bars cannot OOM the daemon.
    while (trailing.length > MAX_PARTIAL_LINE_CHARS) {
      const slice = trailing.slice(0, MAX_PARTIAL_LINE_CHARS);
      trailing = trailing.slice(MAX_PARTIAL_LINE_CHARS);
      pushLine(proc, stream, slice);
    }
    if (stream === "stdout") proc.stdoutPartial = trailing;
    else proc.stderrPartial = trailing;
  }

  function flushStreamPartials(proc: HeldAgentProcess): void {
    if (proc.stdoutPartial.length > 0) {
      const line = proc.stdoutPartial.endsWith("\r") ? proc.stdoutPartial.slice(0, -1) : proc.stdoutPartial;
      proc.stdoutPartial = "";
      pushLine(proc, "stdout", line);
    }
    if (proc.stderrPartial.length > 0) {
      const line = proc.stderrPartial.endsWith("\r") ? proc.stderrPartial.slice(0, -1) : proc.stderrPartial;
      proc.stderrPartial = "";
      pushLine(proc, "stderr", line);
    }
  }

  function killProcess(id: string, removeRecord: boolean): boolean {
    const proc = procs.get(id);
    if (!proc) return false;
    if (proc.child && proc.running) {
      try {
        proc.child.kill("SIGTERM");
      } catch {
        // Ignore kill error on already-exited child.
      }
    }
    if (removeRecord) {
      if (proc.running) closing.add(proc);
      procs.delete(id);
      if (activeClient && clientSubscribed) {
        writeFrame(activeClient, { type: "event", event: "removed", id });
      }
      refreshIdleTimer();
    }
    return true;
  }

  function pruneExitedProcesses(maxAgeMs = EXITED_PROCESS_TTL_MS): string[] {
    const cutoff = now() - maxAgeMs;
    const removed: string[] = [];
    for (const [id, proc] of [...procs.entries()]) {
      if (proc.running || !proc.exitedAt || proc.exitedAt > cutoff) continue;
      procs.delete(id);
      removed.push(id);
      if (activeClient && clientSubscribed) {
        writeFrame(activeClient, { type: "event", event: "removed", id });
      }
    }
    if (removed.length > 0) refreshIdleTimer();
    return removed;
  }

  function spawnAgentProcess(params: AgentHolderSpawnParams): HeldAgentProcessSnapshot {
    if (closed) throw new Error("Agent holder is shutting down");
    if (procs.has(params.id)) {
      throw new Error(`Relayed agent process already exists: ${params.id}`);
    }
    if (procs.size + closing.size >= MAX_HELD_AGENTS) {
      const recyclable = [...procs.values()].find((p) => !p.running);
      if (recyclable) {
        procs.delete(recyclable.id);
      } else {
        throw new Error("Too many open relayed agent processes");
      }
    }

    const child = spawn(params.command, [...params.args], {
      cwd: params.cwd,
      env: params.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    // Always absorb stdin EPIPE when a child exits or closes stdin before consuming buffered writes.
    child.stdin?.on("error", () => {});

    let resolveExited: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });

    const proc: HeldAgentProcess = {
      id: params.id,
      agentId: params.agentId,
      executor: params.executor,
      command: params.command,
      args: [...params.args],
      cwd: params.cwd,
      child,
      pid: typeof child.pid === "number" && child.pid > 0 ? child.pid : null,
      running: true,
      exitCode: null,
      signal: null,
      startedAt: now(),
      exitedAt: null,
      lastSeq: 0,
      ackedSeq: 0,
      keepFromSeq: null,
      journal: [],
      bufferedBytes: 0,
      truncatedBefore: false,
      askAckSentThrough: 0,
      stdoutPartial: "",
      stderrPartial: "",
      exited,
    };
    procs.set(params.id, proc);
    clearIdleTimer();

    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");

    child.stdout?.on("data", (buf: Buffer) => {
      const text = outDecoder.write(buf);
      if (text) ingestStreamChunk(proc, "stdout", text);
    });
    child.stderr?.on("data", (buf: Buffer) => {
      const text = errDecoder.write(buf);
      if (text) ingestStreamChunk(proc, "stderr", text);
    });

    const finalizeExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (!proc.running) return;
      const tailOut = outDecoder.end();
      if (tailOut) ingestStreamChunk(proc, "stdout", tailOut);
      const tailErr = errDecoder.end();
      if (tailErr) ingestStreamChunk(proc, "stderr", tailErr);
      flushStreamPartials(proc);
      proc.running = false;
      proc.exitCode = code;
      proc.signal = signal;
      proc.exitedAt = now();
      proc.child = null;
      closing.delete(proc);
      resolveExited();
      if (activeClient && clientSubscribed) {
        writeFrame(activeClient, {
          type: "event",
          event: "exit",
          id: proc.id,
          exitCode: code,
          signal,
          exitedAt: proc.exitedAt,
          lastSeq: proc.lastSeq,
        });
      }
      refreshIdleTimer();
    };

    child.on("close", (code, signal) => finalizeExit(code, signal));
    child.on("error", (err) => {
      pushLine(proc, "stderr", `[agent-holder] spawn error: ${err.message}`);
      finalizeExit(1, null);
    });

    if (params.initialStdin !== undefined && child.stdin && !child.stdin.destroyed) {
      child.stdin.write(params.initialStdin);
      if (params.closeStdinAfterInitial) {
        child.stdin.end();
      }
    }

    return snapshotOf(proc);
  }

  async function handleMethod(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "ping":
        return {
          holderPid: process.pid,
          startedAt,
          protocolVersion: AGENT_HOLDER_PROTOCOL_VERSION,
          activeCount: activeCount(),
          totalCount: procs.size,
        } satisfies AgentHolderPingResult;
      case "list": {
        // Do NOT enable live event streaming yet — reattaching Hosts call `replay()` first to preserve order.
        return [...procs.values()].map(snapshotOf);
      }
      case "spawn": {
        clientSubscribed = true;
        return spawnAgentProcess(params as AgentHolderSpawnParams);
      }
      case "writeStdin": {
        const { id, data } = params as { id: string; data: string };
        const proc = procs.get(id);
        if (!proc?.running || !proc.child?.stdin || proc.child.stdin.destroyed) return false;
        try {
          proc.child.stdin.write(data);
          return true;
        } catch {
          return false;
        }
      }
      case "closeStdin": {
        const { id } = params as { id: string };
        const proc = procs.get(id);
        if (!proc?.child?.stdin || proc.child.stdin.destroyed) return false;
        try {
          proc.child.stdin.end();
          return true;
        } catch {
          return false;
        }
      }
      case "ack": {
        const p = params as AgentHolderAckParams;
        const proc = procs.get(p.id);
        if (!proc) return null;
        // Ignore stale out-of-order ACKs so they cannot regress keepFromSeq or release unacked lines.
        if (p.seq < proc.ackedSeq) return snapshotOf(proc);
        proc.ackedSeq = p.seq;
        const keepFrom = p.keepFrom ?? null;
        proc.keepFromSeq = keepFrom;
        const releaseThrough = Math.min(p.seq, keepFrom !== null ? Math.max(0, keepFrom - 1) : p.seq);
        releaseJournalThrough(proc, releaseThrough);
        return snapshotOf(proc);
      }
      case "replay": {
        clientSubscribed = true;
        const { id, afterSeq } = params as { id: string; afterSeq?: number };
        const proc = procs.get(id);
        if (!proc) return null;
        const startSeq =
          afterSeq !== undefined && Number.isFinite(afterSeq)
            ? Math.max(0, Math.floor(afterSeq))
            : proc.keepFromSeq !== null
              ? Math.max(0, proc.keepFromSeq - 1)
              : proc.ackedSeq;
        const firstRetained = proc.journal[0]?.entry.seq ?? proc.lastSeq + 1;
        let truncated = proc.truncatedBefore && startSeq + 1 < firstRetained;
        // Bound single replay response strictly within MAX_REPLAY_PAYLOAD_BYTES so JSON frame never exceeds 16 MiB.
        const eligible = proc.journal.filter((b) => b.entry.seq > startSeq);
        const lines: HeldAgentLine[] = [];
        let wireBudget = 0;
        for (let idx = eligible.length - 1; idx >= 0; idx -= 1) {
          const item = eligible[idx];
          if (!item) continue;
          const approxJsonBytes = Buffer.byteLength(item.entry.line, "utf8") * 2 + 128;
          if (lines.length > 0 && wireBudget + approxJsonBytes > MAX_REPLAY_PAYLOAD_BYTES) {
            truncated = true;
            break;
          }
          wireBudget += approxJsonBytes;
          lines.push(item.entry);
        }
        lines.reverse();
        return {
          snapshot: snapshotOf(proc),
          lines,
          truncated,
        } satisfies AgentHolderReplayResult;
      }
      case "signal": {
        const { id, signal } = params as { id: string; signal: NodeJS.Signals };
        const proc = procs.get(id);
        if (!proc?.running || !proc.child) return false;
        try {
          proc.child.kill(signal);
          return true;
        } catch {
          return false;
        }
      }
      case "kill": {
        const { id, remove } = params as { id: string; remove?: boolean };
        return killProcess(id, remove !== false);
      }
      case "remove": {
        const { id } = params as { id: string };
        return killProcess(id, true);
      }
      case "shutdown": {
        const { killAll } = (params as { killAll?: boolean } | undefined) ?? {};
        setImmediate(() => {
          void shutdownDaemon({ killAll: killAll !== false }).finally(() => {
            options.onIdleExit?.();
          });
        });
        return { shuttingDown: true };
      }
      default:
        throw new Error(`Unsupported agent holder method: ${method}`);
    }
  }

  const server = createServer((socket) => {
    const serverNonce = randomBytes(32).toString("hex");
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let authenticated = false;

    const authTimer = setTimeout(() => {
      if (!authenticated) socket.destroy();
    }, AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    writeFrame(socket, {
      type: "challenge",
      protocolVersion: AGENT_HOLDER_PROTOCOL_VERSION,
      nonce: serverNonce,
      holderPid: process.pid,
      startedAt,
    });

    const processLine = async (line: string) => {
      if (closed) {
        socket.destroy();
        return;
      }
      if (!line.trim()) return;
      if (Buffer.byteLength(line, "utf8") > AGENT_HOLDER_MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      let msg: AgentHolderClientMessage;
      try {
        msg = JSON.parse(line) as AgentHolderClientMessage;
      } catch {
        socket.destroy();
        return;
      }

      if (!authenticated) {
        if (msg.type !== "auth") {
          writeFrame(socket, { type: "auth_error", code: "auth_required", message: "Authentication required" });
          socket.destroy();
          return;
        }
        if (msg.protocolVersion !== AGENT_HOLDER_PROTOCOL_VERSION) {
          writeFrame(socket, {
            type: "auth_error",
            code: "protocol_mismatch",
            message: `Unsupported agent holder protocol version ${msg.protocolVersion}`,
          });
          socket.destroy();
          return;
        }
        const expectedProof = computeAgentHolderClientProof(options.keyHex, {
          protocolVersion: msg.protocolVersion,
          serverNonce,
          clientNonce: msg.clientNonce,
          hostId: msg.hostId,
          dataEpoch: msg.dataEpoch,
          instanceId: msg.instanceId,
        });
        if (!verifyAgentHolderProof(msg.clientProof, expectedProof)) {
          writeFrame(socket, { type: "auth_error", code: "unauthorized", message: "Invalid HMAC proof" });
          socket.destroy();
          return;
        }

        authenticated = true;
        clearTimeout(authTimer);

        let timelineReset = false;
        if (boundTimeline && (boundTimeline.hostId !== msg.hostId || boundTimeline.dataEpoch !== msg.dataEpoch)) {
          timelineReset = true;
          for (const id of [...procs.keys()]) killProcess(id, true);
        }
        boundTimeline = { hostId: msg.hostId, dataEpoch: msg.dataEpoch };

        if (activeClient && activeClient !== socket) {
          const prev = activeClient;
          activeClient = null;
          clientSubscribed = false;
          try {
            prev.destroy();
          } catch {
            // Ignore destroy error on replaced host client.
          }
        }
        activeClient = socket;
        clientSubscribed = false;
        refreshIdleTimer();

        const serverProof = computeAgentHolderServerProof(options.keyHex, {
          protocolVersion: AGENT_HOLDER_PROTOCOL_VERSION,
          clientNonce: msg.clientNonce,
          serverNonce,
        });
        writeFrame(socket, {
          type: "auth_ok",
          protocolVersion: AGENT_HOLDER_PROTOCOL_VERSION,
          holderPid: process.pid,
          startedAt,
          serverProof,
          timelineReset,
        });
        return;
      }

      if (msg.type !== "req") return;
      try {
        const result = await handleMethod(msg.method, msg.params);
        writeFrame(socket, { type: "res", id: msg.id, ok: true, result });
      } catch (err) {
        writeFrame(socket, {
          type: "res",
          id: msg.id,
          ok: false,
          code: "method_error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    socket.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      if (buffer.length > AGENT_HOLDER_MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        void processLine(line);
        nl = buffer.indexOf("\n");
      }
    });

    const onDisconnect = () => {
      clearTimeout(authTimer);
      if (activeClient === socket) {
        activeClient = null;
        clientSubscribed = false;
        onClientDetached();
      }
    };
    socket.on("close", onDisconnect);
    socket.on("error", onDisconnect);
  });

  const listener = await listenAtomicIpcServer({
    server,
    endpointPath: options.endpointPath,
    ...(options.platform ? { platform: options.platform } : {}),
  });

  const pidFilePath = options.keyFilePath?.endsWith(".key") ? options.keyFilePath.replace(/\.key$/, ".pid") : null;
  if (pidFilePath) {
    try {
      writeFileSync(pidFilePath, `${process.pid}\n`, { mode: 0o600 });
    } catch {
      // Best-effort owner PID marker for isolated teardown scripts.
    }
  }

  const pruneTimer = setInterval(() => {
    pruneExitedProcesses();
    if (options.keyFilePath && !existsSync(options.keyFilePath) && (!activeClient || activeClient.destroyed)) {
      void shutdownDaemon({ killAll: true }).finally(() => {
        options.onIdleExit?.();
      });
    }
  }, PRUNE_INTERVAL_MS);
  pruneTimer.unref?.();

  async function shutdownDaemon(opts: { killAll?: boolean } = {}): Promise<void> {
    if (closed) return;
    closed = true;
    clearIdleTimer();
    clearInterval(pruneTimer);
    if (opts.killAll !== false) {
      const liveProcs = [...procs.values(), ...closing];
      const waits: Promise<void>[] = [];
      for (const proc of liveProcs) {
        waits.push(proc.exited);
        if (!closing.has(proc)) killProcess(proc.id, true);
      }
      if (waits.length > 0) {
        let escalationTimer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          Promise.allSettled(waits),
          new Promise<void>((resolveWait) => {
            escalationTimer = setTimeout(() => {
              // Escalate SIGTERM -> SIGKILL for any stubborn child ignoring SIGTERM.
              for (const proc of liveProcs) {
                if (proc.running && proc.child) {
                  try {
                    proc.child.kill("SIGKILL");
                  } catch {
                    // Ignore already-exited child.
                  }
                }
              }
              resolveWait();
            }, 1_500);
            escalationTimer.unref?.();
          }),
        ]);
        if (escalationTimer !== null) clearTimeout(escalationTimer);
      }
    }
    if (activeClient) {
      try {
        activeClient.destroy();
      } catch {
        // Ignore close error.
      }
      activeClient = null;
    }
    await listener.close();
    if (pidFilePath) {
      try {
        unlinkSync(pidFilePath);
      } catch {
        // Ignore already removed PID file.
      }
    }
  }

  refreshIdleTimer();
  return {
    endpointPath: listener.endpointPath,
    startedAt,
    activeCount,
    totalCount: () => procs.size,
    close: shutdownDaemon,
  };
}

// ── Standalone CLI entrypoint ────────────────────────────────────────────────────────────────────

function parseCliFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  if (idx < 0 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const normalized = process.argv[1].replaceAll("\\", "/");
  return normalized.endsWith("agent-holder-daemon.ts") || normalized.endsWith("agent-holder.mjs");
})();

if (isMain && !process.env.VITEST) {
  // Detached daemon stderr pipe is closed by starter once connected; absorb EPIPE so warnings never kill held agents.
  process.stderr.on("error", () => {});
  const endpointPath = parseCliFlag(process.argv, "--endpoint");
  const keyFile = parseCliFlag(process.argv, "--key-file");
  const idleRaw = parseCliFlag(process.argv, "--idle-exit-ms");
  const idleExitMs = idleRaw !== undefined ? Number(idleRaw) : DEFAULT_AGENT_HOLDER_IDLE_EXIT_MS;

  if (!endpointPath || !keyFile) {
    console.error("Usage: agent-holder-daemon --endpoint <path> --key-file <path> [--idle-exit-ms <ms>]");
    process.exit(1);
  }
  const keyHex = readAgentHolderKey(keyFile);
  if (!keyHex) {
    console.error(`Agent holder key missing or invalid: ${keyFile}`);
    process.exit(1);
  }

  startAgentHolderDaemon({
    endpointPath,
    keyHex,
    keyFilePath: keyFile,
    idleExitMs: Number.isFinite(idleExitMs) && idleExitMs >= 0 ? idleExitMs : DEFAULT_AGENT_HOLDER_IDLE_EXIT_MS,
    onIdleExit: () => process.exit(0),
  })
    .then((handle) => {
      const stop = () => {
        void handle.close({ killAll: true }).finally(() => process.exit(0));
      };
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
    })
    .catch((err) => {
      if (err instanceof IpcEndpointOccupiedError) {
        process.exit(AGENT_HOLDER_EXIT_ENDPOINT_OCCUPIED);
      }
      console.error(`[agent-holder] failed to start: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
