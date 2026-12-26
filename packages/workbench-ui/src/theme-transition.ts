// Radial View Transitions animation for switching color palettes and light/dark appearance,
// plus dynamic `<meta name="theme-color">` and native mobile/tablet status-bar chrome synchronization.
import { flushSync } from "react-dom";
import type { ResolvedWindowAppearance, SystemChromeOptions, WindowAppearance } from "./platform.ts";
import {
  buildCustomThemeCss,
  CUSTOM_THEME_STYLE_ID,
  deriveCustomThemeTokens,
  resolveActiveCustomThemePreset,
} from "./state/custom-themes.ts";
import type { Appearance, Palette, Prefs, UiStore } from "./state/ui-store.ts";
import {
  PALETTE_CHROME_COLORS,
  type PaletteChromeColorSet,
  resolveEffectiveGlass,
  resolveEffectiveStageGlass,
} from "./theme-chrome.ts";

export type ResolvedAppearance = ResolvedWindowAppearance;
export { PALETTE_CHROME_COLORS };

export interface SystemChromeOverride {
  id: string;
  appearance: ResolvedAppearance;
  statusBarColor: string;
  navigationBarColor?: string;
  hidden?: boolean;
}

const chromeOverrideStack: SystemChromeOverride[] = [];
let activeSystemChromeBridge: ((opts: SystemChromeOptions) => Promise<void>) | undefined;
let lastThemeState: {
  root: HTMLElement | null;
  theme: Palette;
  appearance: ResolvedAppearance;
  customChrome: PaletteChromeColorSet | null;
} = {
  root: null,
  theme: "neutral",
  appearance: "light",
  customChrome: null,
};

let lastSyncedChromeSignature: string | null = null;

export function registerSystemChromeBridge(fn: ((opts: SystemChromeOptions) => Promise<void>) | undefined): void {
  activeSystemChromeBridge = fn;
  lastSyncedChromeSignature = null;
}

export interface SyncSystemChromeOptions {
  /** Force fresh DOM meta re-insertion and native bridge re-assert even if the target color is unchanged. */
  force?: boolean;
}

const LIGHT_SCHEME_MEDIA = "(prefers-color-scheme: light)";
const DARK_SCHEME_MEDIA = "(prefers-color-scheme: dark)";
const flushedChromeDocs = new WeakSet<Document>();

function inferInitialMobileViewport(root: HTMLElement | null | undefined): boolean {
  if (typeof window === "undefined") return false;
  const zoom = Number.parseFloat(root?.style.zoom || "") || 1;
  const effW = window.innerWidth / zoom;
  const effH = window.innerHeight / zoom;
  return effW < 720 || (effW <= 900 && effH <= 500);
}

function createMeta(doc: Document, name: string, content: string, media?: string): HTMLMetaElement {
  const meta = doc.createElement("meta");
  meta.name = name;
  if (media) meta.setAttribute("media", media);
  meta.content = content;
  return meta;
}

function replaceMetaGroup(
  head: HTMLHeadElement,
  oldNodes: readonly HTMLMetaElement[],
  nextNodes: readonly HTMLMetaElement[],
): void {
  const anchor = oldNodes.find((node) => node.parentNode === head) ?? null;
  for (const next of nextNodes) {
    if (anchor && typeof head.insertBefore === "function") {
      head.insertBefore(next, anchor);
    } else {
      head.appendChild(next);
    }
  }
  for (const old of oldNodes) {
    old.remove();
  }
}

