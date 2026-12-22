// Keyboard shortcuts registry, scoped conflict/dispatch engine, presets, platform-aware
// keycap formatting, persistence helpers and customizable terminal passthrough policy.
// Pure model (no React or DOM tree dependency) shared by Shell, Settings, Panes, Terminal and <Kbd>.
import type { MessageKey } from "@ramulus/i18n";
import type { T } from "../i18n.tsx";
import { NATIVE_EXECUTOR_NAMES, type NativeExecutor } from "./executor-names.ts";
import type { DestId } from "./ui-store.ts";

type ShortcutGroupId =
  "agent-drafts" | "tabs" | "layout" | "commands" | "conversation" | "view" | "navigation" | "pane";
export type ShortcutScope = "global" | "tabs" | "conversation" | "editor" | "browser" | "terminal" | "computer";
export type TerminalShortcutPolicy = "app" | "term";
export type ShortcutPresetId = "ramulus" | "web-safe" | "vscode";

export type ShortcutId =
  // Tabs & window groups
  | "new-agent"
  | `new-agent-${NativeExecutor}`
  | "new-window"
  | "new-terminal"
  | "new-browser"
  | "close-tab"
  | "close-group"
  | "close-other-tabs"
  | "reopen-closed-tab"
  | "next-tab"
  | "prev-tab"
  | "focus-prev-group"
  | "focus-next-group"
  // Layout & panels
  | "split-right"
  | "split-down"
  | "toggle-left"
  | "toggle-right"
  | "toggle-rail"
  // Commands & workspaces
  | "command-palette"
  | "quick-open"
  | "search-history"
  | "open-folder"
  | "new-project"
  | "open-settings"
  | "shortcuts-cheatsheet"
  // Conversation & Agents
  | "focus-composer"
  | "voice-dictate"
  | "stop-agent"
  | "archive-agent"
  | "next-attention"
  | "expand-composer"
  | "cycle-effort"
  | "conversation-find"
  | "prev-turn"
  | "next-turn"
  // View & display
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "toggle-appearance"
  // Navigation
  | "nav-back"
  | "nav-forward"
  | "go-workbench"
  | "go-computer"
  | "go-history"
  | "go-plans"
  | "go-spec"
  | "go-library"
  | "go-companion"
  // Pane-scoped
  | "browser-open-external"
  | "browser-focus-url"
  | "browser-reload"
  | "browser-hard-reload"
  | "browser-back"
  | "browser-forward"
  | "browser-find"
  | "browser-history"
  | "browser-capture"
  | "browser-devtools"
  | "file-save"
  | "file-send-selection"
  | "file-quick-ask"
  | "terminal-find"
  | "terminal-clear"
  | "computer-emergency-stop";

export interface ShortcutDef {
  id: ShortcutId;
  group: ShortcutGroupId;
  scope: ShortcutScope;
  label: MessageKey;
  /** Secondary hint shown under the action name when unmodified. */
  note?: MessageKey;
  /** Default canonical chords (empty = unassigned until the user sets one). */
  defaults: readonly string[];
  /** Windows/Linux alternatives when the browser conventions differ from macOS. */
  nonMacDefaults?: readonly string[];
  /** Destination navigated to by `go-*` shortcuts; its label formats `keys.goDest`. */
  dest?: DestId;
  destLabel?: MessageKey;
  executor?: NativeExecutor;
}

export interface ShortcutGroupDef {
  id: ShortcutGroupId;
  label: MessageKey;
}

export interface ShortcutPrefs {
  /** Custom chords per ShortcutId; omitted means default, empty array means explicitly cleared. */
  bindings: Partial<Record<ShortcutId, string[]>>;
  /** Whether app shortcuts or terminal keys take precedence while focused inside a terminal. */
  terminalPolicy: TerminalShortcutPolicy;
  /** Optional custom allowlist of ShortcutIds kept by Ramulus in `terminalPolicy === "term"` mode. */
  terminalAllowIds?: ShortcutId[];
}

export interface ShortcutPresetDef {
  id: ShortcutPresetId;
  label: MessageKey;
  description: MessageKey;
  bindings: Partial<Record<ShortcutId, readonly string[]>>;
}

export const SHORTCUT_GROUPS: readonly ShortcutGroupDef[] = [
  { id: "tabs", label: "keys.group.tabs" },
  { id: "layout", label: "keys.group.layout" },
  { id: "commands", label: "keys.group.commands" },
  { id: "conversation", label: "keys.group.conversation" },
  { id: "view", label: "keys.group.view" },
  { id: "navigation", label: "keys.group.navigation" },
  { id: "pane", label: "keys.group.pane" },
  { id: "agent-drafts", label: "keys.group.agentDrafts" },
];

export const SHORTCUT_SCOPE_LABEL: Readonly<Record<ShortcutScope, MessageKey>> = {
  global: "keys.scope.global",
  tabs: "keys.scope.tabs",
  conversation: "keys.scope.conversation",
  editor: "keys.scope.editor",
  browser: "keys.scope.browser",
  terminal: "keys.scope.terminal",
  computer: "keys.scope.computer",
};

const agentDraftShortcuts = (Object.keys(NATIVE_EXECUTOR_NAMES) as NativeExecutor[]).map<ShortcutDef>((executor) => ({
  id: `new-agent-${executor}`,
  group: "agent-drafts",
  scope: "tabs",
  label: "keys.newAgent",
  executor,
  defaults: [],
}));

