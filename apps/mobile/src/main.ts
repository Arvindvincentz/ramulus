// Entry point for @ramulus/mobile. Responsibilities and architecture: ../README.md

import type { AppPlugin, AppState, BackButtonListenerEvent, URLOpenListenerEvent } from "@capacitor/app";
import type { BrowserPlugin } from "@capacitor/browser";
import type { CameraPlugin, GalleryPhotos, MediaResult, MediaResults, Photo } from "@capacitor/camera";
import type { ClipboardPlugin } from "@capacitor/clipboard";
import { Capacitor, type PluginListenerHandle, type SystemBars } from "@capacitor/core";
import type { HapticsPlugin } from "@capacitor/haptics";
import type { KeyboardInfo, KeyboardPlugin } from "@capacitor/keyboard";
import type { LocalNotificationsPlugin } from "@capacitor/local-notifications";
import type { ConnectionStatus, NetworkPlugin } from "@capacitor/network";
import type { PreferencesPlugin } from "@capacitor/preferences";
import type { ScreenOrientationPlugin } from "@capacitor/screen-orientation";
import type { StatusBarPlugin } from "@capacitor/status-bar";
import "@ramulus/workbench-ui/styles.css";
import {
  claimCloudHost,
  createHostClient,
  createHostDirectoryStore,
  defaultRouteFetch,
  type HostDirectory,
  HostRequestError,
  inspectHostByShortCode,
  inspectHostInvitation,
  prepareDeviceRedemption,
  prepareHostTokenRotation,
  RELAY_STALE_IDLE_MS,
  type RouteFetch,
  redeemHostInvitation,
  rotateHostToken,
  scheduleBackgroundSuspend,
  withLocalNetworkAccess,
} from "@ramulus/client";
import { browserRollout } from "@ramulus/client/release-policy";
import {
  type CachedHostTree,
  HostBindingsDocument,
  normalizePersistedHostBindingsDocument,
  parseRamulusUri,
  type RemoteHostBinding,
} from "@ramulus/core";
import {
  type Locale,
  loadCatalog,
  resolveLocalePreference,
  resolveSavedLocale,
  translateLoaded,
} from "@ramulus/i18n/runtime";
import {
  type DesktopQuickEntryPayload,
  type DisplayCorners,
  decodeQrFromFile,
  dispatchNativeKeyboardEvent,
  type KeyboardPhase,
  mountWorkbench,
  preloadSavedConversation,
  type ResolvedWindowAppearance,
  readSavedPriorityHostKey,
  type SafeAreaInsets,
  type SystemChromeOptions,
  setNativeDisplayCorners,
  setNativeSafeAreaInsets,
  type WindowAppearance,
  type WorkbenchDeviceAdapter,
  type WorkbenchHaptics,
  type WorkbenchNotificationsAdapter,
  type WorkbenchPlatform,
} from "@ramulus/workbench-ui";
import { checkAiSharing } from "./ai-consent.ts";
import {
  type BiometricLockEventDetail,
  createBiometricResumeGate,
  isBiometricLockEnabled,
  verifyBiometricUnlock,
} from "./biometrics.ts";
import {
  createMobileDeepLink,
  isMobileDeepLinkForDistribution,
  type MobileBuildEnvironment,
  readMobileNightlyBuildMetadata,
} from "./build-metadata.ts";
import { type AndroidApkUpdate, createMobileUpdates } from "./mobile-updates.ts";
import {
  type CapacitorFilesystemPlugin,
  type CapacitorSharePlugin,
  maintainNativeExportCache,
  saveFileNatively,
} from "./native-export.ts";
import { createHostDirectoryPushTargets, installMobilePushBridge } from "./push.ts";
import {
  decodeSharedQrHostInvite,
  emitIncomingShare,
  extractIncomingShareImageDataUrl,
  extractSharedHostInvite,
  formatIncomingShareText,
  type IncomingSharePayload,
  installMobileShareIntake,
  parseIncomingShareUrl,
} from "./share-intake.ts";

const MOBILE_BUILD_ENV = import.meta.env as MobileBuildEnvironment;
const MOBILE_DISTRIBUTION = MOBILE_BUILD_ENV.VITE_RAMULUS_DISTRIBUTION;

export {
  BIOMETRIC_LOCK_STORAGE_KEY,
  type BiometricCapability,
  type BiometricLockEventDetail,
  type BiometricResumeGate,
  type BiometricUnlockResult,
  createBiometricResumeGate,
  isBiometricLockEnabled,
  MOBILE_BIOMETRIC_LOCK_EVENT,
  probeBiometricCapability,
  setBiometricLockEnabled,
  verifyBiometricUnlock,
} from "./biometrics.ts";
export {
  type CapacitorPushNotificationsPlugin,
  createHostDirectoryPushTargets,
  detectPushPlatform,
  extractPushNotificationDeepLink,
  installMobilePushBridge,
  MOBILE_PUSH_RECEIVED_EVENT,
  type MobilePushBridge,
  type MobilePushBridgeOptions,
  type PushNotificationActionPerformed,
  type PushNotificationSchema,
  type PushRegistrableHostClient,
  resolveMobileDeviceLabel,
} from "./push.ts";
export {
  type CapacitorSendIntentPlugin,
  decodeSharedQrHostInvite,
  emitIncomingShare,
  extractIncomingShareImageDataUrl,
  extractSharedHostInvite,
  formatIncomingShareText,
  type IncomingShareFileRef,
  type IncomingSharePayload,
  installMobileShareIntake,
  MOBILE_SHARE_INTAKE_EVENT,
  type MobileShareIntakeController,
  parseIncomingShareUrl,
  parseSendIntentResult,
} from "./share-intake.ts";

type ListenerResult = PluginListenerHandle | Promise<PluginListenerHandle>;

type CapacitorHapticsPlugin = Partial<HapticsPlugin> & {
  impact?(options: { style: "LIGHT" | "MEDIUM" | "HEAVY" }): Promise<void>;
  notification?(options: { type: "SUCCESS" | "WARNING" | "ERROR" }): Promise<void>;
  selectionStart?(): Promise<void>;
  selectionChanged?(): Promise<void>;
  selectionEnd?(): Promise<void>;
};

type CapacitorAppPlugin = Partial<AppPlugin> & {
  addListener?(eventName: "appStateChange", listenerFunc: (state: AppState) => void): ListenerResult;
  addListener?(eventName: "backButton", listenerFunc: (event: BackButtonListenerEvent) => void): ListenerResult;
  addListener?(eventName: "appUrlOpen", listenerFunc: (event: URLOpenListenerEvent) => void): ListenerResult;
  getLaunchUrl?(): Promise<{ url?: string } | null | undefined>;
  minimizeApp?(): Promise<void>;
};

export interface CapacitorNetworkStatus {
  connected: boolean;
  connectionType?: ConnectionStatus["connectionType"] | string;
}

type CapacitorNetworkPlugin = Partial<NetworkPlugin> & {
  addListener?(
    eventName: "networkStatusChange",
    listenerFunc: (status: CapacitorNetworkStatus) => void,
  ): ListenerResult;
  getStatus?(): Promise<CapacitorNetworkStatus>;
};

interface CapacitorKeyboardInfo extends Partial<KeyboardInfo> {
  keyboardHeight: number;
  animationDuration?: number;
  duration?: number;
}

type CapacitorKeyboardPlugin = Partial<KeyboardPlugin> & {
  addListener?(
    eventName: "keyboardWillShow" | "keyboardDidShow",
    listenerFunc: (info: CapacitorKeyboardInfo) => void,
  ): ListenerResult;
  addListener?(
    eventName: "keyboardWillHide" | "keyboardDidHide",
    listenerFunc: (info?: { animationDuration?: number; duration?: number }) => void,
  ): ListenerResult;
};

type CapacitorSystemBarsPlugin = Partial<typeof SystemBars> & {
  setStyle?(options: { style: "DARK" | "LIGHT" | "DEFAULT"; bar?: "StatusBar" | "NavigationBar" }): Promise<void>;
  show?(options?: { bar?: "StatusBar" | "NavigationBar"; animation?: "FADE" | "NONE" }): Promise<void>;
  hide?(options?: { bar?: "StatusBar" | "NavigationBar"; animation?: "FADE" | "NONE" }): Promise<void>;
};

type CapacitorStatusBarPlugin = Partial<StatusBarPlugin> & {
  setStyle?(options: { style: "DARK" | "LIGHT" | "DEFAULT" }): Promise<void>;
  setOverlaysWebView?(options: { overlay: boolean }): Promise<void>;
  setBackgroundColor?(options: { color: string }): Promise<void>;
  hide?(): Promise<void>;
  show?(): Promise<void>;
};

interface CapacitorNavigationBarPlugin {
  setNavigationBarColor?(options: { color: string; darkButtons?: boolean }): Promise<void>;
}

