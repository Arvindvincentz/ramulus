import { describe, expect, it } from "vitest";
import {
  buildTerminalRehydrateSequences,
  createDefaultTerminalModes,
  stripTerminalDeviceQueries,
  TerminalModeTracker,
  TerminalScrollback,
} from "./pty-vt-state.ts";

describe("pty-vt-state", () => {
  it("strips DA1/DA2/DSR/DECRQM/OSC/DCS queries while preserving normal ANSI & OSC titles", () => {
    const input = [
      "\x1b]0;vim main.ts\x07",
      "\x1b[32mhello\x1b[0m",
      "\x1b[c",
      "\x1b[0c",
      "\x1b[>0c",
      "\x1b[6n",
      "\x1b[?6n",
      "\x1b[?2004$p",
      "\x1b[>0q",
      "\x1b[?u",
      "\x1b[18t",
      "\x1b]10;?\x07",
      "\x1b]11;?\x1b\\",
      "\x1b]4;1;?\x07",
      "\x1b]52;c;?\x07",
      "\x1bP+q544e\x1b\\",
      "\x1bP$qm\x1b\\",
      "world",
    ].join("");
    expect(stripTerminalDeviceQueries(input)).toBe("\x1b]0;vim main.ts\x07\x1b[32mhello\x1b[0mworld");
  });

  it("tracks DEC private modes, modifyOtherKeys, and kitty keyboard stacks across split chunks", () => {
    const tracker = new TerminalModeTracker();
    tracker.feed("\x1b[?1049");
    tracker.feed("h\x1b[?2004h\x1b[?1h\x1b[?1004h\x1b[?25l\x1b[?1002h\x1b[?1006h\x1b[>4;2m\x1b[>5u");
    const modes = tracker.snapshot();
    expect(modes).toEqual({
      alternateScreen: true,
      bracketedPaste: true,
      applicationCursor: true,
      focusReporting: true,
      cursorHidden: true,
      mouseTrackingMode: "drag",
      sgrMouseMode: true,
      sgrMousePixelsMode: false,
      modifyOtherKeys: 2,
      kittyKeyboardFlags: 5,
    });

    const seq = buildTerminalRehydrateSequences(modes);
    expect(seq).toContain("\x1b[0m\x1b[?1049h");
    expect(seq).toContain("\x1b[?2004h");
    expect(seq).toContain("\x1b[?1h");
    expect(seq).toContain("\x1b[?1004h");
    expect(seq).toContain("\x1b[?25l");
    expect(seq).toContain("\x1b[>4;2m");
    expect(seq).toContain("\x1b[?1002h");
    expect(seq).toContain("\x1b[?1006h");
    expect(seq).toContain("\x1b[>5u");

    // Exiting alt-screen restores the normal kitty stack (empty -> null)
    tracker.feed("\x1b[?1049l\x1b[?25h");
    expect(tracker.snapshot().alternateScreen).toBe(false);
    expect(tracker.snapshot().kittyKeyboardFlags).toBeNull();
    expect(tracker.snapshot().cursorHidden).toBe(false);

    // Full reset clears everything
    tracker.feed("\x1bc");
    expect(tracker.snapshot()).toEqual(createDefaultTerminalModes());
  });

  it("compacts replay to the active alt-screen frame and strips device queries without breaking cursor math", () => {
    const sb = new TerminalScrollback(4096);
    sb.append("shell line 1\r\nshell line 2\r\n");
    const beforeAlt = sb.cursor;
    sb.append("\x1b[?1049h\x1b[?2004h\x1b[6nTUI frame body\x1b[c");
    const afterAlt = sb.cursor;

    // Fresh attach gets mode rehydration + alt-screen body only, with queries stripped
    const fresh = sb.readReplay();
    expect(fresh.rehydratePrefix).toContain("\x1b[?1049h");
    expect(fresh.rehydratePrefix).toContain("\x1b[?2004h");
    expect(fresh.data).not.toContain("shell line 1");
    expect(fresh.data).not.toContain("\x1b[6n");
    expect(fresh.data).not.toContain("\x1b[c");
    expect(fresh.data).toContain("TUI frame body");
    expect(fresh.cursor).toBe(afterAlt);

    // Incremental catch-up from beforeAlt emits no redundant rehydratePrefix and strips queries
    const inc = sb.readReplay(beforeAlt);
    expect(inc.rehydratePrefix).toBe("");
    expect(inc.truncated).toBe(false);
    expect(inc.data).toContain("TUI frame body");
    expect(inc.data).not.toContain("\x1b[6n");
  });

  it("preserves normal output after BEL-terminated DCS, strips extended queries, and resets stale modes on truncated reconnect", () => {
    // Regression: BEL-terminated DCS query followed by normal text + another BEL must NOT swallow normal text!
    const dcs = "\x1bP+q544e\x07KEEP_THIS_TEXT\x07after";
    const cleaned = stripTerminalDeviceQueries(dcs);
    expect(cleaned).toBe("KEEP_THIS_TEXT\x07after");

    // Extended queries: DECID (`ESC Z`), batched OSC 4, XTWINOPS `20 t`, XTQMODKEYS `?4m`, leading-zero CPR
    const extended = "ok\x1bZ\x1b]4;0;?;1;?\x07\x1b[20t\x1b[?4m\x1b[06nend";
    expect(stripTerminalDeviceQueries(extended)).toBe("okend");

    // DECSTR (`CSI ! p`) must NOT exit alternate screen; Kitty `CSI < 0 u` pops 0 entries.
    const tracker = new TerminalModeTracker();
    tracker.feed("\x1b[?1049h\x1b[>5u");
    expect(tracker.snapshot().alternateScreen).toBe(true);
    expect(tracker.snapshot().kittyKeyboardFlags).toBe(5);
    tracker.feed("\x1b[<0u");
    expect(tracker.snapshot().kittyKeyboardFlags).toBe(5);
    const decstrRes = tracker.feed("\x1b[!p");
    expect(decstrRes.exitedAltScreen).toBe(false);
    expect(tracker.snapshot().alternateScreen).toBe(true);

    // Truncated reconnect after TUI exited must emit reset prefix to clear stale client modes.
    const small = new TerminalScrollback(64);
    small.append("\x1b[?1049h\x1b[?2004h");
    const staleCursor = small.cursor;
    small.append("\x1b[?1049l\x1b[?2004l");
    small.append("x".repeat(200));
    const reconnected = small.readReplay(staleCursor);
    expect(reconnected.truncated).toBe(true);
    expect(reconnected.rehydratePrefix).toContain("\x1b[?1049l");
    expect(reconnected.rehydratePrefix).toContain("\x1b[?2004l");
  });
});
