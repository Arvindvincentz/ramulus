import type { Locale } from "@ramulus/i18n/runtime";
import type { DesktopShellPreferences, DesktopUpdateStatus } from "@ramulus/workbench-ui";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";

type UpdatePolicy = Pick<DesktopShellPreferences, "updateChannel" | "updateMode" | "updatePausedUntil">;

const HOUR = 60 * 60 * 1000;
const STARTUP_DELAY = 60_000;
const RETRY_DELAY = 15 * 60_000;

export interface DesktopUpdateHistory {
  checkedAt?: number;
  channel?: UpdatePolicy["updateChannel"];
  // Revalidate a pending release on relaunch. Never trust disk metadata to start a download.
  pending?: string;
  reviewed?: string;
  dismissed?: string;
}

export interface ElectronAutoUpdaterLike {
  channel?: string | null;
  allowPrerelease?: boolean;
  allowDowngrade?: boolean;
  autoDownload?: boolean;
  autoInstallOnAppQuit?: boolean;
  autoRunAppAfterInstall?: boolean;
  on(event: string, listener: (...args: unknown[]) => void): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface DesktopUpdaterOptions {
  isPackaged: boolean;
  hasUpdateFeed?: boolean;
  currentVersion: string;
  initialPolicy?: UpdatePolicy;
  platform?: NodeJS.Platform;
  history?: DesktopUpdateHistory;
  saveHistory?: (history: DesktopUpdateHistory) => void;
  getLocale?: () => Locale;
  onStatusChange?: (status: DesktopUpdateStatus) => void;
  onBeforeInstall?: () => void;
  onInstallFailed?: () => void;
  loadAutoUpdater?: () => Promise<ElectronAutoUpdaterLike | null>;
}

async function loadAutoUpdater(): Promise<ElectronAutoUpdaterLike> {
  const { autoUpdater } = await import("electron-updater");
  return autoUpdater;
}

export function createDesktopUpdaterController(options: DesktopUpdaterOptions) {
  const copy = () => DESKTOP_MISC_COPY[normalizeDesktopLocale(options.getLocale?.())];
  const history = { ...options.history };
  const currentVersion = options.currentVersion || "0.0.0";
  const canUpdate = options.isPackaged && options.hasUpdateFeed !== false;
  const platform = options.platform ?? process.platform;
  let policy = options.initialPolicy ?? { updateChannel: "stable" };
  let state: DesktopUpdateStatus = {
    state: canUpdate ? "idle" : "unsupported",
    currentVersion,
    channel: policy.updateChannel,
    message: canUpdate ? null : options.isPackaged ? copy().updaterUnconfigured : copy().updaterUnpackaged,
  };
  let updater: ElectronAutoUpdaterLike | null = null;
  let updaterPromise: Promise<ElectronAutoUpdaterLike | null> | undefined;
  let work: Promise<DesktopUpdateStatus> | null = null;
  let generation = 0;
  let activeGeneration: number | undefined;
  let offer: Partial<DesktopUpdateStatus> | undefined;
  let retryAt: number | undefined;
  let restorePending = history.pending?.startsWith(`${policy.updateChannel}:`) ?? false;
  let manualRequest = false;
  let installing = false;
  let startedAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const pausedUntil = () => policy.updatePausedUntil ?? 0;
  const mode = () => policy.updateMode ?? "notify";
  const autoInstall = () => mode() === "auto" && pausedUntil() <= Date.now();
  const candidateKey = () => `${state.channel}:${state.availableVersion}`;
  const dismissed = () => history.dismissed === `${candidateKey()}:${state.urgency}`;
  const installWhenQuitting = () => state.state === "downloaded" && autoInstall() && !dismissed();

  function status(): DesktopUpdateStatus {
    const shouldNotify =
      (state.state === "available" || state.state === "downloaded" || state.state === "downloading") &&
      !dismissed() &&
      mode() !== "manual" &&
      pausedUntil() <= Date.now();
    return {
      ...state,
      shouldNotify,
      ...(installWhenQuitting() ? { installOnQuit: true } : {}),
      ...(history.checkedAt && history.channel === policy.updateChannel ? { checkedAt: history.checkedAt } : {}),
    };
  }

  function publish(): void {
    try {
      options.onStatusChange?.(status());
    } catch {
      // The renderer or tray can disappear while an update is running.
    }
    schedule();
  }

  function setStatus(nextState: DesktopUpdateStatus["state"], fields?: Partial<DesktopUpdateStatus>): void {
    state = { state: nextState, currentVersion, channel: policy.updateChannel, ...fields };
    publish();
  }

  function reportError(error: unknown): void {
    if (installing) {
      installing = false;
      options.onInstallFailed?.();
    }
    if (activeGeneration !== undefined && generation !== activeGeneration) return;
    if (state.state === "downloading") {
      // Retain the exact offer for an explicit retry. No automatic transfer after an error.
      history.reviewed = candidateKey();
      options.saveHistory?.(history);
      setStatus("available", {
        ...state,
        state: "available",
        transfer: null,
        progressPercent: null,
        downloadFailed: true,
      });
      return;
    }
    retryAt = Date.now() + RETRY_DELAY;
    const message = (error instanceof Error ? error.message : copy().updaterCheckFailed).replace(/\s+/g, " ").trim();
    setStatus("error", { message: message.slice(0, 240) || copy().updaterCheckFailed });
  }

  function nextCheck(): number {
    if (
      startedAt === undefined ||
      mode() === "manual" ||
      work ||
      installing ||
      state.state === "unsupported" ||
      state.state === "downloaded"
    )
      return Infinity;
    const interval = (policy.updateChannel === "beta" ? 2 : 4) * HOUR;
    const lastCheck = history.channel === policy.updateChannel ? history.checkedAt : undefined;
    const due = retryAt ?? (restorePending ? 0 : (lastCheck ?? 0) + interval);
    return Math.max(startedAt + STARTUP_DELAY, due, pausedUntil());
  }

  function schedule(): void {
    clearTimeout(timer);
    if (startedAt === undefined) return;
    const now = Date.now();
    const at = Math.min(nextCheck(), pausedUntil() > now ? pausedUntil() : Infinity);
    if (!Number.isFinite(at)) return;
    timer = setTimeout(
      () => {
        if (nextCheck() <= Date.now()) void check(false);
        else publish();
      },
      Math.max(at - now, 0),
    );
    timer.unref();
  }

  function bind(autoUpdater: ElectronAutoUpdaterLike): ElectronAutoUpdaterLike {
    updater = autoUpdater;
    updater.autoDownload = false;
    // Read the current policy on quit. On macOS this also keeps downloads out of native staging until install.
    updater.autoInstallOnAppQuit = false;
    updater.on("update-available", (raw) => {
      const info = raw as {
        version?: string;
        releaseName?: string;
        ramulusSummary?: string;
        files?: { url: string; size?: number }[];
      } | null;
      if (
        activeGeneration !== generation ||
        state.state !== "checking" ||
        !info?.version ||
        typeof info.version !== "string"
      )
        return;
      const size =
        info.files?.length === 1
          ? info.files[0]?.size
          : info.files?.find((file) => file.url.endsWith(`-${process.arch}.zip`))?.size;
      offer = {
        availableVersion: info.version,
        ...(size && Number.isSafeInteger(size) && size > 0 ? { downloadBytes: size } : {}),
        ...(typeof info.ramulusSummary === "string"
          ? { releaseSummary: info.ramulusSummary.trim().slice(0, 160) }
          : {}),
        urgency:
          typeof info.releaseName === "string" && info.releaseName.startsWith("[important] ") ? "important" : "normal",
      };
    });
    updater.on("download-progress", (raw) => {
      if (activeGeneration !== generation || state.state !== "downloading") return;
      const { percent, total, transferred, bytesPerSecond } = (raw ?? {}) as Partial<
        Record<"percent" | "total" | "transferred" | "bytesPerSecond", number>
      >;
      if (typeof percent !== "number" || !Number.isFinite(percent)) return;
      const progressPercent = Math.max(0, Math.min(100, Math.round(percent)));
      // Differential downloads can transfer fewer bytes than the release archive.
      const transfer =
        typeof total === "number" &&
        Number.isSafeInteger(total) &&
        total > 0 &&
        typeof transferred === "number" &&
        Number.isSafeInteger(transferred) &&
        transferred >= 0 &&
        transferred <= total
          ? {
              total,
              transferred,
              ...(bytesPerSecond && Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? { bytesPerSecond } : {}),
            }
          : null;
      if (progressPercent !== state.progressPercent || transfer?.transferred !== state.transfer?.transferred) {
        setStatus("downloading", { ...state, state: "downloading", progressPercent, transfer });
      }
    });
    updater.on("error", (error) => {
      // An in-flight check/download reports its rejection below. Native install errors arrive separately.
      if (!work || installing) reportError(error);
    });
    return updater;
  }

  // Serialize checks and transfers. electron-updater keeps only the last provider/offer.
  function run(task: () => Promise<void>): Promise<DesktopUpdateStatus> {
    activeGeneration = generation;
    work = Promise.resolve()
      .then(task)
      .catch(reportError)
      .then(status)
      .finally(() => {
        work = null;
        activeGeneration = undefined;
        manualRequest = false;
        schedule();
      });
    return work;
  }

  async function transfer(loaded: ElectronAutoUpdaterLike) {
    if (activeGeneration !== generation || !state.availableVersion) return;
    setStatus("downloading", { ...state, state: "downloading", downloadFailed: false, progressPercent: 0 });
    await loaded.downloadUpdate();
    if (activeGeneration !== generation) return;
    setStatus("downloaded", { ...state, state: "downloaded", progressPercent: 100, transfer: null });
  }

  function download(channel: string, version: string) {
    const loaded = updater;
    if (
      work ||
      installing ||
      !loaded ||
      state.state !== "available" ||
      channel !== state.channel ||
      version !== state.availableVersion
    )
      return Promise.resolve(status());
    delete history.dismissed;
    options.saveHistory?.(history);
    return run(() => transfer(loaded));
  }

  async function check(manual = true): Promise<DesktopUpdateStatus> {
    if (!canUpdate || installing || state.state === "downloaded") return status();
    if (work) {
      if (activeGeneration === generation) manualRequest ||= manual;
      else if (manual) {
        await work;
        return check();
      }
      return work;
    }
    manualRequest = manual;
    return run(async () => {
      if (activeGeneration !== generation) return;
      offer = undefined;
      setStatus("checking");
      updaterPromise ??= (options.loadAutoUpdater ?? loadAutoUpdater)()
        .then((loaded) => loaded && bind(loaded))
        .catch((error) => {
          updaterPromise = undefined;
          throw error;
        });
      const loaded = await updaterPromise;
      if (activeGeneration !== generation) return;
      if (!loaded) {
        setStatus("unsupported", { message: copy().updaterUnconfigured });
        return;
      }
      loaded.channel = policy.updateChannel === "beta" ? "beta" : "latest";
      loaded.allowPrerelease = policy.updateChannel === "beta";
      loaded.allowDowngrade = false;
      const result = await loaded.checkForUpdates();
      if (activeGeneration !== generation) return;
      if (result === null) {
        setStatus("unsupported", { message: copy().updaterUnconfigured });
        return;
      }
      restorePending = false;
      retryAt = undefined;
      history.checkedAt = Date.now();
      history.channel = policy.updateChannel;
      const found = offer as Partial<DesktopUpdateStatus> | undefined;
      if (!found) {
        delete history.pending;
        options.saveHistory?.(history);
        setStatus("not_available");
        return;
      }
      const key = `${policy.updateChannel}:${found.availableVersion}`;
      history.pending = key;
      if (manualRequest) history.reviewed = key;
      options.saveHistory?.(history);
      state = { state: "available", currentVersion, channel: policy.updateChannel, ...found };
      if (!manualRequest && autoInstall() && !dismissed() && history.reviewed !== key) await transfer(loaded);
      else publish();
    });
  }

  function install(relaunch: boolean): boolean {
    if (!updater || state.state !== "downloaded" || work || installing) return false;
    try {
      installing = true;
      updater.autoRunAppAfterInstall = relaunch;
      options.onBeforeInstall?.();
      updater.quitAndInstall(platform === "win32", relaunch);
      return installing;
    } catch (error) {
      reportError(error);
      return false;
    }
  }

  return {
    status,
    check: () => check(),
    download,
    start() {
      if (!canUpdate || startedAt !== undefined) return;
      startedAt = Date.now();
      schedule();
    },
    stop() {
      startedAt = undefined;
      clearTimeout(timer);
    },
    setPolicy(next: UpdatePolicy) {
      const channelChanged = next.updateChannel !== policy.updateChannel;
      policy = next;
      if (channelChanged && state.state !== "unsupported") {
        generation++;
        retryAt = undefined;
        restorePending = true;
        setStatus("idle");
      } else setStatus(state.state, { ...state, channel: next.updateChannel });
    },
    dismiss() {
      if (state.state !== "downloaded" && state.state !== "available") return status();
      history.dismissed = `${candidateKey()}:${state.urgency}`;
      options.saveHistory?.(history);
      publish();
      return status();
    },
    install: () => install(true),
    installOnQuit(): boolean {
      return installWhenQuitting() && install(false);
    },
  };
}
