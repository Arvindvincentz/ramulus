// Standalone thin resident PTY Execution Holder daemon.
// Owns only `node-pty` processes, monotonic scrollback rings, OSC metadata tracking, and local
// HMAC-authenticated IPC — zero SQLite, zero user authorization logic, zero network exposure.
// Survives Host restarts, independent upgrades, and `pnpm dev:host` L2 reloads across macOS, Linux,
// Portable Linux, and Windows.
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { TerminalInfo } from "@ramulus/core";
import { IpcEndpointOccupiedError, listenAtomicIpcServer } from "@ramulus/host-service/ipc-endpoint";
import {
  computePtyHolderClientProof,
  computePtyHolderServerProof,
  DEFAULT_PTY_HOLDER_IDLE_EXIT_MS,
  type HolderAdoptedTerminal,
  type HolderPingResult,
  type HolderRestartParams,
  type HolderSpawnParams,
  type HolderTerminalSnapshot,
  PTY_HOLDER_EXIT_ENDPOINT_OCCUPIED,
  PTY_HOLDER_MAX_FRAME_BYTES,
  PTY_HOLDER_PROTOCOL_VERSION,
  type PtyHolderClientMessage,
  type PtyHolderServerMessage,
  readPtyHolderKey,
  verifyHexProof,
} from "@ramulus/host-service/pty-holder";
import { EXITED_TERMINAL_TTL_MS, TerminalScrollback } from "@ramulus/host-service/pty-vt";
import type { IPty } from "node-pty";

const require = createRequire(import.meta.url);
const MAX_HELD_TERMINALS = 32;
const OSC_TAIL_LIMIT = 512;
const OUTPUT_COALESCE_MS = 4;
const OUTPUT_COALESCE_MAX_CHARS = 16 * 1024;
const AUTH_TIMEOUT_MS = 5_000;
const PRUNE_INTERVAL_MS = 60_000;

interface HeldTerminal {
  info: TerminalInfo;
  cwd: string;
  pty: IPty | null;
  pid: number | null;
  activityToken: string | null;
  scrollback: TerminalScrollback;
  oscTail: string;
  pendingOutput: string[];
  pendingOutputLen: number;
  flushTimer: NodeJS.Timeout | null;
  lastEmitAt: number;
  paused: boolean;
  exited: Promise<void>;
  disposePty: (() => void) | null;
}

function ensureSpawnHelper(): void {
  const root = dirname(require.resolve("node-pty/package.json"));
  for (const arch of ["darwin-arm64", "darwin-x64"]) {
    const helper = join(root, "prebuilds", arch, "spawn-helper");
    if (!existsSync(helper)) continue;
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      chmodSync(helper, 0o755);
    }
  }
}

function cleanOscTitle(raw: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control bytes from OSC title
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned) return null;
  return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
}

function parseOsc7Cwd(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "file:") return null;
    const decoded = decodeURIComponent(url.pathname);
    return decoded || null;
  } catch {
    return null;
  }
}

