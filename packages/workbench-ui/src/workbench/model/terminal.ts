import { type HostClient, HostRequestError, isTransientHostReadError } from "@ramulus/client";
import type { ITheme } from "@xterm/xterm";
import { useCallback, useSyncExternalStore } from "react";
import { formatUserError } from "../../errors.ts";
import type { T } from "../../i18n.tsx";
import { defaultTypographyPrefs, resolveTerminalFontStack } from "../../state/typography.ts";
import type { TerminalTab, UiStore } from "../../state/ui-store.ts";

export type TerminalStatus =
  | { kind: "starting" }
  | { kind: "running" }
  | { kind: "exited"; code: number | null }
  | { kind: "disconnected"; message: string | null }
  | { kind: "error"; message: string }
  | { kind: "gone" };

// Only an established output stream can resume safely from its cursor.
// Creation and input failures must keep their own outcome and feedback.
export function terminalDisconnectStatus(id: string | null, error: unknown, t: T): TerminalStatus {
  if (id && error instanceof HostRequestError && error.status === 404) return { kind: "gone" };
  // A gateway may provide its own code on the fallback stream. An actual
  // workspace or PTY failure also uses 503 and needs specific guidance.
  const gatewayFailure =
    error instanceof HostRequestError &&
    [502, 503, 504].includes(error.status) &&
    error.code !== "terminal_unavailable" &&
    error.code !== "workspace_unavailable";
  const needsAction = error instanceof HostRequestError && Boolean(error.nextAction);
  if (id && !needsAction && (error == null || gatewayFailure || isTransientHostReadError(error))) {
    return { kind: "disconnected", message: null };
  }
  return { kind: id ? "disconnected" : "error", message: formatUserError(error, t) };
}

interface TerminalController {
  giveToAgent: () => void;
  openSearch: () => void;
  clear: () => void;
  copy: () => void;
  paste: () => void;
  selectAll: () => void;
  restart: () => void;
  kill: () => void;
  focus: () => void;
}

export interface TerminalRuntime {
  status: TerminalStatus;
  hasOutput: boolean;
  hasSelection: boolean;
  controller: TerminalController | null;
}

type TerminalSize = { cols: number; rows: number };
type TerminalSession = { id: string; initialSize?: TerminalSize };

const DEFAULT_RUNTIME: TerminalRuntime = Object.freeze<TerminalRuntime>({
  status: { kind: "starting" },
  hasOutput: false,
  hasSelection: false,
  controller: null,
});

const runtimes = new Map<string, TerminalRuntime>();
const listeners = new Map<string, Set<() => void>>();

function notify(localId: string) {
  const subs = listeners.get(localId);
  if (!subs) return;
  for (const fn of subs) fn();
}

export function getTerminalRuntime(localId: string): TerminalRuntime {
  return runtimes.get(localId) ?? DEFAULT_RUNTIME;
}

export function updateTerminalRuntime(localId: string, patch: Partial<TerminalRuntime>) {
  const prev = runtimes.get(localId) ?? DEFAULT_RUNTIME;
  const next: TerminalRuntime = { ...prev, ...patch };
  if (
    prev.status === next.status &&
    prev.hasOutput === next.hasOutput &&
    prev.hasSelection === next.hasSelection &&
    prev.controller === next.controller
  ) {
    return;
  }
  runtimes.set(localId, next);
  notify(localId);
}

export function clearTerminalRuntime(localId: string) {
  if (!runtimes.delete(localId)) return;
  notify(localId);
}

const NOOP_UNSUB = () => {};

export function useTerminalRuntime(localId: string | null): TerminalRuntime {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!localId) return NOOP_UNSUB;
      let set = listeners.get(localId);
      if (!set) {
        set = new Set();
        listeners.set(localId, set);
      }
      set.add(onStoreChange);
      return () => {
        set.delete(onStoreChange);
        if (!set.size) listeners.delete(localId);
      };
    },
    [localId],
  );
  const getSnapshot = useCallback(() => (localId ? getTerminalRuntime(localId) : DEFAULT_RUNTIME), [localId]);
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_RUNTIME);
}

