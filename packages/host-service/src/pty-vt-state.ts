// Pure-Node VT terminal scrollback ring, DEC private mode tracker, mode rehydration builder,
// and device-query sanitizer. Kept dependency-free so `pty-holder-daemon` stays minimal in RSS.

export const TERMINAL_SCROLLBACK_LENGTH = 256 * 1024;
export const EXITED_TERMINAL_TTL_MS = 15 * 60_000;
const ESC_LOOKBACK = 128;
const PARSER_TAIL_LIMIT = 128;

export type TerminalMouseTrackingMode = "none" | "x10" | "vt200" | "drag" | "any";

export interface TerminalModes {
  alternateScreen: boolean;
  bracketedPaste: boolean;
  applicationCursor: boolean;
  focusReporting: boolean;
  cursorHidden: boolean;
  mouseTrackingMode: TerminalMouseTrackingMode;
  sgrMouseMode: boolean;
  sgrMousePixelsMode: boolean;
  modifyOtherKeys: number | null;
  kittyKeyboardFlags: number | null;
}

export function createDefaultTerminalModes(): TerminalModes {
  return {
    alternateScreen: false,
    bracketedPaste: false,
    applicationCursor: false,
    focusReporting: false,
    cursorHidden: false,
    mouseTrackingMode: "none",
    sgrMouseMode: false,
    sgrMousePixelsMode: false,
    modifyOtherKeys: null,
    kittyKeyboardFlags: null,
  };
}

export function cloneTerminalModes(modes: TerminalModes): TerminalModes {
  return { ...modes };
}

export function hasNonDefaultTerminalModes(modes: TerminalModes): boolean {
  return (
    modes.alternateScreen ||
    modes.bracketedPaste ||
    modes.applicationCursor ||
    modes.focusReporting ||
    modes.cursorHidden ||
    modes.mouseTrackingMode !== "none" ||
    modes.sgrMouseMode ||
    modes.sgrMousePixelsMode ||
    modes.modifyOtherKeys !== null ||
    (modes.kittyKeyboardFlags !== null && modes.kittyKeyboardFlags > 0)
  );
}

/**
 * Builds deterministic VT escape sequences that restore active DEC/xterm/kitty input & screen modes
 * when a client reconnects to a live PTY or recovers after a Host restart.
 */
export function buildTerminalRehydrateSequences(modes: TerminalModes): string {
  const seqs: string[] = [];
  if (modes.alternateScreen) {
    // Alternate screen assumes default SGR; reset rendition before entering alt buffer.
    seqs.push("\x1b[0m\x1b[?1049h");
  }
  if (modes.bracketedPaste) {
    seqs.push("\x1b[?2004h");
  }
  if (modes.applicationCursor) {
    seqs.push("\x1b[?1h");
  }
  if (modes.focusReporting) {
    seqs.push("\x1b[?1004h");
  }
  if (modes.cursorHidden) {
    seqs.push("\x1b[?25l");
  }
  if (modes.modifyOtherKeys !== null && Number.isInteger(modes.modifyOtherKeys) && modes.modifyOtherKeys >= 0) {
    seqs.push(`\x1b[>4;${modes.modifyOtherKeys}m`);
  }
  switch (modes.mouseTrackingMode) {
    case "x10":
      seqs.push("\x1b[?9h");
      break;
    case "vt200":
      seqs.push("\x1b[?1000h");
      break;
    case "drag":
      seqs.push("\x1b[?1002h");
      break;
    case "any":
      seqs.push("\x1b[?1003h");
      break;
    case "none":
      break;
  }
  if (modes.sgrMousePixelsMode) {
    seqs.push("\x1b[?1016h");
  } else if (modes.sgrMouseMode) {
    seqs.push("\x1b[?1006h");
  } else if (modes.mouseTrackingMode !== "none") {
    seqs.push("\x1b[?1006l");
  }
  if (modes.kittyKeyboardFlags !== null && Number.isInteger(modes.kittyKeyboardFlags) && modes.kittyKeyboardFlags > 0) {
    seqs.push(`\x1b[>${modes.kittyKeyboardFlags}u`);
  }
  return seqs.join("");
}