interface CapacitorSafeAreaPayload {
  insets?: Partial<SafeAreaInsets>;
  corners?: Partial<DisplayCorners>;
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

interface CapacitorSafeAreaPlugin {
  getSafeAreaInsets?(): Promise<CapacitorSafeAreaPayload>;
  addListener?(eventName: "safeAreaChanged", listenerFunc: (payload: CapacitorSafeAreaPayload) => void): ListenerResult;
}

export interface RamulusNativeImePayload {
  height: number;
  targetHeight?: number;
  phase?: KeyboardPhase;
  durationMs?: number;
  easing?: string;
}

export interface RamulusNativeAccessibilityPayload {
  reduceTransparency?: boolean;
}

export interface RamulusNativeChromePlugin {
  getSafeAreaInsets?(): Promise<CapacitorSafeAreaPayload>;
  setAppearance?(options: {
    appearance: WindowAppearance;
    bgColor?: string;
  }): Promise<{ resolved?: ResolvedWindowAppearance } | void>;
  setSystemChrome?(options: SystemChromeOptions): Promise<void>;
  getAccessibilityPreferences?(): Promise<RamulusNativeAccessibilityPayload>;
  addListener?(eventName: "safeAreaChanged", listenerFunc: (payload: CapacitorSafeAreaPayload) => void): ListenerResult;
  addListener?(eventName: "imeChanged", listenerFunc: (payload: RamulusNativeImePayload) => void): ListenerResult;
  addListener?(
    eventName: "accessibilityChanged",
    listenerFunc: (payload: RamulusNativeAccessibilityPayload) => void,
  ): ListenerResult;
}

type CapacitorBrowserPlugin = Partial<BrowserPlugin> & {
  open?(options: { url: string }): Promise<void>;
  close?(): Promise<void>;
};

interface CapacitorBarcodeScannerPlugin {
  scan?(): Promise<{ barcodes?: { rawValue?: string }[]; content?: string } | null | undefined>;
  startScan?(): Promise<{ hasContent?: boolean; content?: string } | null | undefined>;
  scanBarcode?(options?: {
    hint?: number;
    cameraDirection?: number;
    scanOrientation?: number;
    scanButton?: boolean;
    scanInstructions?: string;
    cancelButtonAccessibilityLabel?: string;
    torchButtonOnAccessibilityLabel?: string;
    torchButtonOffAccessibilityLabel?: string;
  }): Promise<{ ScanResult?: string } | null | undefined>;
}

type CapacitorCameraPlugin = Partial<CameraPlugin> & {
  chooseFromGallery?(options: {
    mediaType?: number;
    allowMultipleSelection?: boolean;
    limit?: number;
    quality?: number;
    correctOrientation?: boolean;
  }): Promise<Partial<MediaResults> | null | undefined>;
  takePhoto?(options: {
    quality?: number;
    correctOrientation?: boolean;
  }): Promise<Partial<MediaResult> | null | undefined>;
  pickImages?(options: { quality?: number; limit?: number }): Promise<Partial<GalleryPhotos> | null | undefined>;
  getPhoto?(options: {
    source: "CAMERA" | "PHOTOS" | "PROMPT";
    resultType: "dataUrl" | "base64" | "uri";
    quality?: number;
  }): Promise<Partial<Photo> | null | undefined>;
};

type CapacitorClipboardPlugin = Partial<ClipboardPlugin> & {
  read?(): Promise<{ value?: string; type?: string } | null | undefined>;
  write?(options: { string?: string; url?: string; image?: string; label?: string }): Promise<void>;
};

type CapacitorScreenOrientationPlugin = Partial<ScreenOrientationPlugin> & {
  lock?(options: { orientation: string }): Promise<void>;
  unlock?(): Promise<void>;
};

type CapacitorLocalNotificationsPlugin = Partial<LocalNotificationsPlugin> & {
  checkPermissions?(): Promise<{ display?: string } | null | undefined>;
  requestPermissions?(): Promise<{ display?: string } | null | undefined>;
  createChannel?(channel: {
    id: string;
    name: string;
    description?: string;
    importance?: 1 | 2 | 3 | 4 | 5;
    vibration?: boolean;
    visibility?: -1 | 0 | 1;
  }): Promise<void>;
  schedule?(options: {
    notifications: {
      id: number;
      title: string;
      body: string;
      channelId?: string;
      smallIcon?: string;
      sound?: string;
      extra?: Record<string, unknown>;
    }[];
  }): Promise<unknown>;
  getDeliveredNotifications?(): Promise<{
    notifications?: { id: number; extra?: Record<string, unknown> }[];
  }>;
  removeDeliveredNotifications?(options: { notifications: { id: number }[] }): Promise<void>;
  addListener?(
    eventName: "localNotificationActionPerformed",
    listenerFunc: (event: { notification?: { extra?: Record<string, unknown> } }) => void,
  ): ListenerResult;
};

interface CapacitorBadgePlugin {
  set?(options: { count: number }): Promise<void>;
  clear?(): Promise<void>;
}

interface CapacitorSecureStoragePlugin {
  get?(options: { key: string }): Promise<{ value?: string | null } | null | undefined>;
  set?(options: { key: string; value: string }): Promise<unknown>;
  remove?(options: { key: string }): Promise<unknown>;
}

type CapacitorPreferencesPlugin = Partial<PreferencesPlugin> & {
  get?(options: { key: string }): Promise<{ value?: string | null } | null | undefined>;
  set?(options: { key: string; value: string }): Promise<unknown>;
  remove?(options: { key: string }): Promise<unknown>;
};

interface CapacitorPluginsMap {
  RamulusApkUpdate?: AndroidApkUpdate;
  RamulusFrontend?: WorkbenchPlatform["frontendPatches"];
  RamulusNativeChrome?: RamulusNativeChromePlugin;
  RamulusLocalNetwork?: {
    ensureAccess(options: { interactive: boolean }): Promise<{ granted: boolean }>;
  };
  SystemBars?: CapacitorSystemBarsPlugin;
  Haptics?: CapacitorHapticsPlugin;
  App?: CapacitorAppPlugin;
  Network?: CapacitorNetworkPlugin;
  Keyboard?: CapacitorKeyboardPlugin;
  StatusBar?: CapacitorStatusBarPlugin;
  NavigationBar?: CapacitorNavigationBarPlugin;
  SafeArea?: CapacitorSafeAreaPlugin;
  Browser?: CapacitorBrowserPlugin;
  BarcodeScanner?: CapacitorBarcodeScannerPlugin;
  CapacitorBarcodeScanner?: CapacitorBarcodeScannerPlugin;
  Camera?: CapacitorCameraPlugin;
  Filesystem?: CapacitorFilesystemPlugin;
  Share?: CapacitorSharePlugin;
  Clipboard?: CapacitorClipboardPlugin;
  ScreenOrientation?: CapacitorScreenOrientationPlugin;
  LocalNotifications?: CapacitorLocalNotificationsPlugin;
  Badge?: CapacitorBadgePlugin;
  SecureStoragePlugin?: CapacitorSecureStoragePlugin;
  Preferences?: CapacitorPreferencesPlugin;
}

interface CapacitorBridgeGlobal {
  Capacitor?: {
    Plugins?: CapacitorPluginsMap;
  };
}

export interface MobileDeepLinkDetail {
  url: string;
  pairCode?: string;
  invite?: string;
  hostId?: string;
  agentId?: string;
  companionId?: string;
  scheduleId?: string;
  cloudAuthCode?: string;
  cloudAuthState?: string;
  cloudAuthError?: string;
  cloudAuthLinked?: string;
  cloudDeviceCode?: string;
}

export interface MobileLifecycleOptions {
  /** Called when the mobile app returns to the foreground (e.g. `store.recheck()`). */
  onResume?: () => void;
  /** Called when the mobile app transitions into the background. */
  onBackground?: () => void;
  /** Called when Capacitor Network status changes (connected/disconnected or type switch). */
  onNetworkChange?: (status: CapacitorNetworkStatus) => void;
  /** Optional custom Android hardware back-button handler; return `true` if handled. */
  onBackButton?: () => boolean;
  /** Called when a deep link / universal link opens the app (`appUrlOpen` or launch URL). */
  onDeepLink?: (detail: MobileDeepLinkDetail) => void;
  /** Called when an inbound share arrives via `ramulus://share#...` or Android/iOS `SendIntent`. */
  onShareIntake?: (payload: IncomingSharePayload) => void;
  /** Called when biometric resume lock state changes (`locked: true` when gated, `false` when unlocked). */
  onBiometricLockChange?: (detail: BiometricLockEventDetail) => void;
  /** Optional custom reason string passed to Face ID / Touch ID / Android BiometricPrompt. */
  biometricLockReason?: string;
  /** Called when native safe-area insets are read or updated. */
  onSafeAreaChange?: (insets: SafeAreaInsets) => void;
}

export type MobileStorageBackend = "secure" | "preferences" | "localStorage";

export interface MobileBindingsStorage {
  load(): Promise<HostBindingsDocument>;
  save(document: HostBindingsDocument): Promise<void>;
  clear(): Promise<void>;
  backend?(): MobileStorageBackend;
}

export interface CreateMobilePlatformOptions {
  remoteHosts?: WorkbenchPlatform["remoteHosts"];
  consumePendingDeepLinks?: WorkbenchPlatform["consumePendingDeepLinks"];
  desktopEvents?: WorkbenchPlatform["desktopEvents"];
  syncPushPreferences?: WorkbenchNotificationsAdapter["syncPushPreferences"];
  mobileUpdates?: WorkbenchPlatform["mobileUpdates"];
}

export interface StartMobileWorkbenchOptions {
  storage?: MobileBindingsStorage;
  fetchRoute?: RouteFetch;
  storageKey?: string | null;
  autoOnboard?: boolean;
  /** Optional i18n catalog promise; bindings load, store sync, and conversation prefetch start before it settles. */
  catalogReady?: Promise<unknown>;
}

const DEFAULT_BINDINGS_KEY = "ramulus.mobile.bindings.v1";
const MAX_BINDINGS_BYTES = 384 * 1024;
const MAX_PENDING_DEEP_LINKS = 16;
const RESUME_RECHECK_COOLDOWN_MS = 10_000;
const PERIODIC_HEARTBEAT_STALE_MS = 25_000;

const IMPACT_MS: Record<"light" | "medium" | "heavy", number> = {
  light: 10,
  medium: 18,
  heavy: 28,
};

const NOTIFY_PATTERN: Record<"success" | "warning" | "error", number[]> = {
  success: [12, 40, 16],
  warning: [18, 45, 18],
  error: [25, 40, 25, 40, 35],
};

function getBridgePlugin<K extends keyof CapacitorPluginsMap>(name: K): NonNullable<CapacitorPluginsMap[K]> | null {
  const plugins = (globalThis as CapacitorBridgeGlobal).Capacitor?.Plugins;
  return (plugins?.[name] ?? null) as NonNullable<CapacitorPluginsMap[K]> | null;
}

function resolveAppearance(appearance: WindowAppearance): ResolvedWindowAppearance {
  if (appearance === "light" || appearance === "dark") return appearance;
  const dark =
    typeof window !== "undefined" ? (window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false) : false;
  return dark ? "dark" : "light";
}

function canVibrate(): boolean {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return false;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  return true;
}

function normalizeDurationMs(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  if (raw === 0) return 0;
  // iOS keyboard notifications often report seconds (e.g. 0.25); Android/custom bridges report ms.
  return raw < 10 ? Math.round(raw * 1000) : Math.round(raw);
}

function extractSafeAreaInsets(payload: CapacitorSafeAreaPayload | null | undefined): SafeAreaInsets | null {
  if (!payload || typeof payload !== "object") return null;
  const src = payload.insets && typeof payload.insets === "object" ? payload.insets : payload;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  if (src.top === undefined && src.right === undefined && src.bottom === undefined && src.left === undefined) {
    return null;
  }
  return {
    top: num(src.top),
    right: num(src.right),
    bottom: num(src.bottom),
    left: num(src.left),
  };
}

function extractDisplayCorners(payload: CapacitorSafeAreaPayload | null | undefined): DisplayCorners | null {
  if (!payload || typeof payload !== "object" || !payload.corners || typeof payload.corners !== "object") return null;
  const src = payload.corners;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
  if (
    src.topLeft === undefined &&
    src.topRight === undefined &&
    src.bottomRight === undefined &&
    src.bottomLeft === undefined
  ) {
    return null;
  }
  return {
    topLeft: num(src.topLeft),
    topRight: num(src.topRight),
    bottomRight: num(src.bottomRight),
    bottomLeft: num(src.bottomLeft),
  };
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeInviteValue(rawInvite: string): string {
  const cleaned = rawInvite.trim();
  if (!cleaned) return "";
  return cleaned.startsWith("ramulus-invite:") ? cleaned : `ramulus-invite:${cleaned}`;
}

/**
 * Parses `ramulus://`, `ramulus-invite:`, `https://<host>/pair#<code>`, `https://<host>/invite#<token>`,
 * and embedded invitation tokens into structured deep-link details.
 */
export function parseMobileDeepLink(
  rawUrl: string,
  distribution: string | undefined = MOBILE_DISTRIBUTION,
): MobileDeepLinkDetail {
  const trimmed = rawUrl.trim();
  const detail: MobileDeepLinkDetail = { url: trimmed };
  if (!trimmed) return detail;

  if (/^ramulus-invite:[A-Za-z0-9_-]{1,12000}$/.test(trimmed)) {
    detail.invite = trimmed;
    return detail;
  }

  let parsed: URL | null = null;
  if (!/\s/.test(trimmed)) {
    try {
      parsed = new URL(trimmed);
    } catch {
      parsed = null;
    }
  }

  if (parsed) {
    const hashValue = decodeSegment(parsed.hash.replace(/^#/, "")).trim();
    if (parsed.protocol === "ramulus:" || parsed.protocol === "ramulus-nightly:") {
      if (!isMobileDeepLinkForDistribution(trimmed, distribution)) return detail;
      // Reserved OAuth 2.1 + PKCE callback & device-code deep links
      const hostLower = parsed.hostname.toLowerCase();
      const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, "").toLowerCase();
      if (hostLower === "auth" && cleanPath === "callback") {
        const code = parsed.searchParams.get("code")?.trim();
        const state = parsed.searchParams.get("state")?.trim();
        const err = parsed.searchParams.get("error")?.trim();
        const linked = parsed.searchParams.get("linked")?.trim();
        if (code) detail.cloudAuthCode = code;
        if (state) detail.cloudAuthState = state;
        if (err) detail.cloudAuthError = err;
        if (linked) detail.cloudAuthLinked = linked;
        return detail;
      }
      if (hostLower === "device") {
        const deviceCode = parsed.searchParams.get("code")?.trim() || cleanPath.toUpperCase();
        if (deviceCode) detail.cloudDeviceCode = deviceCode;
        return detail;
      }
      const ramulusUri =
        parsed.protocol === "ramulus-nightly:" ? trimmed.replace(/^ramulus-nightly:/i, "ramulus:") : trimmed;
      const target = parseRamulusUri(ramulusUri);
      if (!target) return detail;
      switch (target.kind) {
        case "pair":
          detail.pairCode = target.code;
          break;
        case "invite":
          detail.invite = target.invite;
          break;
        case "host":
          detail.hostId = target.hostId;
          if (target.agentId) detail.agentId = target.agentId;
          if (target.companionId) detail.companionId = target.companionId;
          break;
        case "agent":
          if (target.hostId) detail.hostId = target.hostId;
          detail.agentId = target.agentId;
          break;
        case "companion":
          if (target.hostId) detail.hostId = target.hostId;
          if (target.companionId) detail.companionId = target.companionId;
          break;
        case "plan":
          if (target.scheduleId) detail.scheduleId = target.scheduleId;
          break;
        default:
          break;
      }
      return detail;
    }

    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      if (/\/invite\/?$/i.test(parsed.pathname)) {
        const rawInvite =
          hashValue || parsed.searchParams.get("invite")?.trim() || parsed.searchParams.get("token")?.trim() || "";
        const normalized = normalizeInviteValue(rawInvite);
        if (normalized) detail.invite = normalized;
        return detail;
      }

      if (/\/pair\/?$/i.test(parsed.pathname)) {
        const code = hashValue || parsed.searchParams.get("code")?.trim() || "";
        if (code) detail.pairCode = code;
        return detail;
      }
    }
  }

  const embedded = /ramulus-invite:[A-Za-z0-9_-]{1,12000}/.exec(trimmed);
  if (embedded?.[0]) {
    detail.invite = embedded[0];
  }
  return detail;
}

function dataUrlToFile(dataUrl: string, fallbackFormat = "jpeg"): File | null {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl.trim());
  if (!match?.[1] || !match[2]) return null;
  return base64ToFile(match[2], match[1], fallbackFormat);
}

function base64ToFile(base64: string, mime: string, fallbackFormat = "jpeg"): File | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const subtype = (mime.split("/")[1] || fallbackFormat).toLowerCase().replace(/[^a-z0-9]/g, "");
    const ext = subtype === "jpeg" ? "jpg" : subtype || "jpg";
    return new File([bytes], `ramulus-media-${Date.now()}.${ext}`, { type: mime });
  } catch {
    return null;
  }
}

