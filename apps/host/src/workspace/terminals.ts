// Interactive terminals in a Workspace, backed by node-pty.
// Supports monotonic scrollback cursors (zero-duplication SSE reconnect & incremental CLI reads),
// live OSC 0/2 title + OSC 7 cwd tracking, named reusable sessions, ownership metadata,
// atomic restart, signal delivery, exited-session reaping, and Host lifecycle event hooks.
import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { RuntimeSessionLifecycle, RuntimeSessionOwnerKind, TerminalBuffer, TerminalInfo } from "@ramulus/core";
import type { IPty } from "node-pty";
import { newId } from "../util/ids.ts";

const require = createRequire(import.meta.url);
const SCROLLBACK_LENGTH = 256 * 1024;
const MAX_TERMINALS = 32;
const ESC_LOOKBACK = 128;
const OSC_TAIL_LIMIT = 512;
const METADATA_DEBOUNCE_MS = 200;
const OUTPUT_COALESCE_MS = 4;
const OUTPUT_COALESCE_MAX_CHARS = 16 * 1024;
export const EXITED_TERMINAL_TTL_MS = 15 * 60_000;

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
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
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

/** Trims scrollback without cutting a UTF-16 surrogate pair or an in-flight CSI/OSC sequence. */
export function trimScrollback(buffer: string, maxLength = SCROLLBACK_LENGTH): string {
  if (buffer.length <= maxLength) return buffer;
  let cut = buffer.length - maxLength;
  const lookbackStart = Math.max(0, cut - ESC_LOOKBACK);
  const esc = buffer.lastIndexOf("\x1b", cut - 1);
  if (esc >= lookbackStart) {
    const next = buffer[esc + 1];
    if (next === "[") {
      // Advance past CSI final byte if the sequence crosses `cut`.
      let i = esc + 2;
      while (i < buffer.length) {
        const code = buffer.charCodeAt(i);
        if (code >= 0x40 && code <= 0x7e) {
          if (i >= cut) cut = i + 1;
          break;
        }
        i += 1;
      }
    } else if (next === "]") {
      // Advance past OSC terminator (BEL or ST) if the sequence crosses `cut`.
      let i = esc + 2;
      while (i < buffer.length) {
        if (buffer[i] === "\x07") {
          if (i >= cut) cut = i + 1;
          break;
        }
        if (buffer[i] === "\x1b" && buffer[i + 1] === "\\") {
          if (i + 1 >= cut) cut = i + 2;
          break;
        }
        i += 1;
      }
    }
  }
  if (cut < buffer.length) {
    const first = buffer.charCodeAt(cut);
    if (first >= 0xdc00 && first <= 0xdfff) cut += 1;
  }
  return buffer.slice(cut);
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

/** Keeps prior output in small blocks with a monotonic UTF-16 offset cursor for incremental replay. */
export class TerminalScrollback {
  private blocks: string[] = [];
  private head = 0;
  private length = 0;
  private totalWritten = 0;

  private readonly maxLength: number;

  constructor(maxLength = SCROLLBACK_LENGTH) {
    this.maxLength = maxLength;
  }

  /** Total UTF-16 code units appended since terminal start (or last clear/restart). */
  get cursor(): number {
    return this.totalWritten;
  }

  /** Earliest UTF-16 offset still retained in memory. */
  get startOffset(): number {
    return this.totalWritten - this.length;
  }

  append(data: string): void {
    if (!data) return;
    const last = this.blocks.length - 1;
    const lastBlock = this.blocks[last];
    if (last >= this.head && lastBlock !== undefined && lastBlock.length + data.length <= 4096) {
      this.blocks[last] = lastBlock + data;
    } else {
      this.blocks.push(data);
    }
    this.length += data.length;
    this.totalWritten += data.length;
    if (this.length <= this.maxLength) return;
    // Keep the existing trim grammar, but inspect only the text around the cutoff for
    // ordinary output. A long, open CSI/OSC can require consulting later blocks.
    this.discard(Math.max(0, this.length - this.maxLength - ESC_LOOKBACK));
    const excess = this.length - this.maxLength;
    let prefix = "";
    for (let i = this.head; i < this.blocks.length && prefix.length < excess + ESC_LOOKBACK; i++) {
      prefix += this.blocks[i]?.slice(0, excess + ESC_LOOKBACK - prefix.length) ?? "";
    }
    const escapeIndex = prefix.lastIndexOf("\x1b", excess - 1);
    const seq = escapeIndex < 0 ? "" : prefix.slice(escapeIndex);
    const needsRemainder =
      prefix.length < this.length &&
      ((seq.startsWith("\x1b[") && !/[@-~]/.test(seq.slice(2))) ||
        (seq.startsWith("\x1b]") && !seq.includes("\x07") && !seq.includes("\x1b\\")));
    const boundary = needsRemainder ? this.text() : prefix;
    const retained = trimScrollback(boundary, boundary.length - excess);
    this.discard(boundary.length - retained.length);
  }

  /** Returns retained output written at or after `sinceCursor`. */
  sliceSince(sinceCursor: number): string {
    if (!Number.isFinite(sinceCursor) || sinceCursor <= this.startOffset) {
      return this.text();
    }
    if (sinceCursor >= this.totalWritten) return "";
    const skip = Math.max(0, Math.floor(sinceCursor - this.startOffset));
    if (skip === 0) return this.text();
    let remaining = skip;
    const parts: string[] = [];
    for (let i = this.head; i < this.blocks.length; i++) {
      const block = this.blocks[i];
      if (!block) continue;
      if (remaining >= block.length) {
        remaining -= block.length;
        continue;
      }
      if (remaining > 0) {
        parts.push(block.slice(remaining));
        remaining = 0;
      } else {
        parts.push(block);
      }
    }
    return parts.join("");
  }

  reset(): void {
    this.blocks = [];
    this.head = 0;
    this.length = 0;
    this.totalWritten = 0;
  }

  private discard(units: number): void {
    this.length -= units;
    while (units > 0) {
      const block = this.blocks[this.head];
      if (block === undefined) throw new Error("Scrollback length exceeds buffered output");
      if (units < block.length) {
        this.blocks[this.head] = block.slice(units);
        break;
      }
      units -= block.length;
      this.blocks[this.head++] = "";
    }
    if (this.head >= 64 && this.head * 2 >= this.blocks.length) {
      this.blocks = this.blocks.slice(this.head);
      this.head = 0;
    }
  }

  text(): string {
    return this.blocks.slice(this.head).join("");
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

export interface TerminalsOptions {
  now?: () => number;
  onChange?: (event: TerminalChangeEvent) => void;
}

interface Term {
  info: TerminalInfo;
  cwd: string;
  pty: IPty | null;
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
  private helperChecked = false;
  private closed = false;

  constructor(options: TerminalsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onChange = options.onChange ?? null;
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
    if (!term || !term.pty) return;
    if (paused) {
      term.backpressureTokens.add(token);
      if (!term.paused && typeof term.pty.pause === "function") {
        term.paused = true;
        try {
          term.pty.pause();
        } catch {
          term.paused = false;
        }
      }
      return;
    }
    if (!term.backpressureTokens.delete(token)) return;
    if (term.backpressureTokens.size === 0 && term.paused) {
      term.paused = false;
      if (typeof term.pty.resume === "function") {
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
      env: terminalEnv(),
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

    const { spawn: _check } = (await import("node-pty")) as typeof import("node-pty");
    void _check;
    // Recheck after the import so shutdown and concurrent creates cannot race admission.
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
      disposePty: null,
    };
    if (recyclable) {
      this.terms.delete(recyclable.info.id);
      this.emitChange({ kind: "removed", terminalId: recyclable.info.id });
    }
    this.terms.set(id, term);
    try {
      await this.spawnPtyInto(term, cwd, options.cols, options.rows, options.command);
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
    term.info = {
      ...term.info,
      ...(patch.customTitle !== undefined ? { customTitle: normalizeCustomTitle(patch.customTitle) } : {}),
      ...(patch.name !== undefined ? { name: normalizeName(patch.name) } : {}),
      updatedAt: this.now(),
    };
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
    const cols = options.cols ?? term.info.cols ?? 120;
    const rows = options.rows ?? term.info.rows ?? 32;
    const nextCmd = options.command !== undefined ? options.command : term.info.command;
    await this.spawnPtyInto(term, term.cwd, cols, rows, nextCmd);
    const snap = this.snapshotInfo(term);
    this.emitChange({ kind: "upserted", terminal: snap });
    return snap;
  }

  sendSignal(id: string, signal: "SIGINT" | "SIGTERM" | "SIGKILL"): boolean {
    const term = this.terms.get(id);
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

  /** Replays buffered scrollback (optionally since `sinceCursor`), then streams live output. */
  attach(id: string, l: Listener, options: { since?: number } = {}): () => void {
    const t = this.terms.get(id);
    if (!t) throw new Error("terminal not found");
    this.flushPendingOutput(t);
    const cursor = t.scrollback.cursor;
    const replay = options.since !== undefined ? t.scrollback.sliceSince(options.since) : t.buffer;
    if (replay) l({ type: "data", data: replay, cursor });
    if (t.info.running) t.listeners.add(l);
    else l({ type: "exit", exitCode: t.info.exitCode, cursor });
    return () => t.listeners.delete(l);
  }

  write(id: string, data: string): boolean {
    const term = this.terms.get(id);
    const pty = term?.pty;
    if (!pty) return false;
    pty.write(data);
    term.info.lastActivityAt = this.now();
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const term = this.terms.get(id);
    if (!term) return false;
    const c = Math.max(2, Math.min(1000, Math.round(cols)));
    const r = Math.max(1, Math.min(1000, Math.round(rows)));
    if (term.info.cols === c && term.info.rows === r) return true;
    term.pty?.resize(c, r);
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
    if (t.pty) {
      this.closing.add(t);
      try {
        t.pty.kill();
      } catch (err) {
        this.closing.delete(t);
        throw err;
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

  async closeAll() {
    this.closed = true;
    const failures: unknown[] = [];
    for (const id of [...this.terms.keys()]) {
      try {
        this.close(id);
      } catch (error) {
        failures.push(error);
      }
    }
    await Promise.all([...this.closing].map((terminal) => terminal.exited));
    if (failures.length) throw new AggregateError(failures, "Terminal shutdown failed");
  }
}
