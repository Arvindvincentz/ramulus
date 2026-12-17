// Web/H5 entry: mounts either the same-origin Host Workbench OR the zero-install Remote Relay Workbench
// when served from a Relay server (`<meta name="ramulus-web-mode" content="remote">`) or opened via `/invite#<payload>`.
import {
  consumePendingOAuthPkce,
  createCloudClient,
  createHostClient,
  createHostStore,
  inferDirectRouteKind,
  saveStoredCloudSession,
} from "@ramulus/client";
import { loadCatalog, resolveSavedLocale } from "@ramulus/i18n/runtime";
import {
  installWebChunkRecovery,
  mountWorkbench,
  pairCodeFromLocation,
  preloadSavedConversation,
  webPlatform,
} from "@ramulus/workbench-ui";
import "@ramulus/workbench-ui/styles.css";
import { applyDevBootParams } from "./dev-boot-params.ts";
import { createWebAppInstallation } from "./install.ts";
import { pairedCache } from "./paired-cache.ts";
import { createWebUpdates, documentRelease } from "./updates.ts";
import { detectWebRemoteMode } from "./web-launch.ts";

const BACKGROUND_SUSPEND_MS = 25_000;

const webUpdates =
  import.meta.env.PROD && window.isSecureContext && "serviceWorker" in navigator
    ? createWebUpdates(
        navigator.serviceWorker,
        () => window.location.reload(),
        import.meta.env.VITE_RAMULUS_DISTRIBUTION === "nightly" ? "nightly" : undefined,
      )
    : null;

interface WebLaunchIntent {
  shortcut?: "new" | "companion" | "attention" | "install";
  shareText?: string;
  hostId?: string;
  agentId?: string;
  companionId?: string;
}

