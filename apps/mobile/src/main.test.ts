import { Capacitor } from "@capacitor/core";
import { encodeHostInvitationDeepLink, parseHostInvitation } from "@ramulus/client";
import { HostAccessRoutes, type HostBindingsDocument, hostProofPayload } from "@ramulus/core";
import { saveClientFile } from "@ramulus/workbench-ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileNightlyBuildMetadata } from "./build-metadata.ts";
import {
  createMobileBindingsStorage,
  createMobileHaptics,
  createMobilePlatform,
  createMobileRemoteHosts,
  installMobileLifecycleHooks,
  type MobileDeepLinkDetail,
  parseMobileDeepLink,
  startMobileWorkbench,
  syncMobileStatusBar,
  syncMobileSystemChrome,
} from "./main.ts";

type ListenerFn = (...args: unknown[]) => void;

interface MockCapacitorHost {
  Capacitor?: {
    Plugins?: Record<string, unknown>;
  };
}

function setCapacitorPlugins(plugins: Record<string, unknown> | undefined): void {
  const host = globalThis as unknown as MockCapacitorHost;
  if (plugins) {
    host.Capacitor = { Plugins: plugins };
  } else {
    delete host.Capacitor;
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const VALID_TOKEN = "a".repeat(43);

function sampleBindingsDocument(): HostBindingsDocument {
  return {
    hosts: [
      {
        binding: {
          hostId: "host_alpha",
          dataEpoch: "epoch_1",
          publicKey: "pubKey12345",
          name: "Studio Mac",
          token: VALID_TOKEN,
          mode: "auto",
          routes: [{ kind: "lan", origin: "https://studio.local:4317" }],
          grant: {
            id: "grant_1",
            name: "iPhone",
            expiresAt: Date.now() + 86_400_000,
            scope: "selected_workspaces",
            workspaceIds: ["ws_1"],
            capabilities: ["read", "operate"],
            devicePublicKey: "devPubKey123",
            paths: ["lan"],
            revokedAt: null,
          },
        },
        enabled: true,
      },
    ],
    pending: null,
  };
}

describe("@ramulus/mobile", () => {
  beforeEach(() => {
    setCapacitorPlugins(undefined);
    localStorage.clear();
    document.documentElement.removeAttribute("style");
    delete document.documentElement.dataset.kbOpen;
  });

  afterEach(() => {
    setCapacitorPlugins(undefined);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("syncMobileSystemChrome & syncMobileStatusBar", () => {
    it("prefers first-party RamulusNativeChrome when registered and falls back cleanly to SystemBars", async () => {
      const nativeSetChrome = vi.fn(async () => {});
      const sysSetStyle = vi.fn(async () => {});
      const sysHide = vi.fn(async () => {});
      const sysShow = vi.fn(async () => {});

      setCapacitorPlugins({
        RamulusNativeChrome: { setSystemChrome: nativeSetChrome },
        SystemBars: { setStyle: sysSetStyle, hide: sysHide, show: sysShow },
      });

      await syncMobileSystemChrome({
        appearance: "dark",
        statusBarColor: "#1a1b1f",
        navigationBarColor: "#1a1b1f",
        overlay: true,
        hidden: true,
      });

      expect(nativeSetChrome).toHaveBeenCalledWith({
        appearance: "dark",
        statusBarColor: "#1a1b1f",
        navigationBarColor: "#1a1b1f",
        overlay: true,
        hidden: true,
      });
      expect(sysSetStyle).not.toHaveBeenCalled();

      setCapacitorPlugins({
        SystemBars: { setStyle: sysSetStyle, hide: sysHide, show: sysShow },
      });

      await syncMobileSystemChrome({
        appearance: "light",
        statusBarColor: "#ffffff",
        navigationBarColor: "#ffffff",
        overlay: true,
        hidden: false,
      });
      expect(sysSetStyle).toHaveBeenCalledWith({ style: "LIGHT" });
      expect(sysShow).toHaveBeenCalledWith({ bar: "StatusBar" });
    });

    it("syncs StatusBar overlays without clobbering transparent edge-to-edge overlay with setBackgroundColor", async () => {
      const setOverlaysWebView = vi.fn(async () => {});
      const setStyle = vi.fn(async () => {});
      const setBackgroundColor = vi.fn(async () => {});
      const hide = vi.fn(async () => {});
      const show = vi.fn(async () => {});
      const setNavigationBarColor = vi.fn(async () => {});

      setCapacitorPlugins({
        StatusBar: { setOverlaysWebView, setStyle, setBackgroundColor, hide, show },
        NavigationBar: { setNavigationBarColor },
      });

      await syncMobileSystemChrome({
        appearance: "dark",
        statusBarColor: "#242a26",
        navigationBarColor: "#1e2420",
        overlay: true,
        hidden: true,
      });

      expect(setOverlaysWebView).toHaveBeenCalledWith({ overlay: true });
      expect(setStyle).toHaveBeenCalledWith({ style: "DARK" });
      expect(setBackgroundColor).not.toHaveBeenCalled();
      expect(hide).toHaveBeenCalledTimes(1);
      expect(show).not.toHaveBeenCalled();
      expect(setNavigationBarColor).toHaveBeenCalledWith({ color: "#1e2420", darkButtons: false });

      await syncMobileSystemChrome({
        appearance: "light",
        statusBarColor: "#fcfcf9",
        navigationBarColor: "#fcfcf9",
        overlay: false,
        hidden: false,
      });

      expect(setStyle).toHaveBeenLastCalledWith({ style: "LIGHT" });
      expect(setBackgroundColor).toHaveBeenLastCalledWith({ color: "#fcfcf9" });
      expect(show).toHaveBeenCalledTimes(1);
      expect(setNavigationBarColor).toHaveBeenLastCalledWith({ color: "#fcfcf9", darkButtons: true });
    });

    it("tolerates Android-only setBackgroundColor failing on iOS without throwing", async () => {
      const setStyle = vi.fn(async () => {});
      const setBackgroundColor = vi.fn(async () => {
        throw new Error("not implemented on ios");
      });
      setCapacitorPlugins({ StatusBar: { setStyle, setBackgroundColor } });

      await expect(
        syncMobileSystemChrome({
          appearance: "light",
          statusBarColor: "#fcfcf9",
          navigationBarColor: "#fcfcf9",
          overlay: true,
        }),
      ).resolves.toBeUndefined();
      expect(setStyle).toHaveBeenCalledWith({ style: "LIGHT" });
    });

    it("keeps syncMobileStatusBar backward-compatible and prefers RamulusNativeChrome without letting SystemBars clobber decorView", async () => {
      const setAppearance = vi.fn(async () => ({ resolved: "light" as const }));
      const sysSetStyle = vi.fn(async () => {});
      setCapacitorPlugins({
        RamulusNativeChrome: { setAppearance, setSystemChrome: vi.fn(async () => {}) },
        SystemBars: { setStyle: sysSetStyle },
      });

      await expect(syncMobileStatusBar("system")).resolves.toBe("light");
      expect(setAppearance).toHaveBeenCalledWith({ appearance: "system" });
      expect(sysSetStyle).not.toHaveBeenCalled();

      // Even when RamulusNativeChrome only exposes setSystemChrome, never fall through to SystemBars.setStyle()
      setCapacitorPlugins({
        RamulusNativeChrome: { setSystemChrome: vi.fn(async () => {}) },
        SystemBars: { setStyle: sysSetStyle },
      });
      await expect(syncMobileStatusBar("dark")).resolves.toBe("dark");
      expect(sysSetStyle).not.toHaveBeenCalled();

      // Pure fallback when first-party RamulusNativeChrome is absent
      const setStyle = vi.fn(async () => {});
      setCapacitorPlugins({ StatusBar: { setStyle } });

      const resolved = await syncMobileStatusBar("dark");
      expect(resolved).toBe("dark");
      expect(setStyle).toHaveBeenCalledWith({ style: "DARK" });
    });
  });

  describe("parseMobileDeepLink", () => {
    it("parses pair, invite, universal link, and agent URLs", () => {
      expect(parseMobileDeepLink("ramulus://pair#code-123")).toEqual({
        url: "ramulus://pair#code-123",
        pairCode: "code-123",
      });
      expect(parseMobileDeepLink("ramulus-nightly://pair#nightly-code", "nightly")).toEqual({
        url: "ramulus-nightly://pair#nightly-code",
        pairCode: "nightly-code",
      });
      expect(parseMobileDeepLink("ramulus-nightly://pair#wrong-channel")).toEqual({
        url: "ramulus-nightly://pair#wrong-channel",
      });
      expect(parseMobileDeepLink("ramulus://pair#wrong-channel", "nightly")).toEqual({
        url: "ramulus://pair#wrong-channel",
      });
      expect(parseMobileDeepLink("ramulus://invite#eyJhIjoxfQ")).toEqual({
        url: "ramulus://invite#eyJhIjoxfQ",
        invite: "ramulus-invite:eyJhIjoxfQ",
      });
      expect(parseMobileDeepLink("ramulus-invite:eyJhIjoxfQ")).toEqual({
        url: "ramulus-invite:eyJhIjoxfQ",
        invite: "ramulus-invite:eyJhIjoxfQ",
      });
      expect(parseMobileDeepLink("https://host.local/pair#pair99")).toEqual({
        url: "https://host.local/pair#pair99",
        pairCode: "pair99",
      });
      expect(parseMobileDeepLink("ramulus://agent/host_1/agent_2")).toEqual({
        url: "ramulus://agent/host_1/agent_2",
        hostId: "host_1",
        agentId: "agent_2",
      });
      expect(parseMobileDeepLink("ramulus://invite?token=tok_abc123")).toEqual({
        url: "ramulus://invite?token=tok_abc123",
        invite: "ramulus-invite:tok_abc123",
      });
      expect(parseMobileDeepLink("ramulus://invite?invite=ramulus-invite%3Ainv_xyz")).toEqual({
        url: "ramulus://invite?invite=ramulus-invite%3Ainv_xyz",
        invite: "ramulus-invite:inv_xyz",
      });
      expect(parseMobileDeepLink("https://studio.local:4317/invite#eyJhIjoxfQ")).toEqual({
        url: "https://studio.local:4317/invite#eyJhIjoxfQ",
        invite: "ramulus-invite:eyJhIjoxfQ",
      });
      expect(parseMobileDeepLink("http://192.168.1.9:4317/invite#ramulus-invite:eyJhIjoxfQ")).toEqual({
        url: "http://192.168.1.9:4317/invite#ramulus-invite:eyJhIjoxfQ",
        invite: "ramulus-invite:eyJhIjoxfQ",
      });
      expect(parseMobileDeepLink("ramulus://host/host_alpha")).toEqual({
        url: "ramulus://host/host_alpha",
        hostId: "host_alpha",
      });
      const nightlyUrl = "ramulus-nightly://auth/callback?code=rmc_demo&state=st_demo";
      expect(parseMobileDeepLink(nightlyUrl, "nightly")).toMatchObject({
        cloudAuthCode: "rmc_demo",
        cloudAuthState: "st_demo",
      });
      expect(parseMobileDeepLink(nightlyUrl)).toEqual({ url: nightlyUrl });
      expect(parseMobileDeepLink("ramulus://auth/callback?code=rmc_mob_1&state=st_mob_2")).toEqual({
        url: "ramulus://auth/callback?code=rmc_mob_1&state=st_mob_2",
        cloudAuthCode: "rmc_mob_1",
        cloudAuthState: "st_mob_2",
      });
      expect(parseMobileDeepLink("Connect here: ramulus-invite:embed_999 thanks")).toEqual({
        url: "Connect here: ramulus-invite:embed_999 thanks",
        invite: "ramulus-invite:embed_999",
      });
    });
  });

  describe("installMobileLifecycleHooks", () => {
    it("bridges Keyboard events via dispatchNativeKeyboardEvent without clobbering :root --kb-inset directly", async () => {
      const listeners = new Map<string, ListenerFn>();
      const removeSpy = vi.fn();

      setCapacitorPlugins({
        Keyboard: {
          addListener: vi.fn((eventName: string, fn: ListenerFn) => {
            listeners.set(eventName, fn);
            return { remove: removeSpy };
          }),
        },
      });

      const received: { height: number; phase?: string; durationMs?: number }[] = [];
      const onKb = (ev: Event) => {
        received.push((ev as CustomEvent<{ height: number; phase?: string; durationMs?: number }>).detail);
      };
      window.addEventListener("ramulus:keyboard-inset", onKb);

      const dispose = installMobileLifecycleHooks();
      await flushMicrotasks();

      listeners.get("keyboardWillShow")?.({ keyboardHeight: 336, animationDuration: 0.25 });
      listeners.get("keyboardDidShow")?.({ keyboardHeight: 336 });
      listeners.get("keyboardWillHide")?.({ animationDuration: 220 });
      listeners.get("keyboardDidHide")?.();

      expect(received).toEqual([
        { height: 336, phase: "opening", durationMs: 250 },
        { height: 336, phase: "open" },
        { height: 0, phase: "closing", durationMs: 220 },
        { height: 0, phase: "closed" },
      ]);
      // Direct inline `--kb-inset` must NOT be written by mobile hook (KeyboardController owns it).
      expect(document.documentElement.style.getPropertyValue("--kb-inset")).toBe("");

      dispose();
      window.removeEventListener("ramulus:keyboard-inset", onKb);
      expect(removeSpy).toHaveBeenCalledTimes(4);
    });

    it("bridges first-party RamulusNativeChrome safeAreaChanged & frame-synced imeChanged without double-subscribing Keyboard", async () => {
      const listeners = new Map<string, ListenerFn>();
      const chromeRemoveSpy = vi.fn();
      const kbAddListener = vi.fn();
      const onSafeAreaChange = vi.fn();

      setCapacitorPlugins({
        RamulusNativeChrome: {
          getSafeAreaInsets: vi.fn(async () => ({
            top: 38,
            right: 0,
            bottom: 24,
            left: 0,
            corners: { topLeft: 48, topRight: 48, bottomRight: 48, bottomLeft: 48 },
          })),
          getAccessibilityPreferences: vi.fn(async () => ({ reduceTransparency: false })),
          addListener: vi.fn((eventName: string, fn: ListenerFn) => {
            listeners.set(eventName, fn);
            return { remove: chromeRemoveSpy };
          }),
        },
        Keyboard: {
          addListener: kbAddListener,
        },
      });

      const received: { height: number; phase?: string; durationMs?: number }[] = [];
      const onKb = (ev: Event) => {
        received.push((ev as CustomEvent<{ height: number; phase?: string; durationMs?: number }>).detail);
      };
      window.addEventListener("ramulus:keyboard-inset", onKb);

      const dispose = installMobileLifecycleHooks({ onSafeAreaChange });
      await flushMicrotasks();

      expect(kbAddListener).not.toHaveBeenCalled();
      expect(document.documentElement.style.getPropertyValue("--sat-native")).toBe("38px");
      expect(document.documentElement.style.getPropertyValue("--sab-native")).toBe("24px");
      expect(document.documentElement.style.getPropertyValue("--screen-corner-tl")).toBe("48px");
      expect(document.documentElement.style.getPropertyValue("--screen-corner-br")).toBe("48px");
      expect(onSafeAreaChange).toHaveBeenCalledWith({ top: 38, right: 0, bottom: 24, left: 0 });

      listeners.get("imeChanged")?.({ height: 140, targetHeight: 312, phase: "opening", durationMs: 0 });
      listeners.get("imeChanged")?.({ height: 170, targetHeight: 312, phase: "opening", durationMs: 0 });
      listeners.get("imeChanged")?.({ height: 240, targetHeight: 312, phase: "opening", durationMs: 0 });
      await flushMicrotasks();
      listeners.get("imeChanged")?.({ height: 312, targetHeight: 312, phase: "open", durationMs: 0 });
      listeners.get("imeChanged")?.({
        height: 0,
        targetHeight: 0,
        phase: "closing",
        durationMs: 250,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      });
      listeners.get("imeChanged")?.({ height: 0, targetHeight: 0, phase: "closed", durationMs: 0 });

      expect(received).toEqual([
        { height: 140, targetHeight: 312, phase: "opening", durationMs: 0 },
        { height: 240, targetHeight: 312, phase: "opening", durationMs: 0 },
        { height: 312, targetHeight: 312, phase: "open", durationMs: 0 },
        { height: 0, targetHeight: 0, phase: "closing", durationMs: 250, easing: "cubic-bezier(0.32, 0.72, 0, 1)" },
        { height: 0, targetHeight: 0, phase: "closed", durationMs: 0 },
      ]);

      const reducedEvents: boolean[] = [];
      const onReduced = (ev: Event) => {
        reducedEvents.push(Boolean((ev as CustomEvent<{ reduced?: boolean }>).detail?.reduced));
      };
      window.addEventListener("ramulus:reduced-transparency-change", onReduced);
      listeners.get("accessibilityChanged")?.({ reduceTransparency: true });
      expect(document.documentElement.dataset.nativeReducedTransparency).toBe("true");
      listeners.get("accessibilityChanged")?.({ reduceTransparency: false });
      expect(document.documentElement.dataset.nativeReducedTransparency).toBeUndefined();
      expect(reducedEvents).toEqual([true, false]);
      window.removeEventListener("ramulus:reduced-transparency-change", onReduced);

      dispose();
      window.removeEventListener("ramulus:keyboard-inset", onKb);
      expect(chromeRemoveSpy).toHaveBeenCalledTimes(3);
    });

    it("retires startup safe-area values when rotation moves the system bar to another edge", async () => {
      const root = document.documentElement.style;
      root.setProperty("--safe-area-inset-right", "48px");
      let rotate: ListenerFn | undefined;
      setCapacitorPlugins({
        RamulusNativeChrome: {
          getSafeAreaInsets: vi.fn(async () => ({ top: 24, right: 48, bottom: 0, left: 0 })),
          addListener: vi.fn((name: string, fn: ListenerFn) => {
            if (name === "safeAreaChanged") rotate = fn;
            return { remove: vi.fn() };
          }),
        },
      });
      const dispose = installMobileLifecycleHooks({});
      try {
        await flushMicrotasks();
        expect(root.getPropertyValue("--sar-native")).toBe("48px");
        expect(root.getPropertyValue("--safe-area-inset-right")).toBe("");
        rotate?.({ insets: { top: 24, right: 0, bottom: 48, left: 0 } });
        expect(root.getPropertyValue("--sar-native")).toBe("0px");
        expect(root.getPropertyValue("--sab-native")).toBe("48px");
        rotate?.({ insets: { top: 24, right: 0, bottom: 0, left: 48 } });
        expect(root.getPropertyValue("--sal-native")).toBe("48px");
        expect(root.getPropertyValue("--sab-native")).toBe("0px");
      } finally {
        dispose();
        root.removeProperty("--safe-area-inset-right");
      }
    });

    it("bridges SafeArea initial insets and live updates to :root --sa*-native variables", async () => {
      let onChanged: ListenerFn | undefined;
      const removeSpy = vi.fn();
      const onSafeAreaChange = vi.fn();

      setCapacitorPlugins({
        SafeArea: {
          getSafeAreaInsets: vi.fn(async () => ({ insets: { top: 47, right: 0, bottom: 34, left: 0 } })),
          addListener: vi.fn((_event: string, fn: ListenerFn) => {
            onChanged = fn;
            return { remove: removeSpy };
          }),
        },
      });

      const dispose = installMobileLifecycleHooks({ onSafeAreaChange });
      await flushMicrotasks();

      expect(document.documentElement.style.getPropertyValue("--sat-native")).toBe("47px");
      expect(document.documentElement.style.getPropertyValue("--sab-native")).toBe("34px");
      expect(onSafeAreaChange).toHaveBeenCalledWith({ top: 47, right: 0, bottom: 34, left: 0 });

      onChanged?.({ insets: { top: 0, right: 47, bottom: 21, left: 47 } });
      expect(document.documentElement.style.getPropertyValue("--sar-native")).toBe("47px");
      expect(document.documentElement.style.getPropertyValue("--sal-native")).toBe("47px");
      expect(document.documentElement.style.getPropertyValue("--sab-native")).toBe("21px");

      dispose();
      expect(removeSpy).toHaveBeenCalledTimes(1);
    });

    it("bridges App.appUrlOpen and getLaunchUrl to ramulus:deep-link", async () => {
      const appListeners = new Map<string, ListenerFn>();
      const onDeepLink = vi.fn();

      setCapacitorPlugins({
        App: {
          getLaunchUrl: vi.fn(async () => ({ url: "ramulus://pair#launch-code" })),
          addListener: vi.fn((eventName: string, fn: ListenerFn) => {
            appListeners.set(eventName, fn);
            return { remove: vi.fn() };
          }),
        },
      });

      const events: MobileDeepLinkDetail[] = [];
      const handler = (ev: Event) => {
        events.push((ev as CustomEvent<MobileDeepLinkDetail>).detail);
      };
      window.addEventListener("ramulus:deep-link", handler);

      const dispose = installMobileLifecycleHooks({ onDeepLink });
      await flushMicrotasks();

      appListeners.get("appUrlOpen")?.({ url: "ramulus-invite:abc123" });

      expect(events).toEqual([
        { url: "ramulus://pair#launch-code", pairCode: "launch-code" },
        { url: "ramulus-invite:abc123", invite: "ramulus-invite:abc123" },
      ]);
      expect(onDeepLink).toHaveBeenCalledTimes(2);

      dispose();
      window.removeEventListener("ramulus:deep-link", handler);
    });

    it.each(["event", "launch"])("delivers a cold OAuth callback once when %s arrives first", async (first) => {
      const url = "ramulus://auth/callback?code=demo&state=first";
      const onDeepLink = vi.fn();
      const close = vi.fn(async () => {});
      const listeners = new Map<string, ListenerFn>();
      setCapacitorPlugins({
        Browser: { close },
        App: {
          getLaunchUrl: async () => ({ url }),
          addListener: (name: string, fn: ListenerFn) => {
            listeners.set(name, fn);
            return { remove: vi.fn() };
          },
        },
      });
      const dispose = installMobileLifecycleHooks({ onDeepLink });
      try {
        if (first === "launch") await flushMicrotasks();
        listeners.get("appUrlOpen")?.({ url });
        await flushMicrotasks();
        expect(onDeepLink).toHaveBeenCalledTimes(1);
        expect(close).toHaveBeenCalledTimes(1);
        listeners.get("appUrlOpen")?.({ url: "ramulus://auth/callback?error=access_denied&state=second" });
        listeners.get("appUrlOpen")?.({ url: "ramulus://auth/callback?code=retry&state=third" });
        expect(onDeepLink.mock.calls.map(([link]) => link.cloudAuthState)).toEqual(["first", "second", "third"]);
        expect(close).toHaveBeenCalledTimes(3);
      } finally {
        dispose();
      }
    });

    it("dispatches cancelable ramulus:back-navigation first and only minimizes when NOT prevented", async () => {
      const appListeners = new Map<string, ListenerFn>();
      const minimizeApp = vi.fn(async () => {});

      setCapacitorPlugins({
        App: {
          minimizeApp,
          addListener: vi.fn((eventName: string, fn: ListenerFn) => {
            appListeners.set(eventName, fn);
            return { remove: vi.fn() };
          }),
        },
      });

      const dispose = installMobileLifecycleHooks();
      await flushMicrotasks();

      // 1. When a Shell listener handles the back press via preventDefault(), minimizeApp must NOT run.
      const preventBack = (ev: Event) => ev.preventDefault();
      window.addEventListener("ramulus:back-navigation", preventBack);
      appListeners.get("backButton")?.({ canGoBack: false });
      expect(minimizeApp).not.toHaveBeenCalled();

      // 2. When NOT prevented and canGoBack is false, minimizeApp runs.
      window.removeEventListener("ramulus:back-navigation", preventBack);
      appListeners.get("backButton")?.({ canGoBack: false });
      expect(minimizeApp).toHaveBeenCalledTimes(1);

      dispose();
    });

    it("bridges App foreground/background and Network reachability callbacks", async () => {
      const appListeners = new Map<string, ListenerFn>();
      const netListeners = new Map<string, ListenerFn>();
      const onResume = vi.fn();
      const onBackground = vi.fn();
      const onNetworkChange = vi.fn();

      setCapacitorPlugins({
        App: {
          addListener: vi.fn((eventName: string, fn: ListenerFn) => {
            appListeners.set(eventName, fn);
            return { remove: vi.fn() };
          }),
        },
        Network: {
          addListener: vi.fn((eventName: string, fn: ListenerFn) => {
            netListeners.set(eventName, fn);
            return { remove: vi.fn() };
          }),
        },
      });

      const dispose = installMobileLifecycleHooks({ onResume, onBackground, onNetworkChange });
      await flushMicrotasks();

      appListeners.get("appStateChange")?.({ isActive: false });
      appListeners.get("appStateChange")?.({ isActive: true });
      netListeners.get("networkStatusChange")?.({ connected: true, connectionType: "wifi" });

      expect(onBackground).toHaveBeenCalledTimes(1);
      expect(onResume).toHaveBeenCalledTimes(1);
      expect(onNetworkChange).toHaveBeenCalledWith({ connected: true, connectionType: "wifi" });

      dispose();
    });

    it("reads initial Network.getStatus() and dispatches offline event when launched disconnected", async () => {
      const onNetworkChange = vi.fn();
      const offlineSpy = vi.fn();
      window.addEventListener("offline", offlineSpy);

      setCapacitorPlugins({
        Network: {
          getStatus: vi.fn(async () => ({ connected: false, connectionType: "none" })),
          addListener: vi.fn(() => ({ remove: vi.fn() })),
        },
      });

      const dispose = installMobileLifecycleHooks({ onNetworkChange });
      await flushMicrotasks();

      expect(onNetworkChange).toHaveBeenCalledWith({ connected: false, connectionType: "none" });
      expect(offlineSpy).toHaveBeenCalledTimes(1);

      dispose();
      window.removeEventListener("offline", offlineSpy);
    });

    it("deduplicates redundant Android networkStatusChange callbacks and only fires window online on offline->online transitions", async () => {
      const netListeners = new Map<string, ListenerFn>();
      const onNetworkChange = vi.fn();
      const onlineSpy = vi.fn();
      const offlineSpy = vi.fn();
      window.addEventListener("online", onlineSpy);
      window.addEventListener("offline", offlineSpy);

      setCapacitorPlugins({
        Network: {
          getStatus: vi.fn(async () => ({ connected: true, connectionType: "cellular" })),
          addListener: vi.fn((eventName: string, fn: ListenerFn) => {
            netListeners.set(eventName, fn);
            return { remove: vi.fn() };
          }),
        },
      });

      const dispose = installMobileLifecycleHooks({ onNetworkChange });
      await flushMicrotasks();
      expect(onNetworkChange).toHaveBeenCalledTimes(1);
      expect(onlineSpy).toHaveBeenCalledTimes(0);

      // Spurious duplicate cellular emissions (5G signal/hotspot flaps) must be ignored completely!
      netListeners.get("networkStatusChange")?.({ connected: true, connectionType: "cellular" });
      netListeners.get("networkStatusChange")?.({ connected: true, connectionType: "cellular" });
      expect(onNetworkChange).toHaveBeenCalledTimes(1);
      expect(onlineSpy).toHaveBeenCalledTimes(0);

      // Switching cellular -> wifi notifies callback without firing a duplicate synthetic window "online" storm.
      netListeners.get("networkStatusChange")?.({ connected: true, connectionType: "wifi" });
      expect(onNetworkChange).toHaveBeenCalledTimes(2);
      expect(onlineSpy).toHaveBeenCalledTimes(0);

      // Real offline -> online transition fires offline once, then online once.
      netListeners.get("networkStatusChange")?.({ connected: false, connectionType: "none" });
      expect(offlineSpy).toHaveBeenCalledTimes(1);
      netListeners.get("networkStatusChange")?.({ connected: true, connectionType: "wifi" });
      expect(onlineSpy).toHaveBeenCalledTimes(1);

      dispose();
      window.removeEventListener("online", onlineSpy);
      window.removeEventListener("offline", offlineSpy);
    });

    it("routes LocalNotifications tap actions to ramulus:deep-link", async () => {
      let onAction: ListenerFn | undefined;
      const removeSpy = vi.fn();

      setCapacitorPlugins({
        LocalNotifications: {
          addListener: vi.fn((_event: string, fn: ListenerFn) => {
            onAction = fn;
            return { remove: removeSpy };
          }),
        },
      });

      const links: MobileDeepLinkDetail[] = [];
      const handler = (ev: Event) => {
        links.push((ev as CustomEvent<MobileDeepLinkDetail>).detail);
      };
      window.addEventListener("ramulus:deep-link", handler);

      const dispose = installMobileLifecycleHooks();
      await flushMicrotasks();

      onAction?.({ notification: { extra: { hostId: "host_alpha", agentId: "agent_7" } } });
      expect(links).toEqual([
        {
          url: "ramulus://agent/host_alpha/agent_7",
          hostId: "host_alpha",
          agentId: "agent_7",
        },
      ]);

      dispose();
      window.removeEventListener("ramulus:deep-link", handler);
      expect(removeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("createMobileHaptics", () => {
    it("calls Capacitor selectionStart -> selectionChanged -> selectionEnd, impact, and notification", async () => {
      const order: string[] = [];
      const selectionStart = vi.fn(async () => {
        order.push("start");
      });
      const selectionChanged = vi.fn(async () => {
        order.push("changed");
      });
      const selectionEnd = vi.fn(async () => {
        order.push("end");
      });
      const impact = vi.fn(async () => {});
      const notification = vi.fn(async () => {});
      setCapacitorPlugins({ Haptics: { selectionStart, selectionChanged, selectionEnd, impact, notification } });

      const haptics = createMobileHaptics();
      haptics.selection?.();
      haptics.impact("medium");
      haptics.notify("success");
      await flushMicrotasks();

      expect(order).toEqual(["start", "changed", "end"]);
      expect(impact).toHaveBeenCalledWith({ style: "MEDIUM" });
      expect(notification).toHaveBeenCalledWith({ type: "SUCCESS" });
    });

    it("falls back to light impact or navigator.vibrate(5) when selectionChanged is unavailable", () => {
      const impact = vi.fn(async () => {});
      setCapacitorPlugins({ Haptics: { impact } });
      createMobileHaptics().selection?.();
      expect(impact).toHaveBeenCalledWith({ style: "LIGHT" });

      setCapacitorPlugins(undefined);
      const vibrate = vi.fn(() => true);
      Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
      createMobileHaptics().selection?.();
      expect(vibrate).toHaveBeenCalledWith(5);
    });
  });

  describe("createMobilePlatform", () => {
    it("attaches Nightly build metadata when the Nightly Vite flags are set", () => {
      vi.stubEnv("VITE_RAMULUS_DISTRIBUTION", "nightly");
      vi.stubEnv("VITE_RAMULUS_BUILD_SHA", "a".repeat(40));
      vi.stubEnv("VITE_RAMULUS_BUILD_DATE", "2026-12-18T02:30:00Z");
      vi.stubEnv("VITE_RAMULUS_RELEASE_SUMMARY", "Android Nightly");

      const platform = createMobilePlatform() as ReturnType<typeof createMobilePlatform> & MobileNightlyBuildMetadata;
      expect(platform.distribution).toBe("nightly");
      expect(platform.buildSha).toBe("a".repeat(40));
      expect(platform.buildDate).toBe("2026-12-18T02:30:00Z");
      expect(platform.buildSummary).toBe("Android Nightly");
    });

    it("encodes large text in bounded UTF-8 writes without breaking a surrogate pair", async () => {
      const chunks: Buffer[] = [];
      const write = vi.fn(async ({ data, encoding }: { data: string; encoding: string }) => {
        expect(encoding).toBe("utf8");
        chunks.push(Buffer.from(data));
        return { uri: "file:///cache/report.txt" };
      });
      setCapacitorPlugins({ Filesystem: { writeFile: write, appendFile: write }, Share: { share: vi.fn() } });
      const text = `${"本".repeat(65535)}🌱${"文".repeat(65536)}`;
      await expect(createMobilePlatform().device!.saveFile!({ filename: "report.txt", text })).resolves.toBe(true);
      expect(chunks.map((chunk) => chunk.byteLength)).toEqual([196605, 196606, 6]);
      expect(Buffer.concat(chunks).toString()).toBe(text);
    });

    it("writes bounded binary blocks in order, including an empty file, and removes incomplete exports", async () => {
      const chunks: Buffer[] = [];
      let largestBridgePayload = 0;
      const accept = async ({ data }: { data: string }) => {
        largestBridgePayload = Math.max(largestBridgePayload, data.length);
        chunks.push(Buffer.from(data, "base64"));
        return { uri: "file:///cache/result.bin" };
      };
      const writeFile = vi.fn(accept);
      const appendFile = vi.fn(accept);
      const deleteFile = vi.fn(async () => {});
      const share = vi.fn(async () => {});
      setCapacitorPlugins({ Filesystem: { writeFile, appendFile, deleteFile }, Share: { share } });
      const save = createMobilePlatform().device!.saveFile!;
      const bytes = Uint8Array.from({ length: 512 * 1024 + 17 }, (_, i) => i % 251);
      const blob = new Blob([bytes]);
      const readAll = vi.spyOn(blob, "arrayBuffer").mockRejectedValue(new Error("Whole Blob read"));
      await expect(save({ filename: "result.bin", blob })).resolves.toBe(true);
      expect(readAll).not.toHaveBeenCalled();
      expect(chunks).toHaveLength(3);
      expect(largestBridgePayload).toBe(256 * 1024);
      expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
      expect(deleteFile).not.toHaveBeenCalled();
      await expect(save({ filename: "empty", blob: new Blob([]) })).resolves.toBe(true);
      expect(chunks.at(-1)?.length).toBe(0);

      appendFile.mockRejectedValueOnce(new Error("write failed"));
      await expect(save({ filename: "partial", blob })).rejects.toThrow("write failed");
      expect(deleteFile).toHaveBeenCalledWith(expect.objectContaining({ path: expect.stringMatching(/\/partial$/) }));
      expect(share).toHaveBeenCalledTimes(2);
      share.mockRejectedValueOnce(new Error("Share canceled"));
      await expect(save({ filename: "cancelled", blob: new Blob([]) })).rejects.toMatchObject({ name: "AbortError" });
      expect(share).toHaveBeenCalledTimes(3);
      expect(deleteFile).toHaveBeenCalledTimes(2);
      share.mockRejectedValueOnce(new Error("Share cancelled"));
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click");
      await expect(saveClientFile({ filename: "dismissed", text: "" }, createMobilePlatform())).resolves.toBe(false);
      expect(click).not.toHaveBeenCalled();
    });
    it("combines small URL reads into bounded native writes", async () => {
      const bytes = Uint8Array.from({ length: 192 * 1024 + 7 }, (_, i) => i % 251);
      const stream = new ReadableStream({
        start(controller) {
          for (let offset = 0; offset < bytes.length; offset += 987) {
            controller.enqueue(bytes.subarray(offset, offset + 987));
          }
          controller.close();
        },
      });
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(stream));
      const written: Buffer[] = [];
      const write = async ({ data }: { data: string }) => {
        written.push(Buffer.from(data, "base64"));
        return { uri: "file:///cache/result.bin" };
      };
      setCapacitorPlugins({ Filesystem: { writeFile: write, appendFile: write }, Share: { share: vi.fn() } });
      const save = createMobilePlatform().device!.saveFile!;
      await expect(save({ filename: "result.bin", url: "https://fixture.invalid/result" })).resolves.toBe(true);
      expect(written.map((chunk) => chunk.length)).toEqual([192 * 1024, 7]);
      expect(Buffer.concat(written).equals(bytes)).toBe(true);
    });

    it("exposes device and notifications adapters wired to Capacitor plugins", async () => {
      const share = vi.fn(async () => {});
      const writeFile = vi.fn(async ({ path }: { path: string }) => ({ uri: `file:///cache/${path}` }));
      const read = vi.fn(async () => ({ value: "copied-text" }));
      const write = vi.fn(async () => {});
      const scanBarcode = vi.fn(async () => ({ ScanResult: "ramulus://pair#qr42" }));
      const getPhoto = vi.fn(async () => ({
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        format: "png",
      }));
      const lock = vi.fn(async () => {});
      const unlock = vi.fn(async () => {});
      const requestPermissions = vi.fn(async () => ({ display: "granted" }));
      const schedule = vi.fn(async () => {});

      setCapacitorPlugins({
        Share: { share },
        Filesystem: { writeFile },
        Clipboard: { read, write },
        CapacitorBarcodeScanner: { scanBarcode },
        Camera: { getPhoto },
        ScreenOrientation: { lock, unlock },
        LocalNotifications: { requestPermissions, schedule },
      });

      const platform = createMobilePlatform();
      expect(platform.kind).toBe("mobile");
      expect(platform.window?.setSystemChrome).toBe(syncMobileSystemChrome);

      await platform.device?.share?.({ title: "Ramulus", text: "Hello" });
      expect(share).toHaveBeenCalledWith({ title: "Ramulus", text: "Hello" });

      await expect(platform.device?.readClipboardText?.()).resolves.toBe("copied-text");
      await platform.device?.writeClipboardText?.("hello-clipboard");
      expect(write).toHaveBeenCalledWith({ string: "hello-clipboard" });

      const saved = await platform.device?.saveFile?.({
        filename: "report.json",
        text: '{"ok":true}',
        mimeType: "application/json",
      });
      expect(saved).toBe(true);
      expect(writeFile).toHaveBeenCalledWith(
        expect.objectContaining({
          data: '{"ok":true}',
          directory: "CACHE",
          encoding: "utf8",
        }),
      );
      expect(share).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: "report.json",
          files: [expect.stringMatching(/^file:\/\/\/cache\/ramulus-exports\/.*report\.json$/)],
        }),
      );

      await expect(platform.device?.scanQrCode?.()).resolves.toBe("ramulus://pair#qr42");

      const files = await platform.device?.pickMedia?.("camera");
      expect(files).toHaveLength(1);
      expect(files?.[0]?.type).toBe("image/png");
      expect(files?.[0]?.size).toBeGreaterThan(0);

      await platform.device?.setOrientationLock?.("landscape");
      expect(lock).toHaveBeenCalledWith({ orientation: "landscape" });
      await platform.device?.setOrientationLock?.("auto");
      expect(unlock).toHaveBeenCalledTimes(1);

      await expect(platform.notifications?.requestPermission?.()).resolves.toBe("granted");
      await platform.notifications?.notify?.({
        id: "agent-turn-1",
        title: "Agent needs input",
        body: "Approve shell command",
        agentId: "agent_1",
        hostId: "host_1",
      });
      expect(schedule).toHaveBeenCalledTimes(1);
    });

    it("omits scanQrCode and pickMedia when native Camera / BarcodeScanner plugins are absent so web fallbacks run", () => {
      const platform = createMobilePlatform();
      expect(platform.device?.scanQrCode).toBeUndefined();
      expect(platform.device?.pickMedia).toBeUndefined();
      expect("scanQrCode" in (platform.device ?? {})).toBe(false);
      expect("pickMedia" in (platform.device ?? {})).toBe(false);
    });
  });

  describe("createMobileBindingsStorage", () => {
    it("returns an empty document on fresh install and persists/reloads via localStorage", async () => {
      const storage = createMobileBindingsStorage();
      await expect(storage.load()).resolves.toEqual({ hosts: [], pending: null });

      const doc = sampleBindingsDocument();
      await storage.save(doc);
      await expect(storage.load()).resolves.toEqual(doc);

      await storage.clear();
      await expect(storage.load()).resolves.toEqual({ hosts: [], pending: null });
    });

    it("prefers SecureStoragePlugin over localStorage when available", async () => {
      const backing = new Map<string, string>();
      const get = vi.fn(async ({ key }: { key: string }) => {
        if (!backing.has(key)) throw new Error("missing key");
        return { value: backing.get(key) };
      });
      const set = vi.fn(async ({ key, value }: { key: string; value: string }) => {
        backing.set(key, value);
      });
      const remove = vi.fn(async ({ key }: { key: string }) => {
        backing.delete(key);
      });

      setCapacitorPlugins({ SecureStoragePlugin: { get, set, remove } });

      const storage = createMobileBindingsStorage();
      await expect(storage.load()).resolves.toEqual({ hosts: [], pending: null });

      const doc = sampleBindingsDocument();
      await storage.save(doc);
      expect(set).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem("ramulus.mobile.bindings.v1")).toBeNull();
      await expect(storage.load()).resolves.toEqual(doc);

      await storage.clear();
      expect(remove).toHaveBeenCalledTimes(1);
    });

    it("rejects corrupted saved binding payloads cleanly", async () => {
      localStorage.setItem("ramulus.mobile.bindings.v1", "{not valid json");
      const storage = createMobileBindingsStorage();
      await expect(storage.load()).rejects.toThrow();
      expect(storage.backend?.()).toBe("localStorage");
    });

    it("distinguishes missing SecureStorage keys from real Keychain/decryption failures and tracks backend", async () => {
      const getMissing = vi.fn(async () => {
        throw new Error("Item with given key does not exist");
      });
      setCapacitorPlugins({ SecureStoragePlugin: { get: getMissing, set: vi.fn(), remove: vi.fn() } });
      const missingStorage = createMobileBindingsStorage();
      await expect(missingStorage.load()).resolves.toEqual({ hosts: [], pending: null });
      expect(missingStorage.backend?.()).toBe("secure");

      const getLocked = vi.fn(async () => {
        throw new Error("Keychain error: errSecInteractionNotAllowed (-25308)");
      });
      setCapacitorPlugins({ SecureStoragePlugin: { get: getLocked, set: vi.fn(), remove: vi.fn() } });
      const lockedStorage = createMobileBindingsStorage();
      await expect(lockedStorage.load()).rejects.toThrow(/errSecInteractionNotAllowed/);
      expect(lockedStorage.backend?.()).toBe("secure");

      setCapacitorPlugins({
        Preferences: {
          get: vi.fn(async () => ({ value: null })),
          set: vi.fn(async () => {}),
          remove: vi.fn(async () => {}),
        },
      });
      const prefsStorage = createMobileBindingsStorage();
      await expect(prefsStorage.load()).resolves.toEqual({ hosts: [], pending: null });
      expect(prefsStorage.backend?.()).toBe("preferences");
    });
  });

  describe("createMobileRemoteHosts", () => {
    it("waits for one Android LAN prompt before QR proof or short-code claim, then recovers the saved redemption", async () => {
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
      vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
      let deny!: () => void;
      const prompt = new Promise<{ granted: boolean }>((resolve) => {
        deny = () => resolve({ granted: false });
      });
      const ensureAccess = vi.fn(async () => ({ granted: true })).mockReturnValueOnce(prompt);
      setCapacitorPlugins({ RamulusLocalNetwork: { ensureAccess } });
      const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      const { binding } = sampleBindingsDocument().hosts[0]!;
      const origin = "http://192.168.1.42:4317";
      const identity = {
        hostId: binding.hostId,
        dataEpoch: binding.dataEpoch,
        instanceId: "instance",
        publicKey: Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url"),
      };
      const invitation = parseHostInvitation(
        encodeHostInvitationDeepLink({
          ...identity,
          id: "invite-1",
          expiresAt: Date.now() + 60000,
          code: VALID_TOKEN,
          routes: [{ kind: "lan", origin }],
        }),
      );
      const add = vi.fn(async () => {});
      const directory = { add } as unknown as Parameters<typeof createMobileRemoteHosts>[0];
      const storage = createMobileBindingsStorage();
      const { remoteHosts } = createMobileRemoteHosts(directory, storage);
      const seen: string[] = [];
      const send: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        expect(url.origin).toBe(origin);
        expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        seen.push(url.pathname);
        if (url.pathname === HostAccessRoutes.claim) return Response.json(invitation);
        if (url.pathname === HostAccessRoutes.proof) {
          const nonce = url.searchParams.get("nonce")!;
          const signature = await crypto.subtle.sign("Ed25519", keys.privateKey, hostProofPayload(identity, nonce));
          return Response.json({ ...identity, nonce, signature: Buffer.from(signature).toString("base64url") });
        }
        if (url.pathname === HostAccessRoutes.preview) {
          return Response.json({ ...binding.grant, hostId: binding.hostId, id: invitation.id });
        }
        expect(url.pathname).toBe(HostAccessRoutes.redeem);
        const body = JSON.parse(String(init?.body));
        expect(body.deviceToken).toBe((await storage.load()).pending?.input.deviceToken);
        return Response.json({ ...binding.grant, devicePublicKey: body.devicePublicKey });
      };
      vi.stubGlobal("fetch", send);
      const qr = remoteHosts.inspect(invitation);
      const manual = remoteHosts.claimByShortCode!("192.168.1.42", "K7M4-9P2X");
      expect(ensureAccess).toHaveBeenCalledExactlyOnceWith({ interactive: true });
      expect(seen).toEqual([]);
      const denied = Promise.all(
        [qr, manual].map((result) => expect(result).rejects.toMatchObject({ code: "local_network_denied" })),
      );
      const cancelled = new AbortController();
      const other = remoteHosts.inspect(invitation, cancelled.signal);
      cancelled.abort();
      await expect(other).rejects.toMatchObject({ name: "AbortError" });
      expect(ensureAccess).toHaveBeenCalledTimes(1);
      deny();
      await denied;
      expect(seen).toEqual([]);
      const inspected = await remoteHosts.claimByShortCode!(origin, "K7M4-9P2X");
      expect(seen).toEqual([HostAccessRoutes.claim, HostAccessRoutes.proof, HostAccessRoutes.preview]);
      expect(add).not.toHaveBeenCalled();
      expect((await remoteHosts.inspect(invitation)).preview).toEqual(inspected.preview);
      ensureAccess.mockResolvedValueOnce({ granted: false });
      await expect(remoteHosts.pair(inspected, "Android")).rejects.toMatchObject({ code: "local_network_denied" });
      expect(seen).not.toContain(HostAccessRoutes.redeem);
      const initialBindings = await storage.load();
      expect(initialBindings.pending).toBeTruthy();
      const restored = createMobileRemoteHosts(directory, storage, { initialBindings });
      await expect(restored.remoteHosts.resume()).resolves.toBe(binding.hostId);
      expect(seen.slice(-2)).toEqual([HostAccessRoutes.proof, HostAccessRoutes.redeem]);
      expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ routes: invitation.routes }), true);
      expect((await storage.load()).pending).toBeNull();
    });

    it("does not send a cancelled claim after permission, prompt for public HTTP or downgrade explicit HTTPS", async () => {
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
      vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
      const ensureAccess = vi.fn(async () => ({ granted: true }));
      setCapacitorPlugins({ RamulusLocalNetwork: { ensureAccess } });
      const directory = {} as Parameters<typeof createMobileRemoteHosts>[0];
      const { remoteHosts } = createMobileRemoteHosts(directory, createMobileBindingsStorage());
      const send = vi.fn(async () => {
        throw new TypeError("fetch failed");
      });
      vi.stubGlobal("fetch", send);
      const claim = remoteHosts.claimByShortCode!;
      await expect(claim("http://public.example", "K7M4-9P2X")).rejects.toMatchObject({ code: "invalid_host_address" });
      expect(ensureAccess).not.toHaveBeenCalled();
      const controller = new AbortController();
      const aborted = claim("studio.local", "K7M4-9P2X", controller.signal);
      controller.abort();
      await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
      expect(send).not.toHaveBeenCalled();
      await expect(claim("https://studio.local", "K7M4-9P2X")).rejects.toMatchObject({ code: "host_unreachable" });
      expect(send).toHaveBeenCalledExactlyOnceWith(
        "https://studio.local/api/host/invitations/claim",
        expect.anything(),
      );
    });

    it.each([
      ["ios", true, true],
      ["android", true, false],
      ["web", false, false],
      ["ios", false, false],
    ] as const)("only offers AI sharing in native iOS (%s, native %s)", (platform, native, expected) => {
      vi.spyOn(Capacitor, "getPlatform").mockReturnValue(platform);
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(native);
      const directory = {} as Parameters<typeof createMobileRemoteHosts>[0];
      expect(Boolean(createMobileRemoteHosts(directory, createMobileBindingsStorage()).remoteHosts.aiSharing)).toBe(
        expected,
      );
    });
    it("remembers either decision on this device across restarts, Host additions and re-pairing", async () => {
      const directory = {} as Parameters<typeof createMobileRemoteHosts>[0];
      const storage = createMobileBindingsStorage();
      vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
      const doc = sampleBindingsDocument();
      const { binding } = doc.hosts[0]!;
      const first = createMobileRemoteHosts(directory, storage, { initialBindings: doc });
      expect(first.remoteHosts.aiSharing!.decision()).toBeUndefined();
      await first.remoteHosts.aiSharing!.setEnabled(true);
      await first.saveBindings([...doc.hosts, { binding: { ...binding, hostId: "host_beta" }, enabled: true }]);
      const next = createMobileRemoteHosts(directory, storage, { initialBindings: await storage.load() });
      expect(next.remoteHosts.aiSharing!.decision()).toBe(true);
      await next.remoteHosts.aiSharing!.setEnabled(false);
      await next.saveBindings([]);
      await next.saveBindings([{ binding: { ...binding, dataEpoch: "epoch_2" }, enabled: true }]);
      expect((await storage.load()).aiSharing).toBe(false);
      expect((await createMobileBindingsStorage({ storageKey: "separate" }).load()).aiSharing).toBeUndefined();
      vi.spyOn(storage, "save").mockRejectedValueOnce(new Error("disk"));
      await expect(next.remoteHosts.aiSharing!.setEnabled(true)).rejects.toThrow("disk");
      expect(next.remoteHosts.aiSharing!.decision()).toBe(false);
    });

    it("exposes storageStatus, un-bricks corrupted storage via resetCorruptedStorage, and forwards setAlias", async () => {
      localStorage.setItem("ramulus.mobile.bindings.v1", "{corrupt");
      const storage = createMobileBindingsStorage();
      let initialStorageError: unknown;
      try {
        await storage.load();
      } catch (err) {
        initialStorageError = err;
      }

      const setAlias = vi.fn(async () => {});
      const fakeDirectory = {
        add: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
        connect: vi.fn(async () => {}),
        setMode: vi.fn(async () => {}),
        setAlias,
        recheck: vi.fn(async () => {}),
        commandOn: vi.fn(),
        recoverOn: vi.fn(),
        executors: vi.fn(() => []),
        sourceForWorkspace: vi.fn(),
        sourceForProject: vi.fn(),
      };

      const controller = createMobileRemoteHosts(fakeDirectory, storage, { initialStorageError });
      expect(controller.remoteHosts.storageStatus?.()).toEqual({
        backend: "localStorage",
        error: "Host credentials data is corrupted",
      });
      await expect(controller.saveBindings([])).rejects.toThrow("Host credentials data is corrupted");

      await controller.remoteHosts.resetCorruptedStorage?.();
      expect(controller.remoteHosts.storageStatus?.()).toEqual({
        backend: "localStorage",
        error: null,
      });
      expect(localStorage.getItem("ramulus.mobile.bindings.v1")).toBeNull();
      const doc = sampleBindingsDocument();
      await expect(controller.saveBindings(doc.hosts)).resolves.toBeUndefined();
      await expect(storage.load()).resolves.toEqual(doc);

      await controller.remoteHosts.setAlias?.("host_alpha", "My Studio");
      expect(setAlias).toHaveBeenCalledWith("host_alpha", "My Studio");
    });
  });

  describe("startMobileWorkbench", () => {
    it("starts the scoped chat before either the Host snapshot or the locale catalog is ready", async () => {
      const doc = sampleBindingsDocument();
      const binding = doc.hosts[0]?.binding;
      if (!binding) throw new Error("Missing test binding");
      const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      const encode = (bytes: ArrayBuffer) =>
        btoa(String.fromCharCode(...new Uint8Array(bytes)))
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replace(/=+$/, "");
      binding.publicKey = encode(await crypto.subtle.exportKey("spki", keys.publicKey));
      const { hostId, dataEpoch, publicKey } = binding;
      const source = encodeURIComponent(JSON.stringify([hostId, dataEpoch, binding.grant.id]));
      const ws = `${source}~ws_1`;
      const tab = `agent:${source}~agent_1`;
      const group = { focus: "p", root: { kind: "pane", id: "p", act: 0, tabs: [tab] } };
      localStorage.setItem(
        "ramulus.workbench.v1",
        JSON.stringify({
          state: { dest: "workbench", ws, groups: { [`workbench@${ws}`]: group } },
          version: 1,
        }),
      );
      const root = document.createElement("div");
      const requests: string[] = [];
      const dispose = await startMobileWorkbench(root, {
        storage: { load: async () => doc, save: async () => {}, clear: async () => {} },
        catalogReady: new Promise(() => {}),
        fetchRoute: () => async (input, init) => {
          const url = new URL(String(input));
          requests.push(url.pathname);
          if (url.pathname === "/api/host/identity") {
            const identity = { hostId, dataEpoch, publicKey, instanceId: "instance" };
            const nonce = url.searchParams.get("nonce") ?? "";
            const signature = encode(
              await crypto.subtle.sign("Ed25519", keys.privateKey, hostProofPayload(identity, nonce)),
            );
            return Response.json({ ...identity, nonce, signature, sessionOk: true });
          }
          if (url.pathname === "/api/snapshot") {
            return new Promise<Response>((_, reject) =>
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
            );
          }
          return Response.json({ agentId: "agent_1", turns: [], items: [], seq: 1 });
        },
      });
      try {
        await vi.waitFor(() => expect(requests).toContain("/api/agents/agent_1/conversation"));
        expect(requests.filter((path) => path.endsWith("/conversation"))).toHaveLength(1);
        expect(requests.filter((path) => path === "/api/host/identity")).toHaveLength(1);
        expect(requests).toContain("/api/snapshot");
        expect(root.childNodes.length).toBe(0);
      } finally {
        dispose();
      }
    });

    it("mounts the remote-first mobile Workbench on fresh install without spinning 'reconnecting' or leaking local Host", async () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const dispose = await startMobileWorkbench(root, {
        storageKey: null,
        autoOnboard: false,
      });
      await flushMicrotasks();

      expect(root.childNodes.length).toBeGreaterThan(0);
      expect(root.textContent).not.toContain("正在重新连接");
      expect(root.textContent).not.toContain("本机 Host");

      dispose();
      await flushMicrotasks();
      expect(root.childNodes.length).toBe(0);
      root.remove();
    });

    it("buffers cold-launch deep links before Workbench mounts and opens remote pairing instead of PairRoute on mobile /pair#", async () => {
      setCapacitorPlugins({
        App: {
          getLaunchUrl: vi.fn(async () => ({ url: "https://studio.local:4317/pair#AbCdEf123456" })),
          addListener: vi.fn(() => ({ remove: vi.fn() })),
        },
      });

      const root = document.createElement("div");
      document.body.appendChild(root);

      const dispose = await startMobileWorkbench(root, {
        storageKey: null,
        autoOnboard: false,
      });
      try {
        // The cold-launch handler imports the remote pairing dialog asynchronously.
        await vi.waitFor(() => expect(document.querySelector(".host-pair-flow")).toBeTruthy(), { timeout: 4_000 });
        expect(root.textContent).not.toContain("正在用一次性配对码换取会话");
        expect(root.textContent).not.toContain("配对没有成功");
      } finally {
        dispose();
        await flushMicrotasks();
        root.remove();
      }
    });

    it("keeps Keychain/bindings storage decoupled from CachedHostTree and defers mount until catalogReady settles while starting sync immediately", async () => {
      const savedDocs: unknown[] = [];
      const storage = {
        load: vi.fn(async () => ({ hosts: [], pending: null })),
        save: vi.fn(async (doc: unknown) => {
          savedDocs.push(doc);
        }),
        clear: vi.fn(async () => {}),
        backend: () => "secure" as const,
      };
      let resolveCatalog!: () => void;
      const catalogReady = new Promise<void>((r) => {
        resolveCatalog = r;
      });

      const root = document.createElement("div");
      document.body.appendChild(root);

      const dispose = await startMobileWorkbench(root, {
        storage,
        storageKey: null,
        autoOnboard: false,
        catalogReady,
      });
      await flushMicrotasks();

      // Bindings loaded immediately in parallel, while Workbench DOM waits cleanly for catalogReady.
      expect(storage.load).toHaveBeenCalledTimes(1);
      expect(root.childNodes.length).toBe(0);

      resolveCatalog();
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 10));
      expect(root.childNodes.length).toBeGreaterThan(0);

      dispose();
      await flushMicrotasks();
      root.remove();
    });
  });
});