/**
 * Strips terminal device-query escape sequences (DA1/DA2/DA3, DSR/CPR, DECRQM, XTVERSION,
 * Kitty keyboard query, XTWINOPS report queries, OSC color/clipboard `?` queries, and
 * DCS XTGETTCAP/DECRQSS queries) from retained scrollback replay.
 *
 * Live output is never modified so active interactive TUI apps still receive real responses;
 * stripping queries only during replay prevents reconnecting xterm instances from emitting
 * stale reply strings (e.g. `^[[?1;2c`) directly into the live shell prompt.
 */
/** Reset sequence emitted on truncated reconnect so stale TUI modes never linger on an existing xterm. */
export const TERMINAL_MODE_RESET_PREFIX =
  "\x1b[0m\x1b[?1049l\x1b[?2004l\x1b[?1l\x1b[?1004l\x1b[?25h\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1016l\x1b[>4;0m\x1b[<99u";

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
// Covers DA1/DA2/DA3 (including leading zeros), DSR/CPR, DECRQM, XTVERSION, Kitty keyboard query,
// XTWINOPS report queries (11/13/14/16/18/19/20/21 t), XTQMODKEYS (?4m / >4;?m), XTSMGRAPHICS (?...S), and DECID (ESC Z).
const CSI_DEVICE_QUERY_RE = new RegExp(
  `${ESC}(?:Z|\\[(?:[>=]?0*c|\\??0*(?:5|6|15|25|26|53|55|56|62|63|75|85)n|\\??\\d+\\$p|>0*q|\\?u|(?:11|13|14|16|18|19|20|21)(?:;\\d+)?t|\\?4m|>4;\\?m|\\?[\\d;]+S))`,
  "g",
);
// Covers OSC 10-19 color queries, batched OSC 4 palette queries (`4;0;?;1;?`), and OSC 52 clipboard queries.
const OSC_DEVICE_QUERY_RE = new RegExp(
  `${ESC}\\](?:(?:1[0-9]);(?:[^;${BEL}${ESC}]*;)*\\?|4;(?:[^${BEL}${ESC}]*;)*\\?|52;[^;${BEL}${ESC}]*;\\?)(?:${BEL}|${ESC}\\\\)`,
  "g",
);
// Excludes both ESC and BEL from payload so BEL-terminated DCS never swallows subsequent normal output.
const DCS_DEVICE_QUERY_RE = new RegExp(`${ESC}P[+$]q[^${ESC}${BEL}]*(?:${ESC}\\\\|${BEL})`, "g");

export function stripTerminalDeviceQueries(raw: string): string {
  if (!raw || !raw.includes("\x1b")) return raw;
  return raw.replace(CSI_DEVICE_QUERY_RE, "").replace(OSC_DEVICE_QUERY_RE, "").replace(DCS_DEVICE_QUERY_RE, "");
}

/**
 * Incremental tracker for DEC private modes, xterm `modifyOtherKeys`, and Kitty keyboard flags.
 * Handles escape sequences split across arbitrary PTY output chunks.
 */
export class TerminalModeTracker {
  private modes: TerminalModes = createDefaultTerminalModes();
  private normalKittyStack: number[] = [];
  private altKittyStack: number[] = [];
  private tail = "";
  private inString: "osc" | "st" | null = null;

  snapshot(): TerminalModes {
    return cloneTerminalModes(this.modes);
  }

  hydrate(modes?: Partial<TerminalModes> | null): void {
    this.modes = {
      ...createDefaultTerminalModes(),
      ...(modes ?? {}),
    };
    this.normalKittyStack = [];
    this.altKittyStack = [];
    if (this.modes.kittyKeyboardFlags !== null && this.modes.kittyKeyboardFlags > 0) {
      this.activeKittyStack().push(this.modes.kittyKeyboardFlags);
    }
    this.tail = "";
    this.inString = null;
  }