function hashNotificationId(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) || 1;
}

async function mediaResultToFile(
  item: {
    webPath?: string | undefined;
    dataUrl?: string | undefined;
    base64String?: string | undefined;
    format?: string | undefined;
    metadata?: { format?: string | undefined } | undefined;
  },
  index = 0,
): Promise<File | null> {
  const format = (item.format || item.metadata?.format || "jpeg").toLowerCase();
  if (item.webPath && typeof fetch === "function") {
    try {
      const response = await fetch(item.webPath);
      if (response.ok) {
        const blob = await response.blob();
        const mime = blob.type || `image/${format === "jpg" ? "jpeg" : format}`;
        const subtype = (mime.split("/")[1] || format).toLowerCase().replace(/[^a-z0-9]/g, "");
        const ext = subtype === "jpeg" ? "jpg" : subtype || "jpg";
        return new File([blob], `ramulus-media-${Date.now()}-${index}.${ext}`, { type: mime });
      }
    } catch {
      // Fall through to dataUrl / base64String if available
    }
  }
  if (item.dataUrl) {
    return dataUrlToFile(item.dataUrl, format);
  }
  if (item.base64String) {
    const mime = `image/${format === "jpg" ? "jpeg" : format}`;
    return base64ToFile(item.base64String, mime, format);
  }
  return null;
}

/** Syncs native window/SystemBars appearance polarity with the Workbench light/dark/system preference. */
export async function syncMobileStatusBar(
  appearance: WindowAppearance = "system",
  bgColor?: string,
): Promise<ResolvedWindowAppearance> {
  const nativeChrome = getBridgePlugin("RamulusNativeChrome");
  if (nativeChrome?.setAppearance) {
    try {
      const result = await nativeChrome.setAppearance({
        appearance,
        ...(bgColor ? { bgColor } : {}),
      });
      if (result && (result.resolved === "light" || result.resolved === "dark")) {
        return result.resolved;
      }
      return resolveAppearance(appearance);
    } catch {
      // Fall through when native setAppearance is unavailable.
    }
  }
  // When first-party RamulusNativeChrome owns system chrome, avoid calling Capacitor's built-in
  // SystemBars.setStyle(), which resets Android decorView backgroundColor back to OS windowBackground.
  if (nativeChrome?.setSystemChrome) {
    return resolveAppearance(appearance);
  }
  const resolved = resolveAppearance(appearance);
  const style = resolved === "dark" ? "DARK" : "LIGHT";
  try {
    const systemBars = getBridgePlugin("SystemBars");
    if (systemBars?.setStyle) {
      await systemBars.setStyle({ style });
      return resolved;
    }
    const statusBar = getBridgePlugin("StatusBar");
    if (statusBar?.setStyle) {
      // Capacitor StatusBar: DARK renders light status text for dark UI; LIGHT renders dark text for light UI.
      await statusBar.setStyle({ style });
    }
  } catch {
    // Web or Capacitor without native status bar plugin
  }
  return resolved;
}

/**
 * Synchronizes edge-to-edge native StatusBar and NavigationBar appearance, canvas background,
 * and immersive visibility with the active Workbench palette or fullscreen overlay override.
 */
export async function syncMobileSystemChrome(options: SystemChromeOptions): Promise<void> {
  const style = options.appearance === "dark" ? "DARK" : "LIGHT";

  // 1. First-party Android RamulusNativeChrome atomically syncs top/bottom bar icon polarity,
  //    decorView/WebView canvas color, edge-to-edge transparency, and fullscreen bar visibility.
  const nativeChrome = getBridgePlugin("RamulusNativeChrome");
  if (nativeChrome?.setSystemChrome) {
    try {
      await nativeChrome.setSystemChrome(options);
      return;
    } catch {
      // Fall through to Capacitor SystemBars / StatusBar
    }
  }

  // 2. Capacitor 9 built-in SystemBars updates BOTH status bar and navigation/gesture bar polarity on iOS & Android.
  const systemBars = getBridgePlugin("SystemBars");
  if (systemBars) {
    try {
      await systemBars.setStyle?.({ style });
    } catch {
      // Unsupported on some platforms/versions
    }
    if (options.hidden === true) {
      try {
        await systemBars.hide?.({ bar: "StatusBar" });
      } catch {
        // Ignore if hiding status bar is unsupported
      }
    } else if (options.hidden === false) {
      try {
        await systemBars.show?.({ bar: "StatusBar" });
      } catch {
        // Ignore if showing status bar is unsupported
      }
    }
    return;
  }

  // 3. Fallback to @capacitor/status-bar (never overwrite transparent edge-to-edge overlay with setBackgroundColor).
  const statusBar = getBridgePlugin("StatusBar");
  const fallbackTasks: Promise<unknown>[] = [];
  if (statusBar) {
    if (statusBar.setOverlaysWebView) {
      fallbackTasks.push(Promise.resolve(statusBar.setOverlaysWebView({ overlay: options.overlay })).catch(() => {}));
    }
    if (statusBar.setStyle) {
      fallbackTasks.push(Promise.resolve(statusBar.setStyle({ style })).catch(() => {}));
    }
    if (!options.overlay && options.statusBarColor && statusBar.setBackgroundColor) {
      fallbackTasks.push(
        Promise.resolve(statusBar.setBackgroundColor({ color: options.statusBarColor })).catch(() => {}),
      );
    }
    if (options.hidden === true && statusBar.hide) {
      fallbackTasks.push(Promise.resolve(statusBar.hide()).catch(() => {}));
    } else if (options.hidden === false && statusBar.show) {
      fallbackTasks.push(Promise.resolve(statusBar.show()).catch(() => {}));
    }
  }

  const navBar = getBridgePlugin("NavigationBar");
  if (navBar?.setNavigationBarColor && options.navigationBarColor) {
    fallbackTasks.push(
      Promise.resolve(
        navBar.setNavigationBarColor({
          color: options.navigationBarColor,
          darkButtons: options.appearance === "light",
        }),
      ).catch(() => {}),
    );
  }
  if (fallbackTasks.length > 0) {
    await Promise.allSettled(fallbackTasks);
  }
}

export function createMobileHaptics(): WorkbenchHaptics {
  return {
    impact(style) {
      const plugin = getBridgePlugin("Haptics");
      if (plugin?.impact) {
        const mapped = style === "light" ? "LIGHT" : style === "heavy" ? "HEAVY" : "MEDIUM";
        void plugin.impact({ style: mapped }).catch(() => {});
        return;
      }
      if (canVibrate()) {
        try {
          navigator.vibrate(IMPACT_MS[style]);
        } catch {
          // Ignore browser gesture restrictions
        }
      }
    },
    notify(type) {
      const plugin = getBridgePlugin("Haptics");
      if (plugin?.notification) {
        const mapped = type === "success" ? "SUCCESS" : type === "warning" ? "WARNING" : "ERROR";
        void plugin.notification({ type: mapped }).catch(() => {});
        return;
      }
      if (canVibrate()) {
        try {
          navigator.vibrate(NOTIFY_PATTERN[type]);
        } catch {
          // Ignore browser gesture restrictions
        }
      }
    },
    selection() {
      const plugin = getBridgePlugin("Haptics");
      if (plugin?.selectionChanged) {
        // Capacitor Android Haptics.java requires selectionStart() before selectionChanged()
        // or selectionChanged() silently returns without vibrating.
        if (plugin.selectionStart) {
          void Promise.resolve(plugin.selectionStart())
            .then(() => plugin.selectionChanged?.())
            .finally(() => {
              void Promise.resolve(plugin.selectionEnd?.()).catch(() => {});
            })
            .catch(() => {});
        } else {
          void Promise.resolve(plugin.selectionChanged()).catch(() => {});
        }
        return;
      }
      if (plugin?.impact) {
        void plugin.impact({ style: "LIGHT" }).catch(() => {});
        return;
      }
      if (canVibrate()) {
        try {
          navigator.vibrate(5);
        } catch {
          // Ignore browser gesture restrictions
        }
      }
    },
  };
}

function getNativeBarcodeScanner():
  | { kind: "capacitor"; plugin: CapacitorBarcodeScannerPlugin }
  | { kind: "mlkit"; plugin: CapacitorBarcodeScannerPlugin }
  | null {
  const capScanner = getBridgePlugin("CapacitorBarcodeScanner");
  if (capScanner && typeof capScanner.scanBarcode === "function") {
    return { kind: "capacitor", plugin: capScanner };
  }
  const scanner = getBridgePlugin("BarcodeScanner");
  if (scanner && (typeof scanner.scan === "function" || typeof scanner.startScan === "function")) {
    return { kind: "mlkit", plugin: scanner };
  }
  return null;
}

function getNativeCameraPlugin(): CapacitorCameraPlugin | null {
  const camera = getBridgePlugin("Camera");
  if (!camera) return null;
  if (
    typeof camera.chooseFromGallery === "function" ||
    typeof camera.takePhoto === "function" ||
    typeof camera.pickImages === "function" ||
    typeof camera.getPhoto === "function"
  ) {
    return camera;
  }
  return null;
}

// Only the camera is needed. Returning focus from a system prompt says
// nothing about the grant, so continue the original tap from its result.
async function ensureCameraAccess(camera: CapacitorCameraPlugin | null) {
  if (!camera?.checkPermissions || !camera.requestPermissions) return;
  try {
    const current = await camera.checkPermissions();
    if (current.camera === "granted") return;
    if (current.camera === "prompt" || current.camera === "prompt-with-rationale") {
      const result = await camera.requestPermissions({ permissions: ["camera"] });
      if (result.camera === "granted") return;
    }
  } catch (error) {
    // Older Capacitor proxies may expose a method without a native implementation.
    if ((error as { code?: unknown } | null)?.code === "UNIMPLEMENTED") return;
    throw error;
  }
  throw new DOMException("Camera permission denied", "NotAllowedError");
}

function nativeMediaFailure(error: unknown): "denied" | "cancelled" | "failed" {
  const { code, name, message } = (error ?? {}) as { code?: unknown; name?: unknown; message?: unknown };
  if (
    name === "NotAllowedError" ||
    code === "OS-PLUG-BARC-0007" ||
    code === "OS-PLUG-CAMR-0003" ||
    code === "OS-PLUG-CAMR-0005"
  )
    return "denied";
  if (
    name === "AbortError" ||
    code === "OS-PLUG-BARC-0006" ||
    code === "OS-PLUG-CAMR-0006" ||
    code === "OS-PLUG-CAMR-0013" ||
    code === "OS-PLUG-CAMR-0020" ||
    (typeof message === "string" && /\bcancel(?:led|ed)?\b/i.test(message))
  )
    return "cancelled";
  return "failed";
}

