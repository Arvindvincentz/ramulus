// Interactive terminals in a Workspace, backed by node-pty.
// Supports monotonic scrollback cursors (zero-duplication SSE reconnect & incremental CLI reads),
// live OSC 0/2 title + OSC 7 cwd tracking, named reusable sessions, ownership metadata,
// atomic restart, signal delivery, exited-session reaping, and Host lifecycle event hooks.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type {
  DoctorCheckItem,
  RuntimeSessionLifecycle,
  RuntimeSessionOwnerKind,
  TerminalActivity,
  TerminalActivityState,
  TerminalBuffer,
  TerminalInfo,
} from "@ramulus/core";
import type { PtyHolderConfiguredMode, PtyHolderStatus } from "@ramulus/host-service/pty-holder";
import {
  EXITED_TERMINAL_TTL_MS,
  type TerminalModes,
  type TerminalReplayResult,
  TerminalScrollback,
  trimScrollback,
} from "@ramulus/host-service/pty-vt";
import type { IPty } from "node-pty";
import { stripHostInternalChildEnv } from "../util/child-env.ts";
import { newId } from "../util/ids.ts";
import { PtyHolderClient, type PtyHolderEvent } from "./pty-holder-client.ts";

export { EXITED_TERMINAL_TTL_MS, TerminalScrollback, trimScrollback };

const require = createRequire(import.meta.url);
const MAX_TERMINALS = 32;
const OSC_TAIL_LIMIT = 512;
const METADATA_DEBOUNCE_MS = 200;
const OUTPUT_COALESCE_MS = 4;
const OUTPUT_COALESCE_MAX_CHARS = 16 * 1024;
const PTY_CLOSE_KILL_GRACE_MS = 1_500;

export class TerminalUnavailableError extends Error {}

export function terminalShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  if (env.SHELL) return env.SHELL;
  if (platform === "win32") return "powershell.exe";
  if (platform === "darwin") return "/bin/zsh";
  return existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
}

export function terminalShellArgs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  // Linux login profiles can discard the portable launcher's PATH, including Node and the bundled tools.
  if (platform === "win32" || (platform === "linux" && env.RAMULUS_PORTABLE_HOST === "1")) return [];
  return ["-l"];
}

function hasUtf8Locale(value: string | undefined): boolean {
  return !!value && /utf-?8/i.test(value);
}

/** Builds a UTF-8 + truecolor PTY environment without overriding an existing UTF-8 locale. */
export function terminalEnv(
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const sanitized = stripHostInternalChildEnv(base, ["RAMULUS_AGENT_TOKEN", "RAMULUS_HOST_SOCKET"]);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sanitized)) {
    if (v !== undefined) env[k] = v;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "Ramulus";
  if (platform !== "win32" && !hasUtf8Locale(env.LC_ALL) && !hasUtf8Locale(env.LC_CTYPE) && !hasUtf8Locale(env.LANG)) {
    env.LANG = "en_US.UTF-8";
  }
  return env;
}

/** Strips ANSI CSI/OSC/single-char escapes and resolves carriage-return / backspace overwrites cleanly. */
export function stripAnsiOutput(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping
  const noAnsi = raw.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, "");
  const lines = noAnsi.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const segs = line.split("\r");
    // Keep the final non-empty carriage-return overwrite segment (or empty if line was blank).
    let resolved = "";
    for (const seg of segs) {
      if (seg.length > 0) resolved = seg;
    }
    if (resolved.includes("\b")) {
      const chars: string[] = [];
      for (const ch of resolved) {
        if (ch === "\b") chars.pop();
        else chars.push(ch);
      }
      resolved = chars.join("");
    }
    out.push(resolved);
  }
  return out.join("\n");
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

export type TerminalStreamMessage =
  | { type: "data"; data: string; cursor: number }
  | { type: "exit"; exitCode: number | null; cursor: number };

type Listener = (m: TerminalStreamMessage) => void;

export type TerminalChangeEvent =
  | { kind: "upserted"; terminal: TerminalInfo }
  | { kind: "removed"; terminalId: string };

export interface TerminalCreateOptions {
  cols: number;
  rows: number;
  name?: string | null | undefined;
  customTitle?: string | null | undefined;
  command?: string | null | undefined;
  ownerKind?: RuntimeSessionOwnerKind | undefined;
  agentId?: string | null | undefined;
  lifecycle?: RuntimeSessionLifecycle | undefined;
  reuse?: boolean | undefined;
}

export interface TerminalsHolderOptions {
  mode?: PtyHolderConfiguredMode;
  serviceDir: string;
  hostId: string;
  dataEpoch: string;
  instanceId: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  entryPath?: string;
  tmpRoot?: string;
  idleExitMs?: number;
  /** Optional filter applied when adopting surviving terminals from a previous Host instance. */
  isWorkspaceValid?: (workspaceId: string) => boolean;
}

export interface TerminalsOptions {
  now?: () => number;
  onChange?: (event: TerminalChangeEvent) => void;
  holder?: TerminalsHolderOptions;
  /** Optional loopback base URL (e.g. `http://127.0.0.1:4317`) for opt-in terminal activity hook callbacks. */
  getActivityBaseUrl?: () => string | null;
}

interface Term {
  info: TerminalInfo;
  cwd: string;
  pty: IPty | null;
  heldByHolder: boolean;
  holderPid: number | null;
  activityToken: string;
  scrollback: TerminalScrollback;
  readonly buffer: string;
  listeners: Set<Listener>;
  exited: Promise<void>;
  oscTail: string;
  metaTimer: NodeJS.Timeout | null;
  pendingOutput: string[];
  pendingOutputLen: number;
  flushTimer: NodeJS.Timeout | null;
  lastEmitAt: number;
  backpressureTokens: Set<symbol>;
  paused: boolean;
  sizeOwnerId: string | null;
  sizeOwnerUpdatedAt: number;
  disposePty: (() => void) | null;
}

