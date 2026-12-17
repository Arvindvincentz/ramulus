// Multi-platform System Tray / Menu Bar residency, crisp Retina Template / adaptive Win-Linux icons,
// Glass Tray Popover + localized native context menu, and macOS/Windows/Linux app badge controller.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import type { Locale } from "@ramulus/i18n/runtime";
import type { DesktopTrayAction, DesktopTrayState, DesktopUpdateStatus } from "@ramulus/workbench-ui";
import {
  app,
  type BrowserWindow,
  Menu,
  type MenuItemConstructorOptions,
  nativeImage,
  nativeTheme,
  type Rectangle,
  Tray,
} from "electron";
import { DESKTOP_TRAY_COPY, normalizeDesktopLocale, STUDIO_LABEL } from "./i18n.ts";

export type TrayVisualState = "idle" | "attention" | "running" | "offline";

export interface DesktopTrayLocalHostNotice {
  kind: "deferred_upgrade" | "upgrade_failed" | "host_crashed";
  busyCount: number;
}

export interface DesktopTrayOptions {
  platform?: NodeJS.Platform;
  appPath?: string;
  resourcesPath?: string;
  fallbackIconPath?: string;
  productName?: string;
  showTrayCount?: boolean;
  getMainWindow?: () => BrowserWindow | null;
  onTogglePanel?: (anchorBounds?: Rectangle) => void;
  onTrayAction?: (action: DesktopTrayAction) => void;
  onQuickEntry: () => void;
  onStudio?: () => void;
  onOpenMainWindow: () => void;
  onOpenSettings: () => void;
  onCheckForUpdates: () => void;
  onViewUpdate?: () => void;
  onQuit: () => void;
}

export interface DesktopTrayController {
  readonly active: boolean;
  updateBadge(count: number, opts?: { urgent?: boolean }): void;
  updateState(state: DesktopTrayState, workbenchClosed?: boolean): void;
  updateUpdateStatus(status: DesktopUpdateStatus | null): void;
  updateLocalHostNotice(notice: DesktopTrayLocalHostNotice | null): void;
  setShowTrayCount(show: boolean): void;
  requestUrgentAttention(): void;
  getBadgeCount(): number;
  getVisualState(): TrayVisualState;
  destroy(): void;
}

const TRAY_COPY = DESKTOP_TRAY_COPY;

function clampBadgeCount(count: unknown): number {
  if (typeof count !== "number" || !Number.isFinite(count)) return 0;
  return Math.max(0, Math.min(9999, Math.trunc(count)));
}

export function resolveTrayVisualState(
  state: Pick<DesktopTrayState, "connection" | "attentionCount" | "runningCount">,
): TrayVisualState {
  if (state.connection === "offline" || state.connection === "unauthorized") return "offline";
  if (state.attentionCount > 0) return "attention";
  if (state.runningCount > 0) return "running";
  return "idle";
}

export function formatTrayTooltip(
  count: number,
  options?: {
    locale?: Locale;
    runningCount?: number;
    connection?: DesktopTrayState["connection"];
    dndActive?: boolean;
    productName?: string;
  },
): string {
  const clamped = clampBadgeCount(count);
  const running = clampBadgeCount(options?.runningCount ?? 0);
  const copy = TRAY_COPY[normalizeDesktopLocale(options?.locale)];
  const parts: string[] = [];

  if (options?.connection === "offline") parts.push(copy.offline);
  else if (options?.connection === "reconnecting") parts.push(copy.reconnecting);
  if (clamped > 0) parts.push(copy.pending(clamped));
  if (running > 0) parts.push(copy.running(running));
  if (options?.dndActive) parts.push(copy.muted);

  return parts.length > 0
    ? `${options?.productName ?? "Ramulus"} (${parts.join(" · ")})`
    : (options?.productName ?? "Ramulus");
}