export function createMobileDeviceAdapter(): WorkbenchDeviceAdapter {
  const hasNativeBarcodeScanner = getNativeBarcodeScanner() !== null;
  const hasNativeCamera = getNativeCameraPlugin() !== null;
  // The native picker holds a single pending callback across camera and gallery.
  let presentingMedia = false;

  return {
    // Only attach `scanQrCode` when a real native barcode scanner plugin is registered in `Capacitor.Plugins`;
    // omitting it allows `HostConnections.tsx` to fall back cleanly to the browser camera / JS QR decoder.
    ...(hasNativeBarcodeScanner
      ? {
          async scanQrCode() {
            if (presentingMedia) throw new DOMException("Picker already open", "AbortError");
            presentingMedia = true;
            try {
              const resolved = getNativeBarcodeScanner();
              if (!resolved) return null;
              if (resolved.kind === "capacitor" && resolved.plugin.scanBarcode) {
                await ensureCameraAccess(getBridgePlugin("Camera"));
                const en = currentMobileLocale() === "en";
                const result = await resolved.plugin.scanBarcode({
                  hint: 0,
                  cameraDirection: 1,
                  scanOrientation: 3,
                  scanButton: false,
                  scanInstructions: en
                    ? "Point at the invitation QR code in Ramulus Desktop"
                    : "将镜头对准电脑端 Ramulus 展示的邀请二维码",
                  cancelButtonAccessibilityLabel: en ? "Cancel" : "取消",
                  torchButtonOnAccessibilityLabel: en ? "Turn flash on" : "打开闪光灯",
                  torchButtonOffAccessibilityLabel: en ? "Turn flash off" : "关闭闪光灯",
                });
                const text = result?.ScanResult?.trim();
                return text || null;
              }
              if (resolved.plugin.scan) {
                const result = await resolved.plugin.scan();
                const text = (result?.barcodes?.[0]?.rawValue ?? result?.content ?? "").trim();
                return text || null;
              }
              if (resolved.plugin.startScan) {
                const result = await resolved.plugin.startScan();
                if (result?.hasContent === false) throw new DOMException("QR scan cancelled", "AbortError");
                const text = result?.hasContent ? (result.content ?? "").trim() : "";
                return text || null;
              }
            } catch (error) {
              const failure = nativeMediaFailure(error);
              if (failure === "denied") throw new DOMException("Camera permission denied", "NotAllowedError");
              if (failure === "cancelled") {
                throw new DOMException("QR scan cancelled", "AbortError");
              }
              // Native scanner unavailable or error; return null so callers can offer fallback import
            } finally {
              presentingMedia = false;
            }
            return null;
          },
        }
      : {}),

    // Only attach `pickMedia` when `@capacitor/camera` (`Capacitor.Plugins.Camera`) is actually registered;
    // omitting it allows `Composer.tsx` and `HostConnections.tsx` to fall back cleanly to `<input type="file">`.
    ...(hasNativeCamera
      ? {
          async pickMedia(source: "camera" | "photos") {
            if (presentingMedia) return [];
            presentingMedia = true;
            try {
              const camera = getNativeCameraPlugin();
              if (!camera) throw new DOMException("Media picker unavailable", "NotFoundError");
              if (source === "camera" && (camera.takePhoto || camera.getPhoto)) await ensureCameraAccess(camera);

              // Prefer Capacitor 8.1+ URI-based multi-select gallery / camera APIs to avoid giant base64 bridge copies.
              if (source === "photos" && typeof camera.chooseFromGallery === "function") {
                const picked = await camera.chooseFromGallery({
                  mediaType: 0,
                  allowMultipleSelection: true,
                  limit: 9,
                  quality: 92,
                  correctOrientation: true,
                });
                const results = picked?.results ?? [];
                const files: File[] = [];
                for (let i = 0; i < results.length; i++) {
                  const item = results[i];
                  if (!item) continue;
                  const file = await mediaResultToFile(item, i);
                  if (file) files.push(file);
                }
                if (results.length && !files.length) throw new DOMException("Unreadable selection", "NotReadableError");
                return files;
              }

              if (source === "photos" && typeof camera.pickImages === "function") {
                const picked = await camera.pickImages({ quality: 92, limit: 9 });
                const photos = picked?.photos ?? [];
                const files: File[] = [];
                for (let i = 0; i < photos.length; i++) {
                  const item = photos[i];
                  if (!item) continue;
                  const file = await mediaResultToFile(item, i);
                  if (file) files.push(file);
                }
                if (photos.length && !files.length) throw new DOMException("Unreadable selection", "NotReadableError");
                return files;
              }

              if (source === "camera" && typeof camera.takePhoto === "function") {
                const shot = await camera.takePhoto({ quality: 92, correctOrientation: true });
                if (!shot) return [];
                const file = await mediaResultToFile(shot, 0);
                if (!file) throw new DOMException("Unreadable photo", "NotReadableError");
                return [file];
              }

              if (typeof camera.getPhoto === "function") {
                const photo = await camera.getPhoto({
                  source: source === "camera" ? "CAMERA" : "PHOTOS",
                  resultType: "uri",
                  quality: 92,
                });
                if (!photo) return [];
                const file = await mediaResultToFile(photo, 0);
                if (!file) throw new DOMException("Unreadable photo", "NotReadableError");
                return [file];
              }
              throw new DOMException("Media picker unavailable", "NotFoundError");
            } catch (error) {
              const failure = nativeMediaFailure(error);
              if (failure === "cancelled") return [];
              if (failure === "denied") throw new DOMException("Media permission denied", "NotAllowedError");
              throw new DOMException("Unable to load media", "NotReadableError");
            } finally {
              presentingMedia = false;
            }
          },
        }
      : {}),

    async share(data) {
      const plugin = getBridgePlugin("Share");
      if (plugin?.share) {
        await plugin.share(data);
        return;
      }
      if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
        await navigator.share(data);
      }
    },

    saveFile: (input) => saveFileNatively(input, getBridgePlugin("Filesystem"), getBridgePlugin("Share")),

    async readClipboardText() {
      try {
        const plugin = getBridgePlugin("Clipboard");
        if (plugin?.read) {
          const result = await plugin.read();
          return typeof result?.value === "string" ? result.value : null;
        }
      } catch {
        // Fall through to Web Clipboard API
      }
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
          return await navigator.clipboard.readText();
        }
      } catch {
        // Clipboard permission denied or unsupported
      }
      return null;
    },

    async writeClipboardText(text) {
      try {
        const plugin = getBridgePlugin("Clipboard");
        if (plugin?.write) {
          await plugin.write({ string: text });
          return;
        }
      } catch {
        // Fall through to Web Clipboard API
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
      throw new Error("Clipboard write unavailable");
    },

    async setOrientationLock(mode) {
      try {
        const plugin = getBridgePlugin("ScreenOrientation");
        if (plugin) {
          if (mode === "auto") {
            await plugin.unlock?.();
          } else {
            await plugin.lock?.({ orientation: mode });
          }
          return;
        }
      } catch {
        // Fall through to Screen Orientation API
      }
      try {
        const orientation = (
          globalThis as typeof globalThis & {
            screen?: {
              orientation?: {
                lock?: (orientation: string) => Promise<void>;
                unlock?: () => void;
              };
            };
          }
        ).screen?.orientation;
        if (mode === "auto") orientation?.unlock?.();
        else await orientation?.lock?.(mode);
      } catch {
        // Orientation locking unavailable in current browser/WebView
      }
    },
  };
}

function currentMobileLocale(): Locale {
  const raw =
    (typeof document !== "undefined" ? document.documentElement.lang : "") ||
    (typeof navigator !== "undefined" ? navigator.language : "") ||
    "en";
  return resolveLocalePreference(raw);
}

interface AndroidChannelCopy {
  approvalsName: string;
  approvalsDesc: string;
  tasksName: string;
  tasksDesc: string;
  companionName: string;
  companionDesc: string;
}

const ANDROID_CHANNEL_COPY: Record<Locale, AndroidChannelCopy> = {
  en: {
    approvalsName: "Approvals & questions",
    approvalsDesc: "Urgent approval requests and questions from Agents",
    tasksName: "Task updates",
    tasksDesc: "Completed tasks, failures, and scheduled plan alerts",
    companionName: "Companion messages",
    companionDesc: "Proactive messages from your Companion",
  },
  "zh-CN": {
    approvalsName: "审批与提问",
    approvalsDesc: "来自 Agent 的紧急审批请求与提问",
    tasksName: "任务动态",
    tasksDesc: "任务完成、执行失败与计划任务提醒",
    companionName: "伙伴消息",
    companionDesc: "来自伙伴的主动提醒与回复",
  },
  "zh-TW": {
    approvalsName: "核准與提問",
    approvalsDesc: "來自 Agent 的緊急核准請求與提問",
    tasksName: "任務動態",
    tasksDesc: "任務完成、執行失敗與排程提醒",
    companionName: "夥伴訊息",
    companionDesc: "來自夥伴的主動提醒與回覆",
  },
  ja: {
    approvalsName: "承認と質問",
    approvalsDesc: "Agent からの緊急承認リクエストと質問",
    tasksName: "タスク通知",
    tasksDesc: "タスク完了、失敗、スケジュール通知",
    companionName: "相棒からのメッセージ",
    companionDesc: "相棒からの通知と返信",
  },
  ko: {
    approvalsName: "승인 및 질문",
    approvalsDesc: "Agent의 긴급 승인 요청과 질문",
    tasksName: "작업 업데이트",
    tasksDesc: "작업 완료, 실패 및 예약 일정 알림",
    companionName: "동반자 메시지",
    companionDesc: "동반자의 알림과 답장",
  },
  es: {
    approvalsName: "Aprobaciones y preguntas",
    approvalsDesc: "Solicitudes urgentes de aprobación y preguntas de Agentes",
    tasksName: "Actualizaciones de tareas",
    tasksDesc: "Tareas completadas, errores y alertas de planes",
    companionName: "Mensajes del compañero",
    companionDesc: "Avisos y respuestas de tu compañero",
  },
  fr: {
    approvalsName: "Approbations et questions",
    approvalsDesc: "Demandes d’approbation urgentes et questions des Agents",
    tasksName: "Suivi des tâches",
    tasksDesc: "Tâches terminées, échecs et alertes de plans",
    companionName: "Messages du compagnon",
    companionDesc: "Rappels et réponses de votre compagnon",
  },
  de: {
    approvalsName: "Freigaben & Fragen",
    approvalsDesc: "Dringende Freigabeanfragen und Fragen von Agents",
    tasksName: "Aufgabenstatus",
    tasksDesc: "Abgeschlossene Aufgaben, Fehler und Plan-Hinweise",
    companionName: "Nachrichten des Begleiters",
    companionDesc: "Erinnerungen und Antworten deines Begleiters",
  },
  "pt-BR": {
    approvalsName: "Aprovações e perguntas",
    approvalsDesc: "Pedidos urgentes de aprovação e perguntas de Agentes",
    tasksName: "Atualizações de tarefas",
    tasksDesc: "Tarefas concluídas, falhas e alertas de planos",
    companionName: "Mensagens do parceiro",
    companionDesc: "Lembretes e respostas do seu parceiro",
  },
  ru: {
    approvalsName: "Одобрения и вопросы",
    approvalsDesc: "Срочные запросы одобрения и вопросы от Агентов",
    tasksName: "События задач",
    tasksDesc: "Завершённые задачи, ошибки и уведомления планов",
    companionName: "Сообщения компаньона",
    companionDesc: "Уведомления и ответы от вашего компаньона",
  },
};

function getAndroidNotificationChannels(locale: Locale) {
  const copy = ANDROID_CHANNEL_COPY[locale] ?? ANDROID_CHANNEL_COPY.en;
  return [
    {
      id: "ramulus_approvals",
      name: copy.approvalsName,
      description: copy.approvalsDesc,
      importance: 5 as const,
      vibration: true,
      visibility: 1 as const,
    },
    {
      id: "ramulus_tasks",
      name: copy.tasksName,
      description: copy.tasksDesc,
      importance: 3 as const,
      vibration: false,
      visibility: 1 as const,
    },
    {
      id: "ramulus_companion",
      name: copy.companionName,
      description: copy.companionDesc,
      importance: 3 as const,
      vibration: false,
      visibility: 1 as const,
    },
  ] as const;
}

let androidChannelsLocale: Locale | null = null;
const ANDROID_CHANNELS_STORAGE_KEY = "ramulus.mobile.androidChannels.v2";

async function ensureAndroidNotificationChannels(
  plugin: CapacitorLocalNotificationsPlugin | null,
  locale: Locale = currentMobileLocale(),
): Promise<void> {
  if (!plugin?.createChannel || androidChannelsLocale === locale) return;
  androidChannelsLocale = locale;
  const createChannel = plugin.createChannel.bind(plugin);
  await Promise.allSettled(
    getAndroidNotificationChannels(locale).map((channel) => Promise.resolve(createChannel(channel))),
  );
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(ANDROID_CHANNELS_STORAGE_KEY, locale);
  } catch {
    // Ignore storage write errors.
  }
}