export const SHORTCUTS: readonly ShortcutDef[] = [
  // Tabs & window groups
  { id: "new-agent", group: "tabs", scope: "tabs", label: "keys.newAgent", defaults: ["⌘T"] },
  { id: "new-window", group: "tabs", scope: "global", label: "window.new", defaults: ["⌘N"] },
  { id: "new-terminal", group: "tabs", scope: "tabs", label: "keys.newTerminal", defaults: ["⇧⌘T"] },
  { id: "new-browser", group: "tabs", scope: "tabs", label: "keys.newBrowser", defaults: ["⌥⌘T"] },
  { id: "close-tab", group: "tabs", scope: "tabs", label: "keys.closeTab", defaults: ["⌘W"] },
  {
    id: "close-group",
    group: "tabs",
    scope: "tabs",
    label: "keys.closeGroup",
    note: "keys.closeGroupNote",
    defaults: ["⇧⌘W"],
  },
  { id: "close-other-tabs", group: "tabs", scope: "tabs", label: "keys.closeOtherTabs", defaults: [] },
  { id: "reopen-closed-tab", group: "tabs", scope: "tabs", label: "keys.reopenClosed", defaults: [] },
  {
    id: "next-tab",
    group: "tabs",
    scope: "tabs",
    label: "keys.nextTab",
    defaults: ["⇧⌘]", "⌃Tab", "⌃PageDown", "⌥⌘ArrowRight"],
    nonMacDefaults: ["⌘Tab", "⌘PageDown", "⌥⌘ArrowRight"],
  },
  {
    id: "prev-tab",
    group: "tabs",
    scope: "tabs",
    label: "keys.prevTab",
    defaults: ["⇧⌘[", "⌃⇧Tab", "⌃PageUp", "⌥⌘ArrowLeft"],
    nonMacDefaults: ["⇧⌘Tab", "⌘PageUp", "⌥⌘ArrowLeft"],
  },
  { id: "focus-prev-group", group: "tabs", scope: "tabs", label: "keys.focusPrevGroup", defaults: ["⌘["] },
  { id: "focus-next-group", group: "tabs", scope: "tabs", label: "keys.focusNextGroup", defaults: ["⌘]"] },

  // Layout & panels
  { id: "split-right", group: "layout", scope: "global", label: "keys.splitRight", defaults: ["⌘D"] },
  { id: "split-down", group: "layout", scope: "global", label: "keys.splitDown", defaults: ["⇧⌘D"] },
  { id: "toggle-left", group: "layout", scope: "global", label: "keys.left", defaults: ["⌘B"] },
  { id: "toggle-right", group: "layout", scope: "global", label: "keys.right", defaults: ["⌘L"] },
  { id: "toggle-rail", group: "layout", scope: "global", label: "keys.rail", defaults: [] },

  // Commands & workspaces
  { id: "command-palette", group: "commands", scope: "global", label: "keys.palette", defaults: ["⌘K"] },
  { id: "quick-open", group: "commands", scope: "global", label: "keys.files", defaults: ["⌘P"] },
  { id: "search-history", group: "commands", scope: "global", label: "keys.searchHistory", defaults: ["⇧⌘F"] },
  { id: "open-folder", group: "commands", scope: "global", label: "keys.openFolder", defaults: ["⌘O"] },
  { id: "new-project", group: "commands", scope: "global", label: "keys.newProject", defaults: ["⇧⌘N"] },
  { id: "open-settings", group: "commands", scope: "global", label: "keys.settings", defaults: ["⌘,"] },
  { id: "shortcuts-cheatsheet", group: "commands", scope: "global", label: "keys.cheatsheet", defaults: ["⌘/"] },

  // Conversation & Agents
  { id: "focus-composer", group: "conversation", scope: "global", label: "keys.focusComposer", defaults: ["⇧⌘L"] },
  { id: "voice-dictate", group: "conversation", scope: "global", label: "keys.voiceDictate", defaults: ["⌥⌘V"] },
  { id: "stop-agent", group: "conversation", scope: "global", label: "keys.stopAgent", defaults: ["⌘."] },
  { id: "archive-agent", group: "conversation", scope: "tabs", label: "keys.archiveAgent", defaults: ["⇧⌘X"] },
  { id: "next-attention", group: "conversation", scope: "global", label: "keys.nextAttention", defaults: ["⇧⌘A"] },
  {
    id: "expand-composer",
    group: "conversation",
    scope: "conversation",
    label: "keys.expandComposer",
    defaults: ["⇧⌘E"],
  },
  {
    id: "cycle-effort",
    group: "conversation",
    scope: "conversation",
    label: "keys.cycleEffort",
    defaults: ["⌥⌘E"],
  },
  {
    id: "conversation-find",
    group: "conversation",
    scope: "conversation",
    label: "keys.conversationFind",
    defaults: ["⌘F"],
  },
  { id: "prev-turn", group: "conversation", scope: "conversation", label: "keys.prevTurn", defaults: ["⌘ArrowUp"] },
  { id: "next-turn", group: "conversation", scope: "conversation", label: "keys.nextTurn", defaults: ["⌘ArrowDown"] },

  // View & display
  { id: "zoom-in", group: "view", scope: "global", label: "keys.zoomIn", defaults: ["⌘="] },
  { id: "zoom-out", group: "view", scope: "global", label: "keys.zoomOut", defaults: ["⌘-"] },
  { id: "zoom-reset", group: "view", scope: "global", label: "keys.zoomReset", defaults: ["⌘0"] },
  { id: "toggle-appearance", group: "view", scope: "global", label: "keys.toggleAppearance", defaults: [] },

  // Navigation (follows rail order in DESTS per docs/en/product/phase-1.md)
  { id: "nav-back", group: "navigation", scope: "global", label: "keys.navBack", defaults: [] },
  { id: "nav-forward", group: "navigation", scope: "global", label: "keys.navForward", defaults: [] },
  {
    id: "go-workbench",
    group: "navigation",
    scope: "global",
    label: "keys.goDest",
    dest: "workbench",
    destLabel: "rail.workbench",
    defaults: ["⌘1"],
  },
  {
    id: "go-computer",
    group: "navigation",
    scope: "global",
    label: "keys.goDest",
    dest: "computer",
    destLabel: "rail.computer",
    defaults: ["⌘2"],
  },
  {
    id: "go-history",
    group: "navigation",
    scope: "global",
    label: "keys.goDest",
    dest: "history",
    destLabel: "rail.history",
    defaults: ["⌘3"],
  },
  {
    id: "go-plans",
    group: "navigation",
    scope: "global",
    label: "keys.goDest",
    dest: "plans",
    destLabel: "rail.plans",
    defaults: ["⌘4"],
  },
  {
    id: "go-spec",
    group: "navigation",
    scope: "global",
    label: "keys.goDest",
    dest: "spec",
    destLabel: "rail.spec",
    defaults: ["⌘5"],
  },
  {
    id: "go-library",
    group: "navigation",
    scope: "global",
    label: "keys.goDest",
    dest: "library",
    destLabel: "rail.library",
    defaults: ["⌘6"],
  },
  {
    id: "go-companion",
    group: "navigation",
    scope: "global",
    label: "keys.goDest",
    dest: "companion",
    destLabel: "rail.companion",
    defaults: ["⌘7"],
  },

  // Pane-scoped shortcuts (active only when the corresponding pane has focus)
  { id: "browser-open-external", group: "pane", scope: "browser", label: "browser.openExternal", defaults: ["⌥⌘O"] },
  { id: "browser-focus-url", group: "pane", scope: "browser", label: "keys.browserFocusUrl", defaults: ["⌘L"] },
  { id: "browser-reload", group: "pane", scope: "browser", label: "keys.browserReload", defaults: ["⌘R"] },
  { id: "browser-hard-reload", group: "pane", scope: "browser", label: "keys.browserHardReload", defaults: ["⇧⌘R"] },
  { id: "browser-back", group: "pane", scope: "browser", label: "keys.browserBack", defaults: ["⌘["] },
  { id: "browser-forward", group: "pane", scope: "browser", label: "keys.browserForward", defaults: ["⌘]"] },
  { id: "browser-find", group: "pane", scope: "browser", label: "keys.browserFind", defaults: ["⌘F"] },
  {
    id: "browser-history",
    group: "pane",
    scope: "browser",
    label: "keys.browserHistory",
    defaults: ["⌘Y"],
    nonMacDefaults: ["⌘H"],
  },
  { id: "browser-capture", group: "pane", scope: "browser", label: "keys.browserCapture", defaults: ["⇧⌘C"] },
  {
    id: "browser-devtools",
    group: "pane",
    scope: "browser",
    label: "keys.browserDevTools",
    defaults: ["⌥⌘I", "F12"],
    nonMacDefaults: ["⇧⌘I", "F12", "⌥⌘I"],
  },
  { id: "file-save", group: "pane", scope: "editor", label: "keys.fileSave", defaults: ["⌘S"] },
  {
    id: "file-send-selection",
    group: "pane",
    scope: "editor",
    label: "keys.fileSendSelection",
    defaults: ["⌥⌘L"],
  },
  {
    id: "file-quick-ask",
    group: "pane",
    scope: "editor",
    label: "keys.fileQuickAsk",
    defaults: ["⌥⌘K"],
  },
  { id: "terminal-find", group: "pane", scope: "terminal", label: "keys.terminalFind", defaults: ["⌘F"] },
  { id: "terminal-clear", group: "pane", scope: "terminal", label: "keys.terminalClear", defaults: ["⇧⌘K"] },
  {
    id: "computer-emergency-stop",
    group: "pane",
    scope: "computer",
    label: "keys.computerEmergencyStop",
    defaults: ["⇧⌘."],
  },
  ...agentDraftShortcuts,
];