export function buildTrayMenuTemplate(options: {
  pendingCount: number;
  runningCount?: number;
  locale?: Locale;
  connection?: DesktopTrayState["connection"];
  hostName?: string;
  dndActive?: boolean;
  quickEntryShortcut?: string;
  items?: DesktopTrayState["items"];
  updateStatus?: DesktopUpdateStatus | null;
  productName?: string;
  localHostNotice?: DesktopTrayLocalHostNotice | null;
  includeStatusHeader?: boolean;
  workbenchClosed?: boolean;
  onQuickEntry: () => void;
  onStudio?: () => void;
  onOpenMainWindow: () => void;
  onOpenSettings: () => void;
  onCheckForUpdates: () => void;
  onViewUpdate?: () => void;
  onTrayAction?: (action: DesktopTrayAction) => void;
  onQuit: () => void;
}): MenuItemConstructorOptions[] {
  const copy = TRAY_COPY[normalizeDesktopLocale(options.locale)];
  const productName = options.productName ?? "Ramulus";
  const pending = clampBadgeCount(options.pendingCount);
  const running = clampBadgeCount(options.runningCount ?? 0);
  const header: MenuItemConstructorOptions[] = [];

  if (options.workbenchClosed) {
    header.push({ label: copy.workbenchClosed, enabled: false }, { type: "separator" });
  } else if (options.includeStatusHeader !== false) {
    const statusParts: string[] = [];
    if (options.connection === "offline") statusParts.push(copy.offline);
    else if (options.connection === "reconnecting") statusParts.push(copy.reconnecting);
    else if (options.connection === "unauthorized") statusParts.push(copy.unauthorized);
    else if (options.hostName) statusParts.push(options.hostName);
    if (pending > 0) statusParts.push(copy.pending(pending));
    if (running > 0) statusParts.push(copy.running(running));
    if (statusParts.length > 0) {
      header.push({ label: statusParts.join(" · "), enabled: false });
      header.push({ type: "separator" });
    }
  } else if (pending > 0) {
    header.push({ label: copy.pending(pending), enabled: false });
    header.push({ type: "separator" });
  }

  // Surface top actionable items directly in native context menu (especially valuable on Linux AppIndicator).
  const actionItems: MenuItemConstructorOptions[] = [];
  if (!options.workbenchClosed && options.items && options.items.length > 0 && options.onTrayAction) {
    for (const item of options.items.slice(0, 4)) {
      const prefix =
        item.kind === "approval" || item.kind === "question"
          ? "● "
          : item.kind === "failed" || item.kind === "plan"
            ? "× "
            : item.kind === "companion"
              ? "✦ "
              : "";
      const label = `${prefix}${item.title}`.slice(0, 48);
      actionItems.push({
        label,
        click: () => {
          if (
            item.deepLink &&
            (item.deepLink.startsWith("ramulus://computer/") || item.deepLink.startsWith("ramulus://browser/"))
          ) {
            options.onTrayAction?.({
              kind: "open-uri",
              url: item.deepLink,
              ...(item.notificationId ? { notificationId: item.notificationId } : {}),
            });
          } else if (item.kind === "companion") {
            options.onTrayAction?.({
              kind: "open-companion",
              ...(item.companionId ? { companionId: item.companionId } : {}),
              ...(item.hostId ? { hostId: item.hostId } : {}),
              ...(item.notificationId ? { notificationId: item.notificationId } : {}),
            });
          } else if (item.kind === "plan" && !item.agentId) {
            options.onTrayAction?.({
              kind: "open-plans",
              ...(item.scheduleId ? { scheduleId: item.scheduleId } : {}),
              ...(item.notificationId ? { notificationId: item.notificationId } : {}),
            });
          } else if (item.agentId) {
            options.onTrayAction?.({
              kind: "open-agent",
              agentId: item.agentId,
              ...(item.hostId ? { hostId: item.hostId } : {}),
              ...(item.notificationId ? { notificationId: item.notificationId } : {}),
            });
          } else {
            options.onOpenMainWindow();
          }
        },
      });
    }
    if (actionItems.length > 0) {
      actionItems.push({ type: "separator" });
    }
  }

  const showUpdate =
    options.updateStatus?.state === "downloaded" ||
    options.updateStatus?.state === "available" ||
    options.updateStatus?.state === "downloading";
  const availableVersion = (options.updateStatus?.availableVersion ?? "").replace(/^v/i, "");
  const localHostNoticeItem: MenuItemConstructorOptions | null =
    options.localHostNotice?.kind === "host_crashed"
      ? {
          label: copy.hostCrashed,
          click: () => options.onOpenSettings(),
        }
      : options.localHostNotice?.kind === "deferred_upgrade"
        ? {
            label: copy.hostUpgradeQueued(options.localHostNotice.busyCount),
            click: () => options.onOpenSettings(),
          }
        : options.localHostNotice?.kind === "upgrade_failed"
          ? {
              label: copy.hostUpgradeFailed,
              click: () => options.onOpenSettings(),
            }
          : null;

  const dndItems: MenuItemConstructorOptions[] =
    options.onTrayAction && !options.workbenchClosed
      ? options.dndActive
        ? [{ label: copy.resumeAlerts, click: () => options.onTrayAction?.({ kind: "set-dnd", preset: "off" }) }]
        : [
            { label: copy.mute1h, click: () => options.onTrayAction?.({ kind: "set-dnd", preset: "1h" }) },
            { label: copy.muteAlways, click: () => options.onTrayAction?.({ kind: "set-dnd", preset: "indefinite" }) },
          ]
      : [];

  return [
    ...header,
    ...actionItems,
    ...(options.onStudio
      ? [{ label: STUDIO_LABEL[normalizeDesktopLocale(options.locale)], click: options.onStudio }]
      : []),
    {
      label: copy.quickEntry,
      ...(options.quickEntryShortcut ? { accelerator: options.quickEntryShortcut, registerAccelerator: false } : {}),
      click: () => options.onQuickEntry(),
    },
    ...(options.onTrayAction
      ? [{ label: copy.newAgent, click: () => options.onTrayAction?.({ kind: "new-agent" }) }]
      : []),
    { label: copy.openMain, click: () => options.onOpenMainWindow() },
    ...(dndItems.length > 0 ? [{ type: "separator" as const }, ...dndItems] : []),
    { type: "separator" },
    ...(localHostNoticeItem ? [localHostNoticeItem] : []),
    { label: copy.settings, click: () => options.onOpenSettings() },
    showUpdate && options.onViewUpdate
      ? { label: copy.viewUpdate(availableVersion), click: () => options.onViewUpdate?.() }
      : { label: copy.checkUpdates, click: () => options.onCheckForUpdates() },
    { type: "separator" },
    { label: copy.quit.replaceAll("Ramulus", productName), click: () => options.onQuit() },
  ];
}