export function createMobileNotificationsAdapter(options?: {
  syncPushPreferences?: WorkbenchNotificationsAdapter["syncPushPreferences"];
}): WorkbenchNotificationsAdapter {
  return {
    async checkPermission() {
      try {
        const plugin = getBridgePlugin("LocalNotifications");
        if (plugin?.checkPermissions) {
          const result = await plugin.checkPermissions();
          if (result?.display === "granted") return "granted";
          if (result?.display === "denied") return "denied";
          return "prompt";
        }
      } catch {
        // Fall through to Web Notification API
      }
      if (typeof Notification !== "undefined") {
        if (Notification.permission === "granted") return "granted";
        if (Notification.permission === "denied") return "denied";
        return "prompt";
      }
      return "unsupported";
    },

    async requestPermission() {
      try {
        const plugin = getBridgePlugin("LocalNotifications");
        if (plugin?.requestPermissions) {
          await ensureAndroidNotificationChannels(plugin);
          const result = await plugin.requestPermissions();
          if (result?.display === "granted") return "granted";
          if (result?.display === "denied") return "denied";
          return "prompt";
        }
      } catch {
        // Fall through to Web Notification API
      }
      if (typeof Notification !== "undefined" && typeof Notification.requestPermission === "function") {
        try {
          const status = await Notification.requestPermission();
          if (status === "granted") return "granted";
          if (status === "denied") return "denied";
          return "prompt";
        } catch {
          return "denied";
        }
      }
      return "denied";
    },

    async notify(payload) {
      const channelId =
        payload.priority === "urgent"
          ? "ramulus_approvals"
          : payload.companionId
            ? "ramulus_companion"
            : "ramulus_tasks";
      const tag = payload.tag || payload.id;
      try {
        const plugin = getBridgePlugin("LocalNotifications");
        if (plugin?.schedule) {
          await ensureAndroidNotificationChannels(plugin);
          await plugin.schedule({
            notifications: [
              {
                id: hashNotificationId(tag),
                title: payload.title,
                body: payload.body,
                channelId,
                smallIcon: "ic_stat_ramulus",
                extra: {
                  id: payload.id,
                  tag,
                  ...(payload.agentId ? { agentId: payload.agentId } : {}),
                  ...(payload.hostId ? { hostId: payload.hostId } : {}),
                  ...(payload.companionId ? { companionId: payload.companionId } : {}),
                  ...(payload.scheduleId ? { scheduleId: payload.scheduleId } : {}),
                  ...(payload.notificationId ? { notificationId: payload.notificationId } : {}),
                  ...(payload.deepLink ? { deepLink: payload.deepLink } : {}),
                },
              },
            ],
          });
          return true;
        }
      } catch {
        // Fall through to Web Notification API
      }
      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        try {
          const n = new Notification(payload.title, {
            body: payload.body,
            tag,
            silent: payload.silent === true,
          });
          n.onclick = () => {
            window.focus?.();
            window.dispatchEvent(
              new CustomEvent("ramulus:notification-click", {
                detail: {
                  ...(payload.agentId ? { agentId: payload.agentId } : {}),
                  ...(payload.hostId ? { hostId: payload.hostId } : {}),
                  ...(payload.companionId ? { companionId: payload.companionId } : {}),
                  ...(payload.scheduleId ? { scheduleId: payload.scheduleId } : {}),
                  ...(payload.notificationId ? { notificationId: payload.notificationId } : {}),
                  ...(payload.deepLink ? { url: payload.deepLink } : {}),
                },
              }),
            );
            n.close();
          };
          return true;
        } catch {
          // Ignore browser Notification constructor restrictions
        }
      }
      return false;
    },

    async dismissByTag(tag) {
      if (!tag) return;
      try {
        const plugin = getBridgePlugin("LocalNotifications");
        if (!plugin?.removeDeliveredNotifications) return;
        const targetId = hashNotificationId(tag);
        if (plugin.getDeliveredNotifications) {
          const delivered = await plugin.getDeliveredNotifications();
          const matches = (delivered?.notifications ?? []).filter(
            (n) => n.id === targetId || n.extra?.tag === tag || n.extra?.id === tag,
          );
          if (matches.length > 0) {
            await plugin.removeDeliveredNotifications({ notifications: matches.map((m) => ({ id: m.id })) });
          }
          return;
        }
        await plugin.removeDeliveredNotifications({ notifications: [{ id: targetId }] });
      } catch {
        // Ignore unsupported delivered-notification cleanup.
      }
    },

    async setBadgeCount(count) {
      const clamped = Number.isFinite(count) ? Math.max(0, Math.min(9999, Math.trunc(count))) : 0;
      try {
        const badgePlugin = getBridgePlugin("Badge");
        if (badgePlugin) {
          if (clamped > 0 && badgePlugin.set) await badgePlugin.set({ count: clamped });
          else if (clamped === 0 && badgePlugin.clear) await badgePlugin.clear();
          return;
        }
      } catch {
        // Fall through to Navigator Badging API.
      }
      try {
        const nav = navigator as Navigator & {
          setAppBadge?: (contents?: number) => Promise<void>;
          clearAppBadge?: () => Promise<void>;
        };
        if (clamped > 0 && typeof nav.setAppBadge === "function") {
          await nav.setAppBadge(clamped);
        } else if (clamped === 0 && typeof nav.clearAppBadge === "function") {
          await nav.clearAppBadge();
        }
      } catch {
        // Ignore unsupported badging APIs.
      }
    },

    ...(options?.syncPushPreferences ? { syncPushPreferences: options.syncPushPreferences } : {}),
  };
}

function openExternalMobile(url: string): void {
  const fallback = () => {
    globalThis.open?.(url, "_blank", "noopener,noreferrer");
  };
  const bridged = getBridgePlugin("Browser");
  if (bridged?.open) {
    void bridged.open({ url }).catch(fallback);
    return;
  }
  fallback();
}

export function createMobilePlatform(options: CreateMobilePlatformOptions = {}): WorkbenchPlatform {
  const patches = Capacitor.getPlatform() === "android" ? getBridgePlugin("RamulusFrontend") : null;
  return {
    ...(patches ? { frontendPatches: patches } : {}),
    ...readMobileNightlyBuildMetadata(MOBILE_BUILD_ENV),
    kind: "mobile",
    openExternal: openExternalMobile,
    haptics: createMobileHaptics(),
    device: createMobileDeviceAdapter(),
    notifications: createMobileNotificationsAdapter({
      ...(options.syncPushPreferences ? { syncPushPreferences: options.syncPushPreferences } : {}),
    }),
    ...(options.remoteHosts ? { remoteHosts: options.remoteHosts } : {}),
    ...(options.consumePendingDeepLinks ? { consumePendingDeepLinks: options.consumePendingDeepLinks } : {}),
    ...(options.desktopEvents ? { desktopEvents: options.desktopEvents } : {}),
    ...(options.mobileUpdates ? { mobileUpdates: options.mobileUpdates } : {}),
    window: {
      trafficLights: false,
      translucency: false,
      draggableTitleBar: false,
      setAppearance: syncMobileStatusBar,
      setSystemChrome: syncMobileSystemChrome,
    },
  };
}

function handleDefaultBackButton(canGoBack: boolean, appPlugin: CapacitorAppPlugin | null): void {
  // 1. Dispatch cancelable native back event so Workbench Shell runs its unified LIFO handleBackNavigation() stack.
  if (typeof window !== "undefined") {
    const backEvent = new CustomEvent("ramulus:back-navigation", { cancelable: true });
    window.dispatchEvent(backEvent);
    if (backEvent.defaultPrevented) return;
  }
  // 2. Fall back to browser history or minimize the app cleanly.
  if (canGoBack && typeof history !== "undefined" && history.length > 1) {
    history.back();
    return;
  }
  void appPlugin?.minimizeApp?.().catch(() => {});
}

function emitDeepLink(input: string | MobileDeepLinkDetail, onDeepLink?: (detail: MobileDeepLinkDetail) => void): void {
  const detail = typeof input === "string" ? parseMobileDeepLink(input) : input;
  if (!detail.url) return;
  onDeepLink?.(detail);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<MobileDeepLinkDetail>("ramulus:deep-link", { detail }));
  }
}

/**
 * Installs optional Capacitor native lifecycle hooks (`App`, `Network`, `Keyboard`, `SafeArea`, `LocalNotifications`,
 * `SendIntent`, and optional biometric foreground-resume gating).
 * Safe to invoke in Web/Desktop builds where `@capacitor/*` plugins are absent.
 * Returns a disposer that removes all registered listeners.
 */
