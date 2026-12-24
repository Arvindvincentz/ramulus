import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultDesktopShellPreferences,
  loadDesktopShellPreferences,
  loadDesktopUpdateHistory,
  mergeDesktopShellPreferences,
  SHELL_PREFS_FILENAME,
  saveDesktopShellPreferences,
  saveDesktopUpdateHistory,
  validateQuickEntryShortcut,
} from "./preferences.ts";

describe("Desktop update attempt persistence", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("keeps legacy profiles out of automatic downloads and remembers a deliberate opt-out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-patches-"));
    tempDirs.push(dir);
    const merge = (patch: unknown) => mergeDesktopShellPreferences(loadDesktopShellPreferences(dir), patch).prefs;
    expect(merge({ autoUpgradeLocalHost: true, silentHostPatches: "yes" }).silentHostPatches).toBeUndefined();
    await saveDesktopShellPreferences(dir, merge({ silentHostPatches: true }));
    expect(loadDesktopShellPreferences(dir).silentHostPatches).toBe(true);
    expect(merge({ silentHostPatches: false }).silentHostPatches).toBe(false);
    await saveDesktopShellPreferences(dir, merge({ autoUpgradeLocalHost: false }));
    expect(merge({ autoUpgradeLocalHost: true }).silentHostPatches).toBe(false);
  });

  it("keeps the validated Nightly install record local, private, and readable after restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-update-history-"));
    tempDirs.push(dir);
    const history = {
      channel: "nightly" as const,
      pending: "nightly:1.2.3-nightly.4",
      installAttempt: {
        result: "pending" as const,
        source: {
          version: "1.2.3-nightly.3",
          sha: "a".repeat(40),
          channel: "nightly" as const,
          architecture: "darwin-arm64",
        },
        target: {
          version: "1.2.3-nightly.4",
          sha: "b".repeat(40),
          channel: "nightly" as const,
          architecture: "darwin-arm64",
        },
        validatedDigest: { sha256: "c".repeat(64), sha512: Buffer.alloc(64, 9).toString("base64") },
        attemptedAt: 1_800_000_000_000,
      },
    };
    expect(saveDesktopUpdateHistory(join(dir, "missing"), history)).toBe(false);
    expect(saveDesktopUpdateHistory(dir, history)).toBe(true);
    const path = join(dir, "update-history.json");
    const info = await stat(path);
    if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o600);
    expect(loadDesktopUpdateHistory(dir)).toEqual(history);
  });

  it("drops malformed digests and renderer-only messages from persisted confirmation records", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-update-history-invalid-"));
    tempDirs.push(dir);
    const historyPath = join(dir, "update-history.json");
    await writeFile(
      historyPath,
      JSON.stringify({
        installAttempt: {
          result: "unchanged",
          source: {
            version: "1.2.3-nightly.3",
            sha: "a".repeat(40),
            channel: "nightly",
            architecture: "darwin-arm64",
          },
          target: {
            version: "1.2.3-nightly.4",
            sha: "b".repeat(40),
            channel: "nightly",
            architecture: "darwin-arm64",
          },
          validatedDigest: { sha256: "bad", sha512: Buffer.alloc(64, 9).toString("base64") },
          attemptedAt: 1_800_000_000_000,
          completedAt: 1_800_000_000_001,
          message: "A message from a previous locale",
        },
      }),
    );
    expect(loadDesktopUpdateHistory(dir)).toEqual({});
  });
});