function consumeWebLaunchIntent(): WebLaunchIntent | null {
  if (typeof location === "undefined" || !location.search) return null;
  try {
    const params = new URLSearchParams(location.search);
    const rawShortcut = params.get("shortcut")?.trim().toLowerCase() ?? "";
    const shortcut =
      rawShortcut === "new" || rawShortcut === "companion" || rawShortcut === "attention" || rawShortcut === "install"
        ? rawShortcut
        : undefined;
    const shareParts = [params.get("share_title"), params.get("share_text"), params.get("share_url")]
      .map((part) => part?.trim() ?? "")
      .filter((part, idx, arr) => part.length > 0 && arr.indexOf(part) === idx);
    const shareText = shareParts.length > 0 ? shareParts.join("\n") : undefined;
    const hostId = (params.get("host") || params.get("hostId") || "").trim() || undefined;
    const agentId = (params.get("agent") || params.get("agentId") || "").trim() || undefined;
    const companionId = (params.get("companion") || params.get("companionId") || "").trim() || undefined;
    if (!shortcut && !shareText && !hostId && !agentId && !companionId) return null;
    for (const key of [
      "shortcut",
      "share_title",
      "share_text",
      "share_url",
      "host",
      "hostId",
      "agent",
      "agentId",
      "companion",
      "companionId",
    ]) {
      params.delete(key);
    }
    const nextSearch = params.toString();
    const nextUrl = `${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash}`;
    history.replaceState(null, "", nextUrl);
    return {
      ...(shortcut ? { shortcut } : {}),
      ...(shareText ? { shareText } : {}),
      ...(hostId ? { hostId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(companionId ? { companionId } : {}),
    };
  } catch {
    return null;
  }
}

function scheduleSwIdlePrewarm(locale: string): void {
  if (!import.meta.env.PROD || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (conn?.saveData || conn?.effectiveType === "2g" || conn?.effectiveType === "slow-2g") return;
  const send = () => {
    void navigator.serviceWorker.ready
      .then((reg) => {
        const target = navigator.serviceWorker.controller ?? reg.active;
        target?.postMessage({ type: "ramulus:prewarm", locale });
      })
      .catch(() => {});
  };
  const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
    .requestIdleCallback;
  setTimeout(() => {
    if (typeof ric === "function") ric(send, { timeout: 4_000 });
    else send();
  }, 2_500);
}

function registerServiceWorker(locale: string): void {
  if (!webUpdates) return;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const register = () => {
    clearTimeout(fallback);
    window.removeEventListener("load", register);
    void webUpdates
      .register()
      .then(() => scheduleSwIdlePrewarm(locale))
      .catch(() => {});
  };
  if (document.readyState === "complete") register();
  else {
    window.addEventListener("load", register, { once: true });
    // Don't let a stalled subresource postpone service worker registration indefinitely.
    fallback = setTimeout(register, 5_000);
  }
}

function handleCloudAuthLocationOnBoot(): boolean {
  if (typeof location === "undefined") return false;
  const pathname = location.pathname.replace(/\/+$/, "") || "/";
  if (pathname === "/auth/callback") {
    const params = new URLSearchParams(location.search);
    const code = params.get("code")?.trim() ?? "";
    const state = params.get("state")?.trim() ?? "";
    const linked = params.get("linked")?.trim() ?? "";
    const error = params.get("error")?.trim() ?? "";
    try {
      history.replaceState(null, "", "/");
    } catch {
      // Ignore history restrictions
    }
    try {
      sessionStorage.setItem("ramulus.cloud.authCallbackActive", "1");
    } catch {
      // Ignore storage restrictions
    }
    if (linked) {
      try {
        sessionStorage.setItem("ramulus.cloud.authLinked", linked);
      } catch {
        // Ignore storage restrictions
      }
      window.dispatchEvent(new CustomEvent("ramulus:cloud-auth-updated", { detail: { linked } }));
      return true;
    }
    if (error) {
      try {
        sessionStorage.setItem("ramulus.cloud.authError", error);
      } catch {
        // Ignore storage restrictions
      }
      window.dispatchEvent(new CustomEvent("ramulus:cloud-auth-updated", { detail: { error } }));
      return true;
    }
    if (code) {
      const pkce = consumePendingOAuthPkce(state || null);
      if (pkce) {
        const client = createCloudClient();
        void client
          .exchangeOAuthCode({
            code,
            codeVerifier: pkce.codeVerifier,
            redirectUri: pkce.redirectUri,
            deviceName: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 60) : "Ramulus Web",
          })
          .then((session) => {
            saveStoredCloudSession(session);
            try {
              sessionStorage.setItem("ramulus.cloud.authSignedIn", "1");
            } catch {
              // Ignore storage restrictions
            }
            window.dispatchEvent(new CustomEvent("ramulus:cloud-auth-updated", { detail: { session } }));
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            try {
              sessionStorage.setItem("ramulus.cloud.authError", message);
            } catch {
              // Ignore storage restrictions
            }
            window.dispatchEvent(new CustomEvent("ramulus:cloud-auth-updated", { detail: { error: message } }));
          });
      } else {
        const message = "Sign-in session expired or could not be verified. Please try signing in again.";
        try {
          sessionStorage.setItem("ramulus.cloud.authError", message);
        } catch {
          // Ignore storage restrictions
        }
        window.dispatchEvent(new CustomEvent("ramulus:cloud-auth-updated", { detail: { error: message } }));
      }
    }
    return true;
  }
  if (pathname === "/device") {
    const params = new URLSearchParams(location.search);
    const code = params.get("code")?.trim() ?? "";
    try {
      history.replaceState(null, "", "/");
    } catch {
      // Ignore history restrictions
    }
    if (code) {
      try {
        sessionStorage.setItem("ramulus.cloud.pendingDeviceCode", code);
      } catch {
        // Ignore storage restrictions
      }
      window.dispatchEvent(new CustomEvent("ramulus:cloud-device-code", { detail: { code } }));
      return true;
    }
  }
  return false;
}

function startWebWorkbench(
  root: HTMLElement,
  catalogReady: Promise<unknown>,
  skipOnboarding: boolean,
  resolvedLocale: string,
): void {
  const handledCloudAuth = handleCloudAuthLocationOnBoot();
  const effectiveSkipOnboarding = skipOnboarding || handledCloudAuth;
  const launchIntent = consumeWebLaunchIntent();
  if (launchIntent) {
    (window as Window & { __ramulusPendingLaunchIntent?: WebLaunchIntent }).__ramulusPendingLaunchIntent = launchIntent;
  }
  // Cover the initial Relay chunk as well as lazy views. Neither the catalog nor the
  // Relay import should gate registration or recovery of an already installed shell.
  const disposeChunkRecovery = import.meta.env.PROD ? installWebChunkRecovery() : null;
  registerServiceWorker(resolvedLocale);
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    disposeChunkRecovery?.();
    webUpdates?.dispose();
  });
  const webRelease = documentRelease();
  const platform = {
    ...webPlatform(),
    ...(webRelease ? { webRelease } : {}),
    ...(webUpdates ? { webUpdates: webUpdates.updates } : {}),
  };
  if (platform.distribution === "nightly") document.title = "Ramulus Nightly";
  if (remoteMode.remote) {
    platform.webApp = createWebAppInstallation(window);
    let disposed = false;
    let disposeRemote: (() => void) | undefined;
    // Scrub the invitation before fetching the optional Relay bundle.
    if (remoteMode.initialInvite) {
      try {
        history.replaceState(null, "", /^\/invite\/?$/i.test(location.pathname) ? "/" : location.pathname);
      } catch {
        // History can be restricted inside sandboxed views.
      }
    }
    void import("./remote-shell.ts").then(({ startWebRemoteWorkbench }) => {
      if (disposed) return;
      disposeRemote = startWebRemoteWorkbench(root, {
        initialInvite: remoteMode.initialInvite,
        platform,
        catalogReady,
        autoOnboard: !effectiveSkipOnboarding,
      });
    });
    window.addEventListener("pagehide", (event) => {
      if (event.persisted) return;
      disposed = true;
      disposeRemote?.();
    });
  } else {
    const pairing = pairCodeFromLocation(location);
    const client = createHostClient({ baseUrl: "" });
    platform.webApp = createWebAppInstallation(window, client.deviceAccess, platform.distribution);
    const store = createHostStore(client, pairedCache(client, location.origin, Boolean(pairing)));
    // PairRoute starts the store after the cookie exchange. Do not read a previous
    // identity's cache or prefetch its saved target while pairing is in progress.
    if (!pairing) {
      store.start();
      preloadSavedConversation(store, "ramulus.workbench.v1");
    }

    let unmount: (() => void) | null = null;
    let disposed = false;
    void catalogReady.finally(() => {
      if (disposed) return;
      unmount = mountWorkbench(root, { store, platform, autoOnboard: !effectiveSkipOnboarding, manageStore: false });
    });

    const onSwMessage = (event: MessageEvent) => {
      const data = event.data;
      if (data && typeof data === "object" && (data as { type?: unknown }).type === "ramulus:notification-click") {
        window.dispatchEvent(new CustomEvent("ramulus:notification-click", { detail: data }));
      }
    };
    navigator.serviceWorker?.addEventListener?.("message", onSwMessage);

    const onOnline = () => {
      void store.recheck?.();
    };
    window.addEventListener("online", onOnline);

    // On non-loopback Web/H5 (e.g. Tailscale / LAN / custom HTTPS on mobile browsers), softly suspend idle
    // background SSE streams after 25s and resume cleanly from the last durable cursor on foreground return.
    const isRemoteOrigin = inferDirectRouteKind("") !== null;
    let suspendTimer: ReturnType<typeof setTimeout> | null = null;
    let suspended = false;
    const onVisibilityChange = () => {
      if (!isRemoteOrigin || pairCodeFromLocation(location)) return;
      if (document.visibilityState === "hidden") {
        if (suspendTimer !== null) clearTimeout(suspendTimer);
        suspendTimer = setTimeout(() => {
          suspendTimer = null;
          if (!disposed && document.visibilityState === "hidden") {
            suspended = true;
            store.suspend?.();
          }
        }, BACKGROUND_SUSPEND_MS);
      } else if (document.visibilityState === "visible") {
        if (suspendTimer !== null) {
          clearTimeout(suspendTimer);
          suspendTimer = null;
        }
        if (suspended) {
          suspended = false;
          store.resume?.();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && suspended) {
        suspended = false;
        store.resume?.();
      }
    };
    window.addEventListener("pageshow", onPageShow);

    window.addEventListener("pagehide", (event) => {
      if (event.persisted) {
        suspended = true;
        store.suspend?.();
        return;
      }
      disposed = true;
      if (suspendTimer !== null) {
        clearTimeout(suspendTimer);
        suspendTimer = null;
      }
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      navigator.serviceWorker?.removeEventListener?.("message", onSwMessage);
      unmount?.();
      store.dispose?.();
    });
  }
}

const remoteMode = detectWebRemoteMode();
const bootStorageKey = remoteMode.remote ? "ramulus.workbench.remote.v1" : "ramulus.workbench.v1";
const devBoot = import.meta.env.DEV
  ? applyDevBootParams(typeof location !== "undefined" ? location.search : "", bootStorageKey, { enabled: true })
  : { skipOnboarding: false, appearance: null, locale: null, palette: null };
const bootLocale = resolveSavedLocale(bootStorageKey);
const catalogReady = loadCatalog(bootLocale).catch(() => {});
const root = document.getElementById("root");
if (!root) throw new Error("Missing #root mount element");
const shareMatch = typeof location !== "undefined" ? /^\/s\/([A-Za-z0-9_-]{6,64})\/?$/.exec(location.pathname) : null;
const shareId = shareMatch?.[1];
if (shareId) {
  void import("./ShareViewer.tsx").then(({ mountShareViewer }) => {
    mountShareViewer(root, shareId);
  });
} else {
  startWebWorkbench(root, catalogReady, devBoot.skipOnboarding, bootLocale);
}