export function installMobileLifecycleHooks(options: MobileLifecycleOptions = {}): () => void {
  let disposed = false;
  const handles: PluginListenerHandle[] = [];
  const biometricGate = createBiometricResumeGate({
    ...(options.biometricLockReason ? { reason: options.biometricLockReason } : {}),
    ...(options.onBiometricLockChange ? { onLockStateChange: options.onBiometricLockChange } : {}),
  });
  const shareIntake = installMobileShareIntake({
    ...(options.onShareIntake ? { onShare: options.onShareIntake } : {}),
  });

  const track = (result: ListenerResult | undefined) => {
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

  const maintainExports = () => void maintainNativeExportCache(getBridgePlugin("Filesystem"));
  // Defer cold-start Filesystem.readdir export cleanup past first paint so boot I/O stays uncontended.
  const startupExportTimer = setTimeout(() => {
    if (!disposed) maintainExports();
  }, 2_000);
  const completeResume = () => {
    if (disposed) return;
    options.onResume?.();
    maintainExports();
    void shareIntake.checkPendingIntent();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("ramulus:app-resume"));
    }
  };

  // App lifecycle: foreground/background, Android hardware back button, and deep/universal/share links.
  const app = getBridgePlugin("App");
  if (app) {
    // Capacitor can deliver the launch intent through both appUrlOpen and getLaunchUrl.
    // Remember only the sign-in state so the second delivery cannot consume PKCE twice.
    let lastSignInState: string | undefined;
    const handleIncomingAppUrl = (url?: string) => {
      if (disposed || !url) return;
      const share = parseIncomingShareUrl(url, MOBILE_DISTRIBUTION);
      if (share) {
        emitIncomingShare(share, options.onShareIntake);
        return;
      }
      const detail = parseMobileDeepLink(url);
      if (detail.cloudAuthCode || detail.cloudAuthError || detail.cloudAuthLinked) {
        // Account linking uses a shared "link" marker instead of a unique sign-in state.
        if (detail.cloudAuthState && detail.cloudAuthState !== "link") {
          if (detail.cloudAuthState === lastSignInState) return;
          lastSignInState = detail.cloudAuthState;
        }
        void getBridgePlugin("Browser")
          ?.close?.()
          .catch(() => {});
      }
      emitDeepLink(detail, options.onDeepLink);
    };
    try {
      if (app.addListener) {
        track(
          app.addListener("appStateChange", ({ isActive }) => {
            if (disposed) return;
            if (isActive) {
              if (!isBiometricLockEnabled()) {
                completeResume();
                return;
              }
              void biometricGate.ensureUnlocked().then((result) => {
                if (!disposed && result.unlocked) {
                  completeResume();
                }
              });
            } else {
              biometricGate.markBackgrounded();
              options.onBackground?.();
              if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("ramulus:app-background"));
              }
            }
          }),
        );
        track(
          app.addListener("backButton", ({ canGoBack }) => {
            if (disposed) return;
            if (options.onBackButton?.()) return;
            handleDefaultBackButton(canGoBack, app);
          }),
        );
        track(app.addListener("appUrlOpen", ({ url }) => handleIncomingAppUrl(url)));
      }
      if (app.getLaunchUrl) {
        void app
          .getLaunchUrl()
          .then((launch) => handleIncomingAppUrl(launch?.url))
          .catch(() => {});
      }
    } catch {
      // Ignore if native listener registration is unsupported
    }
  }

  // Network lifecycle: bridge native reachability changes to browser online/offline events + callback.
  // Deduplicate redundant Android/iOS `networkStatusChange` emissions (signal strength, hotspot client,
  // or VPN keepalive flaps where neither reachability nor connectionType changed) and only dispatch
  // synthetic `online`/`offline` window events on actual connectivity transitions.
  const network = getBridgePlugin("Network");
  if (network) {
    let lastConnected: boolean | null = null;
    let lastType: string | null = null;
    try {
      if (network.getStatus) {
        void network
          .getStatus()
          .then((status) => {
            if (disposed || !status) return;
            if (lastConnected !== null) return;
            lastConnected = status.connected;
            lastType = status.connectionType ?? null;
            options.onNetworkChange?.(status);
            if (!status.connected && typeof window !== "undefined") {
              window.dispatchEvent(new Event("offline"));
            }
          })
          .catch(() => {});
      }
      if (network.addListener) {
        track(
          network.addListener("networkStatusChange", (status) => {
            if (disposed) return;
            const nextType = status.connectionType ?? null;
            const prevConnected = lastConnected;
            if (prevConnected === status.connected && lastType === nextType) return;
            lastConnected = status.connected;
            lastType = nextType;
            options.onNetworkChange?.(status);
            if (typeof window !== "undefined") {
              if (!status.connected && prevConnected !== false) {
                window.dispatchEvent(new Event("offline"));
              } else if (status.connected && prevConnected === false) {
                window.dispatchEvent(new Event("online"));
              }
            }
          }),
        );
      }
    } catch {
      // Ignore if native listener registration is unsupported
    }
  }

  const applySafeAreaPayload = (payload: CapacitorSafeAreaPayload | null | undefined) => {
    if (disposed) return;
    const corners = extractDisplayCorners(payload);
    if (corners) {
      setNativeDisplayCorners(corners);
    }
    const insets = extractSafeAreaInsets(payload);
    if (!insets) return;
    // NativeChrome seeds these CSS fallbacks before the bridge is ready.
    // Retire them on handoff. Otherwise max() retains the old navigation
    // bar edge after a rotation even when its live inset returns to zero.
    if (nativeChrome && typeof document !== "undefined") {
      for (const edge of ["top", "right", "bottom", "left"]) {
        document.documentElement.style.removeProperty(`--safe-area-inset-${edge}`);
      }
    }
    setNativeSafeAreaInsets(insets);
    options.onSafeAreaChange?.(insets);
  };

  // First-party Android/iOS RamulusNativeChrome: single-owner SafeArea + IME motion bridge.
  // Coalesce streaming callbacks inside the same JS turn via microtask (0-frame added latency)
  // and register a direct zero-JSON global fast-path for Android interactive onProgress fallbacks.
  let imeQueued = false;
  let pendingIme: Parameters<typeof dispatchNativeKeyboardEvent>[0] | undefined;
  let lastPhase: RamulusNativeImePayload["phase"];
  const flushIme = () => {
    imeQueued = false;
    const next = pendingIme;
    pendingIme = undefined;
    if (next && !disposed) dispatchNativeKeyboardEvent(next);
  };
  const deliverImePayload = (payload: RamulusNativeImePayload | null | undefined) => {
    if (disposed || !payload) return;
    const height = typeof payload.height === "number" && Number.isFinite(payload.height) ? payload.height : 0;
    const targetHeight =
      typeof payload.targetHeight === "number" && Number.isFinite(payload.targetHeight)
        ? payload.targetHeight
        : undefined;
    const durationMs = normalizeDurationMs(payload.durationMs);
    const easing =
      typeof payload.easing === "string" && payload.easing.trim().length > 0 ? payload.easing.trim() : undefined;
    pendingIme = {
      height,
      ...(targetHeight !== undefined ? { targetHeight } : {}),
      ...(payload.phase ? { phase: payload.phase } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(easing !== undefined ? { easing } : {}),
    };
    const streaming = durationMs === 0 && (payload.phase === "opening" || payload.phase === "closing");
    if (streaming && payload.phase === lastPhase) {
      // Coalesce any callbacks queued in the same JS turn without adding an extra vsync frame of latency.
      if (!imeQueued) {
        imeQueued = true;
        queueMicrotask(flushIme);
      }
    } else {
      flushIme();
    }
    lastPhase = payload.phase;
  };
  type FastImeWindow = Window & {
    __ramulusImeFrame?: (
      height: number,
      targetHeight: number,
      phase: KeyboardPhase,
      durationMs: number,
      easing?: string,
    ) => void;
  };
  const fastImeHandler = (
    height: number,
    targetHeight: number,
    phase: KeyboardPhase,
    durationMs: number,
    easing?: string,
  ) => {
    deliverImePayload({
      height,
      targetHeight,
      phase,
      durationMs,
      ...(easing ? { easing } : {}),
    });
  };
  const applyAccessibilityPayload = (payload: RamulusNativeAccessibilityPayload | null | undefined) => {
    if (disposed || !payload || typeof document === "undefined") return;
    const reduced = payload.reduceTransparency === true;
    const root = document.documentElement;
    if (reduced) {
      root.dataset.nativeReducedTransparency = "true";
    } else {
      delete root.dataset.nativeReducedTransparency;
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("ramulus:reduced-transparency-change", { detail: { reduced } }));
    }
  };

  const nativeChrome = getBridgePlugin("RamulusNativeChrome");
  if (nativeChrome) {
    if (typeof window !== "undefined") {
      (window as FastImeWindow).__ramulusImeFrame = fastImeHandler;
    }
    try {
      if (nativeChrome.getSafeAreaInsets) {
        void nativeChrome
          .getSafeAreaInsets()
          .then(applySafeAreaPayload)
          .catch(() => {});
      }
      if (nativeChrome.getAccessibilityPreferences) {
        void nativeChrome
          .getAccessibilityPreferences()
          .then(applyAccessibilityPayload)
          .catch(() => {});
      }
      if (nativeChrome.addListener) {
        track(nativeChrome.addListener("safeAreaChanged", applySafeAreaPayload));
        track(nativeChrome.addListener("imeChanged", deliverImePayload));
        track(nativeChrome.addListener("accessibilityChanged", applyAccessibilityPayload));
      }
    } catch {
      // Ignore if native chrome listener registration is unsupported
    }
  } else {
    // Keyboard lifecycle (iOS & standard Capacitor Keyboard environments without RamulusNativeChrome).
    const keyboard = getBridgePlugin("Keyboard");
    if (keyboard?.addListener) {
      try {
        const dispatchPhase = (
          phase: "opening" | "open" | "closing" | "closed",
          info?: Partial<CapacitorKeyboardInfo>,
        ) => {
          if (disposed) return;
          const height =
            (phase === "opening" || phase === "open") && typeof info?.keyboardHeight === "number"
              ? info.keyboardHeight
              : 0;
          const durationMs = normalizeDurationMs(info?.animationDuration ?? info?.duration);
          dispatchNativeKeyboardEvent({
            height,
            phase,
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
        };
        track(
          keyboard.addListener("keyboardWillShow", (info: CapacitorKeyboardInfo) => dispatchPhase("opening", info)),
        );
        track(keyboard.addListener("keyboardDidShow", (info: CapacitorKeyboardInfo) => dispatchPhase("open", info)));
        track(
          keyboard.addListener("keyboardWillHide", (info?: { animationDuration?: number; duration?: number }) =>
            dispatchPhase("closing", info),
          ),
        );
        track(
          keyboard.addListener("keyboardDidHide", (info?: { animationDuration?: number; duration?: number }) =>
            dispatchPhase("closed", info),
          ),
        );
      } catch {
        // Ignore if native listener registration is unsupported
      }
    }

    // Optional SafeArea plugin fallback when explicitly registered on Capacitor.Plugins (zero doomed dynamic imports).
    const safeArea = getBridgePlugin("SafeArea");
    if (safeArea) {
      try {
        if (safeArea.getSafeAreaInsets) {
          void safeArea
            .getSafeAreaInsets()
            .then(applySafeAreaPayload)
            .catch(() => {});
        }
        if (safeArea.addListener) {
          track(safeArea.addListener("safeAreaChanged", applySafeAreaPayload));
        }
      } catch {
        // Ignore if native SafeArea plugin is unsupported
      }
    }
  }

  // LocalNotifications channels + tap routing: open Agent / Companion / Plans directly via deep link or notification-click.
  const notifications = getBridgePlugin("LocalNotifications");
  let startupChannelTimer: ReturnType<typeof setTimeout> | null = null;
  if (notifications) {
    let channelsAlreadyPersisted = false;
    try {
      const activeLocale = currentMobileLocale();
      channelsAlreadyPersisted =
        typeof localStorage !== "undefined" && localStorage.getItem(ANDROID_CHANNELS_STORAGE_KEY) === activeLocale;
    } catch {
      channelsAlreadyPersisted = false;
    }
    if (!channelsAlreadyPersisted) {
      startupChannelTimer = setTimeout(() => {
        startupChannelTimer = null;
        if (!disposed) void ensureAndroidNotificationChannels(notifications);
      }, 1_200);
    }
    if (notifications.addListener) {
      try {
        track(
          notifications.addListener("localNotificationActionPerformed", (event) => {
            if (disposed) return;
            const extra = event?.notification?.extra;
            const agentId = typeof extra?.agentId === "string" ? extra.agentId.trim() : "";
            const hostId = typeof extra?.hostId === "string" ? extra.hostId.trim() : "";
            const companionId = typeof extra?.companionId === "string" ? extra.companionId.trim() : "";
            const scheduleId = typeof extra?.scheduleId === "string" ? extra.scheduleId.trim() : "";
            const notificationId = typeof extra?.notificationId === "string" ? extra.notificationId.trim() : "";
            const deepLink = typeof extra?.deepLink === "string" ? extra.deepLink.trim() : "";
            if (notificationId && typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("ramulus:notification-click", {
                  detail: {
                    ...(agentId ? { agentId } : {}),
                    ...(hostId ? { hostId } : {}),
                    ...(companionId ? { companionId } : {}),
                    ...(scheduleId ? { scheduleId } : {}),
                    ...(deepLink ? { url: deepLink } : {}),
                    notificationId,
                  },
                }),
              );
              return;
            }
            if (deepLink && /^ramulus:\/\//i.test(deepLink)) {
              emitDeepLink(deepLink, options.onDeepLink);
              return;
            }
            if (agentId) {
              const url = hostId
                ? createMobileDeepLink(
                    `agent/${encodeURIComponent(hostId)}/${encodeURIComponent(agentId)}`,
                    MOBILE_DISTRIBUTION,
                  )
                : createMobileDeepLink(`agent/${encodeURIComponent(agentId)}`, MOBILE_DISTRIBUTION);
              emitDeepLink(url, options.onDeepLink);
              return;
            }
            if (companionId) {
              const url = hostId
                ? createMobileDeepLink(
                    `companion/${encodeURIComponent(hostId)}/${encodeURIComponent(companionId)}`,
                    MOBILE_DISTRIBUTION,
                  )
                : createMobileDeepLink(`companion/${encodeURIComponent(companionId)}`, MOBILE_DISTRIBUTION);
              emitDeepLink(url, options.onDeepLink);
              return;
            }
            if (scheduleId) {
              emitDeepLink(
                createMobileDeepLink(`plans/${encodeURIComponent(scheduleId)}`, MOBILE_DISTRIBUTION),
                options.onDeepLink,
              );
            }
          }),
        );
      } catch {
        // Ignore if native notification action listener is unsupported
      }
    }
  }

  return () => {
    disposed = true;
    clearTimeout(startupExportTimer);
    if (startupChannelTimer !== null) {
      clearTimeout(startupChannelTimer);
      startupChannelTimer = null;
    }
    pendingIme = undefined;
    imeQueued = false;
    if (typeof window !== "undefined" && (window as FastImeWindow).__ramulusImeFrame === fastImeHandler) {
      delete (window as FastImeWindow).__ramulusImeFrame;
    }
    shareIntake.dispose();
    for (const handle of handles.splice(0)) {
      void Promise.resolve(handle.remove()).catch(() => {});
    }
  };
}

function emptyBindingsDocument(): HostBindingsDocument {
  return { hosts: [], pending: null };
}

function serializeBindingsDocument(doc: HostBindingsDocument): string {
  let payload = JSON.stringify(doc);
  // Fast path: UTF-8 worst-case is 3 bytes per UTF-16 code unit, avoiding TextEncoder allocation for normal payloads.
  if (payload.length * 3 <= MAX_BINDINGS_BYTES) return payload;
  const encoder = new TextEncoder();
  if (encoder.encode(payload).byteLength <= MAX_BINDINGS_BYTES) return payload;
  const next: HostBindingsDocument = {
    ...doc,
    hosts: doc.hosts.map((row) => ({ ...row })),
  };
  const rows = next.hosts
    .filter((row) => row.cached)
    .sort((a, b) => (a.cached?.observedAt ?? 0) - (b.cached?.observedAt ?? 0));
  for (const row of rows) {
    if (encoder.encode(payload).byteLength <= MAX_BINDINGS_BYTES) break;
    next.hosts = next.hosts.map((host) => (host === row ? { binding: host.binding, enabled: host.enabled } : host));
    payload = JSON.stringify(next);
  }
  return payload;
}

function parseBindingsPayload(raw: string | null | undefined): HostBindingsDocument {
  if (!raw?.trim()) return emptyBindingsDocument();
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new Error("Host credentials data is corrupted");
  }
  const normalized = normalizePersistedHostBindingsDocument(parsedJson);
  const validated = HostBindingsDocument.safeParse(normalized.value);
  if (!validated.success) {
    throw new Error("Host credentials format is invalid");
  }
  return validated.data;
}

function isMissingSecureStorageKeyError(error: unknown): boolean {
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : error && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : "";
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    (typeof error.code === "string" || typeof error.code === "number")
      ? String(error.code)
      : "";
  const combined = `${code} ${msg}`.toLowerCase();
  if (!combined.trim()) return false;
  return /does not exist|not[\s_-]?found|missing[\s_-]?key|no such key|no value for|errsecitemnotfound|-25300/.test(
    combined,
  );
}

/**
 * Persists `HostBindingsDocument` via Capacitor `SecureStoragePlugin` (Keychain/Keystore),
 * falling back to Capacitor `Preferences` and then `localStorage` under `ramulus.mobile.bindings.v1`.
 */
export function createMobileBindingsStorage(options: { storageKey?: string } = {}): MobileBindingsStorage {
  const key = options.storageKey ?? DEFAULT_BINDINGS_KEY;
  let resolvedBackend: MobileStorageBackend = getBridgePlugin("SecureStoragePlugin")
    ? "secure"
    : getBridgePlugin("Preferences")
      ? "preferences"
      : "localStorage";

  async function resolveSecurePlugin(): Promise<CapacitorSecureStoragePlugin | null> {
    // Only read synchronously from Capacitor.Plugins — never attempt a doomed dynamic import of an optional plugin.
    return getBridgePlugin("SecureStoragePlugin");
  }

  async function resolvePreferencesPlugin(): Promise<CapacitorPreferencesPlugin | null> {
    return getBridgePlugin("Preferences");
  }

  async function readRaw(): Promise<string | null> {
    const secure = await resolveSecurePlugin();
    if (secure?.get) {
      resolvedBackend = "secure";
      try {
        const res = await secure.get({ key });
        return typeof res?.value === "string" ? res.value : null;
      } catch (error) {
        if (isMissingSecureStorageKeyError(error)) {
          return null;
        }
        throw error instanceof Error ? error : new Error(String(error));
      }
    }
    const prefs = await resolvePreferencesPlugin();
    if (prefs?.get) {
      resolvedBackend = "preferences";
      const res = await prefs.get({ key });
      return typeof res?.value === "string" ? res.value : null;
    }
    resolvedBackend = "localStorage";
    if (typeof globalThis.localStorage !== "undefined") {
      return globalThis.localStorage.getItem(key);
    }
    return null;
  }

  async function writeRaw(payload: string): Promise<void> {
    const secure = await resolveSecurePlugin();
    if (secure?.set) {
      resolvedBackend = "secure";
      await secure.set({ key, value: payload });
      return;
    }
    const prefs = await resolvePreferencesPlugin();
    if (prefs?.set) {
      resolvedBackend = "preferences";
      await prefs.set({ key, value: payload });
      return;
    }
    resolvedBackend = "localStorage";
    if (typeof globalThis.localStorage !== "undefined") {
      globalThis.localStorage.setItem(key, payload);
    }
  }

  async function removeRaw(): Promise<void> {
    const secure = await resolveSecurePlugin();
    if (secure?.remove) {
      resolvedBackend = "secure";
      try {
        await secure.remove({ key });
      } catch (error) {
        if (!isMissingSecureStorageKeyError(error)) throw error;
      }
      return;
    }
    const prefs = await resolvePreferencesPlugin();
    if (prefs?.remove) {
      resolvedBackend = "preferences";
      await prefs.remove({ key });
      return;
    }
    resolvedBackend = "localStorage";
    if (typeof globalThis.localStorage !== "undefined") {
      globalThis.localStorage.removeItem(key);
    }
  }

  return {
    async load() {
      const raw = await readRaw();
      return parseBindingsPayload(raw);
    },
    async save(doc) {
      const validated = HostBindingsDocument.parse(doc);
      const payload = serializeBindingsDocument(validated);
      await writeRaw(payload);
    },
    async clear() {
      await removeRaw();
    },
    backend() {
      return resolvedBackend;
    },
  };
}