  reset(): void {
    this.modes = createDefaultTerminalModes();
    this.normalKittyStack = [];
    this.altKittyStack = [];
    this.tail = "";
    this.inString = null;
  }

  private activeKittyStack(): number[] {
    return this.modes.alternateScreen ? this.altKittyStack : this.normalKittyStack;
  }

  private syncKittyFlagsFromStack(): void {
    const stack = this.activeKittyStack();
    this.modes.kittyKeyboardFlags = stack.length > 0 ? (stack[stack.length - 1] ?? null) : null;
  }

  /**
   * Feeds a live PTY chunk and returns offsets (relative to `chunk`) where the terminal
   * entered alternate screen, so scrollback replay can compactly anchor to the active TUI frame.
   */
  feed(chunk: string): { enteredAltScreenAt: number | null; exitedAltScreen: boolean } {
    if (!chunk) return { enteredAltScreenAt: null, exitedAltScreen: false };
    const tailLen = this.tail.length;
    const input = tailLen > 0 ? this.tail + chunk : chunk;
    if (!input.includes("\x1b")) {
      this.tail = "";
      return { enteredAltScreenAt: null, exitedAltScreen: false };
    }

    let enteredAltScreenAt: number | null = null;
    let exitedAltScreen = false;
    let i = 0;
    const len = input.length;

    const skipStringPayload = (startIdx: number, kind: "osc" | "st"): number | null => {
      let j = startIdx;
      while (j < len) {
        if (kind === "osc" && input[j] === "\x07") {
          this.inString = null;
          return j + 1;
        }
        if (input[j] === "\x1b") {
          if (j + 1 >= len) {
            this.inString = kind;
            this.tail = "\x1b";
            return null;
          }
          if (input[j + 1] === "\\") {
            this.inString = null;
            return j + 2;
          }
        }
        j += 1;
      }
      this.inString = kind;
      this.tail = "";
      return null;
    };

    if (this.inString !== null) {
      const resumed = skipStringPayload(0, this.inString);
      if (resumed === null) {
        return { enteredAltScreenAt, exitedAltScreen };
      }
      i = resumed;
    }

    while (i < len) {
      const esc = input.indexOf("\x1b", i);
      if (esc < 0) {
        this.tail = "";
        return { enteredAltScreenAt, exitedAltScreen };
      }
      if (esc + 1 >= len) {
        this.tail = "\x1b";
        return { enteredAltScreenAt, exitedAltScreen };
      }
      const next = input[esc + 1];
      if (next === "c") {
        // RIS — Full Terminal Reset
        this.modes = createDefaultTerminalModes();
        this.normalKittyStack = [];
        this.altKittyStack = [];
        exitedAltScreen = true;
        i = esc + 2;
        continue;
      }
      if (next === "[") {
        // Scan CSI sequence: `ESC [` + parameter bytes `0x30-0x3F` + intermediate `0x20-0x2F` + final `0x40-0x7E`
        let j = esc + 2;
        while (j < len) {
          const code = input.charCodeAt(j);
          if (code >= 0x40 && code <= 0x7e) break;
          if (code < 0x20 || code > 0x3f) {
            // Malformed or aborted CSI
            j = -1;
            break;
          }
          j += 1;
        }
        if (j === len) {
          // Incomplete CSI at chunk end; retain up to PARSER_TAIL_LIMIT
          this.tail = input.slice(esc).slice(-PARSER_TAIL_LIMIT);
          return { enteredAltScreenAt, exitedAltScreen };
        }
        if (j < 0) {
          i = esc + 2;
          continue;
        }
        const body = input.slice(esc + 2, j);
        const final = input[j] ?? "";
        const chunkEndOffset = Math.max(0, j + 1 - tailLen);
        const event = this.applyCsi(body, final);
        if (event === "enter_alt") {
          enteredAltScreenAt = chunkEndOffset;
          exitedAltScreen = false;
        } else if (event === "exit_alt") {
          exitedAltScreen = true;
          enteredAltScreenAt = null;
        }
        i = j + 1;
        continue;
      }
      if (next === "]") {
        const afterOsc = skipStringPayload(esc + 2, "osc");
        if (afterOsc === null) return { enteredAltScreenAt, exitedAltScreen };
        i = afterOsc;
        continue;
      }
      if (next === "P" || next === "_" || next === "^" || next === "X") {
        // Skip DCS / APC / PM / SOS payloads (e.g. Kitty graphics, tmux passthrough) cleanly across chunks.
        const afterStr = skipStringPayload(esc + 2, "st");
        if (afterStr === null) return { enteredAltScreenAt, exitedAltScreen };
        i = afterStr;
        continue;
      }
      i = esc + 2;
    }

    this.tail = "";
    return { enteredAltScreenAt, exitedAltScreen };
  }