export const SHORTCUT_BY_ID: Readonly<Record<ShortcutId, ShortcutDef>> = Object.fromEntries(
  SHORTCUTS.map((def) => [def.id, def]),
) as Record<ShortcutId, ShortcutDef>;

export const DEST_SHORTCUT_ID: Readonly<Record<DestId, ShortcutId>> = {
  workbench: "go-workbench",
  computer: "go-computer",
  history: "go-history",
  plans: "go-plans",
  spec: "go-spec",
  library: "go-library",
  companion: "go-companion",
};

export const SHORTCUT_PRESETS: readonly ShortcutPresetDef[] = [
  {
    id: "ramulus",
    label: "keys.preset.ramulus",
    description: "keys.preset.ramulusDesc",
    bindings: {},
  },
  {
    id: "web-safe",
    label: "keys.preset.webSafe",
    description: "keys.preset.webSafeDesc",
    bindings: {
      "new-agent": ["⌥⌘T"],
      "new-browser": ["⌥⌘/"],
      "new-terminal": ["⌥⇧⌘T"],
      "close-tab": ["⌥⌘W"],
      "close-group": ["⌥⇧⌘W"],
      "next-tab": ["⌥⌘]"],
      "prev-tab": ["⌥⌘["],
      "new-project": ["⌥⇧⌘N"],
      "search-history": ["⌥⇧⌘F"],
      "go-workbench": ["⌥⌘1"],
      "go-computer": ["⌥⌘2"],
      "go-history": ["⌥⌘3"],
      "go-plans": ["⌥⌘4"],
      "go-spec": ["⌥⌘5"],
      "go-library": ["⌥⌘6"],
      "go-companion": ["⌥⌘0"],
    },
  },
  {
    id: "vscode",
    label: "keys.preset.vscode",
    description: "keys.preset.vscodeDesc",
    bindings: {
      "command-palette": ["⇧⌘P", "⌘K"],
      "quick-open": ["⌘P"],
      "split-right": ["⌘\\"],
      "split-down": ["⇧⌘\\"],
      "toggle-left": ["⌘B"],
      "toggle-right": ["⌥⌘B"],
      "new-terminal": ["⌃`", "⇧⌘T"],
      "focus-composer": ["⌘J"],
    },
  },
];

const DEFAULT_TERMINAL_ALLOW_IDS: readonly ShortcutId[] = [
  "command-palette",
  "new-terminal",
  "close-tab",
  "close-group",
  "toggle-left",
  "toggle-right",
  "open-settings",
];

/** Candidate app shortcuts users can include in the Terminal-first allowlist. */
export const TERMINAL_ALLOWLIST_CANDIDATES: readonly ShortcutId[] = [
  "command-palette",
  "quick-open",
  "search-history",
  "new-agent",
  "new-browser",
  ...agentDraftShortcuts.map((def) => def.id),
  "new-terminal",
  "close-tab",
  "close-group",
  "next-tab",
  "prev-tab",
  "focus-prev-group",
  "focus-next-group",
  "split-right",
  "split-down",
  "toggle-left",
  "toggle-right",
  "focus-composer",
  "voice-dictate",
  "next-attention",
  "open-settings",
  "shortcuts-cheatsheet",
];

export function defaultShortcutPrefs(): ShortcutPrefs {
  return { bindings: {}, terminalPolicy: "app" };
}