function brandSearchDirs(options: { appPath?: string | undefined; resourcesPath?: string | undefined }): string[] {
  return [
    ...(options.resourcesPath ? [options.resourcesPath] : []),
    ...(options.appPath ? [resolve(options.appPath, "../../design/assets/brand")] : []),
    resolve(import.meta.dirname, "../../../../design/assets/brand"),
  ];
}

function findFirstExisting(dirs: readonly string[], filenames: readonly string[]): string | undefined {
  for (const name of filenames) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function resolveTrayIconPath(options: {
  platform?: NodeJS.Platform | undefined;
  state?: TrayVisualState | undefined;
  dark?: boolean | undefined;
  appPath?: string | undefined;
  resourcesPath?: string | undefined;
  fallbackIconPath?: string | undefined;
}): string | undefined {
  const platform = options.platform ?? process.platform;
  const state = options.state ?? "idle";
  const suffix = state === "idle" ? "" : `-${state}`;
  const dirs = brandSearchDirs(options);

  const filenames =
    platform === "darwin"
      ? state === "running"
        ? ["ramulus-tray-template.png"]
        : [`ramulus-tray${suffix}-template.png`, "ramulus-tray-template.png"]
      : options.dark
        ? [`ramulus-tray-light${suffix}.png`, "ramulus-tray-light.png", "ramulus-app-alabaster.png"]
        : [`ramulus-tray-dark${suffix}.png`, "ramulus-tray-dark.png", "ramulus-app-alabaster.png"];

  const match = findFirstExisting(dirs, filenames);
  if (match) return match;
  return options.fallbackIconPath && existsSync(options.fallbackIconPath) ? options.fallbackIconPath : undefined;
}

function resolveTrayIcon2xPath(icon1xPath: string | undefined): string | undefined {
  if (!icon1xPath || !icon1xPath.endsWith(".png")) return undefined;
  const candidate = icon1xPath.replace(/\.png$/i, "@2x.png");
  return existsSync(candidate) ? candidate : undefined;
}

const trayImageCache = new Map<string, ReturnType<typeof nativeImage.createEmpty> | null>();

function createTrayNativeImage(options: {
  platform: NodeJS.Platform;
  state: TrayVisualState;
  dark: boolean;
  appPath?: string | undefined;
  resourcesPath?: string | undefined;
  fallbackIconPath?: string | undefined;
}) {
  if (typeof nativeImage?.createEmpty !== "function" && typeof nativeImage?.createFromPath !== "function") {
    return null;
  }

  const cacheKey = `${options.platform}|${options.state}|${options.dark ? 1 : 0}|${options.appPath ?? ""}|${options.resourcesPath ?? ""}|${options.fallbackIconPath ?? ""}`;
  if (trayImageCache.has(cacheKey)) {
    return trayImageCache.get(cacheKey) ?? null;
  }

  const iconPath = resolveTrayIconPath(options);
  const icon2xPath = options.platform === "darwin" ? resolveTrayIcon2xPath(iconPath) : undefined;

  const remember = (img: ReturnType<typeof nativeImage.createEmpty> | null) => {
    if (trayImageCache.size > 32) trayImageCache.clear();
    trayImageCache.set(cacheKey, img);
    return img;
  };

  // On macOS, build a true multi-DPI (1x + 2x Retina) template image from transparent silhouette PNGs.
  // Never pass an opaque squircle to `setTemplateImage(true)` (which turns opaque pixels into a solid black blob).
  if (options.platform === "darwin" && iconPath && iconPath.includes("-template")) {
    const img = nativeImage.createEmpty?.();
    if (img && typeof img.addRepresentation === "function") {
      try {
        img.addRepresentation({ scaleFactor: 1.0, width: 18, height: 18, buffer: readFileSync(iconPath) });
        if (icon2xPath) {
          img.addRepresentation({ scaleFactor: 2.0, width: 36, height: 36, buffer: readFileSync(icon2xPath) });
        }
        img.setTemplateImage?.(true);
        return remember(img);
      } catch {
        // Fall through to standard createFromPath below.
      }
    }
    const direct = nativeImage.createFromPath?.(iconPath);
    if (direct && !(typeof direct.isEmpty === "function" && direct.isEmpty())) {
      direct.setTemplateImage?.(true);
      return remember(direct);
    }
  }

  let image = iconPath ? nativeImage.createFromPath?.(iconPath) : nativeImage.createEmpty?.();
  if (!image || (typeof image.isEmpty === "function" && image.isEmpty())) {
    image = nativeImage.createEmpty?.();
  }
  if (!image) return null;

  if (typeof image.resize === "function" && !(typeof image.isEmpty === "function" && image.isEmpty())) {
    const targetSize = options.platform === "win32" ? 16 : 22;
    return remember(image.resize({ width: targetSize, height: targetSize }));
  }
  return remember(image);
}

// ── Minimal pure-JS PNG encoder for Windows Taskbar Overlay Badge (`win.setOverlayIcon`) ──

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC32_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const body = Buffer.concat([tag, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crcBuf]);
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const FONT_3X5: Record<string, readonly string[]> = {
  "0": ["111", "101", "101", "101", "111"],
  "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"],
  "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"],
  "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"],
  "7": ["111", "001", "010", "010", "010"],
  "8": ["111", "101", "111", "101", "111"],
  "9": ["111", "101", "111", "001", "111"],
  "+": ["000", "010", "111", "010", "000"],
};