  private applyCsi(body: string, final: string): "enter_alt" | "exit_alt" | null {
    // DECSTR soft reset (`CSI ! p`): resets modes per VT420/xterm while staying on the active screen buffer.
    if (body === "!" && final === "p") {
      const keepAlt = this.modes.alternateScreen;
      this.modes = { ...createDefaultTerminalModes(), alternateScreen: keepAlt };
      this.normalKittyStack = [];
      this.altKittyStack = [];
      return null;
    }

    // DEC Private Mode Set/Reset (`CSI ? p1;p2 h` / `l`)
    if (body.startsWith("?") && (final === "h" || final === "l")) {
      const enabled = final === "h";
      let altEvent: "enter_alt" | "exit_alt" | null = null;
      const parts = body.slice(1).split(";");
      for (const rawParam of parts) {
        const param = Number.parseInt(rawParam, 10);
        if (!Number.isFinite(param)) continue;
        switch (param) {
          case 1:
            this.modes.applicationCursor = enabled;
            break;
          case 9:
            this.modes.mouseTrackingMode = enabled
              ? "x10"
              : this.modes.mouseTrackingMode === "x10"
                ? "none"
                : this.modes.mouseTrackingMode;
            break;
          case 25:
            this.modes.cursorHidden = !enabled;
            break;
          case 47:
          case 1047:
          case 1049: {
            const wasAlt = this.modes.alternateScreen;
            this.modes.alternateScreen = enabled;
            this.syncKittyFlagsFromStack();
            if (enabled && !wasAlt) altEvent = "enter_alt";
            else if (!enabled && wasAlt) altEvent = "exit_alt";
            break;
          }
          case 1000:
            this.modes.mouseTrackingMode = enabled
              ? "vt200"
              : this.modes.mouseTrackingMode === "vt200"
                ? "none"
                : this.modes.mouseTrackingMode;
            break;
          case 1002:
            this.modes.mouseTrackingMode = enabled
              ? "drag"
              : this.modes.mouseTrackingMode === "drag"
                ? "none"
                : this.modes.mouseTrackingMode;
            break;
          case 1003:
            this.modes.mouseTrackingMode = enabled
              ? "any"
              : this.modes.mouseTrackingMode === "any"
                ? "none"
                : this.modes.mouseTrackingMode;
            break;
          case 1004:
            this.modes.focusReporting = enabled;
            break;
          case 1006:
            this.modes.sgrMouseMode = enabled;
            break;
          case 1016:
            this.modes.sgrMousePixelsMode = enabled;
            break;
          case 2004:
            this.modes.bracketedPaste = enabled;
            break;
          default:
            break;
        }
      }
      return altEvent;
    }

    // XTMODKEYS (`CSI > 4 ; n m` or `CSI > 4 m`)
    if (body.startsWith(">4") && final === "m") {
      if (body === ">4") {
        this.modes.modifyOtherKeys = null;
      } else if (body.startsWith(">4;")) {
        const level = Number.parseInt(body.slice(3), 10);
        if (Number.isFinite(level) && level >= 0 && level <= 2) {
          this.modes.modifyOtherKeys = level === 0 ? null : level;
        }
      }
      return null;
    }

    // Kitty keyboard protocol (`CSI > flags u`, `CSI < count u`, `CSI = flags ; mode u`)
    if (final === "u" && body.length >= 1) {
      const prefix = body[0];
      const stack = this.activeKittyStack();
      if (prefix === ">") {
        const flags = body.length === 1 ? 0 : Number.parseInt(body.slice(1), 10);
        if (Number.isFinite(flags) && flags >= 0) {
          if (stack.length >= 32) stack.shift();
          stack.push(flags);
          this.syncKittyFlagsFromStack();
        }
      } else if (prefix === "<") {
        const rawCount = body.length === 1 ? 1 : Number.parseInt(body.slice(1), 10);
        const count = Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : 1;
        for (let k = 0; k < count && stack.length > 0; k += 1) {
          stack.pop();
        }
        this.syncKittyFlagsFromStack();
      } else if (prefix === "=") {
        const [rawFlags, rawMode] = body.slice(1).split(";");
        const flags = Number.parseInt(rawFlags ?? "0", 10);
        const mode = Number.parseInt(rawMode ?? "1", 10);
        if (Number.isFinite(flags) && flags >= 0) {
          const cur = stack.length > 0 ? (stack[stack.length - 1] ?? 0) : 0;
          let nextFlags = flags;
          if (mode === 2) nextFlags = cur | flags;
          else if (mode === 3) nextFlags = cur & ~flags;
          if (stack.length === 0) stack.push(nextFlags);
          else stack[stack.length - 1] = nextFlags;
          this.syncKittyFlagsFromStack();
        }
      }
    }

    return null;
  }
}

