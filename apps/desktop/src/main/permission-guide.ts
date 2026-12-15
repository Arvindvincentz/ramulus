// Main-process lifecycle controller for the native macOS floating Drag-to-Authorize helper
// (`ramulus-permission-guide`). Coordinates opening System Settings, streaming live TCC status
// snapshots, accelerating polls after a confirmed AppKit drop, and forwarding user actions.
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { accessSync, existsSync, constants as fsConstants, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type {
  SystemPermissionGuideCopy,
  SystemPermissionGuideOpenOptions,
  SystemPermissionGuidePhase,
  SystemPermissionGuideState,
  SystemPermissionId,
  SystemPermissionsSnapshot,
} from "@ramulus/workbench-ui";
import {
  type DesktopSystemPermissionsController,
  isSystemPermissionId,
  MACOS_DRAG_SUPPORTED_PERMISSIONS,
} from "./system-permissions.ts";

const DRAG_SUPPORTED_SET = new Set<SystemPermissionId>(MACOS_DRAG_SUPPORTED_PERMISSIONS);
const NORMAL_POLL_MS = 1_000;
const FAST_POLL_MS = 450;
const FAST_POLL_BURST_MS = 15_000;

export interface MacPermissionGuideDeps {
  platform?: NodeJS.Platform | undefined;
  resourcesPath?: string | undefined;
  mainDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  isPackaged?: boolean | undefined;
  systemPermissions: DesktopSystemPermissionsController;
  resolveIconPath?: ((appearance: "light" | "dark") => string | null | undefined) | undefined;
  shouldUseDarkColors?: (() => boolean) | undefined;
  focusMainWindow?: (() => void) | undefined;
  relaunchApp?: (() => void) | undefined;
  onStateChange?: ((state: SystemPermissionGuideState) => void) | undefined;
  onPermissionsChanged?: ((snapshot: SystemPermissionsSnapshot) => void) | undefined;
  spawnProcess?: typeof nodeSpawn | undefined;
}

export interface MacPermissionGuideController {
  isAvailable(): boolean;
  getBinaryPath(): string | null;
  getState(): SystemPermissionGuideState;
  open(opts: SystemPermissionGuideOpenOptions): Promise<boolean>;
  close(): Promise<boolean>;
  dispose(): void;
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolvePermissionGuideBinaryPath(opts: {
  platform?: NodeJS.Platform | undefined;
  resourcesPath?: string | undefined;
  mainDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): string | null {
  if ((opts.platform ?? process.platform) !== "darwin") return null;
  const env = opts.env ?? process.env;
  const candidates: string[] = [];
  const envOverride = env.RAMULUS_PERMISSION_GUIDE_BIN?.trim();
  if (envOverride) {
    candidates.push(resolve(envOverride));
  }
  if (opts.resourcesPath) {
    candidates.push(join(opts.resourcesPath, "bin", "ramulus-permission-guide"));
  }
  const baseDir = opts.mainDir ?? import.meta.dirname;
  candidates.push(
    resolve(baseDir, "../bin/ramulus-permission-guide"),
    resolve(baseDir, "../../out/bin/ramulus-permission-guide"),
    resolve(baseDir, "../../resources/bin/ramulus-permission-guide"),
  );
  for (const candidate of candidates) {
    if (existsSync(candidate) && isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isDragSupportedPane(id: unknown): id is SystemPermissionId {
  return isSystemPermissionId(id) && DRAG_SUPPORTED_SET.has(id);
}

function sanitizeHexColor(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : undefined;
}

function sanitizeCopy(raw: unknown): SystemPermissionGuideCopy | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const str = (key: string): string | null =>
    typeof obj[key] === "string" ? (obj[key] as string).slice(0, 240) : null;
  const paneLabelsRaw = obj.paneLabels;
  const paneLabels: Partial<Record<SystemPermissionId, string>> = {};
  if (paneLabelsRaw && typeof paneLabelsRaw === "object" && !Array.isArray(paneLabelsRaw)) {
    for (const id of MACOS_DRAG_SUPPORTED_PERMISSIONS) {
      const label = (paneLabelsRaw as Record<string, unknown>)[id];
      if (typeof label === "string" && label.trim()) {
        paneLabels[id] = label.trim().slice(0, 80);
      }
    }
  }
  const requiredFields = [
    "waitingSettings",
    "instruction",
    "instructionDragging",
    "instructionDropped",
    "instructionGranted",
    "instructionAllGranted",
    "dragHint",
    "dragBadge",
    "draggingHint",
    "droppedHint",
    "grantedHint",
    "relaunchHint",
    "relaunchButton",
    "nextButton",
    "doneButton",
    "revealTooltip",
    "focusSettingsTooltip",
    "closeTooltip",
    "fallbackHint",
    "devBadge",
  ] as const;
  const result: Record<string, unknown> = { paneLabels };
  for (const key of requiredFields) {
    const value = str(key);
    if (value === null) return undefined;
    result[key] = value;
  }
  return result as unknown as SystemPermissionGuideCopy;
}

function normalizeQueue(pane: SystemPermissionId, rawQueue?: readonly SystemPermissionId[]): SystemPermissionId[] {
  const out: SystemPermissionId[] = [];
  for (const item of rawQueue ?? []) {
    if (isDragSupportedPane(item) && !out.includes(item)) {
      out.push(item);
    }
  }
  if (!out.includes(pane)) {
    out.unshift(pane);
  }
  return out;
}

function statusesRecordFromSnapshot(snapshot: SystemPermissionsSnapshot): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of snapshot.permissions) {
    if (DRAG_SUPPORTED_SET.has(entry.id)) {
      out[entry.id] = entry.status;
    }
  }
  return out;
}

function statusesEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function createMacPermissionGuideController(deps: MacPermissionGuideDeps): MacPermissionGuideController {
  const platform = deps.platform ?? process.platform;
  const spawnFn = deps.spawnProcess ?? nodeSpawn;

  let child: ChildProcess | null = null;
  let stdoutBuffer = "";
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let fastPollUntil = 0;
  let pollInFlight = false;
  let disposed = false;

  let active = false;
  let activePane: SystemPermissionId | null = null;
  let phase: SystemPermissionGuidePhase = "idle";
  let queue: SystemPermissionId[] = [];
  let lastStatuses: Record<string, string> = {};
  let lastCopy: SystemPermissionGuideCopy | undefined;
  let lastAppearance: "light" | "dark" = "light";
  let lastAccentHex: string | undefined;

  function getBinaryPath(): string | null {
    return resolvePermissionGuideBinaryPath({
      platform,
      resourcesPath: deps.resourcesPath,
      mainDir: deps.mainDir,
      env: deps.env,
    });
  }

  function isAvailable(): boolean {
    return platform === "darwin" && Boolean(getBinaryPath()) && Boolean(deps.systemPermissions.getAppBundlePath());
  }

  function getState(): SystemPermissionGuideState {
    return {
      active,
      pane: activePane,
      phase,
      queue: [...queue],
    };
  }

  function emitState(): void {
    deps.onStateChange?.(getState());
  }

  function stopPolling(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    fastPollUntil = 0;
  }

  function terminateHelper(sendCloseFirst: boolean): void {
    const proc = child;
    if (!proc) return;
    child = null;
    if (sendCloseFirst && !proc.killed && proc.stdin && !proc.stdin.destroyed) {
      try {
        proc.stdin.write(`${JSON.stringify({ type: "close" })}\n`);
      } catch {
        // Ignore stream write errors during shutdown.
      }
    }
    try {
      proc.stdin?.end();
    } catch {
      // Ignore stream close errors during shutdown.
    }
    setTimeout(() => {
      if (proc.exitCode === null && !proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {
          // Ignore already-exited helper.
        }
      }
    }, 400).unref?.();
  }

  function sendCommand(payload: Record<string, unknown>): boolean {
    if (!child || child.killed || !child.stdin || child.stdin.destroyed) return false;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function scheduleNextPoll(): void {
    if (disposed || !active) return;
    if (pollTimer !== null) clearTimeout(pollTimer);
    const delay = Date.now() < fastPollUntil ? FAST_POLL_MS : NORMAL_POLL_MS;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollPermissionsOnce();
    }, delay);
  }

  async function pollPermissionsOnce(): Promise<void> {
    if (disposed || !active) return;
    if (pollInFlight) {
      scheduleNextPoll();
      return;
    }
    pollInFlight = true;
    try {
      const snap = await deps.systemPermissions.inspect();
      if (disposed || !active) return;
      const nextStatuses = statusesRecordFromSnapshot(snap);
      const changed = !statusesEqual(lastStatuses, nextStatuses);
      lastStatuses = nextStatuses;
      if (changed) {
        sendCommand({
          type: "update",
          statuses: nextStatuses,
        });
        if (activePane && nextStatuses[activePane] === "granted" && phase !== "granted") {
          phase = "granted";
          emitState();
        }
        deps.onPermissionsChanged?.(snap);
      }
    } catch {
      // Ignore transient inspection errors while polling.
    } finally {
      pollInFlight = false;
      scheduleNextPoll();
    }
  }

  function handleHelperEvent(msg: Record<string, unknown>): void {
    const type = typeof msg.type === "string" ? msg.type : "";
    switch (type) {
      case "tracking": {
        if (!active) return;
        const granted = Boolean(activePane && lastStatuses[activePane] === "granted");
        phase = granted ? "granted" : "ready";
        emitState();
        break;
      }
      case "drag_started": {
        if (!active) return;
        phase = "dragging";
        emitState();
        break;
      }
      case "drop_accepted": {
        if (!active) return;
        phase = "dropped";
        fastPollUntil = Date.now() + FAST_POLL_BURST_MS;
        emitState();
        void pollPermissionsOnce();
        break;
      }
      case "drop_cancelled": {
        if (!active) return;
        phase = activePane && lastStatuses[activePane] === "granted" ? "granted" : "ready";
        emitState();
        break;
      }
      case "select_pane": {
        const nextPane = msg.pane;
        if (!active || !isDragSupportedPane(nextPane)) return;
        activePane = nextPane;
        if (!queue.includes(nextPane)) queue = [...queue, nextPane];
        phase = lastStatuses[nextPane] === "granted" ? "granted" : "ready";
        emitState();
        void deps.systemPermissions.openSettings(nextPane).catch(() => {});
        sendCommand({
          type: "update",
          pane: nextPane,
          queue,
          statuses: lastStatuses,
        });
        break;
      }
      case "reopen_settings": {
        const pane = isDragSupportedPane(msg.pane) ? msg.pane : activePane;
        if (pane) {
          void deps.systemPermissions.openSettings(pane).catch(() => {});
        }
        break;
      }
      case "reveal_in_finder": {
        deps.systemPermissions.revealAppBundle();
        break;
      }
      case "relaunch_app": {
        stopPolling();
        deps.relaunchApp?.();
        break;
      }
      case "return_to_app": {
        deps.focusMainWindow?.();
        break;
      }
      case "closed": {
        const reason = typeof msg.reason === "string" ? msg.reason : "user";
        stopPolling();
        const wasActive = active;
        active = false;
        activePane = null;
        phase = "idle";
        queue = [];
        if (wasActive) {
          emitState();
          if (reason === "user") {
            deps.focusMainWindow?.();
          }
        }
        terminateHelper(false);
        break;
      }
      default:
        break;
    }
  }

  function ensureHelperRunning(): boolean {
    if (child && !child.killed && child.exitCode === null) return true;
    const binPath = getBinaryPath();
    if (!binPath) return false;
    stdoutBuffer = "";
    const spawned = spawnFn(binPath, [], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    child = spawned;
    spawned.stdout?.setEncoding("utf8");
    spawned.stdout?.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let idx = stdoutBuffer.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuffer.slice(0, idx).trim();
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              handleHelperEvent(parsed as Record<string, unknown>);
            }
          } catch {
            // Ignore malformed helper output lines.
          }
        }
        idx = stdoutBuffer.indexOf("\n");
      }
    });
    const onTerminate = () => {
      if (child === spawned) {
        child = null;
      }
      stopPolling();
      if (active) {
        active = false;
        activePane = null;
        phase = "idle";
        queue = [];
        emitState();
      }
    };
    spawned.on("exit", onTerminate);
    spawned.on("error", onTerminate);
    return true;
  }

  async function open(opts: SystemPermissionGuideOpenOptions): Promise<boolean> {
    if (disposed || !isSystemPermissionId(opts.pane)) {
      throw new Error("Invalid system privacy pane");
    }
    if (!isDragSupportedPane(opts.pane) || !isAvailable()) {
      return deps.systemPermissions.openSettings(opts.pane);
    }

    const snap = await deps.systemPermissions.inspect();
    const bundlePath = deps.systemPermissions.getAppBundlePath();
    if (!bundlePath) {
      return deps.systemPermissions.openSettings(opts.pane);
    }

    const openedSettings = await deps.systemPermissions.openSettings(opts.pane);
    if (!openedSettings) return false;

    if (!ensureHelperRunning()) {
      return true;
    }

    const appearance: "light" | "dark" =
      opts.appearance === "dark" || opts.appearance === "light"
        ? opts.appearance
        : deps.shouldUseDarkColors?.()
          ? "dark"
          : "light";
    const accentHex = sanitizeHexColor(opts.accentHex) ?? lastAccentHex;
    const copy = sanitizeCopy(opts.copy) ?? lastCopy;
    lastAppearance = appearance;
    lastAccentHex = accentHex;
    lastCopy = copy;

    const nextQueue = normalizeQueue(opts.pane, opts.queue);
    const statuses = statusesRecordFromSnapshot(snap);
    lastStatuses = statuses;
    active = true;
    activePane = opts.pane;
    queue = nextQueue;
    phase = statuses[opts.pane] === "granted" ? "granted" : "waiting_settings";
    emitState();

    const bundleName = snap.dragTarget?.bundleName ?? (basename(bundlePath) || "Ramulus.app");
    const iconPath = deps.resolveIconPath?.(lastAppearance) ?? undefined;
    sendCommand({
      type: "show",
      pane: opts.pane,
      queue: nextQueue,
      statuses,
      appPath: bundlePath,
      appName: bundleName.replace(/\.app$/iu, ""),
      bundleName,
      ...(iconPath ? { iconPath } : {}),
      appearance: lastAppearance,
      ...(accentHex ? { accentHex } : {}),
      isDevBundle: !deps.isPackaged,
      ...(copy ? { copy } : {}),
    });

    scheduleNextPoll();
    return true;
  }

  async function close(): Promise<boolean> {
    stopPolling();
    const wasActive = active;
    active = false;
    activePane = null;
    phase = "idle";
    queue = [];
    if (wasActive) emitState();
    if (!child || child.killed) return wasActive;
    terminateHelper(true);
    return true;
  }

  function dispose(): void {
    disposed = true;
    stopPolling();
    terminateHelper(true);
  }

  return {
    isAvailable,
    getBinaryPath,
    getState,
    open,
    close,
    dispose,
  };
}