/** Renders a crisp 32x32 circular numeric badge PNG for Windows taskbar `setOverlayIcon`. */
export function renderWindowsOverlayBadgePng(count: number, urgent = false): Buffer {
  const size = 32;
  const rgba = new Uint8Array(size * size * 4);
  const cx = 16;
  const cy = 16;
  const radius = 14.5;
  const bg: readonly [number, number, number] = urgent ? [217, 119, 6] : [47, 107, 85];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (dist <= radius + 0.75) {
        const cov = Math.max(0, Math.min(1, radius + 0.5 - dist));
        const o = (y * size + x) * 4;
        rgba[o] = bg[0];
        rgba[o + 1] = bg[1];
        rgba[o + 2] = bg[2];
        rgba[o + 3] = Math.round(cov * 255);
      }
    }
  }

  const label = count > 99 ? "99+" : String(Math.max(1, count));
  const scale = label.length >= 3 ? 2 : 3;
  const charW = 3 * scale;
  const gap = label.length >= 3 ? 1 : 2;
  const totalW = label.length * charW + (label.length - 1) * gap;
  const totalH = 5 * scale;
  const startX = Math.round((size - totalW) / 2);
  const startY = Math.round((size - totalH) / 2);

  for (let i = 0; i < label.length; i++) {
    const glyph = FONT_3X5[label[i] ?? "0"];
    if (!glyph) continue;
    const ox = startX + i * (charW + gap);
    for (let gy = 0; gy < 5; gy++) {
      const row = glyph[gy] ?? "";
      for (let gx = 0; gx < 3; gx++) {
        if (row[gx] !== "1") continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const px = ox + gx * scale + sx;
            const py = startY + gy * scale + sy;
            if (px < 0 || px >= size || py < 0 || py >= size) continue;
            const o = (py * size + px) * 4;
            rgba[o] = 255;
            rgba[o + 1] = 255;
            rgba[o + 2] = 255;
            rgba[o + 3] = 255;
          }
        }
      }
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

