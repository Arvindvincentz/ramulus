import { describe, expect, it, vi } from "vitest";
import {
  TerminalScrollback,
  Terminals,
  terminalEnv,
  terminalShell,
  terminalShellArgs,
  trimScrollback,
} from "./terminals.ts";

describe("terminalShell", () => {
  it("preserves the portable Linux tool path without changing other login shells", () => {
    const portable = { RAMULUS_PORTABLE_HOST: "1" };
    expect(terminalShellArgs(portable, "linux")).toEqual([]);
    expect(terminalShellArgs({}, "linux")).toEqual(["-l"]);
    expect(terminalShellArgs(portable, "darwin")).toEqual(["-l"]);
    expect(terminalShellArgs({}, "win32")).toEqual([]);
  });

  it("uses platform defaults when started by a service without SHELL", () => {
    expect(terminalShell({}, "linux")).toMatch(/^\/bin\/(?:ba)?sh$/);
    expect(terminalShell({}, "darwin")).toBe("/bin/zsh");
    expect(terminalShell({}, "win32")).toBe("powershell.exe");
    expect(terminalShell({ SHELL: "/usr/bin/fish" }, "linux")).toBe("/usr/bin/fish");
  });
});

describe("terminalEnv", () => {
  it("sets truecolor and UTF-8 locale fallback when POSIX environment lacks UTF-8", () => {
    const env = terminalEnv({ PATH: "/usr/bin", LANG: "C" }, "darwin");
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
    expect(env.TERM_PROGRAM).toBe("Ramulus");
    expect(env.LANG).toBe("en_US.UTF-8");
  });

  it("preserves an existing UTF-8 locale", () => {
    const env = terminalEnv({ LANG: "zh_CN.UTF-8" }, "darwin");
    expect(env.LANG).toBe("zh_CN.UTF-8");
  });

  it("does not inject POSIX LANG on Windows", () => {
    const env = terminalEnv({ PATH: "C:\\Windows" }, "win32");
    expect(env.LANG).toBeUndefined();
    expect(env.COLORTERM).toBe("truecolor");
  });
});

describe("trimScrollback", () => {
  it("keeps buffers within limit unchanged", () => {
    expect(trimScrollback("hello 󰀵 world", 64)).toBe("hello 󰀵 world");
  });

  it("does not leave a dangling UTF-16 low surrogate when slicing supplementary glyphs", () => {
    // U+F0035 (Nerd Font macOS glyph) is 2 UTF-16 code units.
    const raw = `abc\u{F0035}xyz`;
    // raw.length === 8; slicing last 4 lands on the low surrogate of U+F0035.
    const trimmed = trimScrollback(raw, 4);
    expect(trimmed).toBe("xyz");
    expect(trimmed.charCodeAt(0) < 0xdc00 || trimmed.charCodeAt(0) > 0xdfff).toBe(true);
  });

  it("skips a partial CSI color sequence straddling the cut boundary", () => {
    const raw = "prefix\x1b[38;2;243;139;168mhello";
    // Slice right in the middle of the SGR parameters.
    const trimmed = trimScrollback(raw, 12);
    expect(trimmed).toBe("hello");
  });

  it("skips a partial OSC title sequence straddling the cut boundary", () => {
    const raw = "prefix\x1b]0;~/Ramulus/Personal\x07prompt";
    const trimmed = trimScrollback(raw, 14);
    expect(trimmed).toBe("prompt");
  });
});

it("replays the same ANSI and Unicode tail for small and oversized PTY writes", () => {
  const buffer = new TerminalScrollback(5000);
  let expected = "";
  for (const chunk of [
    "a".repeat(4900),
    "x".repeat(6400),
    "\x1b]0;",
    "猫".repeat(63),
    "z".repeat(4900),
    "\x07",
    "\x1b[38;5;82m",
    "🪴".repeat(2000),
    "z".repeat(8192),
  ]) {
    buffer.append(chunk);
    expected = trimScrollback(expected + chunk, 5000);
    expect(buffer.text()).toBe(expected);
  }
});

describe("Terminals idempotent resize and ref-counted backpressure", () => {
  it("skips redundant pty.resize calls when dimensions are unchanged and ref-counts pause/resume", async () => {
    const terminals = new Terminals();
    try {
      const info = await terminals.create("w-1", process.cwd(), { cols: 80, rows: 24 });
      const internal = terminals.get(info.id)!;
      const resizeSpy = vi.spyOn(internal.pty!, "resize");
      const pauseSpy = vi.spyOn(internal.pty!, "pause");
      const resumeSpy = vi.spyOn(internal.pty!, "resume");

      // Identical dimensions must not send a spurious SIGWINCH.
      expect(terminals.resize(info.id, 80, 24)).toBe(true);
      expect(resizeSpy).not.toHaveBeenCalled();

      // Changed dimensions call pty.resize once; repeating the same dimensions is a no-op.
      expect(terminals.resize(info.id, 100, 30)).toBe(true);
      expect(terminals.resize(info.id, 100, 30)).toBe(true);
      expect(resizeSpy).toHaveBeenCalledTimes(1);
      expect(resizeSpy).toHaveBeenCalledWith(100, 30);

      // Two subscribers pausing hold the PTY paused until both release.
      const t1 = Symbol("sub1");
      const t2 = Symbol("sub2");
      terminals.setBackpressure(info.id, t1, true);
      terminals.setBackpressure(info.id, t2, true);
      expect(pauseSpy).toHaveBeenCalledTimes(1);
      terminals.setBackpressure(info.id, t1, false);
      expect(resumeSpy).not.toHaveBeenCalled();
      terminals.setBackpressure(info.id, t2, false);
      expect(resumeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await terminals.closeAll();
    }
  });
});