function isScopedShortcut(def: ShortcutDef): boolean {
  return def.scope !== "global" && def.scope !== "tabs";
}

/** Whether two shortcut scopes can fire in the same active context and therefore conflict. */
export function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  if (a === b) return true;
  const globalLike = (s: ShortcutScope) => s === "global" || s === "tabs";
  return globalLike(a) && globalLike(b);
}

export function shortcutLabel(def: ShortcutDef, t: T): string {
  if (def.executor) return `${t(def.label)} · ${NATIVE_EXECUTOR_NAMES[def.executor]}`;
  return def.destLabel ? t("keys.goDest", { name: t(def.destLabel) }) : t(def.label);
}

const MOD_ORDER = ["⌃", "⌥", "⇧", "⌘"] as const;
type ModGlyph = (typeof MOD_ORDER)[number];
const MOD_SET = new Set<string>(MOD_ORDER);
const SYMBOL_KEY_SET = new Set<string>([...MOD_ORDER, "↵", "↩", "⌫", "⌦", "⇥", "↑", "↓", "←", "→"]);

const KEY_DISPLAY: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Enter: "↵",
  Return: "↵",
  Backspace: "⌫",
  Delete: "⌦",
  Tab: "⇥",
  Escape: "Esc",
  Esc: "Esc",
  esc: "Esc",
  Space: "Space",
  " ": "Space",
};

const NON_MAC_KEY_DISPLAY: Record<string, string> = {
  "⌘": "Ctrl",
  "⌃": "Ctrl",
  "⌥": "Alt",
  "⇧": "Shift",
  "↵": "Enter",
  "↩": "Enter",
  "⌫": "Backspace",
  "⌦": "Del",
  "⇥": "Tab",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Enter: "Enter",
  Return: "Enter",
  Backspace: "Backspace",
  Delete: "Del",
  Tab: "Tab",
  Escape: "Esc",
  Esc: "Esc",
  esc: "Esc",
  Space: "Space",
  " ": "Space",
};

const DISPLAY_TO_CANON_KEY: Record<string, string> = {
  "↑": "ArrowUp",
  "↓": "ArrowDown",
  "←": "ArrowLeft",
  "→": "ArrowRight",
  "↵": "Enter",
  "↩": "Enter",
  "⌫": "Backspace",
  "⌦": "Delete",
  "⇥": "Tab",
  Esc: "Escape",
  esc: "Escape",
  Space: "Space",
};

const NAMED_KEYS = new Set([
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Escape",
  "Space",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const MODIFIER_ONLY_KEYS = new Set([
  "Meta",
  "Control",
  "Alt",
  "Shift",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "OS",
  "Process",
  "Unidentified",
]);

const CODE_TO_KEY: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  Space: "Space",
  Tab: "Tab",
};
for (let i = 65; i <= 90; i++) {
  const ch = String.fromCharCode(i);
  CODE_TO_KEY[`Key${ch}`] = ch;
}
for (let i = 0; i <= 9; i++) {
  CODE_TO_KEY[`Digit${i}`] = String(i);
}

const SHIFTED_SYMBOLS = new Set('!@#$%^&*()_+{}|:"<>?~');

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return true;
  const src = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  return /Mac|iPhone|iPad|iPod/i.test(src);
}

interface ParsedChord {
  mods: ModGlyph[];
  key: string;
}

/** Splits a canonical chord (e.g. `⇧⌘T`, `⌘,`, `⌥⌘ArrowUp`) into ordered modifiers and canonical key. */
function parseChord(chord: string): ParsedChord | null {
  const raw = chord.trim();
  if (!raw) return null;
  let i = 0;
  const seen = new Set<ModGlyph>();
  while (i < raw.length && MOD_SET.has(raw[i] as string)) {
    seen.add(raw[i] as ModGlyph);
    i++;
  }
  const rest = raw.slice(i);
  if (!rest) return null;
  const key = normalizeKeyName(rest);
  if (!key) return null;
  return { mods: MOD_ORDER.filter((m) => seen.has(m)), key };
}

function normalizeKeyName(raw: string): string | null {
  if (!raw) return null;
  if (DISPLAY_TO_CANON_KEY[raw]) return DISPLAY_TO_CANON_KEY[raw];
  if (NAMED_KEYS.has(raw)) return raw;
  if (/^F([1-9]|1[0-2])$/i.test(raw)) return raw.toUpperCase();
  if (raw.length === 1) return /^[a-z]$/.test(raw) ? raw.toUpperCase() : raw;
  return null;
}

/** Returns canonical chord string (ordered `⌃⌥⇧⌘` + normalized key) or null if invalid. */
export function normalizeChord(chord: string): string | null {
  const parsed = parseChord(chord);
  if (!parsed) return null;
  return `${parsed.mods.join("")}${parsed.key}`;
}

/** Returns display tokens for a single chord, adapted to macOS glyphs or Windows/Linux labels. */
export function chordKeyTokens(chord: string, mac = true): string[] {
  const parsed = parseChord(chord);
  if (!parsed) {
    const rawDisplay = mac
      ? (KEY_DISPLAY[chord] ?? chord)
      : (NON_MAC_KEY_DISPLAY[chord] ?? KEY_DISPLAY[chord] ?? chord);
    return [rawDisplay];
  }
  if (mac) {
    return [...parsed.mods, KEY_DISPLAY[parsed.key] ?? parsed.key];
  }
  // On Windows/Linux, render modifiers in natural Ctrl + Alt + Shift order and deduplicate Ctrl/⌘.
  const out: string[] = [];
  const hasPrimary = parsed.mods.includes("⌘") || parsed.mods.includes("⌃");
  if (hasPrimary) out.push("Ctrl");
  if (parsed.mods.includes("⌘") && parsed.mods.includes("⌃")) out.push("Win");
  if (parsed.mods.includes("⌥")) out.push("Alt");
  if (parsed.mods.includes("⇧")) out.push("Shift");
  out.push(NON_MAC_KEY_DISPLAY[parsed.key] ?? KEY_DISPLAY[parsed.key] ?? parsed.key);
  return out;
}