const windowsBadgeImageCache = new Map<string, Electron.NativeImage>();
const MAX_WINDOWS_BADGE_CACHE = 64;

function getWindowsOverlayBadgeImage(count: number, urgent: boolean): Electron.NativeImage {
  const label = count > 99 ? "99+" : String(Math.max(1, count));
  const key = `${label}:${urgent ? 1 : 0}`;
  const cached = windowsBadgeImageCache.get(key);
  if (cached) return cached;
  const img = nativeImage.createFromBuffer(renderWindowsOverlayBadgePng(count, urgent));
  if (windowsBadgeImageCache.size >= MAX_WINDOWS_BADGE_CACHE) {
    const oldest = windowsBadgeImageCache.keys().next().value;
    if (oldest !== undefined) windowsBadgeImageCache.delete(oldest);
  }
  windowsBadgeImageCache.set(key, img);
  return img;
}

function applyOsBadge(
  count: number,
  urgent: boolean,
  platform: NodeJS.Platform,
  locale: DesktopTrayState["locale"],
  getMainWindow?: () => BrowserWindow | null,
): void {
  try {
    if (platform === "darwin") {
      app.dock?.setBadge?.(count > 0 ? String(count) : "");
    } else if (platform === "win32") {
      const win = getMainWindow?.();
      if (win && !win.isDestroyed?.() && typeof win.setOverlayIcon === "function") {
        if (count > 0 && typeof nativeImage?.createFromBuffer === "function") {
          const overlay = getWindowsOverlayBadgeImage(count, urgent);
          win.setOverlayIcon(overlay, TRAY_COPY[normalizeDesktopLocale(locale)].pending(count));
        } else {
          win.setOverlayIcon(null, "");
        }
      }
    } else {
      app.setBadgeCount?.(count);
    }
  } catch {
    // Ignore unsupported dock/taskbar badge calls in headless or mocked environments.
  }
}