/**
 * node-pty 1.1.0's macOS prebuild ships `spawn-helper` without the executable bit, which makes
 * every spawn fail with "posix_spawnp failed". Restore the bit once before the first spawn.
 */
function ensureSpawnHelper() {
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

function normalizeName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 80);
}

function normalizeCustomTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 160);
}

export class Terminals {
  private readonly terms = new Map<string, Term>();
  private readonly closing = new Set<Term>();
  private readonly now: () => number;
  private onChange: ((event: TerminalChangeEvent) => void) | null;
  private readonly holderOptions: TerminalsHolderOptions | null;
  private readonly getActivityBaseUrl: (() => string | null) | null;
  private readonly configuredHolderMode: PtyHolderConfiguredMode;
  private holderClient: PtyHolderClient | null = null;
  private holderInitPromise: Promise<PtyHolderStatus> | null = null;
  private holderFallbackReason: string | null = null;
  private adoptedCount = 0;
  private helperChecked = false;
  private closed = false;

  constructor(options: TerminalsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onChange = options.onChange ?? null;
    this.holderOptions = options.holder ?? null;
    this.getActivityBaseUrl = options.getActivityBaseUrl ?? null;
    this.configuredHolderMode = options.holder ? (options.holder.mode ?? "auto") : "off";
    if (this.configuredHolderMode === "off" && options.holder) {
      this.holderFallbackReason = "disabled_by_config";
    }
  }

  private getOrCreateHolderClient(): PtyHolderClient | null {
    if (!this.holderOptions || this.configuredHolderMode !== "auto") return null;
    if (!this.holderClient) {
      this.holderClient = new PtyHolderClient({
        serviceDir: this.holderOptions.serviceDir,
        hostId: this.holderOptions.hostId,
        dataEpoch: this.holderOptions.dataEpoch,
        instanceId: this.holderOptions.instanceId,
        ...(this.holderOptions.env ? { env: this.holderOptions.env } : {}),
        ...(this.holderOptions.platform ? { platform: this.holderOptions.platform } : {}),
        ...(this.holderOptions.entryPath ? { entryPath: this.holderOptions.entryPath } : {}),
        ...(this.holderOptions.tmpRoot ? { tmpRoot: this.holderOptions.tmpRoot } : {}),
        ...(this.holderOptions.idleExitMs !== undefined ? { idleExitMs: this.holderOptions.idleExitMs } : {}),
        onEvent: (event) => this.handleHolderEvent(event),
        onDisconnect: (reason) => this.handleHolderDisconnect(reason),
      });
    }
    return this.holderClient;
  }

  private handleHolderEvent(event: PtyHolderEvent): void {
    const term = this.terms.get(event.id);
    if (!term || !term.heldByHolder) return;
    if (event.event === "data") {
      if (!event.data) return;
      term.scrollback.append(event.data);
      const cursor = Math.max(term.scrollback.cursor, event.cursor);
      term.info.lastActivityAt = event.lastActivityAt;
      term.info.cursor = cursor;
      for (const l of term.listeners) l({ type: "data", data: event.data, cursor });
      return;
    }
    if (event.event === "meta") {
      term.info = {
        ...term.info,
        ...(event.oscTitle !== undefined ? { oscTitle: event.oscTitle } : {}),
        ...(event.cwd !== undefined ? { cwd: event.cwd } : {}),
        updatedAt: event.updatedAt,
      };
      this.scheduleMetadataEmit(term);
      return;
    }
    if (event.event === "exit") {
      this.clearBackpressure(term);
      term.info = {
        ...term.info,
        running: false,
        exitCode: event.exitCode,
        exitedAt: event.exitedAt,
        updatedAt: event.exitedAt,
        lastActivityAt: event.exitedAt,
        cursor: Math.max(term.scrollback.cursor, event.cursor),
      };
      term.holderPid = null;
      if (term.metaTimer) {
        clearTimeout(term.metaTimer);
        term.metaTimer = null;
      }
      const cursor = term.info.cursor ?? term.scrollback.cursor;
      for (const l of term.listeners) l({ type: "exit", exitCode: event.exitCode, cursor });
      term.listeners.clear();
      if (this.terms.get(term.info.id) === term) {
        this.emitChange({ kind: "upserted", terminal: this.snapshotInfo(term) });
      }
      return;
    }
    if (event.event === "removed") {
      if (term.metaTimer) {
        clearTimeout(term.metaTimer);
        term.metaTimer = null;
      }
      this.terms.delete(event.id);
      this.emitChange({ kind: "removed", terminalId: event.id });
    }
  }

  private handleHolderDisconnect(reason: string): void {
    if (this.closed) return;
    const exitTs = this.now();
    for (const term of this.terms.values()) {
      if (!term.heldByHolder || !term.info.running) continue;
      term.backpressureTokens.clear();
      term.paused = false;
      term.holderPid = null;
      term.info = {
        ...term.info,
        running: false,
        exitCode: null,
        exitedAt: exitTs,
        updatedAt: exitTs,
        lastActivityAt: exitTs,
        cursor: term.scrollback.cursor,
      };
      if (term.metaTimer) {
        clearTimeout(term.metaTimer);
        term.metaTimer = null;
      }
      const cursor = term.scrollback.cursor;
      for (const l of term.listeners) l({ type: "exit", exitCode: null, cursor });
      term.listeners.clear();
      this.emitChange({ kind: "upserted", terminal: this.snapshotInfo(term) });
    }
    this.holderFallbackReason = `holder_disconnected:${reason}`;
  }

  /**
   * Probes for an already-running PTY Holder at Host startup and adopts any surviving terminals
   * without spawning an idle daemon when none exists yet.
   */
  initHolder(): Promise<PtyHolderStatus> {
    if (this.holderInitPromise) return this.holderInitPromise;
    this.holderInitPromise = this.initHolderInternal().catch((err) => {
      this.holderFallbackReason = err instanceof Error ? err.message : String(err);
      return this.holderStatus();
    });
    return this.holderInitPromise;
  }

