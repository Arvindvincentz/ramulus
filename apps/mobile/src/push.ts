// Native Push Notifications bridge for @ramulus/mobile (APNs / FCM via @capacitor/push-notifications).
// Requests permission, registers device tokens with every connected remote Host, and routes notification taps
// directly into Ramulus's mobile deep-link router.

import type { HostDirectory, HostStore } from "@ramulus/client";
import type { PushPlatform, PushTokenRegistration } from "@ramulus/core";

interface PushPluginListenerHandle {
  remove(): Promise<void> | void;
}

type PushListenerResult = PushPluginListenerHandle | Promise<PushPluginListenerHandle>;

export interface PushNotificationSchema {
  id?: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
}

export interface PushNotificationActionPerformed {
  actionId?: string;
  inputValue?: string;
  notification?: PushNotificationSchema;
}

export interface CapacitorPushNotificationsPlugin {
  checkPermissions?(): Promise<{ receive?: string } | null | undefined>;
  requestPermissions?(): Promise<{ receive?: string } | null | undefined>;
  register?(): Promise<void>;
  addListener?(eventName: "registration", listenerFunc: (token: { value: string }) => void): PushListenerResult;
  addListener?(eventName: "registrationError", listenerFunc: (error: unknown) => void): PushListenerResult;
  addListener?(
    eventName: "pushNotificationReceived",
    listenerFunc: (notification: PushNotificationSchema) => void,
  ): PushListenerResult;
  addListener?(
    eventName: "pushNotificationActionPerformed",
    listenerFunc: (action: PushNotificationActionPerformed) => void,
  ): PushListenerResult;
}

export interface PushRegistrableHostClient {
  registerPushToken?: (input: PushTokenRegistration) => Promise<unknown>;
}

export interface MobilePushBridgeOptions {
  /** Returns connected remote Host targets that can accept a push token registration. */
  getConnectedHosts?: () => { hostKey: string; client: PushRegistrableHostClient | undefined }[];
  /** Invoked when tapping a push notification yields a Ramulus deep link URL. */
  onDeepLink?: (url: string) => void;
  /** Invoked when a push notification arrives while the app is in the foreground. */
  onForegroundNotification?: (notification: PushNotificationSchema) => void;
  /** Invoked whenever APNs/FCM returns or refreshes the native push token. */
  onToken?: (token: string, platform: PushPlatform) => void;
  /** Invoked if native registration fails. */
  onRegistrationError?: (error: unknown) => void;
  /** Override detected platform (`ios` | `android`); defaults to Capacitor platform / UA detection. */
  platform?: PushPlatform;
  /** Override device label sent with push token registration. */
  deviceLabel?: string;
  /** Whether to request permission when the first push-capable Host connects (default: `true`). */
  requestPermission?: boolean;
}

export interface MobilePushBridge {
  /** Registers the captured push token (if any) with every connected remote Host not yet synced. */
  syncHosts(): Promise<void>;
  /** Updates device push routing preferences (locale, muted events/kinds, DND, quiet hours) and syncs to connected Hosts. */
  syncPreferences(
    prefs: Pick<PushTokenRegistration, "locale" | "mutedEvents" | "mutedKinds" | "dndUntil" | "quietHours">,
  ): Promise<void>;
  /** Returns the currently captured APNs/FCM token, or `null` if unavailable/unregistered. */
  getToken(): string | null;
  /** Returns the resolved native push platform (`ios` | `android`). */
  getPlatform(): PushPlatform;
  /** Returns `true` when `@capacitor/push-notifications` is available on the bridge. */
  isSupported(): boolean;
  /** Removes all native listeners and stops syncing. */
  dispose(): void;
}

interface PushCapacitorBridgeGlobal {
  Capacitor?: {
    getPlatform?: () => string;
    Plugins?: {
      PushNotifications?: CapacitorPushNotificationsPlugin;
    };
  };
}

export const MOBILE_PUSH_RECEIVED_EVENT = "ramulus:push-received";

