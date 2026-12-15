// Desktop OS privacy & notification permissions controller.
// Keeps every macOS/Windows System Settings deep-link, TCC probe, Apple Events trigger,
// and private-LAN connectivity probe behind narrow main-process allowlists.
import { execFile as nodeExecFile } from "node:child_process";
import dgram from "node:dgram";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { isIP, createConnection as netCreateConnection } from "node:net";
import { homedir } from "node:os";
import { basename, join, parse, resolve } from "node:path";
import type { Locale } from "@ramulus/i18n/runtime";
import type {
  LocalNetworkTestResult,
  SystemPermissionActionResult,
  SystemPermissionDragTarget,
  SystemPermissionEntry,
  SystemPermissionId,
  SystemPermissionStatus,
  SystemPermissionsSnapshot,
} from "@ramulus/workbench-ui";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";

const SYSTEM_PERMISSION_IDS: readonly SystemPermissionId[] = [
  "microphone",
  "camera",
  "screen_recording",
  "accessibility",
  "full_disk_access",
  "automation",
  "local_network",
  "notifications",
] as const;

export const MACOS_DRAG_SUPPORTED_PERMISSIONS: readonly SystemPermissionId[] = [
  "accessibility",
  "screen_recording",
  "full_disk_access",
] as const;

export interface ResolvedMacAppBundle {
  path: string;
  bundleName: string;
}

/**
 * Resolves the outermost valid macOS `.app` bundle enclosing an executable path
 * (e.g. `/Applications/Ramulus.app/Contents/MacOS/Ramulus` -> `/Applications/Ramulus.app`,
 * skipping nested `Contents/Frameworks/* Helper.app` bundles).
 */
export function resolveMacAppBundlePath(execPath: string = process.execPath): ResolvedMacAppBundle | null {
  if (!execPath || typeof execPath !== "string") return null;
  const resolved = resolve(execPath);
  const { root } = parse(resolved);
  const parts = resolved
    .slice(root.length)
    .split(/[\\/]+/)
    .filter(Boolean);
  let current = root;
  for (const seg of parts) {
    current = join(current, seg);
    if (!seg.toLowerCase().endsWith(".app")) continue;
    try {
      const info = statSync(current);
      if (info.isDirectory() && existsSync(join(current, "Contents", "Info.plist"))) {
        return { path: current, bundleName: basename(current) };
      }
    } catch {
      // Continue scanning if this segment is inaccessible.
    }
  }
  return null;
}

export function isSystemPermissionId(value: unknown): value is SystemPermissionId {
  return typeof value === "string" && (SYSTEM_PERMISSION_IDS as readonly string[]).includes(value);
}

export const MACOS_SYSTEM_PRIVACY_URLS: Readonly<Record<SystemPermissionId, string>> = {
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  camera: "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
  screen_recording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  full_disk_access: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
  automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  local_network: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
  notifications: "x-apple.systempreferences:com.apple.preference.notifications",
};

const WINDOWS_SYSTEM_PRIVACY_URLS: Partial<Readonly<Record<SystemPermissionId, string>>> = {
  microphone: "ms-settings:privacy-microphone",
  camera: "ms-settings:privacy-webcam",
  notifications: "ms-settings:notifications",
};

const STATE_FILE = "system-permissions.json";
const LOCAL_NET_TIMEOUT_MS = 3_000;
const AUTOMATION_TIMEOUT_MS = 10_000;
const MDNS_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;

// Standard DNS-SD PTR query packet for `_ramulus._tcp.local` (12-byte header + QNAME + QTYPE PTR + QCLASS IN).
const MDNS_PROBE_PACKET = Buffer.from([
  0x00,
  0x00, // Transaction ID
  0x00,
  0x00, // Flags (standard query)
  0x00,
  0x01, // QDCOUNT = 1
  0x00,
  0x00, // ANCOUNT = 0
  0x00,
  0x00, // NSCOUNT = 0
  0x00,
  0x00, // ARCOUNT = 0
  0x08,
  0x5f,
  0x72,
  0x61,
  0x6d,
  0x75,
  0x6c,
  0x75,
  0x73, // _ramulus
  0x04,
  0x5f,
  0x74,
  0x63,
  0x70, // _tcp
  0x05,
  0x6c,
  0x6f,
  0x63,
  0x61,
  0x6c, // local
  0x00, // root
  0x00,
  0x0c, // QTYPE = PTR
  0x00,
  0x01, // QCLASS = IN
]);

