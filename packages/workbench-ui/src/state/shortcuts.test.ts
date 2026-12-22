import { describe, expect, it } from "vitest";
import {
  applyShortcutPreset,
  captureShortcutEvent,
  chordKeyTokens,
  chordSearchKey,
  countModifiedShortcuts,
  defaultChords,
  defaultShortcutPrefs,
  detectShortcutPreset,
  effectiveChords,
  effectiveTerminalAllowIds,
  eventMatchesChord,
  findChordOwner,
  findChordOwners,
  findShortcutConflicts,
  formatChordText,
  isShortcutCleared,
  isShortcutModified,
  isTabSwitchShortcut,
  normalizeChord,
  parseKbdParts,
  primaryChord,
  reservedChordKind,
  resetAllShortcuts,
  resetShortcut,
  resolveShortcutEvent,
  type ShortcutPrefs,
  sanitizeShortcutPrefs,
  scopesOverlap,
  setShortcutChords,
  shouldAppHandleInTerminal,
  swapShortcutChords,
  toggleTerminalAllowId,
} from "./shortcuts.ts";

describe("shortcuts model", () => {
  it("normalizes chords into canonical modifier order and tokenizes them cleanly", () => {
    expect(normalizeChord("⌘⇧t")).toBe("⇧⌘T");
    expect(normalizeChord("⌘⌥⌃⇧k")).toBe("⌃⌥⇧⌘K");
    expect(normalizeChord("⌘,")).toBe("⌘,");
    expect(normalizeChord("⌘Enter")).toBe("⌘Enter");
    expect(normalizeChord("")).toBeNull();

    expect(chordKeyTokens("⇧⌘T")).toEqual(["⇧", "⌘", "T"]);
    expect(chordKeyTokens("⌘,")).toEqual(["⌘", ","]);
    expect(chordKeyTokens("⌘Enter")).toEqual(["⌘", "↵"]);
    expect(chordKeyTokens("Esc")).toEqual(["Esc"]);
  });

  it("parses simple chords, ranges and compound tooltip strings into structured KbdParts", () => {
    expect(parseKbdParts("⇧⌘T")).toEqual([
      { kind: "key", text: "⇧", mod: true, symbol: true },
      { kind: "key", text: "⌘", mod: true, symbol: true },
      { kind: "key", text: "T" },
    ]);
    expect(parseKbdParts("⌘1–⌘9")).toEqual([
      { kind: "key", text: "⌘", mod: true, symbol: true },
      { kind: "key", text: "1" },
      { kind: "sep", text: "–" },
      { kind: "key", text: "⌘", mod: true, symbol: true },
      { kind: "key", text: "9" },
    ]);
    expect(parseKbdParts("↵ 排队 · ⌘↵ 引导")).toEqual([
      { kind: "key", text: "↵", symbol: true },
      { kind: "label", text: "排队" },
      { kind: "sep", text: "·" },
      { kind: "key", text: "⌘", mod: true, symbol: true },
      { kind: "key", text: "↵", symbol: true },
      { kind: "label", text: "引导" },
    ]);
  });

  it("captures macOS Alt/Shift modified keys accurately via KeyboardEvent.code", () => {
    // macOS Option+Cmd+T reports e.key = "†" with e.code = "KeyT"
    expect(
      captureShortcutEvent(
        { key: "†", code: "KeyT", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false },
        true,
      ),
    ).toEqual({ ok: true, chord: "⌥⌘T" });

    // Shift+Cmd+1 reports e.key = "!" with e.code = "Digit1"
    expect(
      captureShortcutEvent(
        { key: "!", code: "Digit1", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        true,
      ),
    ).toEqual({ ok: true, chord: "⇧⌘1" });

    // Bare key requires modifier unless F1–F12
    expect(
      captureShortcutEvent(
        { key: "a", code: "KeyA", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
        true,
      ),
    ).toEqual({ ok: false, reason: "needs-modifier" });

    expect(
      captureShortcutEvent(
        { key: "F5", code: "F5", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
        true,
      ),
    ).toEqual({ ok: true, chord: "F5" });

    // Escape cancels capture; pure modifiers wait
    expect(
      captureShortcutEvent({ key: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, true),
    ).toEqual({ ok: false, reason: "cancel" });
    expect(
      captureShortcutEvent({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true),
    ).toEqual({ ok: false, reason: "modifier-only" });
  });

  it("matches exact modifiers on macOS and primary Ctrl on non-macOS", () => {
    const macCmdT = { key: "t", code: "KeyT", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const macCtrlT = { key: "t", code: "KeyT", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
    const macShiftCmdT = { key: "T", code: "KeyT", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };

    expect(eventMatchesChord(macCmdT, "⌘T", true)).toBe(true);
    expect(eventMatchesChord(macCtrlT, "⌘T", true)).toBe(false);
    expect(eventMatchesChord(macCtrlT, "⌃T", true)).toBe(true);
    expect(eventMatchesChord(macShiftCmdT, "⌘T", true)).toBe(false);
    expect(eventMatchesChord(macShiftCmdT, "⇧⌘T", true)).toBe(true);

    // Non-macOS treats Ctrl as canonical primary modifier `⌘`
    expect(eventMatchesChord(macCtrlT, "⌘T", false)).toBe(true);
    expect(eventMatchesChord(macCmdT, "⌘T", false)).toBe(false);
    expect(captureShortcutEvent(macCmdT, false).ok).toBe(false);
    expect(resolveShortcutEvent({ ...macCmdT, key: "d", code: "KeyD" }, null, false)).toBeNull();
    const altGraph = { ...macCtrlT, altKey: true, getModifierState: (mod: string) => mod === "AltGraph" };
    expect(resolveShortcutEvent(altGraph, applyShortcutPreset(defaultShortcutPrefs(), "web-safe"), false)).toBeNull();
    expect(captureShortcutEvent(altGraph, false).ok).toBe(false);
  });

  it.each(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "c", "f", "r"])(
    "leaves system window management with %s to the OS",
    (key) => {
      const input = { key, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
      const mac = { ...input, getModifierState: (mod: string) => mod === "Fn" };
      const custom = sanitizeShortcutPrefs({ bindings: { "quick-open": [`⌃${key}`] } });
      expect(resolveShortcutEvent(mac, custom, true)).toBeNull();
      expect(captureShortcutEvent(mac, true).ok).toBe(false);
      expect(resolveShortcutEvent({ ...input, ctrlKey: false, metaKey: true }, null, false)).toBeNull();
      if (key.startsWith("Arrow")) {
        expect(eventMatchesChord({ ...input, metaKey: true }, `⌃⌘${key}`, false)).toBe(false);
      }
    },
  );

  it("keeps redo and browser history distinct on Windows and Linux", () => {
    const event = { key: "y", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    const options = { mac: false, scopes: ["browser"] } as const;
    expect(resolveShortcutEvent(event, null, options)).toBeNull();
    expect(resolveShortcutEvent({ ...event, key: "h" }, null, options)).toBe("browser-history");
  });

  it.each([true, false])("keeps cycling effort local to the composer and rebindable (mac=%s)", (mac) => {
    const options = { mac, scopes: ["conversation"] } as const;
    const event = { key: mac ? "Dead" : "e", code: "KeyE", metaKey: mac, ctrlKey: !mac, altKey: true, shiftKey: false };
    expect(resolveShortcutEvent(event, null, mac)).toBeNull();
    expect(resolveShortcutEvent(event, null, options)).toBe("cycle-effort");
    const custom = setShortcutChords(defaultShortcutPrefs(), "cycle-effort", ["F8"]);
    expect(resolveShortcutEvent(event, custom, options)).toBeNull();
    const rebound = { ...event, key: "F8", code: "F8", altKey: false, metaKey: false, ctrlKey: false };
    expect(resolveShortcutEvent(rebound, custom, options)).toBe("cycle-effort");
    expect(resolveShortcutEvent(rebound, setShortcutChords(custom, "cycle-effort", []), options)).toBeNull();
  });

  it.each([
    ["prev-tab", "{", "BracketLeft", "PageUp", "ArrowLeft", true],
    ["next-tab", "}", "BracketRight", "PageDown", "ArrowRight", false],
  ] as const)("dispatches browser-style %s on each platform", (id, key, code, page, arrow, shiftKey) => {
    const meta = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    const ctrl = { metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
    const bracket = { ...meta, key, code };
    const pageKey = { ...ctrl, key: page };
    expect(resolveShortcutEvent(bracket, null, true)).toBe(id);
    expect(resolveShortcutEvent(pageKey, null, false)).toBe(id);
    const direction = page === "PageUp" ? "Up" : "Down";
    const ctrlArrow = { ...ctrl, key: `Arrow${direction}` };
    const fnArrow = { ...ctrlArrow, getModifierState: (mod: string) => mod === "Fn" };
    const chord = `⌃${page}`;
    expect(defaultChords(id, true)[0]).toBe(shiftKey ? "⇧⌘[" : "⇧⌘]");
    expect(formatChordText(chord, true)).toBe(chord);
    expect(chordSearchKey(`Fn+Control+${direction}`, true)).not.toBe(chordSearchKey(chord, true));
    expect(resolveShortcutEvent(pageKey, null, true)).toBe(id);
    expect(resolveShortcutEvent(fnArrow, null, true)).toBeNull();
    expect(isTabSwitchShortcut(fnArrow, null, true)).toBe(false);
    expect(isTabSwitchShortcut(ctrlArrow, null, true)).toBe(false);
    expect(captureShortcutEvent(fnArrow, true).ok).toBe(false);
    expect(resolveShortcutEvent(ctrlArrow, null, true)).toBeNull();
    expect(resolveShortcutEvent({ ...pageKey, ctrlKey: false }, null, true)).toBeNull();
    expect(resolveShortcutEvent({ ...pageKey, shiftKey: true }, null, true)).toBeNull();
    expect(shouldAppHandleInTerminal(pageKey, null, true)).toBe(true);
    expect(shouldAppHandleInTerminal(fnArrow, null, true)).toBe(false);
    expect(
      resolveShortcutEvent({ ...bracket, shiftKey: false, key: code === "BracketLeft" ? "[" : "]" }, null, true),
    ).toBe(shiftKey ? "focus-prev-group" : "focus-next-group");
    expect(shouldAppHandleInTerminal(pageKey, null, false)).toBe(true);
    for (const mac of [true, false]) {
      const tab = { ...ctrl, key: "Tab", shiftKey };
      const optionArrow = { ...(mac ? meta : ctrl), key: arrow, altKey: true, shiftKey: false };
      expect(resolveShortcutEvent(tab, null, mac)).toBe(id);
      expect(resolveShortcutEvent(optionArrow, null, mac)).toBe(id);
      expect(resolveShortcutEvent({ ...tab, ctrlKey: false }, null, mac)).toBeNull();
      expect(shouldAppHandleInTerminal(tab, null, mac)).toBe(true);
      const term: ShortcutPrefs = { terminalPolicy: "term", bindings: {} };
      expect(shouldAppHandleInTerminal(tab, term, mac)).toBe(false);
      expect(shouldAppHandleInTerminal(tab, toggleTerminalAllowId(term, id), mac)).toBe(true);
      const cleared = setShortcutChords(term, id, []);
      expect(resolveShortcutEvent(tab, cleared, mac)).toBeNull();
      expect(resolveShortcutEvent(pageKey, cleared, mac)).toBeNull();
      expect(isTabSwitchShortcut(pageKey, cleared, mac)).toBe(false);
      expect(resolveShortcutEvent(mac ? bracket : pageKey, cleared, mac)).toBeNull();
      for (const chord of defaultChords(id, mac).slice(0, 2)) {
        expect(reservedChordKind(chord, { isWeb: true, mac })).toBe("web");
      }
    }
  });

  it.each([true, false])("separates Agent, terminal and browser creation across presets (mac %s)", (mac) => {
    const key = { key: "t", code: "KeyT", metaKey: mac, ctrlKey: !mac, altKey: false, shiftKey: false };
    const browser = { ...key, key: mac ? "†" : "t", altKey: true };
    expect(resolveShortcutEvent(key, null, mac)).toBe("new-agent");
    expect(resolveShortcutEvent({ ...key, shiftKey: true }, null, mac)).toBe("new-terminal");
    expect(resolveShortcutEvent(browser, null, mac)).toBe("new-browser");
    const web = applyShortcutPreset(defaultShortcutPrefs(), "web-safe");
    expect(resolveShortcutEvent(browser, web, mac)).toBe("new-agent");
    expect(resolveShortcutEvent({ ...browser, key: "/", code: "Slash" }, web, mac)).toBe("new-browser");
    const legacy = { ...web.bindings };
    delete legacy["new-browser"];
    expect(sanitizeShortcutPrefs({ bindings: legacy }, mac)).toEqual(web);
    expect(sanitizeShortcutPrefs({ bindings: { ...legacy, "new-browser": [] } }, mac).bindings["new-browser"]).toEqual(
      [],
    );
    const custom = sanitizeShortcutPrefs({ bindings: { "quick-open": ["⌥⌘T"] } }, mac);
    expect(resolveShortcutEvent(browser, custom, mac)).toBe("quick-open");
  });

  it("keeps Web-Safe tab keys inside the page and respects existing customizations", () => {
    const web = applyShortcutPreset(defaultShortcutPrefs(), "web-safe");
    const mods = { metaKey: true, ctrlKey: false, altKey: true, shiftKey: false };
    expect(resolveShortcutEvent({ ...mods, key: "[", code: "BracketLeft" }, web, true)).toBe("prev-tab");
    expect(resolveShortcutEvent({ ...mods, key: "]", code: "BracketRight" }, web, true)).toBe("next-tab");
    expect(
      resolveShortcutEvent({ ...mods, key: "Tab", ctrlKey: true, metaKey: false, altKey: false }, web, true),
    ).toBeNull();
    const custom = sanitizeShortcutPrefs({ bindings: { "next-attention": ["⇧⌘X"], "quick-open": ["⇧⌘]"] } });
    const archive = { ...mods, key: "X", code: "KeyX", altKey: false, shiftKey: true };
    expect(resolveShortcutEvent(archive, null, true)).toBe("archive-agent");
    expect(resolveShortcutEvent({ ...archive, metaKey: false, ctrlKey: true }, null, false)).toBe("archive-agent");
    expect(resolveShortcutEvent(archive, custom, true)).toBe("next-attention");
    expect(resolveShortcutEvent({ ...archive, key: "}", code: "BracketRight" }, custom, true)).toBe("quick-open");
    expect(resolveShortcutEvent({ ...mods, key: "a", code: "KeyA" }, null, true)).toBeNull();
  });

  it("manages overrides, clearing, conflicts, sanitization and reset", () => {
    let prefs = defaultShortcutPrefs();
    expect(primaryChord("quick-open", prefs)).toBe("⌘P");
    expect(primaryChord("go-companion", prefs)).toBe("⌘7");
    expect(isShortcutModified("quick-open", prefs)).toBe(false);

    prefs = setShortcutChords(prefs, "quick-open", ["⇧⌘O"]);
    expect(primaryChord("quick-open", prefs)).toBe("⇧⌘O");
    expect(isShortcutModified("quick-open", prefs)).toBe(true);
    expect(countModifiedShortcuts(prefs)).toBe(1);

    // Resolving reflects the new custom binding and stops matching the old one
    expect(
      resolveShortcutEvent(
        { key: "O", code: "KeyO", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        prefs,
        true,
      ),
    ).toBe("quick-open");
    expect(
      resolveShortcutEvent(
        { key: "p", code: "KeyP", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
        prefs,
        true,
      ),
    ).toBeNull();

    // Clearing removes the chord cleanly
    prefs = setShortcutChords(prefs, "new-agent", []);
    expect(effectiveChords("new-agent", prefs)).toEqual([]);
    expect(primaryChord("new-agent", prefs)).toBeUndefined();
    expect(isShortcutCleared("new-agent", prefs)).toBe(true);

    // Conflicts are detected across actions
    expect(findChordOwner("⌘O", "new-agent", prefs)).toBe("open-folder");
    prefs = setShortcutChords(prefs, "new-browser", ["⌘O"]);
    const conflicts = findShortcutConflicts(prefs);
    expect(conflicts.get("new-browser")).toEqual(["open-folder"]);
    expect(conflicts.get("open-folder")).toEqual(["new-browser"]);

    // Resetting single action and all actions
    prefs = resetShortcut(prefs, "new-browser");
    expect(findShortcutConflicts(prefs).size).toBe(0);
    prefs = resetAllShortcuts(prefs);
    expect(countModifiedShortcuts(prefs)).toBe(0);
    expect(primaryChord("go-companion", prefs)).toBe("⌘7");

    // Sanitization drops malformed bindings and unknown ids
    const sanitized = sanitizeShortcutPrefs({
      terminalPolicy: "term",
      bindings: { "quick-open": ["⌘⇧o", "bad", "⇧⌘O"], unknown: ["⌘X"] },
    });
    expect(sanitized).toEqual({ terminalPolicy: "term", bindings: { "quick-open": ["⇧⌘O"] } });
  });

  it("enforces terminal shortcut policy while preserving Ctrl editing keys", () => {
    const appPrefs = defaultShortcutPrefs();
    const termPrefs = { ...appPrefs, terminalPolicy: "term" as const };
    const ctrlK = { key: "k", code: "KeyK", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
    const cmdK = { key: "k", code: "KeyK", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const cmdD = { key: "d", code: "KeyD", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };

    // Bare Ctrl+K always stays with the terminal (even on non-Mac)
    expect(shouldAppHandleInTerminal(ctrlK, appPrefs, true)).toBe(false);
    expect(shouldAppHandleInTerminal(ctrlK, appPrefs, false)).toBe(false);

    // App-first lets ⌘D and ⌘K run in Ramulus on macOS
    expect(shouldAppHandleInTerminal(cmdK, appPrefs, true)).toBe(true);
    expect(shouldAppHandleInTerminal(cmdD, appPrefs, true)).toBe(true);

    // Terminal-first keeps essential ⌘K but yields non-essential ⌘D to terminal
    expect(shouldAppHandleInTerminal(cmdK, termPrefs, true)).toBe(true);
    expect(shouldAppHandleInTerminal(cmdD, termPrefs, true)).toBe(false);
  });

  it("normalizes chord search text across symbol and word aliases", () => {
    expect(chordSearchKey("Shift+Cmd+T")).toBe("⇧⌘t");
    expect(chordSearchKey("opt+cmd+o")).toBe("⌥⌘o");
    expect(chordSearchKey("Ctrl + K", true)).toBe("⌃k");
    expect(chordSearchKey("Cmd+Shift+[", true)).toBe(chordSearchKey("⇧⌘[", true));
    expect(chordSearchKey("Ctrl+Shift+Tab", false)).toBe(chordSearchKey("⇧⌘Tab", false));
    expect(chordSearchKey("Ctrl+Shift+X", false)).toBe(chordSearchKey("⇧⌘X", false));
  });

  it("isolates pane-scoped shortcuts from global conflicts and dispatches only within matching scopes", () => {
    const prefs = defaultShortcutPrefs();
    expect(scopesOverlap("global", "tabs")).toBe(true);
    expect(scopesOverlap("global", "browser")).toBe(false);
    expect(scopesOverlap("browser", "editor")).toBe(false);
    expect(scopesOverlap("browser", "browser")).toBe(true);

    // Default keymap has zero overlapping-scope conflicts even though Browser uses ⌘[/⌘] alongside nav-back/nav-forward
    expect(findShortcutConflicts(prefs).size).toBe(0);
    expect(findChordOwners("⌘[", "browser-back", prefs)).toEqual([]);

    const cmdL = { key: "l", code: "KeyL", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const cmdR = { key: "r", code: "KeyR", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    // Global resolution keeps ⌘L bound to toggle-right and leaves pane-only ⌘R unhandled
    expect(resolveShortcutEvent(cmdL, prefs, { mac: true, scopes: ["global", "tabs"] })).toBe("toggle-right");
    expect(resolveShortcutEvent(cmdR, prefs, { mac: true, scopes: ["global", "tabs"] })).toBeNull();
    // Browser scope resolves browser-focus-url (⌘L) and browser-reload (⌘R) cleanly
    expect(resolveShortcutEvent(cmdL, prefs, { mac: true, scopes: ["browser"] })).toBe("browser-focus-url");
    expect(resolveShortcutEvent(cmdR, prefs, { mac: true, scopes: ["browser"] })).toBe("browser-reload");
  });

  it("applies and detects keymap presets, swaps conflicting chords, and formats non-macOS keycaps", () => {
    let prefs = defaultShortcutPrefs();
    expect(detectShortcutPreset(prefs)).toBe("ramulus");

    prefs = applyShortcutPreset(prefs, "web-safe");
    expect(detectShortcutPreset(prefs)).toBe("web-safe");
    expect(primaryChord("close-tab", prefs)).toBe("⌥⌘W");
    expect(primaryChord("new-agent", prefs)).toBe("⌥⌘T");
    expect(primaryChord("go-companion", prefs)).toBe("⌥⌘0");

    prefs = applyShortcutPreset(prefs, "vscode");
    expect(detectShortcutPreset(prefs)).toBe("vscode");
    expect(primaryChord("command-palette", prefs)).toBe("⇧⌘P");
    expect(primaryChord("split-right", prefs)).toBe("⌘\\");

    // Swap two chords atomically
    const base = defaultShortcutPrefs();
    const swapped = swapShortcutChords(base, "quick-open", 0, "⌘K", "command-palette");
    expect(primaryChord("quick-open", swapped)).toBe("⌘K");
    expect(primaryChord("command-palette", swapped)).toBe("⌘P");

    // Cross-platform keycap labels
    expect(chordKeyTokens("⇧⌘T", false)).toEqual(["Ctrl", "Shift", "T"]);
    expect(formatChordText("⌘Enter", false)).toBe("Ctrl+Enter");
    expect(parseKbdParts("⌘K", false)).toEqual([
      { kind: "key", text: "Ctrl", mod: true },
      { kind: "key", text: "K" },
    ]);

    // Reserved chord detection
    expect(reservedChordKind("⌘W", { isWeb: true, mac: true })).toBe("web");
    expect(reservedChordKind("⌘Q", { isWeb: false, mac: true })).toBe("os");
    expect(reservedChordKind("⌥W", { isWeb: true, mac: true })).toBeNull();
  });

  it("supports custom terminal allowlist entries in terminal-first mode", () => {
    let prefs: ShortcutPrefs = { ...defaultShortcutPrefs(), terminalPolicy: "term" };
    const cmdD = { key: "d", code: "KeyD", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    expect(shouldAppHandleInTerminal(cmdD, prefs, true)).toBe(false);

    prefs = toggleTerminalAllowId(prefs, "split-right");
    expect(effectiveTerminalAllowIds(prefs)).toContain("split-right");
    expect(shouldAppHandleInTerminal(cmdD, prefs, true)).toBe(true);

    // Toggling off restores default shape (no redundant terminalAllowIds array)
    prefs = toggleTerminalAllowId(prefs, "split-right");
    expect(prefs.terminalAllowIds).toBeUndefined();
    expect(shouldAppHandleInTerminal(cmdD, prefs, true)).toBe(false);
  });

  it("registers voice-dictate with conflict-free cross-platform default ⌥⌘V and supports customization", () => {
    const base = defaultShortcutPrefs();
    expect(primaryChord("voice-dictate", base)).toBe("⌥⌘V");
    expect(formatChordText("⌥⌘V", true)).toBe("⌥⌘V");
    expect(formatChordText("⌥⌘V", false)).toBe("Ctrl+Alt+V");
    expect(findShortcutConflicts(base).size).toBe(0);
    expect(findShortcutConflicts(applyShortcutPreset(base, "web-safe")).size).toBe(0);
    expect(findShortcutConflicts(applyShortcutPreset(base, "vscode")).size).toBe(0);

    // Matches Option+Cmd+V on macOS (e.key is "√" while e.code is "KeyV") and Ctrl+Alt+V on Windows/Linux
    expect(
      resolveShortcutEvent(
        { key: "√", code: "KeyV", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false },
        base,
        { mac: true, scopes: ["global", "tabs"] },
      ),
    ).toBe("voice-dictate");
    expect(
      resolveShortcutEvent(
        { key: "v", code: "KeyV", metaKey: false, ctrlKey: true, altKey: true, shiftKey: false },
        base,
        { mac: false, scopes: ["global", "tabs"] },
      ),
    ).toBe("voice-dictate");

    // Rebinding updates primary chord cleanly
    const rebound = setShortcutChords(base, "voice-dictate", ["⇧⌘V"]);
    expect(primaryChord("voice-dictate", rebound)).toBe("⇧⌘V");
    expect(isShortcutModified("voice-dictate", rebound)).toBe(true);
    expect(isShortcutCleared("voice-dictate", setShortcutChords(base, "voice-dictate", []))).toBe(true);
  });
});