/** Formats a chord string into a platform-appropriate readable label (e.g. `⇧⌘T` on macOS, `Ctrl+Shift+T` on Win/Linux). */
export function formatChordText(chord: string, mac = isMacPlatform()): string {
  const tokens = chordKeyTokens(chord, mac);
  return mac ? tokens.join("") : tokens.join("+");
}

export type KbdPart =
  | { kind: "key"; text: string; symbol?: boolean; mod?: boolean }
  | { kind: "sep"; text: string }
  | { kind: "label"; text: string };

const NON_MAC_MOD_LABELS = new Set(["Ctrl", "Alt", "Shift", "Win"]);

function keyPart(text: string): KbdPart {
  const isMod = text === "Fn" || MOD_SET.has(text) || NON_MAC_MOD_LABELS.has(text);
  return {
    kind: "key",
    text,
    ...(isMod ? { mod: true } : {}),
    ...(SYMBOL_KEY_SET.has(text) ? { symbol: true } : {}),
  };
}

function tokenizeChordSegment(segment: string, mac: boolean): KbdPart[] {
  const trimmed = segment.trim();
  if (!trimmed) return [];
  // Range like `⌘1–⌘9` or `⌘1-⌘9`
  const rangeMatch = trimmed.match(/^([⌃⌥⇧⌘]+\S+)\s*([–-])\s*([⌃⌥⇧⌘]+\S+)$/);
  if (rangeMatch?.[1] && rangeMatch[2] && rangeMatch[3]) {
    return [
      ...chordKeyTokens(rangeMatch[1], mac).map(keyPart),
      { kind: "sep", text: rangeMatch[2] },
      ...chordKeyTokens(rangeMatch[3], mac).map(keyPart),
    ];
  }
  // Chord followed by a short hint word, e.g. `↵ 排队` or `⌘↵ 引导`
  const leadChord = trimmed.match(/^([⌃⌥⇧⌘]*[↵↩⌫⌦⇥↑↓←→]|[⌃⌥⇧⌘]+\S+)\s+(.+)$/);
  if (leadChord?.[1] && leadChord[2]) {
    return [...chordKeyTokens(leadChord[1], mac).map(keyPart), { kind: "label", text: leadChord[2] }];
  }
  const parsed = parseChord(trimmed);
  if (parsed) return chordKeyTokens(trimmed, mac).map(keyPart);
  const display = mac
    ? (KEY_DISPLAY[trimmed] ?? trimmed)
    : (NON_MAC_KEY_DISPLAY[trimmed] ?? KEY_DISPLAY[trimmed] ?? trimmed);
  return [keyPart(display)];
}

/** Parses any shortcut string (single chord, range, or compound tooltip hint) into structured render tokens. */
export function parseKbdParts(raw: string, mac = true): KbdPart[] {
  const value = raw.trim();
  if (!value) return [];
  if (value.includes(" · ")) {
    const out: KbdPart[] = [];
    const pieces = value.split(" · ");
    for (let i = 0; i < pieces.length; i++) {
      if (i > 0) out.push({ kind: "sep", text: "·" });
      out.push(...tokenizeChordSegment(pieces[i] ?? "", mac));
    }
    return out;
  }
  return tokenizeChordSegment(value, mac);
}

/** Normalizes a search query or chord for flexible matching (`cmd+shift+t` / `⇧⌘T` / `ctrl+k`). */
export function chordSearchKey(value: string, mac = isMacPlatform()): string {
  let key = value
    .trim()
    .toLowerCase()
    .replace(/\b(?:command|cmd|meta)\b/g, "⌘")
    .replace(/\b(?:control|ctrl)\b/g, "⌃")
    .replace(/\b(?:option|opt|alt)\b/g, "⌥")
    .replace(/\bshift\b/g, "⇧")
    .replace(/\b(?:enter|return)\b/g, "↵")
    .replace(/\bescape\b/g, "esc")
    .replace(/\btab\b/g, "⇥")
    .replace(/[+\s]/g, "");
  if (mac) {
    const fnArrow = key.match(/^(?:fn([⌃⌥⇧⌘]*)|([⌃⌥⇧⌘]+)fn)(?:arrow)?(up|down|↑|↓)$/);
    if (fnArrow && !key.includes("⌃")) {
      const up = fnArrow[3] === "↑" || fnArrow[3] === "up";
      key = `${fnArrow[1] ?? fnArrow[2]}${up ? "pageup" : "pagedown"}`;
    }
  }
  // Match the printed Ctrl label on Windows/Linux and either modifier order (Cmd+Shift or Shift+Cmd).
  return key.replace(/^[⌃⌥⇧⌘]+/, (mods) => {
    const canonical = mac ? mods : mods.replaceAll("⌃", "⌘");
    return MOD_ORDER.filter((m) => canonical.includes(m)).join("");
  });
}

export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  getModifierState?(key: string): boolean;
  keyCode?: number;
}

/** Formats currently held modifier keys for live preview while recording a shortcut. */
export function formatHeldModifiers(
  e: Pick<KeyEventLike, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  mac = isMacPlatform(),
): string[] {
  const out: string[] = [];
  if (mac) {
    if (e.ctrlKey) out.push("⌃");
    if (e.altKey) out.push("⌥");
    if (e.shiftKey) out.push("⇧");
    if (e.metaKey) out.push("⌘");
  } else {
    if (e.ctrlKey) out.push("Ctrl");
    if (e.metaKey) out.push("Win");
    if (e.altKey) out.push("Alt");
    if (e.shiftKey) out.push("Shift");
  }
  return out;
}

export function isSystemShortcut(e: KeyEventLike, mac = isMacPlatform()): boolean {
  if (!mac) {
    return (e.metaKey && (!e.ctrlKey || e.key.startsWith("Arrow"))) || Boolean(e.getModifierState?.("AltGraph"));
  }
  return e.ctrlKey && Boolean(e.getModifierState?.("Fn"));
}