interface PersistedSystemPermissionsState {
  lastLocalNetworkTest?: LocalNetworkTestResult | null;
}

export interface SystemPermissionsDeps {
  desktopData: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  now?: () => number;
  getLocale?: () => Locale;
  canRelaunch?: boolean;
  isPackaged?: boolean;
  execPath?: string;
  resolveAppBundle?: () => ResolvedMacAppBundle | null;
  hasNativeGuide?: () => boolean;
  systemPreferences?: {
    getMediaAccessStatus?: (mediaType: "microphone" | "camera" | "screen") => string;
    askForMediaAccess?: (mediaType: "microphone" | "camera") => Promise<boolean>;
    isTrustedAccessibilityClient?: (prompt: boolean) => boolean;
  };
  desktopCapturer?: {
    getSources?: (options: {
      types: ("screen" | "window")[];
      thumbnailSize?: { width: number; height: number };
    }) => Promise<unknown[]>;
  };
  shell: {
    openExternal: (url: string) => Promise<void> | void;
    showItemInFolder?: (fullPath: string) => void;
  };
  notification?: {
    isSupported: () => boolean;
    showTest: (title: string, body: string) => boolean;
  };
  probeFullDiskAccess?: () => SystemPermissionStatus;
  triggerAutomationPrompt?: () => Promise<{ ok: boolean; message?: string | null }>;
  probeMdns?: () => Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }>;
  probeLanTcp?: (
    host: string,
    port: number,
    timeoutMs: number,
  ) => Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }>;
}

export interface DesktopSystemPermissionsController {
  inspect(): Promise<SystemPermissionsSnapshot>;
  request(id: SystemPermissionId): Promise<SystemPermissionActionResult>;
  openSettings(id: SystemPermissionId): Promise<boolean>;
  testLocalNetwork(target?: string | null): Promise<LocalNetworkTestResult>;
  getAppBundlePath(): string | null;
  revealAppBundle(): boolean;
}

function mapMediaStatus(raw: string | undefined): SystemPermissionStatus {
  switch (raw) {
    case "granted":
      return "granted";
    case "denied":
      return "denied";
    case "restricted":
      return "restricted";
    case "not-determined":
      return "not_determined";
    default:
      return "not_determined";
  }
}

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  // RFC1918 private ranges
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Link-local (Bonjour / APIPA)
  if (a === 169 && b === 254) return true;
  // Shared address space (RFC6598 / Tailscale)
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateLanIpv6(ip: string): boolean {
  const clean = ip.split("%")[0]?.toLowerCase() ?? "";
  if (!clean || clean === "::1" || clean === "::") return false;
  // Link-local fe80::/10 or ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(clean)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(clean)) return true;
  return false;
}

function isMdnsLocalHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower.length > 253 || !lower.endsWith(".local")) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.local$/.test(lower);
}

export type ParsedLocalNetworkTarget =
  | { kind: "mdns" }
  | { kind: "tcp"; host: string; port: number; display: string }
  | { kind: "invalid"; reason: string };

/**
 * Strictly parses and allowlists a Local Network test target.
 * Accepts empty input (mDNS multicast probe) or a private LAN IP / `.local` host with port.
 * Rejects loopback (`127.x`, `::1`, `localhost`) and public internet destinations.
 */