function getBridgedPushPlugin(): CapacitorPushNotificationsPlugin | null {
  const plugin = (globalThis as PushCapacitorBridgeGlobal).Capacitor?.Plugins?.PushNotifications;
  return plugin && typeof plugin === "object" ? plugin : null;
}

async function resolvePushPlugin(): Promise<CapacitorPushNotificationsPlugin | null> {
  // Only activate when native APNs/FCM plugin is actually registered on Capacitor.Plugins
  // (e.g. skipped cleanly on web and on Android builds without Firebase google-services.json).
  return getBridgedPushPlugin();
}

/** Resolves the push platform (`ios` | `android`) from Capacitor runtime metadata or user agent. */
export function detectPushPlatform(): PushPlatform {
  const capPlatform = (globalThis as PushCapacitorBridgeGlobal).Capacitor?.getPlatform?.()?.toLowerCase();
  if (capPlatform === "ios") return "ios";
  if (capPlatform === "android") return "android";
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  if (/android/i.test(ua)) return "android";
  return "ios";
}

/** Derives a concise human-readable device label (capped at 120 chars) for remote Host push registration. */
export function resolveMobileDeviceLabel(platform: PushPlatform = detectPushPlatform()): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  let label: string;
  if (platform === "ios") {
    if (/ipad/i.test(ua)) label = "Ramulus iPad";
    else if (/iphone/i.test(ua)) label = "Ramulus iPhone";
    else label = "Ramulus iOS";
  } else {
    label = "Ramulus Android";
  }
  return label.slice(0, 120);
}

function readStringField(data: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const raw = data[key];
    if (typeof raw === "string" && raw.trim()) {
      return raw.trim();
    }
  }
  return "";
}