function eventToKey(e: KeyEventLike, mac: boolean): string | null {
  if (e.isComposing || e.keyCode === 229) return null;
  if (isSystemShortcut(e, mac)) return null;
  if (MODIFIER_ONLY_KEYS.has(e.key)) return null;
  if (mac && (e.key === "ArrowUp" || e.key === "ArrowDown") && e.getModifierState?.("Fn")) {
    return e.key === "ArrowUp" ? "PageUp" : "PageDown";
  }
  const fromCode = e.code ? CODE_TO_KEY[e.code] : undefined;
  if (e.key === "Dead") return fromCode ?? null;
  if (e.altKey && fromCode) return fromCode;
  if (e.shiftKey && fromCode && fromCode.length === 1 && !/^[A-Z]$/.test(fromCode)) return fromCode;
  if (e.key === " ") return "Space";
  if (e.key === "Esc") return "Escape";
  if (NAMED_KEYS.has(e.key)) return e.key;
  if (/^F([1-9]|1[0-2])$/i.test(e.key)) return e.key.toUpperCase();
  if (e.key.length === 1) {
    if (/^[a-zA-Z]$/.test(e.key)) return e.key.toUpperCase();
    if (SHIFTED_SYMBOLS.has(e.key) && fromCode) return fromCode;
    return e.key.toUpperCase();
  }
  return fromCode ?? null;
}

export type CaptureResult =
  { ok: true; chord: string } | { ok: false; reason: "modifier-only" | "cancel" | "needs-modifier" | "unsupported" };

/** Captures a keyboard event into a canonical chord during shortcut recording. */
export function captureShortcutEvent(e: KeyEventLike, mac = isMacPlatform()): CaptureResult {
  if (e.isComposing || e.keyCode === 229) return { ok: false, reason: "modifier-only" };
  if (MODIFIER_ONLY_KEYS.has(e.key)) return { ok: false, reason: "modifier-only" };
  const hasAnyMod = e.metaKey || e.ctrlKey || e.altKey || e.shiftKey;
  if ((e.key === "Escape" || e.key === "Esc") && !hasAnyMod) return { ok: false, reason: "cancel" };
  const key = eventToKey(e, mac);
  if (!key) return { ok: false, reason: "unsupported" };
  const isFnKey = /^F([1-9]|1[0-2])$/.test(key);
  if (!e.metaKey && !e.ctrlKey && !isFnKey) return { ok: false, reason: "needs-modifier" };

  const mods: ModGlyph[] = [];
  if (mac) {
    if (e.ctrlKey) mods.push("⌃");
    if (e.altKey) mods.push("⌥");
    if (e.shiftKey) mods.push("⇧");
    if (e.metaKey) mods.push("⌘");
  } else {
    // On non-macOS, bare Ctrl acts as the primary modifier (canonical `⌘`).
    if (e.ctrlKey && e.metaKey) mods.push("⌃");
    if (e.altKey) mods.push("⌥");
    if (e.shiftKey) mods.push("⇧");
    if (e.ctrlKey) mods.push("⌘");
  }
  const chord = normalizeChord(`${mods.join("")}${key}`);
  return chord ? { ok: true, chord } : { ok: false, reason: "unsupported" };
}

/** Checks whether a keyboard event matches a canonical chord. */
export function eventMatchesChord(e: KeyEventLike, chord: string, mac = isMacPlatform()): boolean {
  const key = eventToKey(e, mac);
  return key !== null && matchesChord(e, key, chord, mac);
}

function matchesChord(e: KeyEventLike, key: string, chord: string, mac: boolean): boolean {
  const parsed = parseChord(chord);
  if (!parsed || key !== parsed.key) return false;

  const needCtrl = parsed.mods.includes("⌃");
  const needAlt = parsed.mods.includes("⌥");
  const needShift = parsed.mods.includes("⇧");
  const needMeta = parsed.mods.includes("⌘");

  if (e.altKey !== needAlt || e.shiftKey !== needShift) return false;
  if (mac) {
    return e.metaKey === needMeta && e.ctrlKey === needCtrl;
  }
  if (needMeta && !needCtrl) {
    return e.ctrlKey && !e.metaKey;
  }
  return e.metaKey === needMeta && e.ctrlKey === needCtrl;
}

const WEB_RESERVED_CHORDS = new Set([
  "⌃Tab",
  "⌃⇧Tab",
  "⌘W",
  "⌘T",
  "⇧⌘T",
  "⌘N",
  "⇧⌘N",
  "⌘R",
  "⇧⌘R",
  "⌘1",
  "⌘2",
  "⌘3",
  "⌘4",
  "⌘5",
  "⌘6",
  "⌘7",
  "⌘8",
  "⌘9",
]);

const MAC_WEB_TAB_CHORDS = new Set(["⌃PageUp", "⌃PageDown", "⇧⌘[", "⇧⌘]", "⌥⌘ArrowLeft", "⌥⌘ArrowRight"]);
const PC_WEB_TAB_CHORDS = new Set(["⌘Tab", "⇧⌘Tab", "⌘PageUp", "⌘PageDown"]);
const MAC_OS_RESERVED_CHORDS = new Set(["⌘Q", "⌘H", "⌥⌘H", "⌘M", "⌘Tab", "⌘Space"]);

/** Advisory check for chords commonly intercepted by browsers or the host OS. */
export function reservedChordKind(chord: string, opts: { isWeb?: boolean; mac?: boolean } = {}): "web" | "os" | null {
  const norm = normalizeChord(chord);
  if (!norm) return null;
  const mac = opts.mac ?? isMacPlatform();
  if (mac && MAC_OS_RESERVED_CHORDS.has(norm)) return "os";
  const tabChords = mac ? MAC_WEB_TAB_CHORDS : PC_WEB_TAB_CHORDS;
  if (opts.isWeb && (WEB_RESERVED_CHORDS.has(norm) || tabChords.has(norm))) return "web";
  return null;
}