export function parseLocalNetworkTarget(raw?: string | null): ParsedLocalNetworkTarget {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return { kind: "mdns" };
  if (trimmed.length > 280 || /[\s\r\n\0]/.test(trimmed)) {
    return { kind: "invalid", reason: "invalid_target" };
  }

  let host = "";
  let port: number | null = null;

  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = URL.parse(trimmed);
    if (!parsed || !parsed.hostname) return { kind: "invalid", reason: "invalid_target" };
    host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (parsed.port) {
      port = Number(parsed.port);
    } else {
      port = parsed.protocol === "https:" ? 443 : 80;
    }
  } else if (trimmed.startsWith("[")) {
    const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(trimmed);
    if (!m?.[1] || !m[2]) return { kind: "invalid", reason: "invalid_target" };
    host = m[1];
    port = Number(m[2]);
  } else {
    const lastColon = trimmed.lastIndexOf(":");
    if (lastColon <= 0 || trimmed.indexOf(":") !== lastColon) {
      return { kind: "invalid", reason: "port_required" };
    }
    host = trimmed.slice(0, lastColon);
    const portStr = trimmed.slice(lastColon + 1);
    if (!/^\d{1,5}$/.test(portStr)) return { kind: "invalid", reason: "invalid_port" };
    port = Number(portStr);
  }

  if (port === null || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return { kind: "invalid", reason: "invalid_port" };
  }

  const lowerHost = host.toLowerCase();
  if (lowerHost === "localhost" || lowerHost === "::1" || lowerHost.startsWith("127.") || lowerHost === "0.0.0.0") {
    return { kind: "invalid", reason: "loopback_disallowed" };
  }

  const ipVer = isIP(host);
  const allowed =
    ipVer === 4 ? isPrivateLanIpv4(host) : ipVer === 6 ? isPrivateLanIpv6(host) : isMdnsLocalHostname(lowerHost);
  if (!allowed) {
    return { kind: "invalid", reason: "non_lan_target" };
  }

  const display = ipVer === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  return { kind: "tcp", host, port, display };
}

/**
 * Non-prompting, read-only macOS Full Disk Access probe.
 * Attempts to open/list canonical FDA-protected user TCC paths without reading contents.
 */
function defaultProbeFullDiskAccess(homeDir = homedir()): SystemPermissionStatus {
  const candidates = [
    join(homeDir, "Library", "Application Support", "com.apple.TCC", "TCC.db"),
    join(homeDir, "Library", "Safari", "Bookmarks.plist"),
    join(homeDir, "Library", "Mail"),
    join(homeDir, "Library", "Messages"),
    "/Library/Application Support/com.apple.TCC/TCC.db",
  ];
  let sawDenied = false;
  for (const path of candidates) {
    try {
      const info = statSync(path);
      if (info.isDirectory()) {
        readdirSync(path);
        return "granted";
      }
      const fd = openSync(path, fsConstants.O_RDONLY);
      try {
        // Opening the file descriptor succeeds only when Full Disk Access is granted.
      } finally {
        closeSync(fd);
      }
      return "granted";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EPERM" || code === "EACCES") {
        sawDenied = true;
      }
    }
  }
  return sawDenied ? "not_determined" : "check_manually";
}

function defaultTriggerAutomationPrompt(): Promise<{ ok: boolean; message?: string | null }> {
  return new Promise((resolve) => {
    nodeExecFile(
      "/usr/bin/osascript",
      ["-e", 'tell application "System Events" to return name of first process'],
      { timeout: AUTOMATION_TIMEOUT_MS, windowsHide: true },
      (err) => {
        if (!err) {
          resolve({ ok: true, message: "system_events_ok" });
          return;
        }
        const raw = `${err.message ?? ""} ${(err as { stderr?: string }).stderr ?? ""}`;
        if (raw.includes("-1743") || /not authorized/i.test(raw)) {
          resolve({ ok: false, message: "system_events_denied" });
          return;
        }
        resolve({ ok: false, message: err.code ? String(err.code) : "automation_failed" });
      },
    );
  });
}

function defaultProbeMdns(): Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }> {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const finish = (res: { ok: boolean; latencyMs: number | null; message?: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Ignore close errors.
      }
      resolve(res);
    };
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const timer = setTimeout(() => {
      finish({ ok: false, latencyMs: null, message: "timeout" });
    }, LOCAL_NET_TIMEOUT_MS);
    timer.unref?.();

    socket.once("error", (err: NodeJS.ErrnoException) => {
      finish({ ok: false, latencyMs: null, message: err.code ?? err.message });
    });

    socket.bind(0, () => {
      try {
        socket.setMulticastTTL(1);
      } catch {
        // Ignore multicast TTL failures on restricted stacks.
      }
      socket.send(MDNS_PROBE_PACKET, MDNS_PORT, MDNS_ADDR, (err) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code ?? err.message;
          finish({ ok: false, latencyMs: null, message: code });
        } else {
          finish({ ok: true, latencyMs: Math.max(1, Date.now() - start), message: null });
        }
      });
    });
  });
}