// Android presents one permission dialog for all candidate addresses and paired Hosts.
// Never cache a denial or grant across attempts (the user can change it in Settings).
let localNetworkRequest: Promise<void> | undefined;

function mobileRouteFetch(transport: RouteFetch): RouteFetch {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") return transport;
  const plugin = getBridgePlugin("RamulusLocalNetwork");
  if (!plugin) return transport;
  return withLocalNetworkAccess(transport, {
    allowLanWebSocket: true,
    ensureAccess(interactive) {
      localNetworkRequest ??= plugin
        .ensureAccess({ interactive })
        .catch(() => ({ granted: false }))
        .then(async ({ granted }) => {
          if (granted) return;
          const locale = resolveSavedLocale();
          await loadCatalog(locale);
          throw new HostRequestError(503, "local_network_denied", translateLoaded(locale, "mobile.localNetworkDenied"));
        })
        .finally(() => {
          localNetworkRequest = undefined;
        });
      return localNetworkRequest;
    },
  });
}

function usesIosAiSharing(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
}

interface MobileBindingsStateController {
  readonly remoteHosts: NonNullable<WorkbenchPlatform["remoteHosts"]>;
  saveBindings(rows: HostBindingsDocument["hosts"]): Promise<void>;
  saveTree(binding: RemoteHostBinding, cached: CachedHostTree | undefined): void;
  flushTrees(): void;
}

/** Creates a durable remote-Host pairing/rotation manager wired to `directory` and `storage`. */
export function createMobileRemoteHosts(
  directory: HostDirectory,
  storage: MobileBindingsStorage,
  options: {
    initialBindings?: HostBindingsDocument;
    initialStorageError?: unknown;
    fetchRoute?: RouteFetch;
  } = {},
): MobileBindingsStateController {
  const fetchRoute = mobileRouteFetch(options.fetchRoute ?? defaultRouteFetch);
  let bindings: HostBindingsDocument = options.initialBindings ?? emptyBindingsDocument();
  let saveQueue: Promise<void> = Promise.resolve();
  let storageError: unknown = options.initialStorageError;

  function save(update: (current: HostBindingsDocument) => HostBindingsDocument): Promise<void> {
    const work = saveQueue.then(async () => {
      if (storageError) throw storageError;
      const next = update(bindings);
      await storage.save(next);
      bindings = next;
    });
    saveQueue = work.catch(() => {});
    return work;
  }

  let pairing = false;
  async function pairOnce<T>(work: () => Promise<T>): Promise<T> {
    if (pairing) throw new Error("Host pairing is already in progress");
    pairing = true;
    try {
      return await work();
    } finally {
      pairing = false;
    }
  }

  async function resumePending(): Promise<string> {
    if (storageError) throw storageError;
    const pending = bindings.pending;
    if (!pending) throw new Error("No pending Host registration to resume");
    const binding = await redeemHostInvitation(pending.invitation, pending.input, fetchRoute, undefined, pending.name);
    // On mobile there is no local Host, so enable a newly paired remote Host immediately.
    await directory.add(binding, true);
    await save((current) => ({
      ...current,
      pending: null,
      // A concurrent change in settings takes precedence over a pending redemption.
      aiSharing: current.aiSharing ?? pending.aiSharing,
    }));
    return binding.hostId;
  }

  const remoteHosts: NonNullable<WorkbenchPlatform["remoteHosts"]> = {
    inspect: (invitation, signal) => inspectHostInvitation(invitation, fetchRoute, signal),
    claimByShortCode: (address, shortCode, signal) => inspectHostByShortCode(address, shortCode, fetchRoute, signal),
    pending: () => bindings.pending,
    pendingRotation: () => bindings.pendingRotation?.hostId ?? null,
    resume: () => pairOnce(resumePending),
    discardPending: () => pairOnce(() => save((current) => ({ ...current, pending: null }))),
    ...(usesIosAiSharing() && {
      aiSharing: {
        decision: () => bindings.aiSharing,
        setEnabled: (aiSharing) => save((current) => ({ ...current, aiSharing })),
      },
    }),
    pair: (inspected, name, aiSharing) =>
      pairOnce(async () => {
        if (storageError) throw storageError;
        if (bindings.pending) throw new Error("Resolve the previous Host registration first");
        const input = await prepareDeviceRedemption(inspected, name);
        const pending = { invitation: inspected.invitation, input, name: inspected.preview.name, aiSharing };
        await save((current) => ({ ...current, pending }));
        return resumePending();
      }),
    pairCloudHost: (entry, accessToken, deviceName) =>
      pairOnce(async () => {
        if (storageError) throw storageError;
        const binding = await claimCloudHost(entry, accessToken, deviceName, fetchRoute);
        await directory.add(binding, true);
        return binding.hostId;
      }),
    async rotate(key) {
      await pairOnce(async () => {
        const entry = bindings.hosts.find((row) => row.binding.hostId === key);
        if (!entry) throw new Error("Host not found");
        const previous = bindings.pendingRotation;
        if (previous && previous.hostId !== key) {
          throw new Error("Resume the pending credential rotation for the previous Host first");
        }
        const pendingRotation = previous ?? prepareHostTokenRotation(entry.binding);
        if (!previous) await save((current) => ({ ...current, pendingRotation }));
        const updated = await rotateHostToken(entry.binding, pendingRotation.token, fetchRoute);
        await directory.add(updated, entry.enabled);
        await save(({ pendingRotation: _finished, ...current }) => current);
      });
    },
    storageStatus: () => ({
      backend: storage.backend?.() ?? "localStorage",
      error: storageError ? (storageError instanceof Error ? storageError.message : String(storageError)) : null,
    }),
    resetCorruptedStorage: () =>
      pairOnce(async () => {
        const work = saveQueue.then(async () => {
          await storage.clear();
          storageError = undefined;
          bindings = emptyBindingsDocument();
        });
        saveQueue = work.catch(() => {});
        await work;
      }),
    setAlias: (key, alias) => directory.setAlias(key, alias),
  };

  return {
    remoteHosts,
    saveBindings: (hosts) =>
      save((current) => {
        const { pendingRotation, ...rest } = current;
        const preserve =
          pendingRotation &&
          hosts.some(
            (row) => row.binding.hostId === pendingRotation.hostId && row.binding.grant.id === pendingRotation.grantId,
          );
        // Keep Keychain / SecureStorage lean (bindings + tokens only); HostDirectory persists compact trees & snapshots in IDB.
        return {
          ...rest,
          ...(preserve ? { pendingRotation } : {}),
          hosts: hosts.map(({ binding, enabled }) => ({ binding, enabled })),
        };
      }),
    saveTree() {
      // Cached Host trees + compact Snapshot ETags live in IndexedDB (`ramulus-tree-v1`) rather than Keychain.
    },
    flushTrees() {
      // No-op: cached Host trees & compact Snapshot ETags are persisted directly in IDB (`ramulus-tree-v1`).
    },
  };
}

/**
 * Boots the complete mobile Capacitor Workbench in remote-Host-first mode:
 * loads saved Host bindings, starts `HostDirectoryStore` in `remoteOnly` mode, installs native lifecycle hooks
 * (buffering cold-launch deep links until Workbench mounts), runs background route-upgrade checks, and mounts `<Workbench>`.
 * Returns a clean, idempotent disposer.
 */