// A pane can unmount or split while the Host is still creating its terminal.
const creating = new WeakMap<TerminalTab, Promise<TerminalSession>>();

export async function ensureTerminal(
  ui: UiStore,
  client: HostClient,
  localId: string,
  size: TerminalSize,
): Promise<TerminalSession | null> {
  const tab = ui.getState().terms[localId];
  if (!tab) return null;
  if (tab.terminalId) return { id: tab.terminalId };
  const pending = creating.get(tab);
  if (pending) return pending;
  const request = client
    .createTerminal(tab.workspaceId, size)
    .then((info) => {
      ui.getState().set((s) =>
        s.terms[localId] === tab
          ? { terms: { ...s.terms, [localId]: { ...tab, terminalId: info.id, title: info.title || tab.title } } }
          : {},
      );
      return { id: info.id, initialSize: size };
    })
    .finally(() => creating.delete(tab));
  creating.set(tab, request);
  return request;
}

/**
 * Cleans an OSC 0/2 title into a concise, scannable tab label.
 * Strips control bytes, redundant `user@host:` prefixes and long leading path segments.
 */
export function formatOscTitle(raw: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable terminal control characters from OSC titles
  let text = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!text) return null;
  // Common zsh/bash OSC format: `user@host: ~/path` or `user@host:~/path`
  text = text.replace(/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\s*/, "").trim();
  if (!text) return null;
  // Abbreviate deep paths while keeping short paths and commands intact.
  if (text.length > 28 && /^(~\/|\/|[A-Za-z]:\\)/.test(text) && !/\s--\S/.test(text)) {
    const sep = text.includes("\\") && !text.includes("/") ? "\\" : "/";
    const parts = text.split(sep).filter(Boolean);
    if (parts.length >= 2) {
      const tail = parts.slice(-2).join(sep);
      text = tail.length <= 28 ? tail : (parts.at(-1) ?? tail);
    }
  }
  return text.length > 48 ? `${text.slice(0, 47)}…` : text;
}

export function displayTerminalTitle(tab: TerminalTab | undefined, fallback: string): string {
  return tab?.customTitle?.trim() || tab?.oscTitle?.trim() || tab?.title?.trim() || fallback;
}

/**
 * Default monospace stack tuned for crisp ASCII, CJK, and Nerd Font / Powerline glyphs
 * (Symbols Nerd Font Mono covers PUA & Plane-15 icons without replacing Latin letters).
 */
export const TERMINAL_FONT_FAMILY = resolveTerminalFontStack(defaultTypographyPrefs());

const LIGHT_ANSI: Partial<ITheme> = {
  black: "#2c2e33",
  red: "#c23b3b",
  green: "#1f7a47",
  yellow: "#945a0c",
  blue: "#225bb5",
  magenta: "#873c9c",
  cyan: "#0e747a",
  white: "#6c707a",
  brightBlack: "#5c606a",
  brightRed: "#d64545",
  brightGreen: "#238d52",
  brightYellow: "#ab690e",
  brightBlue: "#2b6cd1",
  brightMagenta: "#9c48b3",
  brightCyan: "#128990",
  brightWhite: "#1d1e21",
};

const DARK_ANSI: Partial<ITheme> = {
  black: "#454954",
  red: "#f07c7c",
  green: "#7ad49b",
  yellow: "#e8be74",
  blue: "#7cb4f5",
  magenta: "#d296e8",
  cyan: "#6ed0d6",
  white: "#d7dbe2",
  brightBlack: "#747b89",
  brightRed: "#f79c9c",
  brightGreen: "#9be3b4",
  brightYellow: "#f2d294",
  brightBlue: "#9ec8fa",
  brightMagenta: "#e2b5f2",
  brightCyan: "#92e0e5",
  brightWhite: "#f5f7fa",
};

const SAFE_XTERM_COLOR_RE = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*[\d.]+\s*,[\s\d.,%]+\))$/i;
const COLOR_SRGB_RE = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/i;

let colorNormCtx: CanvasRenderingContext2D | null | undefined;
const normalizedColorCache = new Map<string, string>();