describe("Desktop shell preferences and shortcut validation", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("provides platform-appropriate defaults and recovers from missing or malformed files", async () => {
    expect(defaultDesktopShellPreferences("darwin")).toEqual({
      closeToTray: true,
      launchAtLogin: false,
      quickEntryShortcut: "Option+Space",
      updateChannel: "stable",
      updateMode: "notify",
      updatePausedUntil: 0,
      keepAwakeMode: "off",
      autoUpgradeLocalHost: true,
    });
    expect(defaultDesktopShellPreferences("win32")).toEqual({
      closeToTray: true,
      launchAtLogin: false,
      quickEntryShortcut: "Ctrl+Alt+Space",
      updateChannel: "stable",
      updateMode: "notify",
      updatePausedUntil: 0,
      keepAwakeMode: "off",
      autoUpgradeLocalHost: true,
    });
    expect(defaultDesktopShellPreferences("linux").quickEntryShortcut).toBe("Ctrl+Alt+Space");

    const dir = await mkdtemp(join(tmpdir(), "ramulus-prefs-"));
    tempDirs.push(dir);

    expect(loadDesktopShellPreferences(dir, "darwin")).toEqual(defaultDesktopShellPreferences("darwin"));

    await writeFile(join(dir, SHELL_PREFS_FILENAME), "{corrupt json", "utf8");
    expect(loadDesktopShellPreferences(dir, "linux")).toEqual(defaultDesktopShellPreferences("linux"));
    await writeFile(join(dir, SHELL_PREFS_FILENAME), JSON.stringify({ quickEntryShortcut: "Alt+Space" }));
    expect(loadDesktopShellPreferences(dir, "win32").quickEntryShortcut).toBe("Alt+Space");
  });

  it.each(["stable", "beta"] as const)("seeds automatic Desktop and Host updates once on %s", async (channel) => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-fresh-prefs-"));
    tempDirs.push(dir);
    const first = loadDesktopShellPreferences(dir, "darwin", channel);
    expect(first).toMatchObject({
      updateChannel: channel,
      updateMode: "auto",
      updatePausedUntil: 0,
      autoUpgradeLocalHost: true,
      silentHostPatches: true,
    });
    expect(JSON.parse(await readFile(join(dir, SHELL_PREFS_FILENAME), "utf8"))).toEqual(first);
    expect(loadDesktopShellPreferences(dir, "darwin")).toEqual(first);
    const off = mergeDesktopShellPreferences(first, { silentHostPatches: false }).prefs;
    await saveDesktopShellPreferences(dir, off);
    expect(loadDesktopShellPreferences(dir, "darwin", channel)).toEqual(off);
    expect(mergeDesktopShellPreferences(off, { closeToTray: false }).prefs.silentHostPatches).toBe(false);
  });

  it.each(["notify", "manual", "auto"] as const)(
    "keeps existing %s profiles and their pause on a channel change",
    async (updateMode) => {
      const dir = await mkdtemp(join(tmpdir(), "ramulus-legacy-prefs-"));
      tempDirs.push(dir);
      const saved = {
        updateMode,
        updateChannel: "stable",
        autoUpgradeLocalHost: false,
        updatePausedUntil: Date.now() + 60_000,
      };
      await writeFile(join(dir, SHELL_PREFS_FILENAME), JSON.stringify(saved));
      const prefs = loadDesktopShellPreferences(dir, "darwin", "beta");
      expect(prefs).toMatchObject(saved);
      expect(prefs.silentHostPatches).toBeUndefined();
      expect(JSON.parse(await readFile(join(dir, SHELL_PREFS_FILENAME), "utf8"))).toEqual(saved);
    },
  );

  it("seeds automatic updates only for new Nightly profiles without overwriting saved choices", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-nightly-prefs-"));
    tempDirs.push(dir);
    expect(loadDesktopShellPreferences(dir, "darwin", "nightly")).toMatchObject({
      updateMode: "auto",
      silentHostPatches: true,
    });
    expect(loadDesktopShellPreferences(dir, "darwin")).toMatchObject({ updateMode: "auto", silentHostPatches: true });
    await writeFile(join(dir, SHELL_PREFS_FILENAME), JSON.stringify({ updateMode: "manual" }));
    expect(loadDesktopShellPreferences(dir, "darwin", "nightly").updateMode).toBe("manual");
  });

  it("persists preferences atomically with 0o600 permissions and reloads them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramulus-prefs-save-"));
    tempDirs.push(dir);

    await saveDesktopShellPreferences(dir, {
      closeToTray: false,
      launchAtLogin: true,
      quickEntryShortcut: "CmdOrCtrl+Shift+Space",
      updateChannel: "beta",
    });

    const prefsPath = join(dir, SHELL_PREFS_FILENAME);
    const info = await stat(prefsPath);
    if (process.platform !== "win32") {
      expect(info.mode & 0o777).toBe(0o600);
    }

    const raw = JSON.parse(await readFile(prefsPath, "utf8")) as Record<string, unknown>;
    expect(raw).toEqual({
      closeToTray: false,
      launchAtLogin: true,
      quickEntryShortcut: "CmdOrCtrl+Shift+Space",
      updateChannel: "beta",
      updateMode: "notify",
      updatePausedUntil: 0,
      keepAwakeMode: "off",
      autoUpgradeLocalHost: true,
    });
    expect(loadDesktopShellPreferences(dir, "darwin")).toEqual(raw);

    const toggled = mergeDesktopShellPreferences(loadDesktopShellPreferences(dir, "darwin"), {
      autoUpgradeLocalHost: false,
    });
    expect(toggled.prefs.autoUpgradeLocalHost).toBe(false);
  });

  it("validates safe shortcuts and rejects malformed, unsafe, overly long, or OS-reserved accelerators", () => {
    expect(validateQuickEntryShortcut("Option+Space")).toEqual({ ok: true, accelerator: "Option+Space" });
    expect(validateQuickEntryShortcut("alt+space")).toEqual({ ok: true, accelerator: "Alt+Space" });
    expect(validateQuickEntryShortcut("CmdOrCtrl+Shift+k")).toEqual({
      ok: true,
      accelerator: "CmdOrCtrl+Shift+K",
    });
    expect(validateQuickEntryShortcut("Ctrl+Alt+F2")).toEqual({ ok: true, accelerator: "Ctrl+Alt+F2" });
    expect(validateQuickEntryShortcut("Shift+F12")).toEqual({ ok: true, accelerator: "Shift+F12" });

    const badShortcuts: unknown[] = [
      "",
      "   ",
      123,
      "Space", // no modifier
      "A", // single key
      "Shift+A", // Shift-only typing hijack
      "Alt+", // trailing plus
      "+Space", // leading plus
      "Alt+Ctrl", // modifiers only
      "Alt+Alt+Space", // duplicate modifier
      "Alt+Option+Space", // duplicate modifier alias
      "Alt+Space+K", // multiple keys
      "Foo+Space", // invalid modifier
      "Alt+UnknownKey", // invalid key
      "Alt+Space\nInjected", // control char
      "Command+Q", // OS-reserved quit
      "Alt+F4", // OS-reserved close
      "Ctrl+Alt+Delete",
      "Option+Control+Delete",
      "Meta+Left",
      "Super+Shift+Right",
      "Control+Super+Up",
      "Super+Tab",
      "Alt+Tab", // OS-reserved switcher
      "CmdOrCtrl+C", // OS-reserved copy
      `CmdOrCtrl+Shift+Alt+${"A".repeat(30)}`, // > 40 chars
    ];
    for (const candidate of badShortcuts) {
      expect(validateQuickEntryShortcut(candidate).ok, `expected "${String(candidate)}" to fail`).toBe(false);
    }
  });

  it("merges partial preference patches while keeping the prior valid shortcut on invalid input", () => {
    const current = defaultDesktopShellPreferences("darwin");
    const validMerge = mergeDesktopShellPreferences(
      current,
      { closeToTray: false, updateChannel: "beta", quickEntryShortcut: "Ctrl+Shift+Space" },
      "darwin",
    );
    expect(validMerge).toEqual({
      prefs: {
        closeToTray: false,
        launchAtLogin: false,
        quickEntryShortcut: "Ctrl+Shift+Space",
        updateChannel: "beta",
        updateMode: "notify",
        updatePausedUntil: 0,
        keepAwakeMode: "off",
        autoUpgradeLocalHost: true,
      },
      shortcutError: null,
    });

    const invalidMerge = mergeDesktopShellPreferences(
      validMerge.prefs,
      { launchAtLogin: true, quickEntryShortcut: "Space", showTrayCount: true },
      "darwin",
    );
    expect(invalidMerge.shortcutError).toBeTruthy();
    expect(invalidMerge.prefs).toEqual({
      closeToTray: false,
      launchAtLogin: true,
      quickEntryShortcut: "Ctrl+Shift+Space",
      updateChannel: "beta",
      updateMode: "notify",
      updatePausedUntil: 0,
      keepAwakeMode: "off",
      autoUpgradeLocalHost: true,
    });
  });
});