function syncDocumentChromeMeta(
  doc: Document,
  statusBarColor: string,
  resolvedAppearance: ResolvedAppearance,
  force: boolean,
): void {
  if (!doc.head) return;

  const firstFlush = !flushedChromeDocs.has(doc);
  flushedChromeDocs.add(doc);

  const colorScheme = resolvedAppearance === "dark" ? "dark" : "only light";
  const existingColorSchemes = Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[name="color-scheme"]'));
  const colorSchemeChanged = existingColorSchemes.length !== 1 || existingColorSchemes[0]?.content !== colorScheme;
  if (colorSchemeChanged || force || firstFlush) {
    replaceMetaGroup(doc.head, existingColorSchemes, [createMeta(doc, "color-scheme", colorScheme)]);
  }

  // Keep exactly two mutually exclusive media-qualified theme-color tags (light & dark) in sync with
  // the active status bar color, without mixing an unqualified fallback tag that can conflict across
  // Chromium Android, WebAPK, OEM browsers, and WebKit.
  // - On Light OS + Dark App: `(prefers-color-scheme: light)` matches and supplies the dark status bar color.
  // - On Dark OS + Light App: `(prefers-color-scheme: dark)` explicitly opts in so Chrome Android Dark Mode
  //   does not discard a light theme-color as an unadapted legacy value.
  // - Inserting fresh nodes BEFORE removing old nodes ensures <head> never transiently lacks a matching
  //   theme-color (zero flash back to default OS surface) while still firing fresh HTMLMetaElement insertion
  //   to flush Blink/WebKit DidChangeThemeColor IPC reliably.
  const existingThemeColors = Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  let lightMatches = false;
  let darkMatches = false;
  let hasUnexpected = false;
  for (const el of existingThemeColors) {
    const media = (el.getAttribute("media") || "").trim();
    if (media === LIGHT_SCHEME_MEDIA && !lightMatches && el.content === statusBarColor) {
      lightMatches = true;
    } else if (media === DARK_SCHEME_MEDIA && !darkMatches && el.content === statusBarColor) {
      darkMatches = true;
    } else {
      hasUnexpected = true;
    }
  }

  const themeColorChanged = !lightMatches || !darkMatches || hasUnexpected;
  if (themeColorChanged || force || firstFlush) {
    replaceMetaGroup(doc.head, existingThemeColors, [
      createMeta(doc, "theme-color", statusBarColor, LIGHT_SCHEME_MEDIA),
      createMeta(doc, "theme-color", statusBarColor, DARK_SCHEME_MEDIA),
    ]);
  }
}

/** Updates `<meta name="theme-color">`, `<meta name="color-scheme">`, root canvas color, and native Capacitor SystemBars. */
export function syncSystemChromeColor(
  root: HTMLElement | null | undefined,
  theme: Palette,
  appearance: ResolvedAppearance,
  customChrome?: PaletteChromeColorSet | null,
  options?: SyncSystemChromeOptions,
): void {
  const effectiveCustomChrome = customChrome === undefined ? lastThemeState.customChrome : customChrome;
  const targetRoot = root ?? lastThemeState.root;
  lastThemeState = { root: targetRoot, theme, appearance, customChrome: effectiveCustomChrome };
  const doc = targetRoot?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const topOverride = chromeOverrideStack[chromeOverrideStack.length - 1];
  const paletteSet =
    effectiveCustomChrome ?? PALETTE_CHROME_COLORS[theme]?.[appearance] ?? PALETTE_CHROME_COLORS.neutral[appearance];
  const tier = targetRoot?.dataset.tier;
  const isMobile = tier === "mobile" || (!tier && inferInitialMobileViewport(targetRoot));
  const baseColor = isMobile ? paletteSet.surface : paletteSet.sidebar;
  const resolvedAppearance = topOverride?.appearance ?? appearance;
  const statusBarColor = topOverride?.statusBarColor ?? baseColor;
  const navigationBarColor = topOverride?.navigationBarColor ?? paletteSet.surface;
  const force = options?.force === true;

  if (targetRoot) {
    const colorScheme = resolvedAppearance === "dark" ? "dark" : "only light";
    if (targetRoot.style.colorScheme !== colorScheme) {
      targetRoot.style.colorScheme = colorScheme;
    }
    if (
      targetRoot.style.getPropertyValue("--launch-surface") &&
      targetRoot.style.getPropertyValue("--launch-surface") !== statusBarColor
    ) {
      targetRoot.style.setProperty("--launch-surface", statusBarColor);
    }
    if (topOverride) {
      if (targetRoot.style.getPropertyValue("--chrome-canvas-bg") !== statusBarColor) {
        targetRoot.style.setProperty("--chrome-canvas-bg", statusBarColor);
      }
    } else if (targetRoot.style.getPropertyValue("--chrome-canvas-bg")) {
      targetRoot.style.removeProperty("--chrome-canvas-bg");
    }
  }

  if (doc) {
    syncDocumentChromeMeta(doc, statusBarColor, resolvedAppearance, force);
  }

  if (activeSystemChromeBridge) {
    if (force) lastSyncedChromeSignature = null;
    const hidden = topOverride?.hidden;
    const signature = `${resolvedAppearance}|${statusBarColor}|${navigationBarColor}|1|${hidden === undefined ? "" : hidden ? "1" : "0"}`;
    if (signature !== lastSyncedChromeSignature) {
      lastSyncedChromeSignature = signature;
      void activeSystemChromeBridge({
        appearance: resolvedAppearance,
        statusBarColor,
        navigationBarColor,
        overlay: true,
        ...(hidden !== undefined ? { hidden } : {}),
      }).catch(() => {
        if (lastSyncedChromeSignature === signature) lastSyncedChromeSignature = null;
      });
    }
  }
}