function writeFrame(socket: Socket | null, msg: PtyHolderServerMessage): void {
  if (!socket || socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(msg)}\n`);
  } catch {
    // Ignore write error on closing client socket; PTYs stay alive.
  }
}

export interface PtyHolderDaemonOptions {
  endpointPath: string;
  keyHex: string;
  /** Optional path to the per-home key file; if deleted (ENOENT) while detached, the Holder exits cleanly. */
  keyFilePath?: string;
  idleExitMs?: number;
  platform?: NodeJS.Platform;
  now?: () => number;
  onIdleExit?: () => void;
}

export interface PtyHolderDaemonHandle {
  readonly endpointPath: string;
  readonly startedAt: number;
  activeCount(): number;
  totalCount(): number;
  close(options?: { killAll?: boolean }): Promise<void>;
}

export async function startPtyHolderDaemon(options: PtyHolderDaemonOptions): Promise<PtyHolderDaemonHandle> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const idleExitMs = Math.max(0, options.idleExitMs ?? DEFAULT_PTY_HOLDER_IDLE_EXIT_MS);
  const terms = new Map<string, HeldTerminal>();
  const closing = new Set<HeldTerminal>();

  let helperChecked = false;
  let boundTimeline: { hostId: string; dataEpoch: string } | null = null;
  let activeClient: Socket | null = null;
  let clientSubscribed = false;
  let closed = false;
  let idleTimer: NodeJS.Timeout | null = null;

  function activeCount(): number {
    let count = 0;
    for (const term of terms.values()) {
      if (term.info.running) count += 1;
    }
    return count;
  }

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function refreshIdleTimer(): void {
    clearIdleTimer();
    if (closed || idleExitMs <= 0) return;
    if (terms.size > 0 || (activeClient !== null && !activeClient.destroyed)) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (closed || terms.size > 0 || (activeClient !== null && !activeClient.destroyed)) return;
      void shutdownDaemon({ killAll: false }).finally(() => {
        options.onIdleExit?.();
      });
    }, idleExitMs);
    idleTimer.unref?.();
  }

  function snapshotOf(term: HeldTerminal): HolderTerminalSnapshot {
    flushPendingOutput(term);
    return {
      info: {
        ...term.info,
        cursor: term.scrollback.cursor,
      },
      pid: term.pid,
      startOffset: term.scrollback.startOffset,
      cursor: term.scrollback.cursor,
      modes: term.scrollback.modes,
    };
  }

  function clearPendingOutput(term: HeldTerminal): void {
    if (term.flushTimer) {
      clearTimeout(term.flushTimer);
      term.flushTimer = null;
    }
    term.pendingOutput.length = 0;
    term.pendingOutputLen = 0;
  }

  function scanOscMetadata(term: HeldTerminal, chunk: string): void {
    const combined = term.oscTail ? term.oscTail + chunk : chunk;
    if (!combined.includes("\x1b]")) {
      term.oscTail = chunk.endsWith("\x1b") ? "\x1b" : "";
      return;
    }
    let nextTitle: string | undefined;
    let nextCwd: string | undefined;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: OSC sequence parsing for title & cwd
    const oscRe = /\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let lastEnd = 0;
    for (const match of combined.matchAll(oscRe)) {
      const code = match[1];
      const payload = match[2] ?? "";
      lastEnd = (match.index ?? 0) + match[0].length;
      if (code === "0" || code === "2") {
        const cleaned = cleanOscTitle(payload);
        if (cleaned && cleaned !== term.info.oscTitle) {
          term.info = { ...term.info, oscTitle: cleaned, updatedAt: now() };
          nextTitle = cleaned;
        }
      } else if (code === "7") {
        const parsed = parseOsc7Cwd(payload);
        if (parsed && parsed !== term.info.cwd) {
          term.info = { ...term.info, cwd: parsed, updatedAt: now() };
          nextCwd = parsed;
        }
      }
    }
    const rem = combined.slice(lastEnd);
    const openIdx = rem.lastIndexOf("\x1b]");
    if (openIdx >= 0) {
      term.oscTail = rem.slice(openIdx).slice(-OSC_TAIL_LIMIT);
    } else if (rem.endsWith("\x1b")) {
      term.oscTail = "\x1b";
    } else {
      term.oscTail = "";
    }
    if ((nextTitle !== undefined || nextCwd !== undefined) && activeClient && clientSubscribed) {
      writeFrame(activeClient, {
        type: "event",
        event: "meta",
        id: term.info.id,
        ...(nextTitle !== undefined ? { oscTitle: nextTitle } : {}),
        ...(nextCwd !== undefined ? { cwd: nextCwd } : {}),
        updatedAt: term.info.updatedAt ?? now(),
      });
    }
  }

  function flushPendingOutput(term: HeldTerminal): void {
    if (term.flushTimer) {
      clearTimeout(term.flushTimer);
      term.flushTimer = null;
    }
    if (term.pendingOutputLen === 0) return;
    const data = term.pendingOutput.length === 1 ? (term.pendingOutput[0] ?? "") : term.pendingOutput.join("");
    term.pendingOutput.length = 0;
    term.pendingOutputLen = 0;
    if (!data) return;
    term.scrollback.append(data);
    const cursor = term.scrollback.cursor;
    const ts = now();
    term.lastEmitAt = ts;
    term.info.lastActivityAt = ts;
    term.info.cursor = cursor;
    scanOscMetadata(term, data);
    if (activeClient && clientSubscribed) {
      writeFrame(activeClient, {
        type: "event",
        event: "data",
        id: term.info.id,
        data,
        cursor,
        lastActivityAt: ts,
      });
    }
  }

  async function spawnPtyInto(
    term: HeldTerminal,
    params: Pick<HolderSpawnParams, "cwd" | "cols" | "rows" | "shell" | "args" | "env" | "command">,
  ): Promise<void> {
    const { spawn } = (await import("node-pty")) as typeof import("node-pty");
    if (closed) throw new Error("PTY holder is shutting down");
    if (!helperChecked) {
      ensureSpawnHelper();
      helperChecked = true;
    }
    const cols = Math.max(2, Math.min(1000, Math.round(params.cols)));
    const rows = Math.max(1, Math.min(1000, Math.round(params.rows)));
    const pty = spawn(params.shell, [...params.args], {
      name: "xterm-256color",
      cwd: params.cwd,
      cols,
      rows,
      env: params.env,
    });
    const ts = now();
    term.pty = pty;
    term.pid = typeof pty.pid === "number" && pty.pid > 0 ? pty.pid : null;
    term.cwd = params.cwd;
    term.oscTail = "";
    term.paused = false;
    term.info = {
      ...term.info,
      title: params.shell.split(/[\\/]/).at(-1) ?? "shell",
      cwd: params.cwd,
      cols,
      rows,
      running: true,
      exitCode: null,
      exitedAt: null,
      updatedAt: ts,
      lastActivityAt: ts,
      ...(params.command !== undefined ? { command: params.command?.trim() || null } : {}),
    };
    let resolveExited: () => void = () => {};
    term.exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });

    const output = pty.onData((data) => {
      if (!data) return;
      term.pendingOutput.push(data);
      term.pendingOutputLen += data.length;
      const tsNow = now();
      const quiet = term.flushTimer === null && tsNow - term.lastEmitAt >= OUTPUT_COALESCE_MS;
      if (quiet || term.pendingOutputLen >= OUTPUT_COALESCE_MAX_CHARS) {
        flushPendingOutput(term);
        return;
      }
      if (!term.flushTimer) {
        term.flushTimer = setTimeout(() => {
          term.flushTimer = null;
          if (terms.get(term.info.id) !== term) return;
          flushPendingOutput(term);
        }, OUTPUT_COALESCE_MS);
        term.flushTimer.unref?.();
      }
    });

    const exit = pty.onExit(({ exitCode }) => {
      if (term.pty !== pty) {
        output.dispose();
        exit.dispose();
        resolveExited();
        return;
      }
      flushPendingOutput(term);
      const exitTs = now();
      term.info = {
        ...term.info,
        running: false,
        exitCode,
        exitedAt: exitTs,
        updatedAt: exitTs,
        lastActivityAt: exitTs,
        cursor: term.scrollback.cursor,
      };
      term.pty = null;
      term.pid = null;
      term.paused = false;
      term.disposePty = null;
      closing.delete(term);
      output.dispose();
      exit.dispose();
      resolveExited();
      if (activeClient && clientSubscribed) {
        writeFrame(activeClient, {
          type: "event",
          event: "exit",
          id: term.info.id,
          exitCode,
          exitedAt: exitTs,
          cursor: term.scrollback.cursor,
        });
      }
      refreshIdleTimer();
    });

    term.disposePty = () => {
      output.dispose();
      exit.dispose();
    };

    if (params.command?.trim()) {
      pty.write(`${params.command.trim()}${(options.platform ?? process.platform) === "win32" ? "\r" : "\n"}`);
    }
  }

  function closeTerminal(id: string, emitRemoved = false): boolean {
    const term = terms.get(id);
    if (!term) return false;
    clearPendingOutput(term);
    if (term.pty) {
      closing.add(term);
      try {
        term.pty.kill();
      } catch {
        closing.delete(term);
      }
    }
    terms.delete(id);
    if (emitRemoved && activeClient && clientSubscribed) {
      writeFrame(activeClient, { type: "event", event: "removed", id });
    }
    refreshIdleTimer();
    return true;
  }

  async function killAllTerminals(): Promise<void> {
    for (const id of [...terms.keys()]) {
      closeTerminal(id, false);
    }
    await Promise.race([
      Promise.all([...closing].map((t) => t.exited)),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 4_000);
        timer.unref?.();
      }),
    ]);
  }

  function pruneExitedTerminals(maxAgeMs = EXITED_TERMINAL_TTL_MS): number {
    const cutoff = now() - maxAgeMs;
    let pruned = 0;
    for (const [id, term] of [...terms.entries()]) {
      if (term.info.running) continue;
      const exitedAt = term.info.exitedAt ?? term.info.updatedAt ?? 0;
      if (exitedAt > cutoff) continue;
      if (closeTerminal(id, true)) pruned += 1;
    }
    return pruned;
  }

  async function handleRequest(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "ping": {
        const res: HolderPingResult = {
          holderPid: process.pid,
          startedAt,
          protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
          activeCount: activeCount(),
          totalCount: terms.size,
        };
        return res;
      }
      case "list": {
        const out: HolderTerminalSnapshot[] = [];
        for (const term of terms.values()) out.push(snapshotOf(term));
        return out;
      }
      case "adoptAll": {
        const adopted: HolderAdoptedTerminal[] = [];
        // Bound total inline replay bytes so 32 active CJK/ANSI terminals never exceed PTY_HOLDER_MAX_FRAME_BYTES.
        const INLINE_ADOPT_REPLAY_BUDGET = 4 * 1024 * 1024;
        let inlineBytes = 0;
        for (const term of terms.values()) {
          const snapshot = snapshotOf(term);
          const replayText = term.scrollback.text();
          const replayBytes = Buffer.byteLength(replayText, "utf8");
          const defer = inlineBytes + replayBytes > INLINE_ADOPT_REPLAY_BUDGET;
          if (!defer) inlineBytes += replayBytes;
          adopted.push({
            snapshot,
            replay: defer ? "" : replayText,
            ...(defer ? { replayDeferred: true } : {}),
            ...(term.activityToken ? { activityToken: term.activityToken } : {}),
          });
        }
        clientSubscribed = true;
        return adopted;
      }
      case "readReplay": {
        const { id } = params as { id: string };
        const term = terms.get(id);
        if (!term) return null;
        return { replay: term.scrollback.text(), cursor: term.scrollback.cursor, modes: term.scrollback.modes };
      }
      case "spawn": {
        const p = params as HolderSpawnParams;
        if (terms.size + closing.size >= MAX_HELD_TERMINALS) {
          const recyclable = [...terms.values()].find((t) => !t.info.running);
          if (!recyclable) {
            throw new Error("Too many open terminals");
          }
          closeTerminal(recyclable.info.id, true);
        }
        clearIdleTimer();
        const scrollback = new TerminalScrollback();
        const term: HeldTerminal = {
          info: { ...p.info },
          cwd: p.cwd,
          pty: null,
          pid: null,
          activityToken: p.activityToken ?? p.env.RAMULUS_ACTIVITY_TOKEN ?? null,
          scrollback,
          oscTail: "",
          pendingOutput: [],
          pendingOutputLen: 0,
          flushTimer: null,
          lastEmitAt: 0,
          paused: false,
          exited: Promise.resolve(),
          disposePty: null,
        };
        terms.set(term.info.id, term);
        try {
          await spawnPtyInto(term, p);
        } catch (err) {
          terms.delete(term.info.id);
          refreshIdleTimer();
          throw err;
        }
        clientSubscribed = true;
        return snapshotOf(term);
      }
      case "write": {
        const { id, data } = params as { id: string; data: string };
        const term = terms.get(id);
        if (!term?.pty) return false;
        term.pty.write(data);
        term.info.lastActivityAt = now();
        return true;
      }
      case "resize": {
        const { id, cols, rows } = params as { id: string; cols: number; rows: number };
        const term = terms.get(id);
        if (!term) return false;
        const c = Math.max(2, Math.min(1000, Math.round(cols)));
        const r = Math.max(1, Math.min(1000, Math.round(rows)));
        if (term.info.cols === c && term.info.rows === r) return true;
        term.pty?.resize(c, r);
        term.info = { ...term.info, cols: c, rows: r };
        return true;
      }
      case "signal": {
        const { id, signal } = params as { id: string; signal: "SIGINT" | "SIGTERM" | "SIGKILL" };
        const term = terms.get(id);
        if (!term?.pty) return false;
        if (signal === "SIGINT") {
          term.pty.write("\x03");
          return true;
        }
        try {
          term.pty.kill(signal);
          return true;
        } catch {
          return false;
        }
      }
      case "pause": {
        const { id } = params as { id: string };
        const term = terms.get(id);
        if (!term?.pty || term.paused || typeof term.pty.pause !== "function") return false;
        try {
          term.pty.pause();
          term.paused = true;
          return true;
        } catch {
          return false;
        }
      }
      case "resume": {
        const { id } = params as { id: string };
        const term = terms.get(id);
        if (!term?.pty || !term.paused || typeof term.pty.resume !== "function") return false;
        term.paused = false;
        try {
          term.pty.resume();
          return true;
        } catch {
          return false;
        }
      }
      case "updateMeta": {
        const { id, customTitle, name, activity } = params as {
          id: string;
          customTitle?: string | null;
          name?: string | null;
          activity?: TerminalInfo["activity"];
        };
        const term = terms.get(id);
        if (!term) return null;
        term.info = {
          ...term.info,
          ...(customTitle !== undefined ? { customTitle } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(activity !== undefined ? { activity } : {}),
          updatedAt: now(),
        };
        return snapshotOf(term);
      }
      case "restart": {
        const p = params as HolderRestartParams;
        const term = terms.get(p.id);
        if (!term) return null;
        if (p.activityToken || p.env.RAMULUS_ACTIVITY_TOKEN) {
          term.activityToken = p.activityToken ?? p.env.RAMULUS_ACTIVITY_TOKEN ?? term.activityToken;
        }
        const oldPty = term.pty;
        if (oldPty) {
          term.pty = null;
          term.pid = null;
          term.disposePty?.();
          term.disposePty = null;
          try {
            oldPty.kill();
          } catch {
            // Ignore kill error on already-exited PTY.
          }
        }
        clearPendingOutput(term);
        term.scrollback.reset();
        await spawnPtyInto(term, p);
        return snapshotOf(term);
      }
      case "close": {
        const { id } = params as { id: string };
        return closeTerminal(id, false);
      }
      case "pruneExited": {
        const { maxAgeMs } = (params as { maxAgeMs?: number } | undefined) ?? {};
        return pruneExitedTerminals(maxAgeMs);
      }
      case "shutdown": {
        const { killAll } = (params as { killAll?: boolean } | undefined) ?? {};
        // Reply before tearing down the socket so caller receives acknowledgement.
        setImmediate(() => {
          void shutdownDaemon({ killAll: killAll !== false }).finally(() => {
            options.onIdleExit?.();
          });
        });
        return { shuttingDown: true };
      }
      default:
        throw new Error(`Unsupported PTY holder method: ${method}`);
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
      protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
      nonce: serverNonce,
      holderPid: process.pid,
      startedAt,
    });

    const processLine = async (line: string) => {
      if (!line) return;
      let msg: PtyHolderClientMessage;
      try {
        msg = JSON.parse(line) as PtyHolderClientMessage;
      } catch {
        socket.destroy();
        return;
      }

      if (!authenticated) {
        if (
          msg.type !== "auth" ||
          msg.protocolVersion !== PTY_HOLDER_PROTOCOL_VERSION ||
          typeof msg.clientNonce !== "string" ||
          msg.clientNonce.length < 16 ||
          typeof msg.hostId !== "string" ||
          !msg.hostId ||
          typeof msg.dataEpoch !== "string" ||
          !msg.dataEpoch ||
          typeof msg.instanceId !== "string" ||
          !msg.instanceId ||
          typeof msg.proof !== "string"
        ) {
          writeFrame(socket, { type: "auth_error", code: "bad_auth", message: "Invalid authentication message" });
          socket.end();
          return;
        }
        const expected = computePtyHolderClientProof(options.keyHex, {
          protocolVersion: msg.protocolVersion,
          serverNonce,
          clientNonce: msg.clientNonce,
          hostId: msg.hostId,
          dataEpoch: msg.dataEpoch,
          instanceId: msg.instanceId,
        });
        if (!verifyHexProof(msg.proof, expected)) {
          writeFrame(socket, { type: "auth_error", code: "unauthorized", message: "Authentication failed" });
          socket.end();
          return;
        }
        clearTimeout(authTimer);
        authenticated = true;

        let timelineReset = false;
        if (boundTimeline && (boundTimeline.hostId !== msg.hostId || boundTimeline.dataEpoch !== msg.dataEpoch)) {
          timelineReset = true;
          await killAllTerminals();
        }
        boundTimeline = { hostId: msg.hostId, dataEpoch: msg.dataEpoch };

        // Retire any stale prior Host control connection cleanly WITHOUT killing held PTYs.
        if (activeClient && activeClient !== socket && !activeClient.destroyed) {
          activeClient.destroy();
        }
        activeClient = socket;
        clientSubscribed = false;
        clearIdleTimer();

        const serverProof = computePtyHolderServerProof(options.keyHex, {
          protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
          clientNonce: msg.clientNonce,
          serverNonce,
        });
        writeFrame(socket, {
          type: "auth_ok",
          protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
          holderPid: process.pid,
          startedAt,
          serverProof,
          timelineReset,
        });
        return;
      }

      if (msg.type !== "req" || typeof msg.id !== "string" || typeof msg.method !== "string") {
        return;
      }
      try {
        const result = await handleRequest(msg.method, msg.params);
        writeFrame(socket, { type: "res", id: msg.id, ok: true, result });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        writeFrame(socket, { type: "res", id: msg.id, ok: false, code: "error", error });
      }
    };

    // Serialize frame processing per socket so auth & ordered writes never interleave.
    let chain = Promise.resolve();
    socket.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer, "utf8") > PTY_HOLDER_MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        chain = chain.then(() => processLine(line)).catch(() => {});
        idx = buffer.indexOf("\n");
      }
    });

    const onDisconnect = () => {
      clearTimeout(authTimer);
      if (activeClient === socket) {
        activeClient = null;
        clientSubscribed = false;
        // Resume any PTYs that were paused solely for the departing Host's slow subscribers.
        for (const term of terms.values()) {
          if (term.paused && term.pty && typeof term.pty.resume === "function") {
            term.paused = false;
            try {
              term.pty.resume();
            } catch {
              // Ignore resume errors on closing PTY.
            }
          }
        }
        refreshIdleTimer();
      }
    };
    socket.once("close", onDisconnect);
    socket.once("error", onDisconnect);
  });

  const ipcHandle = await listenAtomicIpcServer({
    endpointPath: options.endpointPath,
    server,
    ...(options.platform ? { platform: options.platform } : {}),
    mode: 0o600,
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
    pruneExitedTerminals();
    if (options.keyFilePath && (!activeClient || activeClient.destroyed) && !existsSync(options.keyFilePath)) {
      void shutdownDaemon({ killAll: true }).finally(() => {
        options.onIdleExit?.();
      });
    }
  }, PRUNE_INTERVAL_MS);
  pruneTimer.unref?.();

  let shutdownPromise: Promise<void> | null = null;
  async function shutdownDaemon(opts: { killAll?: boolean } = {}): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      closed = true;
      clearIdleTimer();
      clearInterval(pruneTimer);
      if (activeClient && !activeClient.destroyed) {
        activeClient.destroy();
        activeClient = null;
      }
      await ipcHandle.close();
      if (pidFilePath) {
        try {
          unlinkSync(pidFilePath);
        } catch {
          // Ignore already removed PID file.
        }
      }
      if (opts.killAll !== false) {
        await killAllTerminals();
      }
    })();
    return shutdownPromise;
  }

  refreshIdleTimer();

  return {
    endpointPath: ipcHandle.endpointPath,
    startedAt,
    activeCount,
    totalCount: () => terms.size,
    close: shutdownDaemon,
  };
}

// ── CLI Entrypoint when spawned directly as the detached PTY Holder daemon ───────────────────────

function parseCliArgs(argv: readonly string[]): {
  endpointPath: string;
  keyFile: string;
  idleExitMs: number;
} {
  const flag = (name: string): string | undefined => {
    const idx = argv.indexOf(`--${name}`);
    if (idx === -1) return undefined;
    const val = argv[idx + 1];
    return val && !val.startsWith("--") ? val : undefined;
  };
  const endpointPath = flag("endpoint");
  const keyFile = flag("key-file");
  if (!endpointPath || !keyFile) {
    throw new Error("PTY holder requires --endpoint <path> and --key-file <path>");
  }
  const rawIdle = flag("idle-exit-ms") ?? process.env.RAMULUS_PTY_HOLDER_IDLE_EXIT_MS;
  const parsedIdle = rawIdle !== undefined ? Number(rawIdle) : DEFAULT_PTY_HOLDER_IDLE_EXIT_MS;
  const idleExitMs =
    Number.isFinite(parsedIdle) && parsedIdle >= 0 ? Math.floor(parsedIdle) : DEFAULT_PTY_HOLDER_IDLE_EXIT_MS;
  return { endpointPath, keyFile, idleExitMs };
}

function isMainEntry(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  return /pty-holder(?:-daemon)?\.(?:[cm]?js|ts)$/.test(invoked);
}

if (isMainEntry()) {
  process.stderr.on("error", () => {});
  const { endpointPath, keyFile, idleExitMs } = parseCliArgs(process.argv.slice(2));
  const keyHex = readPtyHolderKey(keyFile);
  if (!keyHex) {
    console.error(`[pty-holder] Missing or invalid key file: ${keyFile}`);
    process.exit(1);
  }

  let daemon: PtyHolderDaemonHandle | null = null;
  try {
    daemon = await startPtyHolderDaemon({
      endpointPath,
      keyHex,
      keyFilePath: keyFile,
      idleExitMs,
      onIdleExit: () => {
        process.exit(0);
      },
    });
  } catch (err) {
    if (err instanceof IpcEndpointOccupiedError && err.verdict === "live") {
      // Another racing starter already owns the canonical endpoint; exit cleanly.
      process.exit(PTY_HOLDER_EXIT_ENDPOINT_OCCUPIED);
    }
    console.error("[pty-holder] Startup failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const handleSignal = () => {
    void daemon?.close({ killAll: true }).finally(() => process.exit(0));
  };
  process.once("SIGTERM", handleSignal);
  process.once("SIGINT", handleSignal);
}