function isAllowedDeepLinkUrl(candidate: string): boolean {
  if (/^ramulus:\/\//i.test(candidate) || /^ramulus-invite:[A-Za-z0-9_-]{1,12000}$/.test(candidate)) {
    return true;
  }
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Pure extractor converting a tapped APNs/FCM notification action into a Ramulus deep-link URL
 * (`deepLink` / `url`, or constructed from `hostId` & `agentId`).
 */
export function extractPushNotificationDeepLink(
  action: PushNotificationActionPerformed | null | undefined,
): string | null {
  const data = action?.notification?.data;
  if (!data || typeof data !== "object") return null;

  const direct = readStringField(data, ["deepLink", "deep_link", "url"]);
  if (direct && isAllowedDeepLinkUrl(direct)) {
    return direct;
  }

  const hostId = readStringField(data, ["hostId", "host_id"]);
  const agentId = readStringField(data, ["agentId", "agent_id"]);
  const companionId = readStringField(data, ["companionId", "companion_id"]);
  const scheduleId = readStringField(data, ["scheduleId", "schedule_id"]);

  if (hostId && agentId) {
    return `ramulus://agent/${encodeURIComponent(hostId)}/${encodeURIComponent(agentId)}`;
  }
  if (agentId) {
    return `ramulus://agent/${encodeURIComponent(agentId)}`;
  }
  if (hostId && companionId) {
    return `ramulus://companion/${encodeURIComponent(hostId)}/${encodeURIComponent(companionId)}`;
  }
  if (companionId) {
    return `ramulus://companion/${encodeURIComponent(companionId)}`;
  }
  if (scheduleId) {
    return `ramulus://plans/${encodeURIComponent(scheduleId)}`;
  }
  if (hostId) {
    return `ramulus://host/${encodeURIComponent(hostId)}`;
  }
  return null;
}

/** Creates a connected-Host selector backed by a mobile `HostDirectory` store. */
export function createHostDirectoryPushTargets(
  store: Pick<HostStore, "getState"> & { directory: Pick<HostDirectory, "clientForHost"> },
): () => { hostKey: string; client: PushRegistrableHostClient | undefined }[] {
  return () => {
    const sources = store.getState().hostSources ?? [];
    const targets: { hostKey: string; client: PushRegistrableHostClient | undefined }[] = [];
    for (const source of sources) {
      if (source.local || !source.enabled || source.connection !== "live") continue;
      const client = store.directory.clientForHost?.(source.key) as PushRegistrableHostClient | undefined;
      targets.push({ hostKey: source.key, client });
    }
    return targets;
  };
}

/**
 * Installs the native Capacitor Push Notifications bridge.
 * Probes `Capacitor.Plugins.PushNotifications` gracefully, requests permission, registers with APNs/FCM,
 * syncs the device token to every connected remote Host via optional `client.registerPushToken?.(...)`,
 * and routes notification taps straight into the deep-link router.
 */
export function installMobilePushBridge(options: MobilePushBridgeOptions = {}): MobilePushBridge {
  const platform = options.platform ?? detectPushPlatform();
  const deviceLabel = (options.deviceLabel ?? resolveMobileDeviceLabel(platform)).trim().slice(0, 120);
  const requestPermission = options.requestPermission ?? true;

  let disposed = false;
  let requestRegistration: (() => Promise<void>) | undefined;
  let currentToken: string | null = null;
  let currentPrefs: Pick<PushTokenRegistration, "locale" | "mutedEvents" | "mutedKinds" | "dndUntil" | "quietHours"> =
    {};
  let supported = Boolean(getBridgedPushPlugin());
  const handles: PushPluginListenerHandle[] = [];
  const registeredFingerprintByHost = new Map<string, string>();
  const inFlightHosts = new Set<string>();

  const buildFingerprint = (token: string): string =>
    JSON.stringify([
      token,
      currentPrefs.locale ?? null,
      currentPrefs.mutedEvents ?? null,
      currentPrefs.mutedKinds ?? null,
      currentPrefs.dndUntil ?? null,
      currentPrefs.quietHours ?? null,
    ]);

  const track = (result: PushListenerResult | undefined) => {
    if (!result) return;
    void Promise.resolve(result)
      .then((handle) => {
        if (disposed) {
          void Promise.resolve(handle.remove()).catch(() => {});
        } else {
          handles.push(handle);
        }
      })
      .catch(() => {});
  };

  async function syncHosts(): Promise<void> {
    if (disposed || !options.getConnectedHosts) return;
    const targets = options.getConnectedHosts();
    if (requestRegistration && targets.some(({ client }) => typeof client?.registerPushToken === "function")) {
      const register = requestRegistration;
      requestRegistration = undefined;
      try {
        await register();
      } catch (error) {
        if (!disposed) options.onRegistrationError?.(error);
      }
      return;
    }
    if (!currentToken) return;
    const token = currentToken;
    const fingerprint = buildFingerprint(token);
    const prefsSnapshot = { ...currentPrefs };
    const activeKeys = new Set(targets.map((t) => t.hostKey));

    // Drop stale entries for hosts that are no longer live so re-connected hosts re-register cleanly.
    for (const hostKey of [...registeredFingerprintByHost.keys()]) {
      if (!activeKeys.has(hostKey)) {
        registeredFingerprintByHost.delete(hostKey);
      }
    }

    const work: Promise<void>[] = [];
    for (const { hostKey, client } of targets) {
      if (!client || typeof client.registerPushToken !== "function") continue;
      if (registeredFingerprintByHost.get(hostKey) === fingerprint) continue;
      if (inFlightHosts.has(hostKey)) continue;

      inFlightHosts.add(hostKey);
      const task = Promise.resolve()
        .then(() =>
          client.registerPushToken?.({
            platform,
            token,
            ...(deviceLabel ? { deviceLabel } : {}),
            ...(prefsSnapshot.locale ? { locale: prefsSnapshot.locale } : {}),
            ...(prefsSnapshot.mutedEvents ? { mutedEvents: prefsSnapshot.mutedEvents } : {}),
            ...(prefsSnapshot.mutedKinds ? { mutedKinds: prefsSnapshot.mutedKinds } : {}),
            ...(prefsSnapshot.dndUntil !== undefined ? { dndUntil: prefsSnapshot.dndUntil } : {}),
            ...(prefsSnapshot.quietHours !== undefined ? { quietHours: prefsSnapshot.quietHours } : {}),
          }),
        )
        .then(() => {
          if (!disposed && currentToken === token && buildFingerprint(token) === fingerprint) {
            registeredFingerprintByHost.set(hostKey, fingerprint);
          }
        })
        .catch(() => {
          // Leave unrecorded so the next sync attempt retries cleanly.
        })
        .finally(() => {
          inFlightHosts.delete(hostKey);
        });
      work.push(task);
    }

    if (work.length > 0) {
      await Promise.all(work);
    }
  }

  async function syncPreferences(
    prefs: Pick<PushTokenRegistration, "locale" | "mutedEvents" | "mutedKinds" | "dndUntil" | "quietHours">,
  ): Promise<void> {
    if (disposed) return;
    currentPrefs = {
      ...(prefs.locale ? { locale: prefs.locale } : {}),
      ...(prefs.mutedEvents ? { mutedEvents: [...prefs.mutedEvents] } : {}),
      ...(prefs.mutedKinds ? { mutedKinds: [...prefs.mutedKinds] } : {}),
      ...(prefs.dndUntil !== undefined ? { dndUntil: prefs.dndUntil } : {}),
      ...(prefs.quietHours !== undefined ? { quietHours: prefs.quietHours } : {}),
    };
    await syncHosts();
  }

  void resolvePushPlugin().then(async (plugin) => {
    if (disposed || !plugin) return;
    supported = true;

    try {
      // Register listeners before `register()` so immediate APNs/FCM callbacks are never missed.
      if (plugin.addListener) {
        track(
          plugin.addListener("registration", (event) => {
            if (disposed) return;
            const token = typeof event?.value === "string" ? event.value.trim() : "";
            if (token.length < 8) return;
            const changed = token !== currentToken;
            currentToken = token;
            if (changed) {
              registeredFingerprintByHost.clear();
              options.onToken?.(token, platform);
            }
            void syncHosts();
          }),
        );
        track(
          plugin.addListener("registrationError", (error) => {
            if (disposed) return;
            options.onRegistrationError?.(error);
          }),
        );
        track(
          plugin.addListener("pushNotificationReceived", (notification) => {
            if (disposed) return;
            options.onForegroundNotification?.(notification);
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent<PushNotificationSchema>(MOBILE_PUSH_RECEIVED_EVENT, { detail: notification }),
              );
            }
          }),
        );
        track(
          plugin.addListener("pushNotificationActionPerformed", (action) => {
            if (disposed) return;
            const deepLink = extractPushNotificationDeepLink(action);
            if (deepLink) {
              options.onDeepLink?.(deepLink);
            }
          }),
        );
      }

      const permissionState = (await plugin.checkPermissions?.())?.receive;
      if (disposed) return;
      if (permissionState === "granted") {
        await plugin.register?.();
      } else if (requestPermission && permissionState !== "denied" && plugin.requestPermissions) {
        requestRegistration = async () => {
          const result = await plugin.requestPermissions?.();
          if (!disposed && result?.receive === "granted") await plugin.register?.();
        };
        await syncHosts();
      }
    } catch (error) {
      if (!disposed) {
        options.onRegistrationError?.(error);
      }
    }
  });

  return {
    syncHosts,
    syncPreferences,
    getToken: () => currentToken,
    getPlatform: () => platform,
    isSupported: () => supported,
    dispose() {
      if (disposed) return;
      disposed = true;
      registeredFingerprintByHost.clear();
      inFlightHosts.clear();
      for (const handle of handles.splice(0)) {
        void Promise.resolve(handle.remove()).catch(() => {});
      }
    },
  };
}