export async function startMobileWorkbench(
  root: HTMLElement,
  options: StartMobileWorkbenchOptions = {},
): Promise<() => void> {
  const storage = options.storage ?? createMobileBindingsStorage();
  const fetchRoute = options.fetchRoute ?? defaultRouteFetch;

  let initialBindings: HostBindingsDocument = emptyBindingsDocument();
  let initialStorageError: unknown;
  try {
    initialBindings = await storage.load();
  } catch (error) {
    initialStorageError = error;
  }

  // Mobile has no local daemon Host: `remoteOnly: true` keeps this placeholder inert with zero requests or 401 leakage.
  const noLocalClient = createHostClient({
    baseUrl: "https://mobile-no-local.invalid",
    fetch: async () => {
      throw new HostRequestError(401, "mobile_no_local_host", "Mobile client connects through paired remote Hosts");
    },
  });

  // Late-bound callbacks so `createHostDirectoryStore` and `createMobileRemoteHosts` share one durable state.
  // Tree + Snapshot ETag persistence is handled by HostDirectory's IndexedDB (`ramulus-tree-v1`), keeping Keychain writes minimal.
  let manager: MobileBindingsStateController | null = null;
  const store = createHostDirectoryStore(noLocalClient, mobileRouteFetch(fetchRoute), {
    ...(usesIosAiSharing() && {
      beforeRemoteCommand: (context) => checkAiSharing(context, manager?.remoteHosts.aiSharing?.decision() === true),
    }),
    initialHosts: initialBindings.hosts,
    remoteOnly: true,
    saveBindings: (rows) => manager?.saveBindings(rows) ?? Promise.resolve(),
  });
  manager = createMobileRemoteHosts(store.directory, storage, {
    initialBindings,
    initialStorageError,
    fetchRoute,
  });

  const resolveScopedRemoteId = (rawId: string, hostId?: string): string | null => {
    if (rawId.includes("~")) return rawId;
    const encodedSuffix = `~${encodeURIComponent(rawId)}`;
    const liveMatch = store.getState().agents.find((a) => {
      if (a.id !== rawId && !a.id.endsWith(encodedSuffix)) return false;
      if (!hostId) return true;
      const src = store.directory.sourceForWorkspace(a.id);
      return src?.key === hostId || src?.host?.id === hostId;
    });
    if (liveMatch) return liveMatch.id;
    const rows = initialBindings.hosts.filter((r) => r.enabled);
    const bindingRow = (
      hostId ? rows.find((r) => r.binding.hostId === hostId) : rows.length === 1 ? rows[0] : undefined
    )?.binding;
    if (!bindingRow) return null;
    const sourceKey = encodeURIComponent(
      JSON.stringify([bindingRow.hostId, bindingRow.dataEpoch, bindingRow.grant.id]),
    ).replaceAll("~", "%7E");
    return `${sourceKey}~${encodeURIComponent(rawId)}`;
  };

  const prefetchDeepLinkTarget = (detail: MobileDeepLinkDetail) => {
    if (detail.agentId) {
      const scoped = resolveScopedRemoteId(detail.agentId, detail.hostId);
      if (scoped) void store.loadConversation(scoped, { silent: true });
    } else if (detail.companionId) {
      const scoped = resolveScopedRemoteId(detail.companionId, detail.hostId);
      if (scoped) void store.loadCompanionMessages?.(scoped, { silent: true });
    }
  };

  const pendingDeepLinks: MobileDeepLinkDetail[] = [];
  let deepLinksConsumed = false;
  const enqueueDeepLink = (detail: MobileDeepLinkDetail) => {
    prefetchDeepLinkTarget(detail);
    if (!deepLinksConsumed) {
      pendingDeepLinks.push(detail);
      if (pendingDeepLinks.length > MAX_PENDING_DEEP_LINKS) {
        pendingDeepLinks.shift();
      }
    }
  };
  const consumePendingDeepLinks = () => {
    deepLinksConsumed = true;
    return pendingDeepLinks.splice(0);
  };

  // Bridge inbound OS shares (`ramulus://share#...` & Android `ACTION_SEND`):
  // smartly route Host invitations (text/URL or QR screenshot) straight to pairing, and everything else to Workbench draft intake.
  const pendingShares: DesktopQuickEntryPayload[] = [];
  const shareListeners = new Set<(payload: DesktopQuickEntryPayload) => void>();
  const dispatchPairingInvite = (invite: string) => {
    const detail: MobileDeepLinkDetail = { url: invite, invite };
    enqueueDeepLink(detail);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent<MobileDeepLinkDetail>("ramulus:deep-link", { detail }));
    }
  };
  const deliverDraftShare = (share: IncomingSharePayload) => {
    const text = formatIncomingShareText(share);
    const imageDataUrl = extractIncomingShareImageDataUrl(share);
    if (!text && !imageDataUrl) return;
    const draftPayload: DesktopQuickEntryPayload = {
      text,
      ...(imageDataUrl ? { imageDataUrl } : {}),
      target: "new",
    };
    if (shareListeners.size === 0) {
      pendingShares.push(draftPayload);
      if (pendingShares.length > MAX_PENDING_DEEP_LINKS) {
        pendingShares.shift();
      }
      return;
    }
    for (const listener of shareListeners) {
      listener(draftPayload);
    }
  };
  const routeIncomingShare = (share: IncomingSharePayload) => {
    const directInvite = extractSharedHostInvite(share);
    if (directInvite) {
      dispatchPairingInvite(directInvite);
      return;
    }
    const imageDataUrl = extractIncomingShareImageDataUrl(share);
    if (imageDataUrl && !formatIncomingShareText(share)) {
      void decodeSharedQrHostInvite(share, decodeQrFromFile)
        .then((decodedInvite) => {
          if (decodedInvite) dispatchPairingInvite(decodedInvite);
          else deliverDraftShare(share);
        })
        .catch(() => {
          deliverDraftShare(share);
        });
      return;
    }
    deliverDraftShare(share);
  };

  let pushBridgeRef: ReturnType<typeof installMobilePushBridge> | null = null;
  const nativePlatform = Capacitor.getPlatform();
  const mobileUpdates =
    nativePlatform === "android" || nativePlatform === "ios"
      ? createMobileUpdates({
          apk: nativePlatform === "android" ? getBridgePlugin("RamulusApkUpdate") : null,
          checkRollout: browserRollout(),
          nightly: MOBILE_DISTRIBUTION === "nightly",
          buildVersion: MOBILE_BUILD_ENV.VITE_RAMULUS_RELEASE_VERSION,
          openExternal: openExternalMobile,
          locale: currentMobileLocale,
          platform: nativePlatform,
        })
      : undefined;

  const platform = createMobilePlatform({
    remoteHosts: manager.remoteHosts,
    consumePendingDeepLinks,
    syncPushPreferences: (prefs) => pushBridgeRef?.syncPreferences(prefs) ?? Promise.resolve(),
    mobileUpdates,
    desktopEvents: {
      onQuickEntrySubmit: (listener) => {
        shareListeners.add(listener);
        for (const buffered of pendingShares.splice(0)) {
          listener(buffered);
        }
        return () => {
          shareListeners.delete(listener);
        };
      },
    },
  });
  mobileUpdates?.start();

  // Prioritize saved active tab's Host in boot slot #0 before starting HostDirectory,
  // and prefetch the last active thread in parallel with any pending i18n catalog chunk.
  const savedStorageKey = options.storageKey === undefined ? "ramulus.workbench.v1" : options.storageKey;
  const priorityHost = readSavedPriorityHostKey(savedStorageKey);
  if (priorityHost) store.directory.setPriorityHostKey?.(priorityHost);
  store.start();
  preloadSavedConversation(store, savedStorageKey);

  let unmount: (() => void) | null = null;
  let disposed = false;
  const doMount = () => {
    if (disposed || unmount) return;
    unmount = mountWorkbench(root, {
      store,
      platform,
      autoOnboard: options.autoOnboard ?? true,
      manageStore: false,
      ...(options.storageKey !== undefined ? { storageKey: options.storageKey } : {}),
    });
  };
  if (options.catalogReady) {
    void options.catalogReady.finally(doMount);
  } else {
    doMount();
  }

  // Native Push Notifications bridge (APNs / FCM): registers device token with every connected remote Host
  // and routes notification taps directly into the deep-link router (resuming suspended directory first so
  // push-triggered prefetches never race against a suspended transport!).
  const pushBridge = installMobilePushBridge({
    getConnectedHosts: createHostDirectoryPushTargets(store),
    onDeepLink: (url) => {
      store.directory.resume?.();
      emitDeepLink(url, enqueueDeepLink);
    },
  });
  pushBridgeRef = pushBridge;
  let pushSyncTimer: ReturnType<typeof setTimeout> | null = null;
  const schedulePushSync = () => {
    if (pushSyncTimer !== null) return;
    pushSyncTimer = setTimeout(() => {
      pushSyncTimer = null;
      void pushBridge.syncHosts();
    }, 300);
  };
  // Subscribe strictly to structural tree updates (never 60fps streaming deltas!).
  const unsubPushSync = (store.subscribeTree ?? store.subscribe)(schedulePushSync);

  let lastRecheckAt = Date.now();
  let lastConnectionType: string | null = null;
  let lastNetworkConnected: boolean | null = null;
  let onlineCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelSuspend: (() => void) | undefined;
  let isAppActive = true;
  const recheck = (reason: "periodic" | "network" = "periodic") => {
    lastRecheckAt = Date.now();
    void store.directory.recheck(undefined, { reason }).catch(() => {});
  };

  const onResume = () => {
    isAppActive = true;
    cancelSuspend?.();
    cancelSuspend = undefined;
    const resumedFromSuspend = store.directory.resume?.() === true;
    schedulePushSync();
    if (resumedFromSuspend) {
      // `resume()` already reconnects SSE from the last durable cursor; skip a duplicate recheck right behind it.
      lastRecheckAt = Date.now();
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (Date.now() - lastRecheckAt < RESUME_RECHECK_COOLDOWN_MS) return;
    const sources = store.getState().hostSources ?? [];
    if (!sources.some((source) => source.enabled && source.connection !== "unauthorized")) return;
    recheck("network");
  };
  const onOnline = () => {
    if (onlineCoalesceTimer !== null) return;
    onlineCoalesceTimer = setTimeout(() => {
      onlineCoalesceTimer = null;
      schedulePushSync();
      const sources = store.getState().hostSources ?? [];
      if (!sources.some((source) => source.enabled && source.connection !== "unauthorized")) return;
      recheck("network");
    }, 250);
  };

  // Optional warm lock-shield overlay shown only when biometric unlock is enabled and waiting for retry.
  let lockOverlay: HTMLDivElement | null = null;
  const removeLockOverlay = () => {
    lockOverlay?.remove();
    lockOverlay = null;
  };
  const renderLockOverlay = (errorMessage?: string) => {
    if (typeof document === "undefined") return;
    removeLockOverlay();
    const dark = document.documentElement.dataset.appearance === "dark";
    const lockLocale = currentMobileLocale();
    const LOCK_COPY: Record<Locale, { title: string; sub: string; unlock: string }> = {
      en: { title: "Ramulus is locked", sub: "Authenticate to access your paired Hosts.", unlock: "Unlock" },
      "zh-CN": { title: "Ramulus 已锁定", sub: "请通过生物识别验证以访问已配对的 Host。", unlock: "解锁" },
      "zh-TW": { title: "Ramulus 已鎖定", sub: "請透過生物辨識驗證以存取已配對的 Host。", unlock: "解鎖" },
      ja: {
        title: "Ramulus はロックされています",
        sub: "ペアリング済み Host にアクセスするには認証してください。",
        unlock: "ロック解除",
      },
      ko: { title: "Ramulus가 잠겨 있습니다", sub: "페어링된 Host에 접근하려면 인증하세요.", unlock: "잠금 해제" },
      es: {
        title: "Ramulus está bloqueado",
        sub: "Autentícate para acceder a tus Hosts vinculados.",
        unlock: "Desbloquear",
      },
      fr: {
        title: "Ramulus est verrouillé",
        sub: "Authentifiez-vous pour accéder à vos Hosts associés.",
        unlock: "Déverrouiller",
      },
      de: {
        title: "Ramulus ist gesperrt",
        sub: "Authentifiziere dich, um auf deine gekoppelten Hosts zuzugreifen.",
        unlock: "Entsperren",
      },
      "pt-BR": {
        title: "O Ramulus está bloqueado",
        sub: "Autentique-se para acessar seus Hosts pareados.",
        unlock: "Desbloquear",
      },
      ru: {
        title: "Ramulus заблокирован",
        sub: "Пройдите аутентификацию для доступа к связанным Host.",
        unlock: "Разблокировать",
      },
    };
    const lockCopy = LOCK_COPY[lockLocale] ?? LOCK_COPY.en;
    const shield = document.createElement("div");
    shield.setAttribute("role", "dialog");
    shield.setAttribute("aria-modal", "true");
    shield.dataset.ramulusBiometricLock = "true";
    shield.style.cssText = [
      "position:fixed",
      "inset:0",
      "z-index:9999",
      "display:flex",
      "flex-direction:column",
      "align-items:center",
      "justify-content:center",
      "gap:14px",
      "padding:24px",
      `background:${dark ? "rgba(36,42,38,0.96)" : "rgba(252,252,249,0.96)"}`,
      `color:${dark ? "#eff3ee" : "#1d231f"}`,
      "backdrop-filter:blur(18px)",
      "-webkit-backdrop-filter:blur(18px)",
    ].join(";");
    const title = document.createElement("div");
    title.textContent = lockCopy.title;
    title.style.cssText = "font-size:18px;font-weight:600;";
    const sub = document.createElement("div");
    sub.textContent = errorMessage || lockCopy.sub;
    sub.style.cssText = `font-size:14px;text-align:center;max-width:300px;opacity:0.76;`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = lockCopy.unlock;
    btn.style.cssText = [
      "min-height:44px",
      "padding:0 24px",
      "border:0",
      "border-radius:999px",
      `background:${dark ? "#e8efe9" : "#1d231f"}`,
      `color:${dark ? "#18201b" : "#fcfcf9"}`,
      "font-size:14px",
      "font-weight:600",
      "cursor:pointer",
    ].join(";");
    btn.addEventListener("click", () => {
      void verifyBiometricUnlock().then((res) => {
        if (res.unlocked) {
          removeLockOverlay();
          onResume();
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("ramulus:app-resume"));
          }
        } else if (res.error) {
          sub.textContent = res.error;
        }
      });
    });
    shield.append(title, sub, btn);
    document.body.appendChild(shield);
    lockOverlay = shield;
  };

  const disposeLifecycle = installMobileLifecycleHooks({
    onResume,
    onBackground: () => {
      isAppActive = false;
      manager?.flushTrees();
      cancelSuspend?.();
      // Guard against iOS WKWebView frozen timers firing synchronously upon foreground return!
      cancelSuspend = scheduleBackgroundSuspend(store, () => {
        cancelSuspend = undefined;
        if (disposed || isAppActive || (typeof document !== "undefined" && document.visibilityState === "visible")) {
          return;
        }
        store.directory.suspend?.();
      });
    },
    onNetworkChange: (status) => {
      const prevConnected = lastNetworkConnected;
      const prevType = lastConnectionType;
      lastNetworkConnected = status.connected;
      lastConnectionType = status.connectionType ?? null;
      const normalizedType =
        status.connectionType === "cellular"
          ? "cellular"
          : status.connectionType === "wifi"
            ? "wifi"
            : status.connectionType === "none"
              ? "none"
              : "unknown";
      store.directory.setNetworkType?.(normalizedType);
      // Skip redundant cold-start recheck when initial getStatus() reports already online.
      if (prevConnected === null) return;
      if (status.connected && (prevConnected === false || prevType !== status.connectionType)) {
        onOnline();
      }
    },
    onDeepLink: enqueueDeepLink,
    onShareIntake: routeIncomingShare,
    onBiometricLockChange: (detail) => {
      if (detail.locked) renderLockOverlay(detail.error);
      else removeLockOverlay();
    },
  });

  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
  }
  // The SDK owns discovery and route ranking. Only wake a quiet live Host
  // after its own transport's heartbeat window has elapsed.
  const timer = setInterval(() => {
    if (!isAppActive || globalThis.document?.visibilityState !== "visible" || globalThis.navigator?.onLine === false)
      return;
    const now = Date.now();
    for (const source of store.getState().hostSources ?? []) {
      if (!source.enabled || source.connection !== "live") continue;
      const last = store.directory.lastActivityAt?.(source.key);
      const stale = source.path === "relay" ? RELAY_STALE_IDLE_MS : PERIODIC_HEARTBEAT_STALE_MS;
      if (last != null && now - last < stale) continue;
      lastRecheckAt = now;
      void store.directory.recheck(source.key, { reason: "periodic" }).catch(() => {});
    }
  }, 30_000);

  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) {
      manager?.flushTrees();
      store.directory.suspend?.();
      return;
    }
    dispose();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) onResume();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    pendingDeepLinks.length = 0;
    pendingShares.length = 0;
    shareListeners.clear();
    removeLockOverlay();
    clearInterval(timer);
    if (pushSyncTimer !== null) {
      clearTimeout(pushSyncTimer);
      pushSyncTimer = null;
    }
    if (onlineCoalesceTimer !== null) {
      clearTimeout(onlineCoalesceTimer);
      onlineCoalesceTimer = null;
    }
    cancelSuspend?.();
    cancelSuspend = undefined;
    if (typeof window !== "undefined") {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    }
    unsubPushSync();
    pushBridge.dispose();
    mobileUpdates?.dispose();
    disposeLifecycle();
    manager?.flushTrees();
    unmount?.();
    store.dispose?.();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
  }

  return dispose;
}
