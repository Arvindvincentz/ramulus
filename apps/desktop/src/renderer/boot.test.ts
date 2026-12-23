import type { LocalHostConnection } from "@ramulus/host-service";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RamulusDesktopBridge } from "../preload/index.ts";
import { type BootUiElements, type BootWindow, type DesktopBootstrapModule, runDesktopBoot } from "./boot.ts";

function createFakeElement() {
  const listeners = new Map<string, EventListener[]>();
  const attrs = new Map<string, string>();
  const styles = new Map<string, string>();
  return {
    textContent: "",
    hidden: false,
    lang: "",
    dataset: {} as Record<string, string>,
    style: {
      setProperty(name: string, value: string) {
        styles.set(name, value);
      },
      getPropertyValue(name: string) {
        return styles.get(name) ?? "";
      },
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    addEventListener(type: string, fn: EventListener) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    click() {
      for (const fn of [...(listeners.get("click") ?? [])]) fn({} as Event);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.length ?? 0;
    },
  };
}

function createHarness(
  options: {
    bridge?: Partial<RamulusDesktopBridge> | undefined;
    savedPrefs?: unknown;
    language?: string;
    reducedTransparency?: boolean;
  } = {},
) {
  const root = createFakeElement();
  const shell = createFakeElement();
  const status = createFakeElement();
  const detail = createFakeElement();
  detail.hidden = true;
  const retry = createFakeElement();
  retry.hidden = true;
  const documentElement = createFakeElement();
  const winListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const reload = vi.fn();

  const win: BootWindow = {
    ramulusDesktop: options.bridge as RamulusDesktopBridge | undefined,
    localStorage: {
      getItem: () => (options.savedPrefs === undefined ? null : JSON.stringify(options.savedPrefs)),
    },
    navigator: { language: options.language ?? "zh-CN" },
    matchMedia: (query: string) => ({
      matches: query === "(prefers-reduced-transparency: reduce)" ? Boolean(options.reducedTransparency) : false,
    }),
    addEventListener(type, fn) {
      const set = winListeners.get(type) ?? new Set();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    reload,
  };

  return {
    elements: {
      root: root as unknown as HTMLElement,
      shell: shell as unknown as HTMLElement,
      status: status as unknown as HTMLElement,
      detail: detail as unknown as HTMLElement,
      retry: retry as unknown as HTMLButtonElement,
    } satisfies BootUiElements,
    documentElement: documentElement as unknown as HTMLElement,
    win,
    shell,
    status,
    detail,
    retry,
    reload,
    winListeners,
  };
}

describe("Desktop renderer boot shell", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads the app module and bridge IPCs in parallel and cleans up boot listeners on mount", async () => {
    const callOrder: string[] = [];
    const host = vi.fn(async () => {
      callOrder.push("host");
      return { baseUrl: "http://127.0.0.1:4317", token: null };
    });
    const loadHostBindings = vi.fn(async () => {
      callOrder.push("bindings");
      return '{"hosts":[],"pending":null}';
    });
    const setWindowTranslucency = vi.fn(async () => true);
    const startDesktopWorkbench = vi.fn();
    const h = createHarness({
      bridge: { host, loadHostBindings, setWindowTranslucency, platform: "darwin" },
      savedPrefs: { state: { prefs: { theme: "paper", appearance: "dark", glass: 30, darkGlass: 45, locale: "en" } } },
    });

    const ok = await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: async () => {
        callOrder.push("module");
        return { startDesktopWorkbench };
      },
      logError: vi.fn(),
    });

    expect(ok).toBe(true);
    expect(callOrder).toEqual(["module", "host"]);
    expect(loadHostBindings).not.toHaveBeenCalled();
    expect(h.documentElement.dataset.theme).toBe("paper");
    expect(h.documentElement.dataset.appearance).toBe("dark");
    expect(h.documentElement.lang).toBe("en");
    expect(h.documentElement.getAttribute("data-native-translucency")).toBe("");
    expect(h.documentElement.dataset.glass).toBeUndefined();
    expect(h.documentElement.style.getPropertyValue("--tl")).toBe("0.45");
    expect(h.documentElement.style.getPropertyValue("--glass-surface")).toBe("0.45");
    expect(setWindowTranslucency).toHaveBeenCalledExactlyOnceWith(true, "#161310");
    expect(startDesktopWorkbench).toHaveBeenCalledWith(
      expect.objectContaining({
        root: h.elements.root,
        connection: { baseUrl: "http://127.0.0.1:4317", token: null },
        savedBindings: null,
        storageError: undefined,
      }),
    );
    expect(h.winListeners.get("error")?.size ?? 0).toBe(0);
    expect(h.winListeners.get("unhandledrejection")?.size ?? 0).toBe(0);
  });

  it("disables native translucency and backdrop blur during boot when glass is 0% or reduced transparency is active", async () => {
    for (const scenario of [
      { glass: 0, reducedTransparency: false },
      { glass: 30, reducedTransparency: true },
    ]) {
      const setWindowTranslucency = vi.fn(async () => false);
      const h = createHarness({
        bridge: {
          host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })),
          loadHostBindings: vi.fn(async () => null),
          setWindowTranslucency,
          platform: "darwin",
        },
        savedPrefs: { state: { prefs: { theme: "ramulus", appearance: "light", glass: scenario.glass } } },
        reducedTransparency: scenario.reducedTransparency,
      });

      const ok = await runDesktopBoot({
        elements: h.elements,
        documentElement: h.documentElement,
        win: h.win,
        loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
        logError: vi.fn(),
      });

      expect(ok).toBe(true);
      expect(h.documentElement.getAttribute("data-native-translucency")).toBeNull();
      expect(h.documentElement.dataset.glass).toBe("off");
      expect(h.documentElement.style.getPropertyValue("--tl")).toBe("0");
      expect(h.documentElement.style.getPropertyValue("--glass-surface")).toBe("0");
      expect(setWindowTranslucency).toHaveBeenCalledExactlyOnceWith(false, "#f1f5f1");
    }
  });

  it("paints a new window with the opener's local settings and the profile's current appearance", async () => {
    const desktop = {
      windows: { identity: { id: "child", preferencesFrom: "initial" } },
    } as RamulusDesktopBridge["desktop"];
    const h = createHarness({ bridge: { platform: "darwin", desktop, host: vi.fn() } });
    h.win.localStorage = {
      getItem(key) {
        if (key === "ramulus.desktop.shared.v1") return JSON.stringify({ state: { prefs: { appearance: "dark" } } });
        if (key === "ramulus.workbench.v1")
          return JSON.stringify({
            state: { prefs: { appearance: "light", darkGlass: 35, darkStageGlass: 0, zoom: 1.25 } },
          });
        return null;
      },
    };
    await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
      logError: vi.fn(),
    });
    expect(h.documentElement.dataset.appearance).toBe("dark");
    expect(h.documentElement.style.getPropertyValue("--tl")).toBe("0.35");
    expect(h.documentElement.style.getPropertyValue("--stage-tl")).toBe("0");
    expect(h.documentElement.style.getPropertyValue("--native-zoom")).toBe("1.25");
  });

  it.each(["light", "dark"])("keeps an existing %s profile without glass settings opaque", async (appearance) => {
    const setWindowTranslucency = vi.fn(async () => true);
    const h = createHarness({
      bridge: {
        host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })),
        loadHostBindings: vi.fn(async () => null),
        setWindowTranslucency,
        platform: "darwin",
      },
      savedPrefs: { state: { prefs: { theme: "neutral", appearance } } },
    });

    const ok = await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
      logError: vi.fn(),
    });

    expect(ok).toBe(true);
    expect(h.documentElement.dataset.appearance).toBe(appearance);
    expect(h.documentElement.dataset.backdrop).toBe("none");
    expect(h.documentElement.dataset.backdropActive).toBeUndefined();
    expect(h.documentElement.dataset.glass).toBe("off");
    expect(h.documentElement.dataset.stageGlass).toBe("off");
    expect(h.documentElement.style.getPropertyValue("--tl")).toBe("0");
    expect(h.documentElement.style.getPropertyValue("--glass-surface")).toBe("0");
    expect(h.documentElement.style.getPropertyValue("--stage-tl")).toBe("0");
    expect(h.documentElement.style.getPropertyValue("--stage-scale")).toBe("1");
    expect(setWindowTranslucency).toHaveBeenCalledExactlyOnceWith(false, appearance === "dark" ? "#131418" : "#f4f5f7");
  });

  it.each([
    ["win32", undefined, "none", undefined],
    ["linux", "unknown", "none", undefined],
    ["win32", "palette", "palette", "true"],
    ["linux", "botanical", "botanical", "true"],
  ] as const)(
    "boots %s with saved backdrop %s before mounting the Workbench",
    async (platform, backdrop, preset, active) => {
      const h = createHarness({
        bridge: {
          platform,
          host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })),
          loadHostBindings: vi.fn(async () => null),
        },
        savedPrefs: backdrop === undefined ? undefined : { state: { prefs: { backdrop, glass: 75 } } },
      });
      const ok = await runDesktopBoot({
        elements: h.elements,
        documentElement: h.documentElement,
        win: h.win,
        loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
        logError: vi.fn(),
      });
      expect(ok).toBe(true);
      expect(h.documentElement.dataset.backdrop).toBe(preset);
      expect(h.documentElement.dataset.backdropActive).toBe(active);
      expect(h.documentElement.getAttribute("data-native-translucency")).toBeNull();
      expect(h.documentElement.style.getPropertyValue("--tl")).toBe("0");
      expect(h.documentElement.style.getPropertyValue("--glass-surface")).toBe(backdrop ? "0.75" : "0");
      expect(h.documentElement.style.getPropertyValue("--stage-tl")).toBe(backdrop ? "0.4" : "0");
    },
  );

  it.each(["darwin", "win32", "linux"])("rounds sliders and respects reduced transparency on %s", async (platform) => {
    for (const reducedTransparency of [false, true]) {
      const harness = createHarness({
        bridge: { platform, host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })) },
        savedPrefs: { state: { prefs: { appearance: "dark", darkGlass: 49.8, backdrop: "aurora" } } },
        reducedTransparency,
      });
      await runDesktopBoot({
        elements: harness.elements,
        documentElement: harness.documentElement,
        win: harness.win,
        loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
        logError: vi.fn(),
      });
      const root = harness.documentElement;
      expect(root.style.getPropertyValue("--glass-surface")).toBe(reducedTransparency ? "0" : "0.5");
      expect(root.style.getPropertyValue("--stage-tl")).toBe(reducedTransparency ? "0" : "0.3");
      expect(root.dataset.backdropActive).toBe(!reducedTransparency && platform !== "darwin" ? "true" : undefined);
      expect(root.getAttribute("data-native-translucency")).toBe(
        !reducedTransparency && platform === "darwin" ? "" : null,
      );
    }
  });

  it("keeps a narrow macOS window opaque when only a hidden desktop stage override is set", async () => {
    const h = createHarness({
      bridge: { platform: "darwin", host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })) },
      savedPrefs: { state: { prefs: { appearance: "light", glass: 0, stageGlass: 75, zoom: 1.25 } } },
    });
    await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: { ...h.win, innerWidth: 860, innerHeight: 640 },
      loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
      logError: vi.fn(),
    });
    expect(h.documentElement.dataset.stageGlass).toBe("off");
    expect(h.documentElement.getAttribute("data-native-translucency")).toBeNull();
  });

  it("enables macOS native vibrancy when chrome glass is 0% but center-stage translucency override is active", async () => {
    const setWindowTranslucency = vi.fn(async () => true);
    const h = createHarness({
      bridge: {
        host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })),
        loadHostBindings: vi.fn(async () => null),
        setWindowTranslucency,
        platform: "darwin",
      },
      savedPrefs: {
        state: {
          prefs: { theme: "neutral", appearance: "light", glass: 0, stageGlass: 35, stageScale: 1.15 },
        },
      },
    });

    const ok = await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
      logError: vi.fn(),
    });

    expect(ok).toBe(true);
    expect(h.documentElement.getAttribute("data-native-translucency")).toBe("");
    expect(h.documentElement.dataset.glass).toBe("off");
    expect(h.documentElement.dataset.stageGlass).toBeUndefined();
    expect(h.documentElement.style.getPropertyValue("--tl")).toBe("0");
    expect(h.documentElement.style.getPropertyValue("--stage-tl")).toBe("0.35");
    expect(h.documentElement.style.getPropertyValue("--stage-scale")).toBe("1.15");
    expect(setWindowTranslucency).toHaveBeenCalledExactlyOnceWith(true, "#f4f5f7");
  });

  it("hydrates cached custom theme CSS and sidebar vibrancy color before first paint during Desktop boot", async () => {
    const setWindowTranslucency = vi.fn(async () => true);
    const h = createHarness({
      bridge: {
        host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })),
        loadHostBindings: vi.fn(async () => null),
        setWindowTranslucency,
        platform: "darwin",
      },
      savedPrefs: {
        state: { prefs: { theme: "neutral", appearance: "dark", darkGlass: 60, customThemeId: "ct-pine" } },
      },
    });
    const customCss = ':root[data-theme][data-appearance="dark"][data-custom-theme="true"]{--surface:#141d19;}';
    const injectedStyles: Array<{ id: string; textContent: string }> = [];
    Object.assign(h.documentElement, {
      ownerDocument: {
        head: { appendChild: (el: { id: string; textContent: string }) => injectedStyles.push(el) },
        getElementById: (id: string) => injectedStyles.find((s) => s.id === id) ?? null,
        createElement: () => ({ id: "", textContent: "" }),
      },
    });
    const origGetItem = h.win.localStorage?.getItem;
    h.win.localStorage = {
      getItem: (key: string) => {
        if (key === "ramulus.custom-theme.boot.v1") {
          return JSON.stringify({
            version: 1,
            dark: { surface: "#141d19", sidebar: "#0f1713", brandMarkBg: "#78cfa0", brandMarkFg: "#101713" },
            css: customCss,
          });
        }
        return origGetItem?.(key) ?? null;
      },
    };

    const ok = await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
      logError: vi.fn(),
    });

    expect(ok).toBe(true);
    expect(h.documentElement.dataset.customTheme).toBe("true");
    expect(h.documentElement.style.getPropertyValue("--boot-bg")).toBe("#0f1713");
    expect(injectedStyles).toHaveLength(1);
    expect(injectedStyles[0]?.id).toBe("ramulus-custom-theme");
    expect(injectedStyles[0]?.textContent).toBe(customCss);
    expect(setWindowTranslucency).toHaveBeenCalledExactlyOnceWith(true, "#0f1713");
  });

  it("fails fast with an explicit bridge error when preload did not inject window.ramulusDesktop", async () => {
    const h = createHarness({ bridge: undefined, language: "en-US" });
    const loadApp = vi.fn();
    const logError = vi.fn();

    const ok = await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp,
      logError,
    });

    expect(ok).toBe(false);
    expect(h.documentElement.dataset.theme).toBe("neutral");
    expect(h.documentElement.style.getPropertyValue("--glass-surface")).toBe("0");
    expect(loadApp).not.toHaveBeenCalled();
    expect(h.shell.dataset.bootState).toBe("error");
    expect(h.status.textContent).toBe("Desktop bridge is unavailable.");
    expect(h.detail.hidden).toBe(false);
    expect(h.retry.hidden).toBe(false);
    h.retry.click();
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it("catches dynamic module graph load failures and surfaces a recoverable error instead of stalling", async () => {
    const h = createHarness({
      bridge: {
        host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })),
        loadHostBindings: vi.fn(async () => null),
        platform: "darwin",
      },
    });
    const logError = vi.fn();

    const ok = await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: async () => {
        throw new SyntaxError("The requested module '/DesignCanvas.tsx' does not provide an export named 'foo'");
      },
      logError,
    });

    expect(ok).toBe(false);
    expect(h.shell.dataset.bootState).toBe("error");
    expect(h.status.textContent).toBe("加载工作台模块失败，请重新加载。");
    expect(h.detail.textContent).toContain("does not provide an export named 'foo'");
    expect(h.retry.hidden).toBe(false);
  });

  it("mounts immediately without blocking on legacy loadHostBindings", async () => {
    const startDesktopWorkbench = vi.fn();
    const loadHostBindings = vi.fn(() => new Promise<string | null>(() => {}));
    const h = createHarness({
      bridge: {
        host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })),
        loadHostBindings,
        platform: "darwin",
      },
    });

    const ok = await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: async () => ({ startDesktopWorkbench }),
      slowThresholdMs: 0,
      logError: vi.fn(),
    });

    expect(ok).toBe(true);
    expect(loadHostBindings).not.toHaveBeenCalled();
    expect(h.documentElement.style.getPropertyValue("--tl")).toBe("0.5");
    expect(h.documentElement.style.getPropertyValue("--glass-surface")).toBe("0.5");
    expect(h.documentElement.style.getPropertyValue("--stage-tl")).toBe("0.1");
    expect(startDesktopWorkbench).toHaveBeenCalledWith(
      expect.objectContaining({
        savedBindings: null,
        storageError: undefined,
      }),
    );
  });

  it("times out a stalled host(false) IPC cleanly with reload action", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      bridge: {
        host: vi.fn(() => new Promise<LocalHostConnection>(() => {})),
        loadHostBindings: vi.fn(async () => null),
        platform: "darwin",
      },
    });

    const pending = runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
      hostTimeoutMs: 100,
      slowThresholdMs: 0,
      logError: vi.fn(),
    });

    await vi.advanceTimersByTimeAsync(110);
    await expect(pending).resolves.toBe(false);
    expect(h.shell.dataset.bootState).toBe("error");
    expect(h.status.textContent).toBe("桌面主进程未响应，请重新加载或重启客户端。");
    expect(h.retry.hidden).toBe(false);
  });

  it("shows only a status message when startup is slow and continues mounting", async () => {
    vi.useFakeTimers();
    let resolveModule!: (mod: DesktopBootstrapModule) => void;
    const startDesktopWorkbench = vi.fn();
    const h = createHarness({
      bridge: {
        host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })),
        loadHostBindings: vi.fn(async () => null),
        platform: "darwin",
      },
    });

    const pending = runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: () =>
        new Promise<DesktopBootstrapModule>((resolve) => {
          resolveModule = resolve;
        }),
      slowThresholdMs: 100,
      logError: vi.fn(),
    });

    await vi.advanceTimersByTimeAsync(110);
    expect(h.shell.dataset.bootState).toBe("slow");
    expect(h.status.textContent).toBe("仍在启动工作台…");
    expect(h.detail.hidden).toBe(true);
    expect(h.retry.hidden).toBe(true);

    resolveModule({ startDesktopWorkbench });
    await expect(pending).resolves.toBe(true);
    expect(startDesktopWorkbench).toHaveBeenCalledTimes(1);
  });

  it("pre-applies saved zoom factor and typography tokens during early boot", async () => {
    const setWindowZoomFactor = vi.fn();
    const h = createHarness({
      bridge: {
        host: vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4317", token: null })),
        loadHostBindings: vi.fn(async () => null),
        setWindowZoomFactor,
        platform: "darwin",
      },
      savedPrefs: {
        state: {
          prefs: {
            zoom: 1.25,
            textScale: "large",
            fontSmoothing: "auto",
            typography: {
              density: "comfortable",
              readingWidth: "wide",
              proseSize: 17,
              proseLineHeight: 1.75,
              monoSize: 14,
              codeLigatures: false,
            },
            editor: {
              fontSize: 15,
              lineHeight: 1.7,
            },
          },
        },
      },
    });

    const ok = await runDesktopBoot({
      elements: h.elements,
      documentElement: h.documentElement,
      win: h.win,
      loadApp: async () => ({ startDesktopWorkbench: vi.fn() }),
      slowThresholdMs: 0,
      logError: vi.fn(),
    });

    expect(ok).toBe(true);
    expect(h.documentElement.dataset.density).toBe("comfortable");
    expect(h.documentElement.dataset.readingWidth).toBe("wide");
    expect(h.documentElement.dataset.textScale).toBe("large");
    expect(h.documentElement.dataset.codeLigatures).toBe("off");
    expect(h.documentElement.dataset.fontSmoothing).toBe("auto");
    expect(h.documentElement.style.getPropertyValue("--text-scale")).toBe("1.16");
    expect(h.documentElement.style.getPropertyValue("--prose-size")).toBe("17px");
    expect(h.documentElement.style.getPropertyValue("--prose-leading")).toBe("1.75");
    expect(h.documentElement.style.getPropertyValue("--mono-size")).toBe("14px");
    expect(h.documentElement.style.getPropertyValue("--editor-font-size")).toBe("15px");
    expect(h.documentElement.style.getPropertyValue("--editor-line-height")).toBe("1.7");
    expect(h.documentElement.style.getPropertyValue("--reading-width")).toBe("980px");
    expect(h.documentElement.style.getPropertyValue("--native-zoom")).toBe("1.25");
    expect(setWindowZoomFactor).toHaveBeenCalledWith(1.25, 48);
  });
});