/** Pushes an immersive system chrome override (e.g. dark ImageLightbox or Computer fullscreen). */
export function pushSystemChromeOverride(override: SystemChromeOverride): void {
  const idx = chromeOverrideStack.findIndex((o) => o.id === override.id);
  if (idx >= 0) chromeOverrideStack.splice(idx, 1);
  chromeOverrideStack.push(override);
  syncSystemChromeColor(
    lastThemeState.root,
    lastThemeState.theme,
    lastThemeState.appearance,
    lastThemeState.customChrome,
  );
}

/** Removes an immersive system chrome override and restores the active palette tint. */
export function popSystemChromeOverride(id: string): void {
  const idx = chromeOverrideStack.findIndex((o) => o.id === id);
  if (idx < 0) return;
  chromeOverrideStack.splice(idx, 1);
  syncSystemChromeColor(
    lastThemeState.root,
    lastThemeState.theme,
    lastThemeState.appearance,
    lastThemeState.customChrome,
  );
}

export interface Point {
  x: number;
  y: number;
}

export type ThemeTransitionOrigin =
  Point | Element | { clientX: number; clientY: number; currentTarget?: EventTarget | null } | null | undefined;

export interface ThemeTransitionOptions {
  setWindowAppearance?: ((appearance: WindowAppearance) => Promise<ResolvedWindowAppearance>) | undefined;
}

interface ViewTransitionLike {
  ready: Promise<void>;
  finished: Promise<void>;
  skipTransition?: () => void;
}

type StartViewTransition = (update: () => void | Promise<void>) => ViewTransitionLike;

const SMALL_CONTROL_MAX = 48;
const DEFAULT_DURATION_MS = 680;
const DEFAULT_EASING = "cubic-bezier(0.42, 0, 0.28, 1)";
const CLEANUP_GRACE_MS = 400;
const ENTRANCE_ANIMATION_NAMES = new Set([
  "ob-open",
  "ob-step-in",
  "ob-rpv-pop",
  "set-page-in",
  "pop-in",
  "rise",
  "fade",
  "sheet-in",
  "wiz-in",
]);

function finishInFlightEntranceAnimations(): void {
  if (typeof document === "undefined" || typeof document.getAnimations !== "function") return;
  try {
    for (const anim of document.getAnimations()) {
      if (anim.playState !== "running") continue;
      const name = (anim as CSSAnimation).animationName;
      if (typeof name === "string" && ENTRANCE_ANIMATION_NAMES.has(name)) {
        anim.finish();
      }
    }
  } catch {
    // Ignore environments with partial Web Animations implementations.
  }
}