/** Trims scrollback without cutting a UTF-16 surrogate pair or an in-flight CSI/OSC sequence. */
export function trimScrollback(buffer: string, maxLength = TERMINAL_SCROLLBACK_LENGTH): string {
  if (buffer.length <= maxLength) return buffer;
  let cut = buffer.length - maxLength;
  const lookbackStart = Math.max(0, cut - ESC_LOOKBACK);
  const esc = buffer.lastIndexOf("\x1b", cut - 1);
  if (esc >= lookbackStart) {
    const next = buffer[esc + 1];
    if (next === "[") {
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

export interface TerminalReplayResult {
  data: string;
  rehydratePrefix: string;
  cursor: number;
  truncated: boolean;
  modes: TerminalModes;
}

/** Keeps prior output in small blocks with a monotonic UTF-16 offset cursor and tracked VT modes. */
export class TerminalScrollback {
  private blocks: string[] = [];
  private head = 0;
  private length = 0;
  private totalWritten = 0;
  private altScreenEnteredAt: number | null = null;
  private readonly modeTracker = new TerminalModeTracker();
  private readonly maxLength: number;

  constructor(maxLength = TERMINAL_SCROLLBACK_LENGTH) {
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

  /** Snapshot of active DEC / xterm / kitty terminal modes. */
  get modes(): TerminalModes {
    return this.modeTracker.snapshot();
  }

  append(data: string): void {
    if (!data) return;
    const baseOffset = this.totalWritten;
    const modeEvents = this.modeTracker.feed(data);
    if (modeEvents.enteredAltScreenAt !== null) {
      this.altScreenEnteredAt = baseOffset + modeEvents.enteredAltScreenAt;
    } else if (modeEvents.exitedAltScreen) {
      this.altScreenEnteredAt = null;
    }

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

  /** Returns raw retained output written at or after `sinceCursor`. */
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

  /**
   * Builds a safe client replay payload starting from `sinceCursor`:
   * - Strips terminal device queries so replaying history cannot inject junk replies into the shell.
   * - On full attach or truncated catch-up, emits deterministic DEC/xterm/kitty mode rehydration sequences
   *   and compacts active alternate-screen TUIs to their current alt-screen frame.
   */
  readReplay(sinceCursor?: number): TerminalReplayResult {
    const modes = this.modeTracker.snapshot();
    const isFreshAttach = sinceCursor === undefined || !Number.isFinite(sinceCursor) || sinceCursor <= 0;
    const truncated = !isFreshAttach && sinceCursor < this.startOffset;

    if (isFreshAttach || truncated) {
      const modeSeq = hasNonDefaultTerminalModes(modes) ? buildTerminalRehydrateSequences(modes) : "";
      // On truncated reconnect to an existing xterm instance, reset stale TUI modes before rehydrating live modes.
      const rehydratePrefix = truncated ? `${TERMINAL_MODE_RESET_PREFIX}${modeSeq}` : modeSeq;
      let raw: string;
      if (modes.alternateScreen && this.altScreenEnteredAt !== null && this.altScreenEnteredAt >= this.startOffset) {
        // Already rehydrating `?1049h` via `rehydratePrefix`; only replay content written inside the active alt screen.
        raw = this.sliceSince(this.altScreenEnteredAt);
      } else {
        raw = this.text();
      }
      return {
        data: stripTerminalDeviceQueries(raw),
        rehydratePrefix,
        cursor: this.totalWritten,
        truncated: truncated || this.startOffset > 0,
        modes,
      };
    }

    const raw = this.sliceSince(sinceCursor);
    return {
      data: stripTerminalDeviceQueries(raw),
      rehydratePrefix: "",
      cursor: this.totalWritten,
      truncated: false,
      modes,
    };
  }

  reset(): void {
    this.blocks = [];
    this.head = 0;
    this.length = 0;
    this.totalWritten = 0;
    this.altScreenEnteredAt = null;
    this.modeTracker.reset();
  }

  /** Hydrates scrollback, monotonic cursor, and VT modes from an adopted PTY Holder snapshot. */
  hydrate(replay: string, cursor: number, modes?: Partial<TerminalModes> | null): void {
    const trimmed = trimScrollback(replay, this.maxLength);
    const safeCursor = Number.isFinite(cursor) && cursor >= 0 ? Math.floor(cursor) : trimmed.length;
    this.blocks = trimmed ? [trimmed] : [];
    this.head = 0;
    this.length = trimmed.length;
    this.totalWritten = Math.max(safeCursor, trimmed.length);
    this.altScreenEnteredAt = null;
    if (trimmed) {
      const scanTracker = new TerminalModeTracker();
      const res = scanTracker.feed(trimmed);
      if (res.enteredAltScreenAt !== null && (modes?.alternateScreen ?? scanTracker.snapshot().alternateScreen)) {
        this.altScreenEnteredAt = this.startOffset + res.enteredAltScreenAt;
      }
      if (!modes) {
        this.modeTracker.hydrate(scanTracker.snapshot());
        return;
      }
    }
    if (modes) {
      this.modeTracker.hydrate(modes);
    } else {
      this.modeTracker.reset();
    }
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
      this.blocks[this.head] = "";
      this.head += 1;
    }
    if (this.head > 0 && (this.head === this.blocks.length || this.head * 2 >= this.blocks.length)) {
      this.blocks = this.blocks.slice(this.head);
      this.head = 0;
    }
  }

  text(): string {
    if (this.length === 0) return "";
    if (this.head === 0 && this.blocks.length === 1) return this.blocks[0] ?? "";
    const joined = this.head === 0 ? this.blocks.join("") : this.blocks.slice(this.head).join("");
    this.blocks = [joined];
    this.head = 0;
    return joined;
  }
}