  private async initHolderInternal(): Promise<PtyHolderStatus> {
    const client = this.getOrCreateHolderClient();
    if (!client) return this.holderStatus();
    const attached = await client.connectIfRunning();
    if (!attached) return this.holderStatus();

    const adopted = await client.adoptAll();
    this.holderFallbackReason = null;
    for (const item of adopted) {
      const info = item.snapshot.info;
      if (this.holderOptions?.isWorkspaceValid && !this.holderOptions.isWorkspaceValid(info.workspaceId)) {
        client.closeTerminal(info.id);
        continue;
      }
      if (this.terms.has(info.id)) continue;
      let replayText = item.replay;
      let replayCursor = item.snapshot.cursor;
      let replayModes = item.snapshot.modes;
      if (item.replayDeferred) {
        const fetched = await client.readReplay(info.id).catch(() => null);
        if (fetched) {
          replayText = fetched.replay;
          replayCursor = fetched.cursor;
          replayModes = fetched.modes ?? replayModes;
        }
      }
      const scrollback = new TerminalScrollback();
      scrollback.hydrate(replayText, replayCursor, replayModes);
      const term: Term = {
        info: { ...info, cursor: scrollback.cursor },
        cwd: info.cwd ?? process.cwd(),
        pty: null,
        heldByHolder: true,
        holderPid: item.snapshot.pid,
        // Preserve the original per-terminal hook secret injected into the surviving PTY environment.
        activityToken: item.activityToken || randomBytes(24).toString("hex"),
        scrollback,
        get buffer() {
          return scrollback.text();
        },
        listeners: new Set(),
        exited: Promise.resolve(),
        oscTail: "",
        metaTimer: null,
        pendingOutput: [],
        pendingOutputLen: 0,
        flushTimer: null,
        lastEmitAt: info.lastActivityAt ?? this.now(),
        backpressureTokens: new Set(),
        paused: false,
        sizeOwnerId: null,
        sizeOwnerUpdatedAt: 0,
        disposePty: null,
      };
      this.terms.set(info.id, term);
      this.adoptedCount += 1;
      this.emitChange({ kind: "upserted", terminal: this.snapshotInfo(term) });
    }
    return this.holderStatus();
  }

  holderStatus(): PtyHolderStatus {
    const activeHolder =
      this.configuredHolderMode === "auto" && this.holderOptions !== null && this.holderFallbackReason === null;
    const connected = Boolean(this.holderClient?.isConnected());
    return {
      mode: activeHolder ? "holder" : "in-process",
      configuredMode: this.configuredHolderMode,
      connected,
      holderPid: connected ? (this.holderClient?.holderPid ?? null) : null,
      protocolVersion: connected ? (this.holderClient?.protocolVersion ?? null) : null,
      endpointPath: this.holderClient?.endpointPath ?? null,
      adoptedCount: this.adoptedCount,
      fallbackReason: this.holderFallbackReason,
    };
  }

  /** True when terminals are managed by a healthy persistent PTY Holder rather than Host-in-process. */
  isPersistent(): boolean {
    return this.holderStatus().mode === "holder";
  }

  /** Diagnostics check surfaced by `GET /api/system/doctor`. */
  toDoctorCheck(): DoctorCheckItem {
    const status = this.holderStatus();
    if (status.mode === "holder") {
      const detail = status.connected
        ? `holder v${status.protocolVersion ?? 1} · pid ${status.holderPid ?? "?"}${status.adoptedCount > 0 ? ` · adopted ${status.adoptedCount}` : ""}`
        : "holder ready (lazy start on first terminal)";
      return {
        id: "runtime.pty_holder",
        category: "runtime",
        status: "ok",
        code: "runtime.pty_holder.active",
        detail,
        action: null,
        runtimeId: null,
      };
    }
    return {
      id: "runtime.pty_holder",
      category: "runtime",
      status: status.configuredMode === "off" ? "ok" : "warn",
      code: status.configuredMode === "off" ? "runtime.pty_holder.disabled" : "runtime.pty_holder.fallback",
      detail:
        status.configuredMode === "off"
          ? "in-process (RAMULUS_PTY_HOLDER=off)"
          : `in-process fallback (${status.fallbackReason ?? "unavailable"})`,
      action: null,
      runtimeId: null,
    };
  }

  setChangeListener(listener: ((event: TerminalChangeEvent) => void) | null): void {
    this.onChange = listener;
  }

  private emitChange(event: TerminalChangeEvent): void {
    try {
      this.onChange?.(event);
    } catch {
      // Never let observer callbacks crash PTY I/O.
    }
  }

  private scheduleMetadataEmit(term: Term): void {
    if (term.metaTimer) return;
    term.metaTimer = setTimeout(() => {
      term.metaTimer = null;
      if (this.terms.get(term.info.id) !== term) return;
      this.emitChange({ kind: "upserted", terminal: this.snapshotInfo(term) });
    }, METADATA_DEBOUNCE_MS);
    term.metaTimer.unref?.();
  }

  private flushPendingOutput(term: Term): void {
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
    const now = this.now();
    term.lastEmitAt = now;
    term.info.lastActivityAt = now;
    term.info.cursor = cursor;
    this.scanOscMetadata(term, data);
    for (const l of term.listeners) l({ type: "data", data, cursor });
  }

  private clearPendingOutput(term: Term): void {
    if (term.flushTimer) {
      clearTimeout(term.flushTimer);
      term.flushTimer = null;
    }
    term.pendingOutput.length = 0;
    term.pendingOutputLen = 0;
  }

  private clearBackpressure(term: Term): void {
    term.backpressureTokens.clear();
    if (term.paused) {
      term.paused = false;
      if (term.heldByHolder) {
        this.holderClient?.resume(term.info.id);
        return;
      }
      try {
        if (term.pty && typeof term.pty.resume === "function") term.pty.resume();
      } catch {
        // Ignore resume errors on already-closing PTY.
      }
    }
  }