/** Normalizes modern CSS colors (e.g. `color-mix(in oklab, ...)`, `oklab(...)`) into xterm-safe `#hex`/`rgb()`. */
export function resolveXtermColor(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (trimmed.toLowerCase() === "transparent") return "rgba(0, 0, 0, 0)";
  if (SAFE_XTERM_COLOR_RE.test(trimmed)) return trimmed;
  const cached = normalizedColorCache.get(trimmed);
  if (cached) return cached;

  let candidate = trimmed;
  if (typeof document !== "undefined") {
    if (colorNormCtx === undefined) {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        colorNormCtx = canvas.getContext("2d");
      } catch {
        colorNormCtx = null;
      }
    }
    if (colorNormCtx) {
      colorNormCtx.fillStyle = "#000000";
      colorNormCtx.fillStyle = trimmed;
      const first = String(colorNormCtx.fillStyle);
      if (first !== "#000000") {
        candidate = first;
      } else {
        colorNormCtx.fillStyle = "#ffffff";
        colorNormCtx.fillStyle = trimmed;
        const second = String(colorNormCtx.fillStyle);
        candidate = second === "#000000" ? "#000000" : second !== "#ffffff" ? second : "";
      }
    }
  }

  let resolved: string | null = null;
  if (SAFE_XTERM_COLOR_RE.test(candidate)) {
    resolved = candidate;
  } else {
    const srgb = COLOR_SRGB_RE.exec(candidate);
    if (srgb) {
      const r = Math.max(0, Math.min(255, Math.round(Number(srgb[1]) * 255)));
      const g = Math.max(0, Math.min(255, Math.round(Number(srgb[2]) * 255)));
      const b = Math.max(0, Math.min(255, Math.round(Number(srgb[3]) * 255)));
      const a = srgb[4] !== undefined ? Math.max(0, Math.min(1, Number(srgb[4]))) : 1;
      resolved = a < 1 ? `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})` : `rgb(${r}, ${g}, ${b})`;
    }
  }
  if (!resolved) return fallback;
  if (normalizedColorCache.size >= 64) normalizedColorCache.clear();
  normalizedColorCache.set(trimmed, resolved);
  return resolved;
}

export function buildTerminalTheme(
  appearance: "light" | "dark",
  readVar: (name: string, fallback: string) => string,
  backgroundToken = "--terminal-fill",
): ITheme {
  const dark = appearance === "dark";
  const bgFallback = dark ? "#121316" : "#f4f4f6";
  const fgFallback = dark ? "#f1f2f5" : "#1d1e21";
  const background = resolveXtermColor(readVar(backgroundToken, bgFallback), bgFallback);
  const foreground = resolveXtermColor(readVar("--text", fgFallback), fgFallback);
  const cursor = resolveXtermColor(readVar("--brand-accent", foreground), foreground);
  const selectionBackground = dark ? "#3b425299" : "#2d5ea82e";
  const selectionInactiveBackground = dark ? "#3b425259" : "#2d5ea81a";
  return {
    ...(dark ? DARK_ANSI : LIGHT_ANSI),
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground,
    selectionInactiveBackground,
    scrollbarSliderBackground: dark ? "rgba(235, 240, 248, 0.16)" : "rgba(24, 25, 29, 0.16)",
    scrollbarSliderHoverBackground: dark ? "rgba(235, 240, 248, 0.30)" : "rgba(24, 25, 29, 0.30)",
    scrollbarSliderActiveBackground: dark ? "rgba(235, 240, 248, 0.42)" : "rgba(24, 25, 29, 0.42)",
    overviewRulerBorder: "transparent",
  };
}

export function searchDecorations(appearance: "light" | "dark") {
  return appearance === "dark"
    ? {
        matchBackground: "#4b4228",
        matchBorder: "#8a7538",
        matchOverviewRuler: "#c4a34b",
        activeMatchBackground: "#9b7223",
        activeMatchBorder: "#f2d294",
        activeMatchColorOverviewRuler: "#f2d294",
      }
    : {
        matchBackground: "#f7e6b5",
        matchBorder: "#d4b054",
        matchOverviewRuler: "#c79a2b",
        activeMatchBackground: "#ebb849",
        activeMatchBorder: "#945a0c",
        activeMatchColorOverviewRuler: "#945a0c",
      };
}
