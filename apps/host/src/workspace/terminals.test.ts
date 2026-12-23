import { describe, expect, it, vi } from "vitest";
import { parseOsc7Cwd } from "./terminal-osc.ts";
import {
  TerminalScrollback,
  Terminals,
  terminalEnv,
  terminalShell,
  terminalShellArgs,
  trimScrollback,
} from "./terminals.ts";

describe("terminal OSC 7", () => {
  it("decodes Windows drive paths and preserves UNC share names", () => {
    expect(parseOsc7Cwd("file:///D:/Work%20Files/%E6%96%87", "win32")).toBe("D:\\Work Files\\文");
    expect(parseOsc7Cwd("file://PC/c%3A/Dev", "win32")).toBe("c:\\Dev");
    expect(parseOsc7Cwd("file://nas/team%20share/dev", "win32")).toBe("\\\\nas\\team share\\dev");
  });

  it("preserves POSIX hosts' path semantics and ignores invalid updates", () => {
    expect(parseOsc7Cwd("file://laptop/home/a%20b", "linux")).toBe("/home/a b");
    for (const bad of ["https://example.org/C:/", "file:///C:/%ZZ", "file:///C:/a%00b"]) {
      expect(parseOsc7Cwd(bad, "win32")).toBeNull();
    }
  });
});

describe("terminalShell", () => {
  it("preserves the portable Linux tool path without changing other login shells", () => {
    const portable = { RAMULUS_PORTABLE_HOST: "1" };
    expect(terminalShellArgs(portable, "linux")).toEqual([]);
    expect(terminalShellArgs({}, "linux")).toEqual(["-l"]);
    expect(terminalShellArgs(portable, "darwin")).toEqual(["-l"]);
    expect(terminalShellArgs({}, "win32")).toEqual([]);
  });

  it("ignores an MSYS-only SHELL on Windows and keeps explicit Windows shells", () => {
    expect(terminalShell({ SHELL: "/usr/bin/bash" }, "win32")).toBe("powershell.exe");
    expect(terminalShell({ SHELL: '"C:\\Program Files\\Git\\bin\\bash.exe"' }, "win32")).toBe(
      "C:\\Program Files\\Git\\bin\\bash.exe",
    );
    expect(terminalShell({ SHELL: "pwsh.exe" }, "win32")).toBe("pwsh.exe");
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

  it("strips Host-internal Electron, supervisor, and Agent token variables from user shells", () => {
    const env = terminalEnv(
      {
        PATH: "/usr/bin",
        HOME: "/Users/dev",
        ELECTRON_RUN_AS_NODE: "1",
        NODE_CHANNEL_FD: "3",
        NODE_CHANNEL_SERIALIZATION_MODE: "json",
        RAMULUS_MANAGED_INSTANCE_ID: "inst-1",
        RAMULUS_MANAGED_MAINTENANCE: "1",
        RAMULUS_MANAGED_HOST_ID: "host-1",
        RAMULUS_AGENT_TOKEN: "secret-agent-token",
        RAMULUS_HOST_SOCKET: "/tmp/ramulus-host.sock",
      },
      "darwin",
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/Users/dev");
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.NODE_CHANNEL_FD).toBeUndefined();
    expect(env.NODE_CHANNEL_SERIALIZATION_MODE).toBeUndefined();
    expect(env.RAMULUS_MANAGED_INSTANCE_ID).toBeUndefined();
    expect(env.RAMULUS_MANAGED_MAINTENANCE).toBeUndefined();
    expect(env.RAMULUS_MANAGED_HOST_ID).toBeUndefined();
    expect(env.RAMULUS_AGENT_TOKEN).toBeUndefined();
    expect(env.RAMULUS_HOST_SOCKET).toBeUndefined();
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

  it("tracks scoped terminal activity tokens, unread completion transitions, focus clear, and Ctrl-C/Esc fallback", async () => {
    const terminals = new Terminals({ getActivityBaseUrl: () => "http://127.0.0.1:4317" });
    try {
      const info = await terminals.create("w-1", process.cwd(), { cols: 80, rows: 24 });
      const token = terminals.getActivityToken(info.id)!;
      expect(token).toMatch(/^[0-9a-f]{48}$/);
      expect(terminals.verifyActivityToken(info.id, token)).toBe(true);
      expect(terminals.verifyActivityToken(info.id, "0".repeat(48))).toBe(false);

      // running -> idle transitions set `unread: true`.
      const working = terminals.reportActivity(info.id, {
        state: "running",
        source: "claude",
        summary: "Editing files",
      });
      expect(working?.activity?.state).toBe("running");
      expect(working?.activity?.unread).toBe(false);

      const finished = terminals.reportActivity(info.id, { state: "idle", source: "claude" });
      expect(finished?.activity?.state).toBe("idle");
      expect(finished?.activity?.unread).toBe(true);

      // Focusing the terminal clears unread.
      const read = terminals.markActivityRead(info.id);
      expect(read?.activity?.unread).toBe(false);

      // needs-input sets unread and Ctrl-C immediately clears stuck status back to idle.
      const attn = terminals.reportActivity(info.id, {
        state: "needs-input",
        source: "claude",
        summary: "Approve tool",
      });
      expect(attn?.activity?.state).toBe("needs-input");
      expect(attn?.activity?.unread).toBe(true);

      terminals.write(info.id, "\x03");
      const cleared = terminals.info(info.id);
      expect(cleared?.activity?.state).toBe("idle");
      expect(cleared?.activity?.unread).toBe(false);

      // Passive resize WITHOUT clientId (e.g. legacy SSE/Relay caller) must NOT hijack active size owner.
      terminals.resize(info.id, 120, 36, { clientId: "desktop-1", claim: true });
      expect(terminals.info(info.id)?.cols).toBe(120);
      expect(terminals.info(info.id)?.rows).toBe(36);
      terminals.resize(info.id, 44, 18, { claim: false });
      expect(terminals.info(info.id)?.cols).toBe(120);
      expect(terminals.info(info.id)?.rows).toBe(36);
    } finally {
      await terminals.closeAll();
    }
  });

  it.skipIf(process.platform === "win32")(
    "escalates close() to SIGKILL on POSIX when a PTY ignores SIGHUP",
    async () => {
      const terminals = new Terminals();
      try {
        const info = await terminals.create("w-1", process.cwd(), { cols: 80, rows: 24 });
        const pty = terminals.get(info.id)!.pty!;
        const realKill = pty.kill.bind(pty);
        const signals: Array<string | undefined> = [];
        vi.spyOn(pty, "kill").mockImplementation((signal?: string) => {
          signals.push(signal);
          // Drop the initial default SIGHUP to simulate an initializing/trapping shell.
          if (!signal || signal === "SIGHUP") return;
          realKill(signal);
        });
        await terminals.closeAll();
        expect(signals).toEqual([undefined, "SIGKILL"]);
      } finally {
        await terminals.closeAll();
      }
    },
  );
});