  /** Reference-counted flow control so slow subscribers pause the underlying PTY without dropping output. */
  setBackpressure(id: string, token: symbol, paused: boolean): void {
    const term = this.terms.get(id);
    if (!term || (!term.pty && !term.heldByHolder)) return;
    if (paused) {
      term.backpressureTokens.add(token);
      if (!term.paused) {
        if (term.heldByHolder) {
          if (this.holderClient?.pause(id)) term.paused = true;
          return;
        }
        if (term.pty && typeof term.pty.pause === "function") {
          term.paused = true;
          try {
            term.pty.pause();
          } catch {
            term.paused = false;
          }
        }
      }
      return;
    }
    if (!term.backpressureTokens.delete(token)) return;
    if (term.backpressureTokens.size === 0 && term.paused) {
      term.paused = false;
      if (term.heldByHolder) {
        this.holderClient?.resume(id);
        return;
      }
      if (term.pty && typeof term.pty.resume === "function") {
        try {
          term.pty.resume();
        } catch {
          // Ignore resume errors on exiting PTY.
        }
      }
    }
  }

  private snapshotInfo(term: Term): TerminalInfo {
    this.flushPendingOutput(term);
    return {
      ...term.info,
      cursor: term.scrollback.cursor,
    };
  }

  private scanOscMetadata(term: Term, chunk: string): void {
    // Only scan when an OSC introducer is present in the tail or incoming chunk.
    const combined = term.oscTail ? term.oscTail + chunk : chunk;
    if (!combined.includes("\x1b]")) {
      term.oscTail = chunk.endsWith("\x1b") ? "\x1b" : "";
      return;
    }
    let dirty = false;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: OSC sequence parsing for title & cwd
    const oscRe = /\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let lastEnd = 0;
    for (const match of combined.matchAll(oscRe)) {
      const code = match[1];
      const payload = match[2] ?? "";
      lastEnd = (match.index ?? 0) + match[0].length;
      if (code === "0" || code === "2") {
        const nextTitle = cleanOscTitle(payload);
        if (nextTitle && nextTitle !== term.info.oscTitle) {
          term.info = { ...term.info, oscTitle: nextTitle, updatedAt: this.now() };
          dirty = true;
        }
      } else if (code === "7") {
        const nextCwd = parseOsc7Cwd(payload);
        if (nextCwd && nextCwd !== term.info.cwd) {
          term.info = { ...term.info, cwd: nextCwd, updatedAt: this.now() };
          dirty = true;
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
    if (dirty) this.scheduleMetadataEmit(term);
  }

  private async spawnPtyInto(
    term: Term,
    cwd: string,
    cols: number,
    rows: number,
    command?: string | null,
  ): Promise<void> {
    const { spawn } = (await import("node-pty")) as typeof import("node-pty");
    if (this.closed) throw new TerminalUnavailableError("Host is shutting down");
    if (!this.helperChecked) {
      ensureSpawnHelper();
      this.helperChecked = true;
    }
    const shell = terminalShell(process.env, process.platform);
    const pty = spawn(shell, terminalShellArgs(process.env, process.platform), {
      name: "xterm-256color",
      cwd,
      cols: Math.max(2, cols),
      rows: Math.max(2, rows),
      env: this.buildSpawnEnv(term, process.env, process.platform),
    });
    const ts = this.now();
    term.pty = pty;
    term.cwd = cwd;
    term.oscTail = "";
    term.info = {
      ...term.info,
      title: shell.split(/[\\/]/).at(-1) ?? "shell",
      cwd,
      cols: Math.max(2, cols),
      rows: Math.max(2, rows),
      running: true,
      exitCode: null,
      exitedAt: null,
      updatedAt: ts,
      lastActivityAt: ts,
      ...(command !== undefined ? { command: command?.trim() || null } : {}),
    };
    let onExit: () => void = () => {};
    term.exited = new Promise<void>((resolve) => {
      onExit = resolve;
    });
    const output = pty.onData((data) => {
      if (!data) return;
      term.pendingOutput.push(data);
      term.pendingOutputLen += data.length;
      const now = this.now();
      // Leading-edge immediate emit keeps interactive keystroke echo at 0ms extra delay,
      // while coalescing rapid TUI / stdout bursts into <= 4ms or 16 KiB batches.
      const quiet = term.flushTimer === null && now - term.lastEmitAt >= OUTPUT_COALESCE_MS;
      if (quiet || term.pendingOutputLen >= OUTPUT_COALESCE_MAX_CHARS) {
        this.flushPendingOutput(term);
        return;
      }
      if (!term.flushTimer) {
        term.flushTimer = setTimeout(() => {
          term.flushTimer = null;
          if (this.terms.get(term.info.id) !== term) return;
          this.flushPendingOutput(term);
        }, OUTPUT_COALESCE_MS);
        term.flushTimer.unref?.();
      }
    });
    const exit = pty.onExit(({ exitCode }) => {
      if (term.pty !== pty) {
        output.dispose();
        exit.dispose();
        onExit();
        return;
      }
      this.flushPendingOutput(term);
      this.clearBackpressure(term);
      const exitTs = this.now();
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
      term.disposePty = null;
      this.closing.delete(term);
      output.dispose();
      exit.dispose();
      if (term.metaTimer) {
        clearTimeout(term.metaTimer);
        term.metaTimer = null;
      }
      onExit();
      const cursor = term.scrollback.cursor;
      for (const l of term.listeners) l({ type: "exit", exitCode, cursor });
      term.listeners.clear();
      if (this.terms.get(term.info.id) === term) {
        this.emitChange({ kind: "upserted", terminal: this.snapshotInfo(term) });
      }
    });
    term.disposePty = () => {
      output.dispose();
      exit.dispose();
    };
    if (command?.trim()) {
      // ConPTY needs the Enter key, not just a line feed, to submit initial input.
      pty.write(`${command.trim()}${process.platform === "win32" ? "\r" : "\n"}`);
    }
  }

  findByName(workspaceId: string, name: string, options: { runningOnly?: boolean } = {}): TerminalInfo | null {
    const needle = name.trim().toLowerCase();
    if (!needle) return null;
    for (const term of this.terms.values()) {
      if (term.info.workspaceId !== workspaceId) continue;
      if (options.runningOnly && !term.info.running) continue;
      if (term.info.name?.toLowerCase() === needle) return this.snapshotInfo(term);
    }
    return null;
  }

  async create(
    workspaceId: string,
    cwd: string,
    options: TerminalCreateOptions,
    signal?: AbortSignal,
  ): Promise<TerminalInfo> {
    signal?.throwIfAborted();
    const normalizedName = normalizeName(options.name);
    if (options.reuse && normalizedName) {
      const existing = this.findByName(workspaceId, normalizedName, { runningOnly: true });
      if (existing) return existing;
    }

    const useHolder = this.configuredHolderMode === "auto" && this.holderOptions !== null;
    if (!useHolder) {
      const { spawn: _check } = (await import("node-pty")) as typeof import("node-pty");
      void _check;
    }
    // Recheck after async checks so shutdown and concurrent creates cannot race admission.
    signal?.throwIfAborted();
    if (this.closed) throw new TerminalUnavailableError("Host is shutting down");
    let recyclable: Term | undefined;
    if (this.terms.size + this.closing.size >= MAX_TERMINALS) {
      recyclable = [...this.terms.values()].find((t) => !t.info.running);
      if (!recyclable) throw new TerminalUnavailableError("Too many open terminals");
    }

    const ts = this.now();
    const id = newId("term");
    const scrollback = new TerminalScrollback();
    const initialInfo: TerminalInfo = {
      id,
      workspaceId,
      title: "shell",
      customTitle: normalizeCustomTitle(options.customTitle),
      oscTitle: null,
      name: normalizedName,
      cwd,
      command: options.command?.trim() || null,
      ownerKind: options.ownerKind ?? "user",
      agentId: options.agentId ?? null,
      lifecycle: options.lifecycle ?? "workspace",
      running: true,
      exitCode: null,
      cols: Math.max(2, options.cols),
      rows: Math.max(2, options.rows),
      cursor: 0,
      createdAt: ts,
      updatedAt: ts,
      lastActivityAt: ts,
      exitedAt: null,
    };
    const term: Term = {
      info: initialInfo,
      cwd,
      pty: null,
      heldByHolder: false,
      holderPid: null,
      activityToken: randomBytes(24).toString("hex"),
      scrollback,
      get buffer() {
        return scrollback.text();
      },
      listeners: new Set(),
      exited: Promise.resolve(),
      oscTail: "",
      metaTimer: null,
      pendingOutput: [],
      pendingOutputLen: 0,
      flushTimer: null,
      lastEmitAt: 0,
      backpressureTokens: new Set(),
      paused: false,
      sizeOwnerId: null,
      sizeOwnerUpdatedAt: 0,
      disposePty: null,
    };
    if (recyclable) {
      if (recyclable.heldByHolder) this.holderClient?.closeTerminal(recyclable.info.id);
      this.terms.delete(recyclable.info.id);
      this.emitChange({ kind: "removed", terminalId: recyclable.info.id });
    }
    this.terms.set(id, term);
    try {
      let spawnedViaHolder = false;
      const client = this.getOrCreateHolderClient();
      if (client) {
        const baseEnv = this.holderOptions?.env ?? process.env;
        const plat = this.holderOptions?.platform ?? process.platform;
        const shell = terminalShell(baseEnv, plat);
        const args = terminalShellArgs(baseEnv, plat);
        const env = this.buildSpawnEnv(term, baseEnv, plat);
        try {
          await client.ensureConnected();
          term.heldByHolder = true;
          const snapshot = await client.spawn({
            info: initialInfo,
            cwd,
            cols: options.cols,
            rows: options.rows,
            shell,
            args,
            env,
            command: options.command ?? null,
            activityToken: term.activityToken,
          });
          term.holderPid = snapshot.pid;
          // Preserve exit state if an immediate exit event arrived in-flight while awaiting spawn RPC.
          if (term.info.running) {
            term.info = {
              ...snapshot.info,
              cursor: Math.max(term.scrollback.cursor, snapshot.cursor),
            };
          }
          this.holderFallbackReason = null;
          spawnedViaHolder = true;
        } catch (err) {
          term.heldByHolder = false;
          const reason = err instanceof Error ? err.message : String(err);
          if (reason === "Too many open terminals") {
            throw new TerminalUnavailableError(reason);
          }
          if (this.holderFallbackReason !== reason) {
            console.warn(`[host] PTY holder unavailable (${reason}); falling back to in-process PTYs`);
          }
          this.holderFallbackReason = reason;
        }
      }
      if (!spawnedViaHolder) {
        await this.spawnPtyInto(term, cwd, options.cols, options.rows, options.command);
      }
    } catch (err) {
      this.terms.delete(id);
      throw err;
    }
    if (signal?.aborted) {
      this.close(id);
      signal.throwIfAborted();
    }
    const snap = this.snapshotInfo(term);
    this.emitChange({ kind: "upserted", terminal: snap });
    return snap;
  }

  get(id: string): Term | null {
    return this.terms.get(id) ?? null;
  }

  info(id: string): TerminalInfo | null {
    const term = this.terms.get(id);
    return term ? this.snapshotInfo(term) : null;
  }

  list(workspaceId?: string): TerminalInfo[] {
    const out: TerminalInfo[] = [];
    for (const term of this.terms.values()) {
      if (!workspaceId || term.info.workspaceId === workspaceId) out.push(this.snapshotInfo(term));
    }
    return out;
  }

  rename(id: string, patch: { customTitle?: string | null; name?: string | null }): TerminalInfo | null {
    const term = this.terms.get(id);
    if (!term) return null;
    const customTitle = patch.customTitle !== undefined ? normalizeCustomTitle(patch.customTitle) : undefined;
    const name = patch.name !== undefined ? normalizeName(patch.name) : undefined;
    term.info = {
      ...term.info,
      ...(customTitle !== undefined ? { customTitle } : {}),
      ...(name !== undefined ? { name } : {}),
      updatedAt: this.now(),
    };
    if (term.heldByHolder) {
      this.holderClient?.updateMeta(id, {
        ...(customTitle !== undefined ? { customTitle } : {}),
        ...(name !== undefined ? { name } : {}),
      });
    }
    const snap = this.snapshotInfo(term);
    this.emitChange({ kind: "upserted", terminal: snap });
    return snap;
  }

  async restart(
    id: string,
    options: { cols?: number; rows?: number; command?: string | null } = {},
  ): Promise<TerminalInfo | null> {
    const term = this.terms.get(id);
    if (!term) return null;
    const cols = options.cols ?? term.info.cols ?? 120;
    const rows = options.rows ?? term.info.rows ?? 32;
    const nextCmd = options.command !== undefined ? options.command : term.info.command;

    if (term.heldByHolder && this.holderClient) {
      const baseEnv = this.holderOptions?.env ?? process.env;
      const plat = this.holderOptions?.platform ?? process.platform;
      const shell = terminalShell(baseEnv, plat);
      const args = terminalShellArgs(baseEnv, plat);
      const env = this.buildSpawnEnv(term, baseEnv, plat);
      try {
        await this.holderClient.ensureConnected();
        const snapshot = await this.holderClient.restart({
          id,
          cwd: term.cwd,
          cols,
          rows,
          shell,
          args,
          env,
          command: nextCmd ?? null,
          activityToken: term.activityToken,
        });
        if (snapshot) {
          this.clearPendingOutput(term);
          this.clearBackpressure(term);
          term.scrollback.reset();
          term.holderPid = snapshot.pid;
          term.info = { ...snapshot.info, cursor: Math.max(term.scrollback.cursor, snapshot.cursor) };
          const snap = this.snapshotInfo(term);
          this.emitChange({ kind: "upserted", terminal: snap });
          return snap;
        }
        // Terminal was missing/pruned in Holder — drop holder flag cleanly before in-process fallback.
        term.heldByHolder = false;
        term.holderPid = null;
      } catch (err) {
        this.holderFallbackReason = err instanceof Error ? err.message : String(err);
        term.heldByHolder = false;
        term.holderPid = null;
      }
    }

    const oldPty = term.pty;
    if (oldPty) {
      term.pty = null;
      term.disposePty?.();
      term.disposePty = null;
      try {
        oldPty.kill();
      } catch {
        // Ignore kill error on already-exited PTY.
      }
    }
    this.clearPendingOutput(term);
    this.clearBackpressure(term);
    term.scrollback.reset();
    await this.spawnPtyInto(term, term.cwd, cols, rows, nextCmd);
    const snap = this.snapshotInfo(term);
    this.emitChange({ kind: "upserted", terminal: snap });
    return snap;
  }

  private buildSpawnEnv(term: Term, baseEnv: NodeJS.ProcessEnv, plat: NodeJS.Platform): Record<string, string> {
    const env = terminalEnv(baseEnv, plat);
    env.RAMULUS_TERMINAL_ID = term.info.id;
    env.RAMULUS_ACTIVITY_TOKEN = term.activityToken;
    const baseUrl = this.getActivityBaseUrl?.()?.replace(/\/+$/, "");
    if (baseUrl) {
      env.RAMULUS_ACTIVITY_URL = `${baseUrl}/api/terminals/${encodeURIComponent(term.info.id)}/activity`;
    }
    return env;
  }

  /** Constant-time verification of a per-terminal activity hook token. */
  verifyActivityToken(id: string, candidate: string): boolean {
    const term = this.terms.get(id);
    if (!term || !candidate || candidate.length !== term.activityToken.length) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(term.activityToken, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Returns the per-terminal activity token (for internal diagnostics/tests only). */
  getActivityToken(id: string): string | null {
    return this.terms.get(id)?.activityToken ?? null;
  }

  /** Updates coarse interactive agent activity state (`running` / `needs-input` / `idle`) for a terminal. */
  reportActivity(
    id: string,
    input: { state: TerminalActivityState; source?: string | null | undefined; summary?: string | null | undefined },
  ): TerminalInfo | null {
    const term = this.terms.get(id);
    if (!term || !term.info.running) return null;
    const prev = term.info.activity ?? null;
    const ts = this.now();
    const wasBusy = prev?.state === "running" || prev?.state === "needs-input";
    const nextUnread =
      input.state === "needs-input" ? true : input.state === "idle" ? wasBusy || Boolean(prev?.unread) : false;
    const cleanSource = input.source?.trim().slice(0, 40) || prev?.source || null;
    const cleanSummary =
      input.summary !== undefined ? input.summary?.trim().slice(0, 160) || null : (prev?.summary ?? null);
    const nextActivity: TerminalActivity = {
      state: input.state,
      ...(cleanSource ? { source: cleanSource } : {}),
      ...(cleanSummary ? { summary: cleanSummary } : {}),
      updatedAt: ts,
      unread: nextUnread,
    };
    term.info = {
      ...term.info,
      activity: nextActivity,
      updatedAt: ts,
      lastActivityAt: ts,
    };
    if (term.heldByHolder) {
      this.holderClient?.updateMeta(id, { activity: nextActivity });
    }
    const snap = this.snapshotInfo(term);
    this.emitChange({ kind: "upserted", terminal: snap });
    return snap;
  }

  /** Clears the terminal's unread attention badge when the user focuses or interacts with the tab. */
  markActivityRead(id: string): TerminalInfo | null {
    const term = this.terms.get(id);
    if (!term) return null;
    const prev = term.info.activity;
    if (!prev || !prev.unread) return this.snapshotInfo(term);
    const ts = this.now();
    const nextActivity = { ...prev, unread: false };
    term.info = {
      ...term.info,
      activity: nextActivity,
      updatedAt: ts,
    };
    if (term.heldByHolder) {
      this.holderClient?.updateMeta(id, { activity: nextActivity });
    }
    const snap = this.snapshotInfo(term);
    this.emitChange({ kind: "upserted", terminal: snap });
    return snap;
  }

  private clearBusyActivityOnInterrupt(term: Term): void {
    const prev = term.info.activity;
    if (!prev || (prev.state !== "running" && prev.state !== "needs-input")) return;
    const ts = this.now();
    const nextActivity: TerminalActivity = {
      state: "idle",
      ...(prev.source ? { source: prev.source } : {}),
      updatedAt: ts,
      unread: false,
    };
    term.info = {
      ...term.info,
      activity: nextActivity,
      updatedAt: ts,
    };
    if (term.heldByHolder) {
      this.holderClient?.updateMeta(term.info.id, { activity: nextActivity });
    }
    this.emitChange({ kind: "upserted", terminal: this.snapshotInfo(term) });
  }

  sendSignal(id: string, signal: "SIGINT" | "SIGTERM" | "SIGKILL"): boolean {
    const term = this.terms.get(id);
    if (!term) return false;
    if (signal === "SIGINT") this.clearBusyActivityOnInterrupt(term);
    if (term.heldByHolder) {
      if (!term.info.running) return false;
      return this.holderClient?.signal(id, signal) ?? false;
    }
    if (!term.pty) return false;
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

  readBuffer(
    id: string,
    options: { tailLines?: number; stripAnsi?: boolean; since?: number } = {},
  ): TerminalBuffer | null {
    const term = this.terms.get(id);
    if (!term) return null;
    this.flushPendingOutput(term);
    let text = options.since !== undefined ? term.scrollback.sliceSince(options.since) : term.buffer;
    if (options.stripAnsi) {
      text = stripAnsiOutput(text);
    }
    const allLines = text.split(/\r?\n/);
    const totalLines = allLines.length;
    const limit = options.tailLines && options.tailLines > 0 ? options.tailLines : totalLines;
    const sliced = limit < totalLines ? allLines.slice(-limit) : allLines;
    const snap = this.snapshotInfo(term);
    return {
      info: snap,
      text: sliced.join("\n"),
      truncated: limit < totalLines,
      cursor: snap.cursor,
    };
  }

  activeCount(): number {
    let count = 0;
    for (const term of this.terms.values()) {
      if (term.info.running) count++;
    }
    return count;
  }

  /** Running terminals that will NOT survive a Host restart (i.e. in-process fallback PTYs). */
  nonPersistentActiveCount(): number {
    // Always consult `activeCount()` first so an unreadable terminal inventory fails closed.
    const total = this.activeCount();
    if (total === 0) return 0;
    let count = 0;
    for (const term of this.terms.values()) {
      if (term.info.running && !term.heldByHolder) count++;
    }
    return count;
  }

  /** Returns the active VT mode snapshot for a terminal (if found). */
  getModes(id: string): TerminalModes | null {
    const term = this.terms.get(id);
    if (!term) return null;
    this.flushPendingOutput(term);
    return term.scrollback.modes;
  }

  /** Builds a query-sanitized replay payload with DEC/xterm/kitty mode rehydration when needed. */
  readReplay(id: string, since?: number): TerminalReplayResult | null {
    const term = this.terms.get(id);
    if (!term) return null;
    this.flushPendingOutput(term);
    return term.scrollback.readReplay(since);
  }

  /** Replays query-sanitized scrollback (+ mode rehydration on full attach), then streams live output. */
  attach(id: string, l: Listener, options: { since?: number } = {}): () => void {
    const t = this.terms.get(id);
    if (!t) throw new Error("terminal not found");
    this.flushPendingOutput(t);
    const replay = t.scrollback.readReplay(options.since);
    const combined = replay.rehydratePrefix ? `${replay.rehydratePrefix}${replay.data}` : replay.data;
    if (combined) l({ type: "data", data: combined, cursor: replay.cursor });
    if (t.info.running) t.listeners.add(l);
    else l({ type: "exit", exitCode: t.info.exitCode, cursor: replay.cursor });
    return () => t.listeners.delete(l);
  }

  /** Transfers multi-device PTY size ownership to `clientId` (e.g. on user focus or keyboard input). */
  claimSize(id: string, clientId: string): boolean {
    const term = this.terms.get(id);
    if (!term || !clientId) return false;
    term.sizeOwnerId = clientId;
    term.sizeOwnerUpdatedAt = this.now();
    return true;
  }

  /** Releases size ownership when the owning client disconnects so remaining viewers can seamlessly take over. */
  releaseSizeOwner(id: string, clientId: string): void {
    const term = this.terms.get(id);
    if (!term || !clientId) return;
    if (term.sizeOwnerId === clientId) {
      term.sizeOwnerId = null;
      term.sizeOwnerUpdatedAt = this.now();
    }
  }

  /** Returns the current size owner client ID (or null if unclaimed). */
  getSizeOwner(id: string): string | null {
    return this.terms.get(id)?.sizeOwnerId ?? null;
  }

  write(id: string, data: string): boolean {
    const term = this.terms.get(id);
    if (!term) return false;
    // Standalone Ctrl-C (`\x03`) or Escape (`\x1b`) clears stuck interactive terminal-agent status.
    if (data === "\x03" || data === "\x1b") {
      this.clearBusyActivityOnInterrupt(term);
    }
    if (term.heldByHolder) {
      if (!term.info.running) return false;
      const sent = this.holderClient?.write(id, data) ?? false;
      if (sent) term.info.lastActivityAt = this.now();
      return sent;
    }
    const pty = term.pty;
    if (!pty) return false;
    pty.write(data);
    term.info.lastActivityAt = this.now();
    return true;
  }

  resize(
    id: string,
    cols: number,
    rows: number,
    options?: { clientId?: string | undefined; claim?: boolean | undefined },
  ): boolean {
    const term = this.terms.get(id);
    if (!term) return false;
    const clientId = options?.clientId;
    const claim = options?.claim ?? true;
    if (clientId) {
      if (claim || term.sizeOwnerId === null || term.sizeOwnerId === clientId) {
        term.sizeOwnerId = clientId;
        term.sizeOwnerUpdatedAt = this.now();
      } else {
        // Passive non-owner resize (`claim: false`, e.g. idle phone/background tab): keep active owner's PTY size intact.
        return true;
      }
    } else if (!claim && term.sizeOwnerId !== null) {
      // Passive resize without explicit `clientId` (e.g. legacy SSE/Relay caller) must still NEVER hijack an active owner!
      return true;
    }
    const c = Math.max(2, Math.min(1000, Math.round(cols)));
    const r = Math.max(1, Math.min(1000, Math.round(rows)));
    if (term.info.cols === c && term.info.rows === r) return true;
    if (term.heldByHolder) {
      this.holderClient?.resize(id, c, r);
    } else {
      term.pty?.resize(c, r);
    }
    term.info = { ...term.info, cols: c, rows: r };
    return true;
  }

  close(id: string): boolean {
    const t = this.terms.get(id);
    if (!t) return false;
    if (t.metaTimer) {
      clearTimeout(t.metaTimer);
      t.metaTimer = null;
    }
    this.clearPendingOutput(t);
    this.clearBackpressure(t);
    if (t.heldByHolder) {
      this.holderClient?.closeTerminal(id);
    } else if (t.pty) {
      const pty = t.pty;
      this.closing.add(t);
      try {
        pty.kill();
      } catch (err) {
        this.closing.delete(t);
        throw err;
      }
      if (process.platform !== "win32") {
        // node-pty's default kill() sends SIGHUP only, which an initializing or
        // signal-trapping POSIX shell (for example bash -l right after Ctrl-C) can
        // ignore or delay. Escalate to SIGKILL so closeAll() cannot hang indefinitely.
        const killTimer = setTimeout(() => {
          if (t.pty !== pty) return;
          try {
            pty.kill("SIGKILL");
          } catch {
            // Ignore kill error on already-exited PTY.
          }
        }, PTY_CLOSE_KILL_GRACE_MS);
        killTimer.unref?.();
        void t.exited.finally(() => clearTimeout(killTimer));
      }
    }
    this.terms.delete(id);
    this.emitChange({ kind: "removed", terminalId: id });
    return true;
  }

  /** Reaps exited terminals that have no attached viewers and have aged past `maxAgeMs`. */
  pruneExited(maxAgeMs = EXITED_TERMINAL_TTL_MS): number {
    const cutoff = this.now() - maxAgeMs;
    let pruned = 0;
    for (const [id, term] of [...this.terms.entries()]) {
      if (term.info.running) continue;
      if (term.listeners.size > 0) continue;
      const exitedAt = term.info.exitedAt ?? term.info.updatedAt ?? 0;
      if (exitedAt > cutoff) continue;
      if (this.close(id)) pruned += 1;
    }
    return pruned;
  }

  /** Closes task-owned (or all) terminals belonging to a specific Agent (e.g. on Agent archive). */
  closeByAgent(agentId: string, options: { taskOnly?: boolean } = {}): number {
    let closed = 0;
    for (const [id, term] of [...this.terms.entries()]) {
      if (term.info.agentId !== agentId) continue;
      if (options.taskOnly && term.info.lifecycle !== "task") continue;
      try {
        if (this.close(id)) closed += 1;
      } catch {
        // Best-effort cleanup.
      }
    }
    return closed;
  }

  /** Closes all live terminals scoped to a specific Workspace directory (e.g. before worktree removal). */
  closeByWorkspace(workspaceId: string): number {
    let closed = 0;
    for (const [id, term] of [...this.terms.entries()]) {
      if (term.info.workspaceId !== workspaceId) continue;
      try {
        if (this.close(id)) closed += 1;
      } catch {
        // Best-effort per-terminal teardown so remaining PTYs still close cleanly.
      }
    }
    return closed;
  }

  /**
   * Disconnects from the PTY Holder WITHOUT killing held PTYs (for Host restarts and upgrades),
   * while cleanly terminating any in-process fallback PTYs.
   */
  async detachAll(): Promise<void> {
    this.closed = true;
    const failures: unknown[] = [];
    for (const [id, term] of [...this.terms.entries()]) {
      if (term.metaTimer) {
        clearTimeout(term.metaTimer);
        term.metaTimer = null;
      }
      this.clearPendingOutput(term);
      term.listeners.clear();
      if (term.heldByHolder) {
        this.terms.delete(id);
        continue;
      }
      try {
        this.close(id);
      } catch (error) {
        failures.push(error);
      }
    }
    await Promise.all([
      ...[...this.closing].map((terminal) => terminal.exited),
      this.holderClient ? this.holderClient.detach() : Promise.resolve(),
    ]);
    if (failures.length) throw new AggregateError(failures, "Terminal detach failed");
  }

  async closeAll(options: { killHolder?: boolean } = {}): Promise<void> {
    this.closed = true;
    const failures: unknown[] = [];
    for (const id of [...this.terms.keys()]) {
      try {
        this.close(id);
      } catch (error) {
        failures.push(error);
      }
    }
    await Promise.all([
      ...[...this.closing].map((terminal) => terminal.exited),
      options.killHolder && this.holderClient
        ? this.holderClient.shutdownHolder(true)
        : this.holderClient
          ? this.holderClient.detach()
          : Promise.resolve(),
    ]);
    if (failures.length) throw new AggregateError(failures, "Terminal shutdown failed");
  }
}
