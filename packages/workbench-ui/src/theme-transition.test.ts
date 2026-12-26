import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUiStore, defaultPrefs, isPalette, PALETTES } from "./state/ui-store.ts";
import { applyThemeAttributes, resolveTransitionOrigin, transitionThemePrefs } from "./theme-transition.ts";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err?: unknown) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockMatchMedia(queries: Record<string, boolean>) {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: !!queries[query],
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
}

describe("theme palettes and radial transitions", () => {
  const originalMatchMedia = globalThis.matchMedia;
  const originalStartVT = (document as Document & { startViewTransition?: unknown }).startViewTransition;
  const originalAnimate = HTMLElement.prototype.animate;

  afterEach(() => {
    Object.defineProperty(globalThis, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    if (originalStartVT === undefined) {
      Reflect.deleteProperty(document, "startViewTransition");
    } else {
      Object.defineProperty(document, "startViewTransition", {
        configurable: true,
        writable: true,
        value: originalStartVT,
      });
    }
    HTMLElement.prototype.animate = originalAnimate;
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.appearance;
    delete document.documentElement.dataset.themeTransition;
    delete document.documentElement.dataset.nativeTranslucency;
    delete document.documentElement.dataset.runtime;
    delete document.documentElement.dataset.os;
    vi.restoreAllMocks();
  });

  it("exposes all six palettes including rose and iris and defaults to neutral", () => {
    expect(PALETTES).toEqual(["ramulus", "paper", "rose", "iris", "slate", "neutral"]);
    expect(isPalette("rose")).toBe(true);
    expect(isPalette("iris")).toBe(true);
    expect(isPalette("unknown")).toBe(false);
    expect(defaultPrefs().theme).toBe("neutral");
    expect(createUiStore(null).getState().prefs.theme).toBe("neutral");

    const key = "ramulus.test.theme.fallback";
    localStorage.setItem(key, JSON.stringify({ state: { prefs: { theme: "invalid" } }, version: 1 }));
    try {
      expect(createUiStore(key).getState().prefs.theme).toBe("neutral");
    } finally {
      localStorage.removeItem(key);
    }
  });

  it("resolves transition origins for swatches, cards, keyboard triggers and viewport fallback", () => {
    const dot = document.createElement("button");
    dot.getBoundingClientRect = () => ({
      left: 100,
      top: 200,
      width: 22,
      height: 22,
      right: 122,
      bottom: 222,
      x: 100,
      y: 200,
      toJSON: () => ({}),
    });
    // Small swatch always uses exact center for concentric expansion.
    expect(resolveTransitionOrigin({ clientX: 105, clientY: 205, currentTarget: dot }, 1440, 900)).toEqual({
      x: 111,
      y: 211,
    });

    const card = document.createElement("label");
    card.getBoundingClientRect = () => ({
      left: 300,
      top: 100,
      width: 180,
      height: 110,
      right: 480,
      bottom: 210,
      x: 300,
      y: 100,
      toJSON: () => ({}),
    });
    // Larger theme card uses exact click point for pointer input and center for keyboard activation.
    expect(resolveTransitionOrigin({ clientX: 340, clientY: 130, currentTarget: card }, 1440, 900)).toEqual({
      x: 340,
      y: 130,
    });
    expect(resolveTransitionOrigin({ clientX: 0, clientY: 0, currentTarget: card }, 1440, 900)).toEqual({
      x: 390,
      y: 155,
    });
    expect(resolveTransitionOrigin(undefined, 1440, 900)).toEqual({ x: 720, y: 450 });
  });

  it("reveals the interactive page through the old snapshot and cleans up after finish", async () => {
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": false, "(prefers-color-scheme: dark)": false });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });

    const ready = deferred();
    const finished = deferred();
    const animateMock = vi.fn(() => ({ cancel: vi.fn() }) as unknown as Animation);
    HTMLElement.prototype.animate = animateMock;

    let atCapture: string | undefined;
    const startVT = vi.fn((cb: () => void | Promise<void>) => {
      atCapture = document.documentElement.dataset.themeTransition;
      void Promise.resolve(cb()).then(() => ready.resolve());
      return { ready: ready.promise, finished: finished.promise, skipTransition: vi.fn() };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, writable: true, value: startVT });

    const ui = createUiStore(null);
    transitionThemePrefs(ui, { theme: "rose" }, { x: 200, y: 700 });

    expect(startVT).toHaveBeenCalledTimes(1);
    expect(atCapture).toBeUndefined();
    expect(document.documentElement.dataset.themeTransition).toBe("radial");
    // Both rules are needed for the next swatch to receive a pointer click.
    const css = readFileSync(resolve(import.meta.dirname, "./styles/base.css"), "utf8");
    expect(css).toMatch(/\[data-theme-transition="radial"\]\s*\{[^}]*view-transition-name:\s*none/);
    expect(css).toMatch(/\[data-theme-transition="radial"\]::view-transition\s*\{[^}]*pointer-events:\s*none/);
    expect(ui.getState().prefs.theme).toBe("rose");
    expect(document.documentElement.dataset.theme).toBe("rose");

    await ready.promise;
    await Promise.resolve();
    expect(animateMock).toHaveBeenCalledTimes(1);
    const [keyframes, options] = animateMock.mock.calls[0] as unknown as [
      { clipPath: string[] },
      KeyframeAnimationOptions,
    ];
    expect(keyframes.clipPath[0]).toContain('path(evenodd, "M0 0 H1440 V900 H0 Z M199.99 700');
    expect(keyframes.clipPath[1]).toContain(`a${Math.hypot(1240, 700)} ${Math.hypot(1240, 700)}`);
    expect(options.pseudoElement).toBe("::view-transition-old(root)");
    expect(Number(options.duration)).toBeGreaterThanOrEqual(600);
    expect(options.easing).toBe("cubic-bezier(0.42, 0, 0.28, 1)");

    finished.resolve();
    await finished.promise;
    await Promise.resolve();
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
  });

  it("skips view transition when reduced motion is enabled or resolved appearance does not change", () => {
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": false, "(prefers-color-scheme: dark)": false });
    const startVT = vi.fn();
    Object.defineProperty(document, "startViewTransition", { configurable: true, writable: true, value: startVT });
    HTMLElement.prototype.animate = vi.fn();

    const ui = createUiStore(null);
    // Default appearance is "light"; switching to "system" on a light OS keeps resolved appearance "light".
    transitionThemePrefs(ui, { appearance: "system" }, { x: 100, y: 100 });
    expect(ui.getState().prefs.appearance).toBe("system");
    expect(startVT).not.toHaveBeenCalled();

    // Reduced motion always updates immediately without calling startViewTransition.
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": true, "(prefers-color-scheme: dark)": false });
    transitionThemePrefs(ui, { theme: "iris", appearance: "dark" }, { x: 100, y: 100 });
    expect(ui.getState().prefs.theme).toBe("iris");
    expect(ui.getState().prefs.appearance).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("iris");
    expect(document.documentElement.dataset.appearance).toBe("dark");
    expect(startVT).not.toHaveBeenCalled();
  });

  it("keeps live macOS glass out of root snapshots in both directions, even with only stage glass", () => {
    const root = document.documentElement;
    root.dataset.runtime = "electron";
    root.dataset.os = "macos";
    root.dataset.appearance = "light";
    const ui = createUiStore(null);
    ui.getState().set((s) => ({ prefs: { ...s.prefs, glass: 0, darkGlass: 0, darkStageGlass: 65 } }));
    const start = vi.fn();
    Object.defineProperty(document, "startViewTransition", { configurable: true, value: start });
    HTMLElement.prototype.animate = vi.fn();
    transitionThemePrefs(ui, { appearance: "dark" });
    expect(root.dataset.appearance).toBe("dark");
    root.dataset.nativeTranslucency = "";
    transitionThemePrefs(ui, { appearance: "light" });
    expect(root.dataset.appearance).toBe("light");
    expect(root.dataset.themeTransition).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
  });

  it("applies rapid palette selections to the live reveal without restarting its snapshot", async () => {
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": false, "(prefers-color-scheme: dark)": false });
    const first = { ready: deferred(), finished: deferred(), skipTransition: vi.fn() };
    const cancelFirst = vi.fn();
    const animateMock = vi.fn(() => ({ cancel: cancelFirst }) as unknown as Animation);
    HTMLElement.prototype.animate = animateMock;

    const startVT = vi.fn((cb: () => void | Promise<void>) => {
      void Promise.resolve(cb()).then(() => first.ready.resolve());
      return {
        ready: first.ready.promise,
        finished: first.finished.promise,
        skipTransition: first.skipTransition,
      };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, writable: true, value: startVT });

    const ui = createUiStore(null);
    transitionThemePrefs(ui, { theme: "rose" }, { x: 120, y: 600 });
    await first.ready.promise;
    await Promise.resolve();

    // Rapidly switch to iris before the first transition finishes.
    transitionThemePrefs(ui, { theme: "iris" }, { x: 150, y: 600 });
    expect(ui.getState().prefs.theme).toBe("iris");
    expect(document.documentElement.dataset.theme).toBe("iris");
    expect(document.documentElement.dataset.themeTransition).toBe("radial");
    expect(startVT).toHaveBeenCalledTimes(1);
    expect(cancelFirst).not.toHaveBeenCalled();
    expect(first.skipTransition).not.toHaveBeenCalled();
    first.finished.resolve();
    await first.finished.promise;
    await Promise.resolve();
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
    expect(document.documentElement.dataset.theme).toBe("iris");
  });

  it("recovers via watchdog if view transition finished promise stalls", async () => {
    vi.useFakeTimers();
    try {
      mockMatchMedia({ "(prefers-reduced-motion: reduce)": false, "(prefers-color-scheme: dark)": false });
      const stalled = { ready: deferred(), finished: deferred(), skipTransition: vi.fn() };
      const cancel = vi.fn();
      HTMLElement.prototype.animate = vi.fn(() => ({ cancel }) as unknown as Animation);
      const startVT = vi.fn((cb: () => void | Promise<void>) => {
        void Promise.resolve(cb()).then(() => stalled.ready.resolve());
        return {
          ready: stalled.ready.promise,
          finished: stalled.finished.promise,
          skipTransition: stalled.skipTransition,
        };
      });
      Object.defineProperty(document, "startViewTransition", { configurable: true, writable: true, value: startVT });

      const ui = createUiStore(null);
      transitionThemePrefs(ui, { theme: "rose" }, { x: 100, y: 100 });
      await stalled.ready.promise;
      await Promise.resolve();
      expect(document.documentElement.dataset.themeTransition).toBe("radial");

      // Advance past duration + watchdog grace without resolving `finished`.
      vi.advanceTimersByTime(1400);
      expect(stalled.skipTransition).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.themeTransition).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncs native desktop appearance and animates dark-to-system transitions cleanly", async () => {
    // Simulate Electron where matchMedia still reports dark while nativeTheme.themeSource === "dark",
    // until setWindowAppearance("system") restores the real light OS appearance.
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": false, "(prefers-color-scheme: dark)": true });
    const ready = deferred();
    const finished = deferred();
    const animateMock = vi.fn(() => ({ cancel: vi.fn() }) as unknown as Animation);
    HTMLElement.prototype.animate = animateMock;
    const startVT = vi.fn((cb: () => void | Promise<void>) => {
      void Promise.resolve(cb()).then(() => ready.resolve());
      return { ready: ready.promise, finished: finished.promise, skipTransition: vi.fn() };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, writable: true, value: startVT });

    const ui = createUiStore(null);
    ui.getState().set((s) => ({ prefs: { ...s.prefs, appearance: "dark" } }));
    document.documentElement.dataset.appearance = "dark";

    const setWindowAppearance = vi.fn(async () => "light" as const);
    transitionThemePrefs(ui, { appearance: "system" }, { x: 240, y: 760 }, { setWindowAppearance });

    expect(setWindowAppearance).toHaveBeenCalledExactlyOnceWith("system");
    await ready.promise;
    await Promise.resolve();
    expect(startVT).toHaveBeenCalledTimes(1);
    expect(ui.getState().prefs.appearance).toBe("system");
    expect(document.documentElement.dataset.appearance).toBe("light");
    expect(animateMock).toHaveBeenCalledTimes(1);

    finished.resolve();
    await finished.promise;
    await Promise.resolve();
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
  });

  it("preserves both appearance and palette across back-to-back synchronous clicks before callback runs", async () => {
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": false, "(prefers-color-scheme: dark)": false });
    const queued: { cb: () => void | Promise<void>; ready: Deferred; finished: Deferred }[] = [];
    HTMLElement.prototype.animate = vi.fn(() => ({ cancel: vi.fn() }) as unknown as Animation);
    const startVT = vi.fn((cb: () => void | Promise<void>) => {
      const entry = { cb, ready: deferred(), finished: deferred() };
      queued.push(entry);
      return { ready: entry.ready.promise, finished: entry.finished.promise, skipTransition: vi.fn() };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, writable: true, value: startVT });

    const ui = createUiStore(null);
    // Fire appearance change then palette change before the first startViewTransition callback executes.
    transitionThemePrefs(ui, { appearance: "dark" }, { x: 100, y: 700 });
    transitionThemePrefs(ui, { theme: "iris" }, { x: 200, y: 740 });

    // Run both queued callbacks in order (just as Chromium can run skipped + active callbacks).
    for (const entry of queued) {
      await entry.cb();
      entry.ready.resolve();
      entry.finished.resolve();
      await entry.finished.promise;
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(ui.getState().prefs.appearance).toBe("dark");
    expect(ui.getState().prefs.theme).toBe("iris");
    expect(document.documentElement.dataset.appearance).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("iris");
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
  });

  it("finishes running entrance animations before radial view transitions without resetting onboarding CSS animations", async () => {
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": false, "(prefers-color-scheme: dark)": false });
    const ready = deferred();
    const finished = deferred();
    HTMLElement.prototype.animate = vi.fn(() => ({ cancel: vi.fn() }) as unknown as Animation);

    const obOpenFinish = vi.fn();
    const obStepFinish = vi.fn();
    const finishedEntranceFinish = vi.fn();
    const ambientLoopFinish = vi.fn();
    const closeAnimFinish = vi.fn();

    const originalGetAnimations = document.getAnimations;
    Object.defineProperty(document, "getAnimations", {
      configurable: true,
      writable: true,
      value: () => [
        { animationName: "ob-open", playState: "running", finish: obOpenFinish },
        { animationName: "ob-step-in", playState: "running", finish: obStepFinish },
        { animationName: "ob-step-in", playState: "finished", finish: finishedEntranceFinish },
        { animationName: "ob-bob", playState: "running", finish: ambientLoopFinish },
        { animationName: "ob-close", playState: "running", finish: closeAnimFinish },
      ],
    });

    const startVT = vi.fn((cb: () => void | Promise<void>) => {
      // Running entrance animations must already be snapped to completion before snapshot capture.
      expect(obOpenFinish).toHaveBeenCalledTimes(1);
      expect(obStepFinish).toHaveBeenCalledTimes(1);
      void Promise.resolve(cb()).then(() => ready.resolve());
      return { ready: ready.promise, finished: finished.promise, skipTransition: vi.fn() };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, writable: true, value: startVT });

    try {
      const ui = createUiStore(null);
      transitionThemePrefs(ui, { theme: "rose" }, { x: 200, y: 300 });
      await ready.promise;
      finished.resolve();
      await finished.promise;
      await Promise.resolve();

      expect(finishedEntranceFinish).not.toHaveBeenCalled();
      expect(ambientLoopFinish).not.toHaveBeenCalled();
      expect(closeAnimFinish).not.toHaveBeenCalled();

      // Guard against re-introducing `animation: none` on `.ob` / `.ob-step` during radial transitions,
      // which causes CSS to restart `ob-open` and `ob-step-in` from opacity 0 when the attribute clears.
      const onboardingCss = readFileSync(resolve(import.meta.dirname, "./onboarding/onboarding.css"), "utf8");
      expect(onboardingCss).not.toMatch(
        /\[data-theme-transition="radial"\][^{]*\.ob(?:-step)?[^{]*\{[^}]*animation\s*:\s*none/s,
      );
    } finally {
      if (originalGetAnimations === undefined) {
        Reflect.deleteProperty(document, "getAnimations");
      } else {
        Object.defineProperty(document, "getAnimations", {
          configurable: true,
          writable: true,
          value: originalGetAnimations,
        });
      }
    }
  });

  it("preserves static light app icon links across palette and appearance changes", () => {
    const ico = document.createElement("link");
    ico.rel = "icon";
    ico.href = "/favicon.ico";
    const svg = document.createElement("link");
    svg.rel = "icon";
    svg.type = "image/svg+xml";
    svg.href = "/favicon.svg";
    document.head.append(ico, svg);
    try {
      applyThemeAttributes(document.documentElement, "rose", "light");
      applyThemeAttributes(document.documentElement, "rose", "dark");
      applyThemeAttributes(document.documentElement, "neutral", "dark");
      expect(ico.getAttribute("href")).toBe("/favicon.ico");
      expect(svg.getAttribute("href")).toBe("/favicon.svg");
    } finally {
      ico.remove();
      svg.remove();
    }
  });
});