export function createDesktopTrayController(options: DesktopTrayOptions): DesktopTrayController {
  const platform = options.platform ?? process.platform;
  let badgeCount = 0;
  let badgeUrgent = false;
  let showTrayCount = options.showTrayCount ?? true;
  let workbenchClosed = false;
  let trayState: DesktopTrayState = {
    locale: "en",
    connection: "live",
    runningCount: 0,
    attentionCount: 0,
    unreadCount: 0,
    badgeCount: 0,
    dndUntil: null,
    dndActive: false,
    items: [],
  };
  let updateStatus: DesktopUpdateStatus | null = null;
  let localHostNotice: DesktopTrayLocalHostNotice | null = null;
  let visualState: TrayVisualState = "idle";
  let tray: Tray | null = null;
  let destroyed = false;

  const isDarkTheme = () => Boolean(nativeTheme?.shouldUseDarkColors);

  const buildImage = (nextVisual: TrayVisualState) =>
    createTrayNativeImage({
      platform,
      state: nextVisual,
      dark: isDarkTheme(),
      appPath: options.appPath,
      resourcesPath: options.resourcesPath,
      fallbackIconPath: options.fallbackIconPath,
    });

  const buildMenu = () => {
    if (typeof Menu?.buildFromTemplate !== "function") return null;
    return Menu.buildFromTemplate(
      buildTrayMenuTemplate({
        pendingCount: badgeCount,
        runningCount: trayState.runningCount,
        locale: trayState.locale,
        connection: trayState.connection,
        ...(trayState.hostName ? { hostName: trayState.hostName } : {}),
        dndActive: trayState.dndActive,
        ...(trayState.quickEntryShortcut ? { quickEntryShortcut: trayState.quickEntryShortcut } : {}),
        items: trayState.items,
        updateStatus,
        ...(options.productName ? { productName: options.productName } : {}),
        localHostNotice,
        includeStatusHeader: true,
        workbenchClosed,
        ...(options.onStudio ? { onStudio: options.onStudio } : {}),
        onQuickEntry: options.onQuickEntry,
        onOpenMainWindow: options.onOpenMainWindow,
        onOpenSettings: options.onOpenSettings,
        onCheckForUpdates: options.onCheckForUpdates,
        ...(options.onViewUpdate ? { onViewUpdate: options.onViewUpdate } : {}),
        ...(options.onTrayAction ? { onTrayAction: options.onTrayAction } : {}),
        onQuit: options.onQuit,
      }),
    );
  };

  if (typeof Tray === "function") {
    try {
      const image = buildImage(visualState);
      if (image) {
        tray = new Tray(image);
        if (platform === "darwin" || platform === "win32") {
          tray.on?.("click", (_event, bounds) => {
            if (options.onTogglePanel && !workbenchClosed) {
              const anchor = bounds ?? tray?.getBounds?.();
              options.onTogglePanel(anchor);
            } else if (platform !== "darwin" && !workbenchClosed) {
              options.onOpenMainWindow();
            } else {
              const menu = buildMenu();
              if (menu) tray?.popUpContextMenu?.(menu);
            }
          });
          tray.on?.("right-click", () => {
            const menu = buildMenu();
            if (menu) tray?.popUpContextMenu?.(menu);
          });
          tray.on?.("double-click", () => options.onOpenMainWindow());
        } else {
          // Linux AppIndicator relies on setContextMenu directly.
          tray.on?.("double-click", () => options.onOpenMainWindow());
        }
      }
    } catch {
      tray = null;
    }
  }

  function refreshTrayIcon(force = false): void {
    if (!tray || destroyed) return;
    if (typeof tray.isDestroyed === "function" && tray.isDestroyed()) return;
    const nextVisual = resolveTrayVisualState({
      connection: trayState.connection,
      attentionCount: trayState.attentionCount,
      runningCount: trayState.runningCount,
    });
    if (!force && nextVisual === visualState) return;
    visualState = nextVisual;
    try {
      const nextImg = buildImage(visualState);
      if (nextImg) tray.setImage?.(nextImg);
    } catch {
      // Ignore tray icon refresh failures in mocked environments.
    }
  }

  let lastTooltip: string | null = null;
  let lastTitle: string | null = null;
  let lastMenuKey: string | null = null;
  let lastAppliedBadgeCount: number | null = null;
  let lastAppliedBadgeUrgent: boolean | null = null;
  let lastAppliedBadgeLocale: DesktopTrayState["locale"] | null = null;

  function applyBadgeIfChanged(): void {
    if (
      lastAppliedBadgeCount === badgeCount &&
      lastAppliedBadgeUrgent === badgeUrgent &&
      lastAppliedBadgeLocale === trayState.locale
    ) {
      return;
    }
    lastAppliedBadgeCount = badgeCount;
    lastAppliedBadgeUrgent = badgeUrgent;
    lastAppliedBadgeLocale = trayState.locale;
    applyOsBadge(badgeCount, badgeUrgent, platform, trayState.locale, options.getMainWindow);
  }

  function refreshTray(): void {
    if (!tray || destroyed) return;
    if (typeof tray.isDestroyed === "function" && tray.isDestroyed()) return;
    try {
      refreshTrayIcon(false);
      const nextTooltip = workbenchClosed
        ? `${options.productName ?? "Ramulus"} (${TRAY_COPY[trayState.locale].workbenchClosed})`
        : formatTrayTooltip(badgeCount, {
            locale: trayState.locale,
            ...(options.productName ? { productName: options.productName } : {}),
            runningCount: trayState.runningCount,
            connection: trayState.connection,
            dndActive: trayState.dndActive,
          });
      if (nextTooltip !== lastTooltip) {
        lastTooltip = nextTooltip;
        tray.setToolTip?.(nextTooltip);
      }
      if (platform === "darwin" && typeof tray.setTitle === "function") {
        // Strictly honor `badgeCount` (which already reflects `badgeMode`: attention | all | off)
        // so the macOS menu bar counter always matches the Dock badge and clears when badgeMode is off.
        const label = showTrayCount && badgeCount > 0 ? (badgeCount > 99 ? "99+" : String(badgeCount)) : "";
        if (label !== lastTitle) {
          lastTitle = label;
          tray.setTitle(label, { fontType: "monospacedDigit" });
        }
      }
      // On Linux (or when no popover handler is provided), keep native context menu bound.
      if (platform === "linux" || !options.onTogglePanel) {
        const menuKey = JSON.stringify([
          workbenchClosed,
          badgeCount,
          trayState.runningCount,
          trayState.locale,
          trayState.connection,
          trayState.hostName ?? "",
          trayState.dndActive,
          trayState.quickEntryShortcut ?? "",
          trayState.items,
          updateStatus?.state ?? "",
          updateStatus?.availableVersion ?? "",
          localHostNotice?.kind ?? "",
          localHostNotice?.busyCount ?? 0,
        ]);
        if (menuKey !== lastMenuKey) {
          lastMenuKey = menuKey;
          const menu = buildMenu();
          if (menu) tray.setContextMenu?.(menu);
        }
      }
    } catch {
      // Ignore tray update failures on restricted environments.
    }
  }

  const onNativeThemeUpdated = () => {
    if (platform !== "darwin") {
      refreshTrayIcon(true);
    }
  };
  nativeTheme?.on?.("updated", onNativeThemeUpdated);

  refreshTray();

  function updateBadge(count: number, opts?: { urgent?: boolean }): void {
    if (destroyed) return;
    const nextCount = clampBadgeCount(count);
    const nextUrgent = Boolean(opts?.urgent ?? trayState.attentionCount > 0);
    if (nextCount === badgeCount && nextUrgent === badgeUrgent) return;
    badgeCount = nextCount;
    badgeUrgent = nextUrgent;
    refreshTray();
    applyBadgeIfChanged();
  }

  function updateState(next: DesktopTrayState, closed = false): void {
    if (destroyed) return;
    trayState = next;
    workbenchClosed = closed;
    badgeCount = clampBadgeCount(next.badgeCount);
    badgeUrgent = next.attentionCount > 0;
    refreshTray();
    applyBadgeIfChanged();
  }

  function updateUpdateStatus(status: DesktopUpdateStatus | null): void {
    if (destroyed) return;
    updateStatus = status;
    refreshTray();
  }

  function updateLocalHostNotice(notice: DesktopTrayLocalHostNotice | null): void {
    if (destroyed) return;
    if (localHostNotice?.kind === notice?.kind && (localHostNotice?.busyCount ?? 0) === (notice?.busyCount ?? 0)) {
      return;
    }
    localHostNotice = notice;
    refreshTray();
  }

  function setShowTrayCount(show: boolean): void {
    if (destroyed) return;
    showTrayCount = Boolean(show);
    refreshTray();
  }

  function requestUrgentAttention(): void {
    if (destroyed) return;
    try {
      const win = options.getMainWindow?.();
      if (win && !win.isDestroyed?.() && win.isFocused?.()) return;
      if (platform === "darwin") {
        app.dock?.bounce?.("informational");
      } else if (win && !win.isDestroyed?.()) {
        win.flashFrame?.(true);
      }
    } catch {
      // Ignore unsupported OS attention hooks.
    }
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    nativeTheme?.removeListener?.("updated", onNativeThemeUpdated);
    applyOsBadge(0, false, platform, trayState.locale, options.getMainWindow);
    if (tray) {
      try {
        if (typeof tray.isDestroyed !== "function" || !tray.isDestroyed()) {
          tray.destroy?.();
        }
      } catch {
        // Ignore teardown errors.
      }
      tray = null;
    }
  }

  return {
    get active() {
      return tray !== null && !destroyed && !tray.isDestroyed?.();
    },
    updateBadge,
    updateState,
    updateUpdateStatus,
    updateLocalHostNotice,
    setShowTrayCount,
    requestUrgentAttention,
    getBadgeCount: () => badgeCount,
    getVisualState: () => visualState,
    destroy,
  };
}