function defaultProbeLanTcp(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<{ ok: boolean; latencyMs: number | null; message?: string | null }> {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const sock = netCreateConnection({ host, port });
    const finish = (res: { ok: boolean; latencyMs: number | null; message?: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // Ignore socket destroy errors.
      }
      resolve(res);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, latencyMs: null, message: "ETIMEDOUT" });
    }, timeoutMs);
    timer.unref?.();

    sock.once("connect", () => {
      finish({ ok: true, latencyMs: Math.max(1, Date.now() - start), message: null });
    });
    sock.once("error", (err: NodeJS.ErrnoException) => {
      finish({ ok: false, latencyMs: null, message: err.code ?? err.message });
    });
  });
}

function readPersistedState(desktopData: string): PersistedSystemPermissionsState {
  try {
    const raw = readFileSync(join(desktopData, STATE_FILE), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const t = parsed.lastLocalNetworkTest as Record<string, unknown> | null | undefined;
    if (
      t &&
      typeof t === "object" &&
      !Array.isArray(t) &&
      typeof t.ok === "boolean" &&
      typeof t.target === "string" &&
      typeof t.checkedAt === "number" &&
      Number.isFinite(t.checkedAt)
    ) {
      return {
        lastLocalNetworkTest: {
          ok: t.ok,
          target: t.target.slice(0, 200),
          latencyMs: typeof t.latencyMs === "number" && Number.isFinite(t.latencyMs) ? Math.max(0, t.latencyMs) : null,
          checkedAt: Math.trunc(t.checkedAt),
          message: typeof t.message === "string" ? t.message.slice(0, 200) : null,
        },
      };
    }
  } catch {
    // Missing or unreadable persisted state — start clean.
  }
  return {};
}

async function writePersistedState(desktopData: string, state: PersistedSystemPermissionsState): Promise<void> {
  const filePath = join(desktopData, STATE_FILE);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  try {
    await writeFile(tmpPath, payload, { mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch {
    try {
      await writeFile(filePath, payload, { mode: 0o600 });
    } catch {
      // Best-effort persistence only.
    }
  }
}

function normalizePlatform(platform: NodeJS.Platform): SystemPermissionsSnapshot["platform"] {
  if (platform === "darwin" || platform === "win32" || platform === "linux") return platform;
  return "unknown";
}

export function createSystemPermissionsController(deps: SystemPermissionsDeps): DesktopSystemPermissionsController {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? homedir();
  const now = deps.now ?? Date.now;
  const probeFda = deps.probeFullDiskAccess ?? (() => defaultProbeFullDiskAccess(homeDir));
  const triggerAutomation = deps.triggerAutomationPrompt ?? defaultTriggerAutomationPrompt;
  const probeMdns = deps.probeMdns ?? defaultProbeMdns;
  const probeLanTcp = deps.probeLanTcp ?? defaultProbeLanTcp;
  const resolveBundle =
    deps.resolveAppBundle ??
    (() => (platform === "darwin" ? resolveMacAppBundlePath(deps.execPath ?? process.execPath) : null));

  let cachedBundle: ResolvedMacAppBundle | null | undefined;
  function getAppBundle(): ResolvedMacAppBundle | null {
    if (platform !== "darwin") return null;
    if (cachedBundle === undefined) {
      cachedBundle = resolveBundle();
    }
    return cachedBundle;
  }

  function getDragTarget(): SystemPermissionDragTarget | null {
    const bundle = getAppBundle();
    if (!bundle) return null;
    return {
      bundleName: bundle.bundleName,
      isPackaged: Boolean(deps.isPackaged),
      hasNativeGuide: Boolean(deps.hasNativeGuide?.()),
      supportedPermissions: [...MACOS_DRAG_SUPPORTED_PERMISSIONS],
    };
  }

  let persisted: PersistedSystemPermissionsState | null = null;
  function getPersistedState(): PersistedSystemPermissionsState {
    if (persisted === null) {
      persisted = readPersistedState(deps.desktopData);
    }
    return persisted;
  }
  let automationLastResult: "system_events_ok" | "system_events_denied" | null = null;
  let initialFdaStatus: SystemPermissionStatus | null = null;

  function inspectDarwin(): SystemPermissionEntry[] {
    const micStatus = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.("microphone"));
    const camStatus = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.("camera"));
    const screenStatus = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.("screen"));
    let axGranted = false;
    try {
      axGranted = Boolean(deps.systemPreferences?.isTrustedAccessibilityClient?.(false));
    } catch {
      axGranted = false;
    }
    const fdaStatus = probeFda();
    if (initialFdaStatus === null) {
      initialFdaStatus = fdaStatus;
    }
    const fdaRestartRecommended = initialFdaStatus !== "granted" && fdaStatus === "granted";
    const notifSupported = deps.notification?.isSupported?.() ?? false;

    return [
      {
        id: "microphone",
        status: micStatus,
        canRequest: micStatus === "not_determined" && typeof deps.systemPreferences?.askForMediaAccess === "function",
        canOpenSettings: true,
      },
      {
        id: "camera",
        status: camStatus,
        canRequest: camStatus === "not_determined" && typeof deps.systemPreferences?.askForMediaAccess === "function",
        canOpenSettings: true,
      },
      {
        id: "screen_recording",
        status: screenStatus,
        canRequest: screenStatus !== "granted",
        canOpenSettings: true,
        restartRecommended: screenStatus !== "granted",
      },
      {
        id: "accessibility",
        status: axGranted ? "granted" : "not_determined",
        canRequest: !axGranted,
        canOpenSettings: true,
      },
      {
        id: "full_disk_access",
        status: fdaStatus,
        canRequest: false,
        canOpenSettings: true,
        restartRecommended: fdaRestartRecommended || fdaStatus !== "granted",
        detail: fdaStatus === "granted" ? "app_granted" : null,
      },
      {
        id: "automation",
        status: "check_manually",
        canRequest: true,
        canOpenSettings: true,
        detail: automationLastResult,
      },
      {
        id: "local_network",
        status: "managed_by_os",
        canRequest: true,
        canOpenSettings: true,
      },
      {
        id: "notifications",
        status: notifSupported ? "managed_by_os" : "unsupported",
        canRequest: notifSupported,
        canOpenSettings: true,
      },
    ];
  }

  function inspectNonDarwin(): SystemPermissionEntry[] {
    const isWin = platform === "win32";
    const notifSupported = deps.notification?.isSupported?.() ?? false;
    return [
      {
        id: "microphone",
        status: "managed_by_os",
        canRequest: false,
        canOpenSettings: isWin,
      },
      {
        id: "camera",
        status: "managed_by_os",
        canRequest: false,
        canOpenSettings: isWin,
      },
      {
        id: "notifications",
        status: notifSupported ? "managed_by_os" : "unsupported",
        canRequest: notifSupported,
        canOpenSettings: isWin,
      },
    ];
  }

  async function openSettings(id: SystemPermissionId): Promise<boolean> {
    if (!isSystemPermissionId(id)) {
      throw new Error("Invalid system privacy pane");
    }
    if (platform === "darwin") {
      await deps.shell.openExternal(MACOS_SYSTEM_PRIVACY_URLS[id]);
      return true;
    }
    if (platform === "win32") {
      const target = WINDOWS_SYSTEM_PRIVACY_URLS[id];
      if (!target) return false;
      await deps.shell.openExternal(target);
      return true;
    }
    return false;
  }

  async function inspect(): Promise<SystemPermissionsSnapshot> {
    const permissions = platform === "darwin" ? inspectDarwin() : inspectNonDarwin();
    return {
      platform: normalizePlatform(platform),
      checkedAt: Math.trunc(now()),
      inheritsPrivacyEnvelope: platform === "darwin",
      canRelaunch: Boolean(deps.canRelaunch),
      permissions,
      lastLocalNetworkTest: getPersistedState().lastLocalNetworkTest ?? null,
      dragTarget: getDragTarget(),
    };
  }

  async function request(id: SystemPermissionId): Promise<SystemPermissionActionResult> {
    if (!isSystemPermissionId(id)) {
      throw new Error("Invalid system privacy pane");
    }

    if (platform !== "darwin" && id !== "notifications") {
      const opened = await openSettings(id);
      return { id, action: "open_settings", triggered: opened, status: "managed_by_os", message: null };
    }

    switch (id) {
      case "notifications": {
        const supported = deps.notification?.isSupported?.() ?? false;
        if (!supported) {
          return { id, action: "request", triggered: false, status: "unsupported", message: null };
        }
        const locale = normalizeDesktopLocale(deps.getLocale?.());
        const title = "Ramulus";
        const body = DESKTOP_MISC_COPY[locale].testNotificationBody;
        const shown = Boolean(deps.notification?.showTest(title, body));
        return { id, action: "request", triggered: shown, status: "managed_by_os", message: null };
      }

      case "microphone":
      case "camera": {
        const current = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.(id));
        if (current === "granted") {
          return { id, action: "request", triggered: true, status: "granted", message: null };
        }
        if (current === "not_determined" && typeof deps.systemPreferences?.askForMediaAccess === "function") {
          try {
            const granted = await deps.systemPreferences.askForMediaAccess(id);
            const after = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.(id));
            return {
              id,
              action: "request",
              triggered: true,
              status: granted ? "granted" : after === "not_determined" ? "denied" : after,
              message: null,
            };
          } catch {
            // Fall through to opening System Settings below.
          }
        }
        await openSettings(id);
        return { id, action: "open_settings", triggered: true, status: current, message: null };
      }

      case "screen_recording": {
        const current = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.("screen"));
        if (current !== "granted") {
          try {
            await Promise.resolve(
              deps.desktopCapturer?.getSources?.({
                types: ["screen"],
                thumbnailSize: { width: 1, height: 1 },
              }),
            ).catch(() => {});
          } catch {
            // Ignore registration probe failures and still open System Settings.
          }
        }
        const after = mapMediaStatus(deps.systemPreferences?.getMediaAccessStatus?.("screen"));
        if (after !== "granted") {
          await openSettings("screen_recording");
          return { id, action: "open_settings", triggered: true, status: after, message: null };
        }
        return { id, action: "request", triggered: true, status: "granted", message: null };
      }

      case "accessibility": {
        let trusted = false;
        try {
          trusted = Boolean(deps.systemPreferences?.isTrustedAccessibilityClient?.(false));
          if (!trusted) {
            trusted = Boolean(deps.systemPreferences?.isTrustedAccessibilityClient?.(true));
          }
        } catch {
          trusted = false;
        }
        if (!trusted) {
          await openSettings("accessibility");
          return { id, action: "open_settings", triggered: true, status: "not_determined", message: null };
        }
        return { id, action: "request", triggered: true, status: "granted", message: null };
      }

      case "full_disk_access": {
        const current = probeFda();
        await openSettings("full_disk_access");
        return { id, action: "open_settings", triggered: true, status: current, message: null };
      }

      case "automation": {
        const res = await triggerAutomation();
        automationLastResult = res.ok
          ? "system_events_ok"
          : res.message === "system_events_denied"
            ? "system_events_denied"
            : null;
        return {
          id,
          action: "request",
          triggered: true,
          status: "check_manually",
          message: res.message ?? null,
        };
      }

      case "local_network": {
        const res = await probeMdns();
        return {
          id,
          action: "request",
          triggered: res.ok,
          status: "managed_by_os",
          message: res.message ?? null,
        };
      }
    }
  }

  async function testLocalNetwork(rawTarget?: string | null): Promise<LocalNetworkTestResult> {
    const parsed = parseLocalNetworkTarget(rawTarget);
    const checkedAt = Math.trunc(now());
    if (parsed.kind === "invalid") {
      return {
        ok: false,
        target: typeof rawTarget === "string" ? rawTarget.trim().slice(0, 200) : "",
        latencyMs: null,
        checkedAt,
        message: parsed.reason,
      };
    }

    const probe =
      parsed.kind === "mdns" ? await probeMdns() : await probeLanTcp(parsed.host, parsed.port, LOCAL_NET_TIMEOUT_MS);

    const result: LocalNetworkTestResult = {
      ok: probe.ok,
      target: parsed.kind === "mdns" ? "mDNS (224.0.0.251:5353)" : parsed.display,
      latencyMs: probe.latencyMs,
      checkedAt,
      message: probe.message ?? null,
    };

    if (result.ok) {
      persisted = { ...getPersistedState(), lastLocalNetworkTest: result };
      await writePersistedState(deps.desktopData, persisted);
    }
    return result;
  }

  function getAppBundlePath(): string | null {
    return getAppBundle()?.path ?? null;
  }

  function revealAppBundle(): boolean {
    const bundlePath = getAppBundlePath();
    if (!bundlePath || typeof deps.shell.showItemInFolder !== "function") return false;
    deps.shell.showItemInFolder(bundlePath);
    return true;
  }

  return {
    inspect,
    request,
    openSettings,
    testLocalNetwork,
    getAppBundlePath,
    revealAppBundle,
  };
}
