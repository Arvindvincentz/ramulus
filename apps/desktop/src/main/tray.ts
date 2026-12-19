// Multi-platform System Tray / Menu Bar residency, crisp Retina Template / adaptive Win-Linux icons,
// Glass Tray Popover + localized native context menu.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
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

export type TrayVisualState = "idle" | "running" | "offline";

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
  updateState(state: DesktopTrayState, workbenchClosed?: boolean): void;
  updateUpdateStatus(status: DesktopUpdateStatus | null): void;
  updateLocalHostNotice(notice: DesktopTrayLocalHostNotice | null): void;
  requestUrgentAttention(): void;
  getVisualState(): TrayVisualState;
  destroy(): void;
}

const TRAY_COPY = DESKTOP_TRAY_COPY;

export function resolveTrayVisualState(state: Pick<DesktopTrayState, "connection" | "running">): TrayVisualState {
  if (state.connection === "offline" || state.connection === "unauthorized") return "offline";
  if (state.running) return "running";
  return "idle";
}

export function formatTrayTooltip(options?: {
  locale?: Locale;
  connection?: DesktopTrayState["connection"];
  dndActive?: boolean;
  productName?: string;
}): string {
  const copy = TRAY_COPY[normalizeDesktopLocale(options?.locale)];
  const parts: string[] = [];

  if (options?.connection === "offline") parts.push(copy.offline);
  else if (options?.connection === "reconnecting") parts.push(copy.reconnecting);
  if (options?.dndActive) parts.push(copy.muted);

  return parts.length > 0
    ? `${options?.productName ?? "Ramulus"} (${parts.join(" · ")})`
    : (options?.productName ?? "Ramulus");
}

export function buildTrayMenuTemplate(options: {
  locale?: Locale;
  connection?: DesktopTrayState["connection"];
  hostName?: string;
  dndActive?: boolean;
  quickEntryShortcut?: string;
  items?: DesktopTrayState["items"];
  updateStatus?: DesktopUpdateStatus | null;
  productName?: string;
  localHostNotice?: DesktopTrayLocalHostNotice | null;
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
  const header: MenuItemConstructorOptions[] = [];

  if (options.workbenchClosed) {
    header.push({ label: copy.workbenchClosed, enabled: false }, { type: "separator" });
  } else {
    const statusParts: string[] = [];
    if (options.connection === "offline") statusParts.push(copy.offline);
    else if (options.connection === "reconnecting") statusParts.push(copy.reconnecting);
    else if (options.connection === "unauthorized") statusParts.push(copy.unauthorized);
    else if (options.hostName) statusParts.push(options.hostName);
    if (statusParts.length > 0) {
      header.push({ label: statusParts.join(" · "), enabled: false });
      header.push({ type: "separator" });
    }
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

export function createDesktopTrayController(options: DesktopTrayOptions): DesktopTrayController {
  const platform = options.platform ?? process.platform;
  let workbenchClosed = false;
  let trayState: DesktopTrayState = {
    locale: "en",
    connection: "live",
    running: false,
    hasUnreadNotifications: false,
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
        locale: trayState.locale,
        connection: trayState.connection,
        ...(trayState.hostName ? { hostName: trayState.hostName } : {}),
        dndActive: trayState.dndActive,
        ...(trayState.quickEntryShortcut ? { quickEntryShortcut: trayState.quickEntryShortcut } : {}),
        items: trayState.items,
        updateStatus,
        ...(options.productName ? { productName: options.productName } : {}),
        localHostNotice,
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
    const nextVisual = resolveTrayVisualState(trayState);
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
  let lastMenuKey: string | null = null;

  function refreshTray(): void {
    if (!tray || destroyed) return;
    if (typeof tray.isDestroyed === "function" && tray.isDestroyed()) return;
    try {
      refreshTrayIcon(false);
      const nextTooltip = workbenchClosed
        ? `${options.productName ?? "Ramulus"} (${TRAY_COPY[trayState.locale].workbenchClosed})`
        : formatTrayTooltip({
            locale: trayState.locale,
            ...(options.productName ? { productName: options.productName } : {}),
            connection: trayState.connection,
            dndActive: trayState.dndActive,
          });
      if (nextTooltip !== lastTooltip) {
        lastTooltip = nextTooltip;
        tray.setToolTip?.(nextTooltip);
      }
      // On Linux (or when no popover handler is provided), keep native context menu bound.
      if (platform === "linux" || !options.onTogglePanel) {
        const menuKey = JSON.stringify([
          workbenchClosed,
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

  function updateState(next: DesktopTrayState, closed = false): void {
    if (destroyed) return;
    trayState = next;
    workbenchClosed = closed;
    refreshTray();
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
    updateState,
    updateUpdateStatus,
    updateLocalHostNotice,
    requestUrgentAttention,
    getVisualState: () => visualState,
    destroy,
  };
}