function sameIdSet(a: readonly ShortcutId[], b: readonly ShortcutId[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((id) => setB.has(id));
}

export function sanitizeShortcutPrefs(raw: unknown, mac = isMacPlatform()): ShortcutPrefs {
  const base = defaultShortcutPrefs();
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Partial<ShortcutPrefs>;
  const policy: TerminalShortcutPolicy = obj.terminalPolicy === "term" ? "term" : "app";
  const bindings: Partial<Record<ShortcutId, string[]>> = {};
  if (obj.bindings && typeof obj.bindings === "object") {
    for (const def of SHORTCUTS) {
      const entry = (obj.bindings as Record<string, unknown>)[def.id];
      if (!Array.isArray(entry)) continue;
      const cleaned: string[] = [];
      for (const item of entry) {
        if (typeof item !== "string") continue;
        const norm = normalizeChord(item);
        if (norm && !cleaned.includes(norm)) cleaned.push(norm);
      }
      if (!sameChords(cleaned, defaultChords(def.id, mac))) bindings[def.id] = cleaned;
    }
  }
  // Older Web-Safe presets stored only the Agent override. Keep their browser key reachable.
  if (obj.bindings?.["new-browser"] === undefined && bindings["new-agent"]?.includes("⌥⌘T")) {
    bindings["new-browser"] = ["⌥⌘/"];
  }
  let terminalAllowIds: ShortcutId[] | undefined;
  if (Array.isArray(obj.terminalAllowIds)) {
    const cleanedAllow: ShortcutId[] = [];
    for (const id of obj.terminalAllowIds) {
      if (typeof id === "string" && id in SHORTCUT_BY_ID && !cleanedAllow.includes(id as ShortcutId)) {
        cleanedAllow.push(id as ShortcutId);
      }
    }
    if (!sameIdSet(cleanedAllow, DEFAULT_TERMINAL_ALLOW_IDS)) {
      terminalAllowIds = cleanedAllow;
    }
  }
  return terminalAllowIds !== undefined
    ? { bindings, terminalPolicy: policy, terminalAllowIds }
    : { bindings, terminalPolicy: policy };
}

function sameChords(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function defaultChords(id: ShortcutId, mac?: boolean): readonly string[] {
  const def = SHORTCUT_BY_ID[id];
  return def.nonMacDefaults && !(mac ?? isMacPlatform()) ? def.nonMacDefaults : def.defaults;
}

export function effectiveChords(id: ShortcutId, prefs?: ShortcutPrefs | null): string[] {
  return prefs?.bindings?.[id] ?? [...defaultChords(id)];
}

export function primaryChord(id: ShortcutId, prefs?: ShortcutPrefs | null): string | undefined {
  const custom = prefs?.bindings?.[id];
  return (custom ?? defaultChords(id))[0];
}

export function isShortcutModified(id: ShortcutId, prefs?: ShortcutPrefs | null): boolean {
  const custom = prefs?.bindings?.[id];
  if (custom === undefined) return false;
  return !sameChords(custom, defaultChords(id));
}

export function isShortcutCleared(id: ShortcutId, prefs?: ShortcutPrefs | null): boolean {
  const custom = prefs?.bindings?.[id];
  return custom !== undefined && custom.length === 0 && defaultChords(id).length > 0;
}

export function setShortcutChords(prefs: ShortcutPrefs, id: ShortcutId, chords: readonly string[]): ShortcutPrefs {
  const cleaned: string[] = [];
  for (const raw of chords) {
    const norm = normalizeChord(raw);
    if (norm && !cleaned.includes(norm)) cleaned.push(norm);
  }
  const nextBindings = { ...prefs.bindings };
  if (sameChords(cleaned, defaultChords(id))) {
    delete nextBindings[id];
  } else {
    nextBindings[id] = cleaned;
  }
  return { ...prefs, bindings: nextBindings };
}

export function resetShortcut(prefs: ShortcutPrefs, id: ShortcutId): ShortcutPrefs {
  if (!(id in prefs.bindings)) return prefs;
  const nextBindings = { ...prefs.bindings };
  delete nextBindings[id];
  return { ...prefs, bindings: nextBindings };
}

export function resetAllShortcuts(prefs: ShortcutPrefs): ShortcutPrefs {
  if (!Object.keys(prefs.bindings).length && prefs.terminalAllowIds === undefined) return prefs;
  return { bindings: {}, terminalPolicy: prefs.terminalPolicy };
}

/** Applies a full keymap preset (replacing custom bindings cleanly while keeping terminal policy). */
export function applyShortcutPreset(prefs: ShortcutPrefs, presetId: ShortcutPresetId): ShortcutPrefs {
  const preset = SHORTCUT_PRESETS.find((p) => p.id === presetId);
  if (!preset) return prefs;
  let next: ShortcutPrefs = { ...prefs, bindings: {} };
  for (const [id, chords] of Object.entries(preset.bindings) as [ShortcutId, readonly string[]][]) {
    next = setShortcutChords(next, id, chords);
  }
  return next;
}

/** Detects if the current bindings match one of the built-in presets exactly. */
export function detectShortcutPreset(prefs?: ShortcutPrefs | null): ShortcutPresetId | "custom" {
  for (const preset of SHORTCUT_PRESETS) {
    let matches = true;
    for (const def of SHORTCUTS) {
      const expected = preset.bindings[def.id] ?? defaultChords(def.id);
      if (!sameChords(effectiveChords(def.id, prefs), expected)) {
        matches = false;
        break;
      }
    }
    if (matches) return preset.id;
  }
  return "custom";
}

export function countModifiedShortcuts(prefs?: ShortcutPrefs | null): number {
  let count = 0;
  for (const def of SHORTCUTS) if (isShortcutModified(def.id, prefs)) count++;
  return count;
}

/** Finds all shortcut IDs that share an effective chord with another action in an overlapping scope. */
export function findShortcutConflicts(prefs?: ShortcutPrefs | null): Map<ShortcutId, ShortcutId[]> {
  const byChord = new Map<string, ShortcutId[]>();
  for (const def of SHORTCUTS) {
    for (const chord of effectiveChords(def.id, prefs)) {
      const list = byChord.get(chord) ?? [];
      list.push(def.id);
      byChord.set(chord, list);
    }
  }
  const out = new Map<ShortcutId, ShortcutId[]>();
  for (const ids of byChord.values()) {
    if (ids.length < 2) continue;
    for (const id of ids) {
      const scopeA = SHORTCUT_BY_ID[id].scope;
      for (const other of ids) {
        if (other === id) continue;
        if (!scopesOverlap(scopeA, SHORTCUT_BY_ID[other].scope)) continue;
        const list = out.get(id) ?? [];
        if (!list.includes(other)) list.push(other);
        out.set(id, list);
      }
    }
  }
  return out;
}

/** Finds all actions in overlapping scopes currently bound to `chord`. */
export function findChordOwners(chord: string, excludeId: ShortcutId, prefs?: ShortcutPrefs | null): ShortcutId[] {
  const norm = normalizeChord(chord);
  if (!norm) return [];
  const targetScope = SHORTCUT_BY_ID[excludeId].scope;
  const owners: ShortcutId[] = [];
  for (const def of SHORTCUTS) {
    if (def.id === excludeId) continue;
    if (!scopesOverlap(targetScope, def.scope)) continue;
    if (effectiveChords(def.id, prefs).includes(norm)) owners.push(def.id);
  }
  return owners;
}

/** Finds the first overlapping-scope action currently bound to `chord`, if any. */
export function findChordOwner(chord: string, excludeId: ShortcutId, prefs?: ShortcutPrefs | null): ShortcutId | null {
  return findChordOwners(chord, excludeId, prefs)[0] ?? null;
}

/** Swaps a captured `chord` from `otherId` into `id` (at `index`), moving `id`'s previous chord to `otherId`. */
export function swapShortcutChords(
  prefs: ShortcutPrefs,
  id: ShortcutId,
  index: number,
  chord: string,
  otherId: ShortcutId,
): ShortcutPrefs {
  const curTarget = effectiveChords(id, prefs);
  const replacedChord = index >= 0 ? curTarget[index] : curTarget[0];
  const nextTarget = index < 0 ? [...curTarget, chord] : curTarget.map((c, i) => (i === index ? chord : c));
  const curOther = effectiveChords(otherId, prefs);
  const nextOther = curOther.map((c) => (c === chord ? (replacedChord ?? "") : c)).filter(Boolean);
  let next = setShortcutChords(prefs, otherId, nextOther);
  next = setShortcutChords(next, id, nextTarget);
  return next;
}

export interface ResolveShortcutOptions {
  mac?: boolean;
  scopes?: readonly ShortcutScope[];
}

export function resolveShortcutEvent(
  e: KeyEventLike,
  prefs?: ShortcutPrefs | null,
  optsOrMac: boolean | ResolveShortcutOptions = isMacPlatform(),
): ShortcutId | null {
  const mac = typeof optsOrMac === "boolean" ? optsOrMac : (optsOrMac.mac ?? isMacPlatform());
  const key = eventToKey(e, mac);
  if (!key) return null;
  const scopeFilter = typeof optsOrMac === "object" && optsOrMac.scopes ? new Set(optsOrMac.scopes) : null;
  let fallback: ShortcutId | null = null;
  for (const def of SHORTCUTS) {
    if (scopeFilter && !scopeFilter.has(def.scope)) continue;
    // By default (no scope filter), only resolve global + tab actions so pane-scoped keys never misfire globally.
    if (!scopeFilter && isScopedShortcut(def)) continue;
    // A new default must never take over a user's existing binding after an upgrade.
    const custom = prefs?.bindings?.[def.id];
    if (fallback && !custom) continue;
    for (const chord of custom ?? defaultChords(def.id, mac)) {
      if (!matchesChord(e, key, chord, mac)) continue;
      if (custom) return def.id;
      fallback = def.id;
      break;
    }
  }
  return fallback;
}

/** Let the shell handle tab switches before a focused widget consumes the same navigation key. */
export function isTabSwitchShortcut(e: KeyEventLike, prefs?: ShortcutPrefs | null, mac = isMacPlatform()): boolean {
  if (!e.ctrlKey && !e.metaKey) return false;
  const action = resolveShortcutEvent(e, prefs, mac);
  return action === "next-tab" || action === "prev-tab";
}

export function effectiveTerminalAllowIds(prefs?: ShortcutPrefs | null): ShortcutId[] {
  return prefs?.terminalAllowIds ? [...prefs.terminalAllowIds] : [...DEFAULT_TERMINAL_ALLOW_IDS];
}

export function toggleTerminalAllowId(prefs: ShortcutPrefs, id: ShortcutId): ShortcutPrefs {
  const cur = new Set(effectiveTerminalAllowIds(prefs));
  if (cur.has(id)) cur.delete(id);
  else cur.add(id);
  const list = [...cur];
  if (sameIdSet(list, DEFAULT_TERMINAL_ALLOW_IDS)) {
    const { terminalAllowIds: _drop, ...rest } = prefs;
    return rest;
  }
  return { ...prefs, terminalAllowIds: list };
}

/**
 * Decides whether a key event originating inside an active xterm terminal should be handled by
 * Ramulus (`true`) or passed directly to the PTY (`false`).
 */
export function shouldAppHandleInTerminal(
  e: KeyEventLike,
  prefs?: ShortcutPrefs | null,
  mac = isMacPlatform(),
): boolean {
  const key = eventToKey(e, mac);
  if (!key) return false;
  const isFnKey = /^F([1-9]|1[0-2])$/.test(key);
  // Let browser-style tab navigation through without taking Ctrl editing keys from the PTY.
  if (e.ctrlKey && !e.metaKey && !e.altKey && (key === "Tab" || key === "PageUp" || key === "PageDown")) {
    const action = resolveShortcutEvent(e, prefs, mac);
    if (action === "next-tab" || action === "prev-tab") {
      return prefs?.terminalPolicy !== "term" || effectiveTerminalAllowIds(prefs).includes(action);
    }
  }
  // Keep Ctrl+<key> terminal chords inside the PTY (on macOS Cmd stays available; elsewhere require Shift/Alt/Fn).
  if (mac) {
    if (e.ctrlKey && !e.metaKey && !isFnKey) return false;
  } else if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && !isFnKey) {
    return false;
  }
  const matched = resolveShortcutEvent(e, prefs, { mac, scopes: ["global", "tabs"] });
  if (!matched) return false;
  const policy = prefs?.terminalPolicy ?? "app";
  if (policy === "app") return true;
  const allowSet = new Set(effectiveTerminalAllowIds(prefs));
  if (!allowSet.has(matched)) return false;
  return mac ? e.metaKey || isFnKey : e.shiftKey || e.altKey || isFnKey;
}