export type ThemeTransitionPatch = Partial<
  Pick<Prefs, "theme" | "darkTheme" | "customThemes" | "customThemeId" | "darkCustomThemeId" | "appearance">
>;

let transitionSeq = 0;
let appearanceSeq = 0;
let activeTransition: ViewTransitionLike | null = null;
let activeAnimation: Animation | null = null;
let cleanupTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPatch: ThemeTransitionPatch | null = null;

function resolveAppearance(appearance: Appearance): ResolvedAppearance {
  if (appearance !== "system") return appearance;
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function resolveEffectivePalette(
  theme: Palette,
  darkTheme: Palette | null | undefined,
  resolved: ResolvedAppearance,
): Palette {
  return resolved === "dark" && darkTheme ? darkTheme : theme;
}

export function resolveThemeSelection(prefs: Prefs, appearance: ResolvedAppearance) {
  const dual = prefs.darkTheme !== null;
  const darkSlot = dual && appearance === "dark";
  const palette = resolveEffectivePalette(prefs.theme, prefs.darkTheme, appearance);
  const custom = resolveActiveCustomThemePreset(
    prefs.customThemes,
    prefs.customThemeId,
    prefs.darkCustomThemeId,
    dual,
    appearance,
  );
  return {
    palette,
    custom,
    selectPalette: (value: Palette) =>
      darkSlot ? { darkTheme: value, darkCustomThemeId: null } : { theme: value, customThemeId: null },
    selectCustom: (id: string) => (darkSlot ? { darkCustomThemeId: id } : { customThemeId: id }),
  };
}

let customThemeCssSeq = 0;

export function applyCustomThemeToDocument(
  root: HTMLElement,
  prefs: Prefs,
  resolved: ResolvedAppearance,
): PaletteChromeColorSet | null {
  const doc = root.ownerDocument;
  const dual = prefs.darkTheme !== null;
  const lightPreset = resolveActiveCustomThemePreset(
    prefs.customThemes,
    prefs.customThemeId,
    prefs.darkCustomThemeId,
    dual,
    "light",
  );
  const darkPreset = resolveActiveCustomThemePreset(
    prefs.customThemes,
    prefs.customThemeId,
    prefs.darkCustomThemeId,
    dual,
    "dark",
  );
  const activePreset = resolved === "dark" ? darkPreset : lightPreset;
  let styleEl = doc?.getElementById(CUSTOM_THEME_STYLE_ID) as HTMLStyleElement | null;

  if (!activePreset) {
    if (root.dataset.customTheme) {
      delete root.dataset.customTheme;
      delete root.dataset.customThemeRev;
    }
    if (styleEl?.textContent && !lightPreset && !darkPreset) {
      styleEl.textContent = "";
    }
    return null;
  }

  const lightTokens = lightPreset ? deriveCustomThemeTokens(lightPreset.light, "light") : null;
  const darkTokens = darkPreset ? deriveCustomThemeTokens(darkPreset.dark, "dark") : null;
  const css = buildCustomThemeCss(lightTokens, darkTokens);
  const activating = root.dataset.customTheme !== "true";
  let changed = activating;
  if (doc?.head) {
    if (!styleEl) {
      styleEl = doc.createElement("style");
      styleEl.id = CUSTOM_THEME_STYLE_ID;
      doc.head.appendChild(styleEl);
    }
    if (styleEl.textContent !== css) {
      styleEl.textContent = css;
      changed = true;
    }
  }
  if (changed) {
    if (activating) root.dataset.customTheme = "true";
    customThemeCssSeq += 1;
    root.dataset.customThemeRev = String(customThemeCssSeq);
  }
  const activeTokens = resolved === "dark" ? darkTokens : lightTokens;
  if (!activeTokens) return null;
  return { surface: activeTokens.surface, sidebar: activeTokens.sidebar };
}

export function applyThemeAttributes(
  root: HTMLElement,
  theme: Palette,
  appearance: Appearance,
  resolvedOverride?: ResolvedAppearance,
  darkTheme?: Palette | null,
  customChrome?: PaletteChromeColorSet | null,
  options?: SyncSystemChromeOptions,
): ResolvedAppearance {
  const resolved = resolvedOverride ?? resolveAppearance(appearance);
  const effectiveTheme = resolveEffectivePalette(theme, darkTheme, resolved);
  if (root.dataset.theme !== effectiveTheme) root.dataset.theme = effectiveTheme;
  if (root.dataset.appearance !== resolved) root.dataset.appearance = resolved;
  syncSystemChromeColor(root, effectiveTheme, resolved, customChrome ?? null, options);
  return resolved;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function elementCenter(el: unknown): { x: number; y: number; width: number; height: number } | null {
  if (!el || typeof el !== "object" || typeof (el as Element).getBoundingClientRect !== "function") return null;
  const rect = (el as Element).getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return null;
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    width: rect.width,
    height: rect.height,
  };
}

export function resolveTransitionOrigin(origin: ThemeTransitionOrigin, vw: number, vh: number): Point {
  const fallback = { x: vw / 2, y: vh / 2 };
  if (!origin) return fallback;
  if ("x" in origin && "y" in origin) {
    return { x: clamp(origin.x, 0, vw), y: clamp(origin.y, 0, vh) };
  }
  if ("clientX" in origin && "clientY" in origin) {
    const box = elementCenter(origin.currentTarget);
    // Small circular dots and compact icon buttons look cleanest when the wave blooms concentrically from their center.
    if (box && box.width > 0 && box.width <= SMALL_CONTROL_MAX && box.height > 0 && box.height <= SMALL_CONTROL_MAX) {
      return { x: clamp(box.x, 0, vw), y: clamp(box.y, 0, vh) };
    }
    if (origin.clientX > 0 || origin.clientY > 0) {
      return { x: clamp(origin.clientX, 0, vw), y: clamp(origin.clientY, 0, vh) };
    }
    if (box) return { x: clamp(box.x, 0, vw), y: clamp(box.y, 0, vh) };
    return fallback;
  }
  const box = elementCenter(origin);
  if (box) return { x: clamp(box.x, 0, vw), y: clamp(box.y, 0, vh) };
  return fallback;
}

function parseDurationMs(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_DURATION_MS;
  if (trimmed.endsWith("ms")) {
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_DURATION_MS;
  }
  if (trimmed.endsWith("s")) {
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : DEFAULT_DURATION_MS;
  }
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_DURATION_MS;
}

function computeDurationMs(endRadius: number, baseMs: number): number {
  const scaled = baseMs * (0.82 + endRadius / 5600);
  return Math.round(clamp(scaled, baseMs * 0.88, baseMs * 1.15));
}

function clearWatchdog() {
  if (cleanupTimer !== null) {
    clearTimeout(cleanupTimer);
    cleanupTimer = null;
  }
}

function finishTransition(seq: number, root: HTMLElement) {
  if (seq !== transitionSeq) return;
  clearWatchdog();
  pendingPatch = null;
  activeAnimation = null;
  activeTransition = null;
  if (root.dataset.themeTransition === "radial") delete root.dataset.themeTransition;
  // Re-assert system chrome after View Transition compositor snapshot releases so mobile browsers never drop the update.
  if (lastThemeState.root === root) {
    syncSystemChromeColor(root, lastThemeState.theme, lastThemeState.appearance, lastThemeState.customChrome, {
      force: true,
    });
  }
}

function runRadialTransition(
  ui: UiStore,
  patch: ThemeTransitionPatch,
  point: Point,
  vw: number,
  vh: number,
  resolvedOverride?: ResolvedAppearance,
): void {
  const prev = ui.getState().prefs;
  const mergedPatch: ThemeTransitionPatch = {
    ...(pendingPatch ?? {}),
    ...patch,
  };
  const nextPrefs: Prefs = { ...prev, ...mergedPatch };
  const nextTheme = nextPrefs.theme;
  const nextDarkTheme = nextPrefs.darkTheme;
  const nextAppearance = nextPrefs.appearance;
  const prevResolved =
    typeof document !== "undefined" &&
    (document.documentElement.dataset.appearance === "light" || document.documentElement.dataset.appearance === "dark")
      ? document.documentElement.dataset.appearance
      : resolveAppearance(prev.appearance);
  const nextResolved = resolvedOverride ?? resolveAppearance(nextAppearance);
  const prevEffective = resolveEffectivePalette(prev.theme, prev.darkTheme, prevResolved);
  const nextEffective = resolveEffectivePalette(nextTheme, nextDarkTheme, nextResolved);
  const prevCustomId = prevResolved === "dark" && prev.darkTheme !== null ? prev.darkCustomThemeId : prev.customThemeId;
  const nextCustomId =
    nextResolved === "dark" && nextPrefs.darkTheme !== null ? nextPrefs.darkCustomThemeId : nextPrefs.customThemeId;
  const visualChange =
    nextEffective !== prevEffective || nextResolved !== prevResolved || nextCustomId !== prevCustomId;

  const commit = (sync: boolean) => {
    pendingPatch = null;
    const applyStore = () => ui.getState().set((s) => ({ prefs: { ...s.prefs, ...mergedPatch } }));
    if (sync) {
      try {
        flushSync(applyStore);
      } catch {
        applyStore();
      }
    } else {
      applyStore();
    }
    if (typeof document !== "undefined") {
      const latestPrefs = ui.getState().prefs;
      const customChrome = applyCustomThemeToDocument(document.documentElement, latestPrefs, nextResolved);
      applyThemeAttributes(
        document.documentElement,
        latestPrefs.theme,
        latestPrefs.appearance,
        resolvedOverride,
        latestPrefs.darkTheme,
        customChrome,
      );
    }
  };

  if (typeof document === "undefined" || typeof window === "undefined") {
    commit(false);
    return;
  }

  const root = document.documentElement;
  // A root snapshot cannot include the live desktop behind the window. Compositing
  // two translucent snapshots exposes the old text through the new page.
  const { glass, darkGlass, stageGlass, darkStageGlass } = nextPrefs;
  const nativeGlass =
    root.hasAttribute("data-native-translucency") ||
    (root.dataset.runtime === "electron" &&
      root.dataset.os === "macos" &&
      (resolveEffectiveGlass(glass, darkGlass, nextResolved) > 0 ||
        resolveEffectiveStageGlass(glass, darkGlass, stageGlass, darkStageGlass, nextResolved) > 0));
  if (!visualChange || nativeGlass || globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    if (activeTransition) {
      activeAnimation?.cancel();
      activeTransition.skipTransition?.();
      finishTransition(++transitionSeq, root);
    }
    commit(nativeGlass);
    return;
  }

  // The new side of an active reveal is live. When sampling several palettes,
  // update it in place instead of capturing the entire Workbench on every click.
  // Before the first update callback the old snapshot is still pending, so
  // keep the supersession path below to merge the two pending selections.
  if (activeTransition && !pendingPatch) {
    commit(true);
    return;
  }

  const startViewTransition = (document as Document & { startViewTransition?: StartViewTransition })
    .startViewTransition;
  if (typeof startViewTransition !== "function" || typeof root.animate !== "function") {
    commit(false);
    return;
  }

  // Settle any previous in-flight theme wave cleanly before starting a new one.
  clearWatchdog();
  activeAnimation?.cancel();
  activeAnimation = null;
  activeTransition?.skipTransition?.();
  activeTransition = null;

  const { x, y } = point;
  const endRadius = Math.hypot(Math.max(x, vw - x), Math.max(y, vh - y));
  const styles = globalThis.getComputedStyle?.(root);
  const easing = styles?.getPropertyValue("--ease-theme").trim() || DEFAULT_EASING;
  const duration = computeDurationMs(endRadius, parseDurationMs(styles?.getPropertyValue("--motion-theme") ?? ""));

  pendingPatch = mergedPatch;
  const seq = ++transitionSeq;
  finishInFlightEntranceAnimations();

  let transition: ViewTransitionLike;
  try {
    transition = startViewTransition.call(document, async () => {
      // If a newer click already superseded this transition before its callback ran, skip without clobbering state.
      if (seq !== transitionSeq) return;
      // A captured root is excluded from hit testing, even with a transparent
      // overlay. Opt out of the new snapshot only after capturing the old one.
      root.dataset.themeTransition = "radial";
      commit(true);
      // Let MutationObserver listeners (e.g. TerminalView) flush before revealing the page.
      await Promise.resolve();
    });
  } catch {
    finishTransition(seq, root);
    commit(false);
    return;
  }

  activeTransition = transition;
  // Guarantee cleanup even if the browser/Electron compositor drops or stalls `finished`.
  cleanupTimer = setTimeout(() => {
    if (seq !== transitionSeq) return;
    activeAnimation?.cancel();
    activeTransition?.skipTransition?.();
    finishTransition(seq, root);
  }, duration + CLEANUP_GRACE_MS);

  void transition.ready
    .then(() => {
      if (seq !== transitionSeq) return;
      // Cut a growing circular hole out of the old theme. Keep both arcs
      // non-degenerate so the browser can interpolate the two paths.
      const outsideCircle = (r: number) =>
        `path(evenodd, "M0 0 H${vw} V${vh} H0 Z M${x - r} ${y} a${r} ${r} 0 1 0 ${2 * r} 0 a${r} ${r} 0 1 0 ${-2 * r} 0 Z")`;
      activeAnimation = root.animate(
        {
          clipPath: [outsideCircle(0.01), outsideCircle(endRadius)],
        },
        {
          duration,
          easing,
          fill: "both",
          pseudoElement: "::view-transition-old(root)",
        },
      );
    })
    .catch(() => {
      // Transition was skipped or interrupted.
    });

  void transition.finished
    .catch(() => {})
    .finally(() => {
      finishTransition(seq, root);
    });
}

/**
 * Updates theme / appearance prefs with a radial View Transitions reveal spreading outward from `origin`.
 * Synchronizes native window vibrancy appearance when running inside Electron Desktop.
 */
export function transitionThemePrefs(
  ui: UiStore,
  patch: ThemeTransitionPatch,
  origin?: ThemeTransitionOrigin,
  options?: ThemeTransitionOptions,
): void {
  const prev = ui.getState().prefs;
  const vw = typeof window !== "undefined" ? window.innerWidth || document.documentElement.clientWidth || 1 : 1;
  const vh = typeof window !== "undefined" ? window.innerHeight || document.documentElement.clientHeight || 1 : 1;
  const point = resolveTransitionOrigin(origin, vw, vh);

  const setWindowAppearance = options?.setWindowAppearance;
  // Invalidate a pending system appearance lookup even when this click needs no snapshot.
  const pendingSeq = ++appearanceSeq;
  if (patch.appearance === "system" && prev.appearance !== "system" && setWindowAppearance) {
    // Switching back to "system" on Desktop restores nativeTheme.themeSource first so we know the real OS mode.
    void setWindowAppearance("system")
      .then((resolved) => {
        if (pendingSeq !== appearanceSeq) return;
        runRadialTransition(ui, patch, point, vw, vh, resolved);
      })
      .catch(() => {
        if (pendingSeq !== appearanceSeq) return;
        runRadialTransition(ui, patch, point, vw, vh);
      });
    return;
  }

  if (patch.appearance && patch.appearance !== prev.appearance && setWindowAppearance) {
    void setWindowAppearance(patch.appearance).catch(() => {});
  }

  runRadialTransition(ui, patch, point, vw, vh);
}
