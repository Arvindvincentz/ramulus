import { rm } from "node:fs/promises";
import { basename } from "node:path";
import type { Locale } from "@ramulus/i18n/runtime";
import type {
  DesktopShellPreferences,
  DesktopUpdateStatus,
  DesktopUpgradeAttempt,
  DesktopUpgradeHostHealth,
} from "@ramulus/workbench-ui";
import { compareNightlyVersions, type DesktopDistribution } from "./distribution.ts";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";
import { downloadNightlyPackage, NightlyDownloadError } from "./nightly-download.ts";
import { NightlyPartial } from "./nightly-partial.ts";
import {
  fetchNightlyManifest as fetchManifest,
  NIGHTLY_DESKTOP_APP_ID,
  NIGHTLY_FEED_URL,
  type NightlyManifest,
  type NightlyManifestAsset,
  type NightlyUpdateTarget,
  resolveNightlyUpdateTarget,
  selectNightlyDesktopAsset,
  validateNightlyUpdateInfo,
  verifyNightlyUpdateFile,
} from "./nightly-updates.ts";
import { classifyDesktopUpgradeAttempt, isSafeDesktopBuildSha, isSafeDesktopUpdateDigest } from "./update-install.ts";

type UpdatePolicy = Pick<DesktopShellPreferences, "updateChannel" | "updateMode" | "updatePausedUntil">;
type DesktopUpdateChannel = DesktopUpdateStatus["channel"] | "nightly";
type DesktopRuntimeUpdateStatus = Omit<DesktopUpdateStatus, "channel"> & { channel: DesktopUpdateChannel };
type DesktopUpdateOffer = Partial<Omit<DesktopRuntimeUpdateStatus, "availableVersion">> & { availableVersion: string };

const HOUR = 60 * 60 * 1000;
const STARTUP_DELAY = 60_000;
const RETRY_DELAY = 15 * 60_000;
const NIGHTLY_STARTUP_DELAY = 10_000;
const NIGHTLY_INTERVAL = 15 * 60_000;
const NIGHTLY_RETRY_DELAY = 2 * 60_000;
const NIGHTLY_RESUME_COOLDOWN = 60_000;
const INSTALL_REVALIDATION_TTL = 30_000;

export interface DesktopUpdateHistory {
  checkedAt?: number;
  channel?: DesktopUpdateChannel;
  // Revalidate a pending release on relaunch. Never trust disk metadata to start a download.
  pending?: string;
  reviewed?: string;
  dismissed?: string;
  installAttempt?: DesktopUpgradeAttempt;
}

export interface ElectronAutoUpdaterLike {
  readonly netSession?: Electron.Session;
  channel?: string | null;
  allowPrerelease?: boolean;
  allowDowngrade?: boolean;
  autoDownload?: boolean;
  autoInstallOnAppQuit?: boolean;
  autoRunAppAfterInstall?: boolean;
  disableDifferentialDownload?: boolean;
  setFeedURL?(options: { provider: "generic"; url: string; channel: string }): void;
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
  arch?: string;
  isArm64Mac?: boolean;
  buildSha?: string;
  glibc?: boolean;
  distribution?: DesktopDistribution;
  nightlyTarget?: NightlyUpdateTarget | null;
  nightlyPartialDirectory?: string;
  fetchNightlyManifest?: (target: NightlyUpdateTarget) => Promise<NightlyManifest>;
  verifyNightlyFile?: (path: string, asset: NightlyManifestAsset) => Promise<void>;
  appId?: string;
  currentExecutable?: string;
  history?: DesktopUpdateHistory;
  saveHistory?: (history: DesktopUpdateHistory) => boolean | void;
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function currentRuntimeUsesGlibc(): boolean {
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: unknown } } | undefined;
    return Boolean(report?.header?.glibcVersionRuntime);
  } catch {
    return false;
  }
}

function downloadedPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function hasImportantReleaseMarker(...values: unknown[]): boolean {
  return values.some((value) => typeof value === "string" && value.startsWith("[important] "));
}

function metadataSummary(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) continue;
    const summary = value.replace(/^\[important\] /, "").trim();
    return summary ? summary.slice(0, 160) : undefined;
  }
  return undefined;
}

export function createDesktopUpdaterController(options: DesktopUpdaterOptions) {
  const copy = () => DESKTOP_MISC_COPY[normalizeDesktopLocale(options.getLocale?.())];
  const history = { ...options.history };
  const currentVersion = options.currentVersion || "0.0.0";
  let policy = options.initialPolicy ?? { updateChannel: "stable" };
  const distribution = options.distribution ?? policy.updateChannel;
  const channel = (): DesktopUpdateChannel => (distribution === "nightly" ? "nightly" : policy.updateChannel);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const isArm64Mac = platform === "darwin" && (options.isArm64Mac === true || arch === "arm64");
  const nightlyTarget =
    distribution === "nightly"
      ? (options.nightlyTarget ??
        resolveNightlyUpdateTarget(platform, arch, options.glibc ?? currentRuntimeUsesGlibc(), isArm64Mac))
      : null;
  const canUpdate =
    options.isPackaged && options.hasUpdateFeed !== false && (distribution !== "nightly" || nightlyTarget !== null);
  // The executing slice identifies this installation. Rosetta may target a different slice on restart.
  const currentArchitecture = resolveNightlyUpdateTarget(
    platform,
    arch,
    options.glibc ?? currentRuntimeUsesGlibc(),
  )?.target;
  let startupAttemptNeedsHostHealth = false;
  if (distribution === "nightly" && history.installAttempt?.result === "pending") {
    startupAttemptNeedsHostHealth = true;
    const attempt = classifyDesktopUpgradeAttempt(
      history.installAttempt,
      isSafeDesktopBuildSha(options.buildSha) && currentArchitecture
        ? {
            version: currentVersion,
            sha: options.buildSha,
            channel: "nightly",
            architecture: currentArchitecture,
          }
        : {},
    );
    history.installAttempt = attempt;
    if (attempt.result === "success") {
      delete history.pending;
      delete history.reviewed;
    } else {
      // Do not let scheduled checks restart a package that failed to take effect.
      history.reviewed = `${attempt.target.channel}:${attempt.target.version}`;
    }
    options.saveHistory?.(history);
  }
  let state: DesktopRuntimeUpdateStatus = {
    state: canUpdate ? "idle" : "unsupported",
    currentVersion,
    channel: channel(),
    message: canUpdate ? null : options.isPackaged ? copy().updaterUnconfigured : copy().updaterUnpackaged,
  };
  let updater: ElectronAutoUpdaterLike | null = null;
  let updaterPromise: Promise<ElectronAutoUpdaterLike | null> | undefined;
  let work: Promise<DesktopRuntimeUpdateStatus> | null = null;
  let generation = 0;
  let activeGeneration: number | undefined;
  let offer: DesktopUpdateOffer | undefined;
  let nightlyManifest: NightlyManifest | undefined;
  let nightlyAsset: NightlyManifestAsset | undefined;
  let partial: NightlyPartial | undefined;
  let replayed = 0;
  let nightlyOfferError: unknown;
  let downloadedUpdateFiles: string[] = [];
  let downloadedUpdateAsset: NightlyManifestAsset | undefined;
  let validatedInstallVersion: string | undefined;
  let validatedInstallUntil = 0;
  let retryAt: number | undefined;
  let lastAttemptAt: number | undefined;
  let validating = false;
  let restorePending = history.pending?.startsWith(`${channel()}:`) ?? false;
  let manualRequest = false;
  let quietTransfer = false;
  let installing = false;
  let startedAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const pausedUntil = () => policy.updatePausedUntil ?? 0;
  const mode = () => policy.updateMode ?? "notify";
  const autoInstall = () => mode() === "auto" && pausedUntil() <= Date.now();
  const candidateKey = () => `${state.channel}:${state.availableVersion}`;
  const dismissed = () => history.dismissed === `${candidateKey()}:${state.urgency}`;
  const installWhenQuitting = () => state.state === "downloaded" && autoInstall() && !dismissed() && !installing;

  function status(): DesktopRuntimeUpdateStatus {
    const shouldNotify =
      (state.state === "available" || state.state === "downloaded" || state.state === "downloading") &&
      !(state.state === "downloading" && quietTransfer) &&
      !dismissed() &&
      mode() !== "manual" &&
      pausedUntil() <= Date.now();
    return {
      ...state,
      ...(history.installAttempt
        ? {
            upgradeAttempt: {
              ...history.installAttempt,
              ...(history.installAttempt.result === "unchanged"
                ? { message: copy().updaterInstallUnchanged }
                : history.installAttempt.result === "unexpected"
                  ? { message: copy().updaterInstallUnexpected }
                  : history.installAttempt.result === "unknown"
                    ? { message: copy().updaterInstallUnknown }
                    : {}),
            },
          }
        : {}),
      shouldNotify,
      ...(installWhenQuitting() ? { installOnQuit: true } : {}),
      ...(history.checkedAt && history.channel === channel() ? { checkedAt: history.checkedAt } : {}),
    };
  }

  function publish(): void {
    try {
      options.onStatusChange?.(status() as DesktopUpdateStatus);
    } catch {
      // The renderer or tray can disappear while an update is running.
    }
    schedule();
  }

  function setStatus(
    nextState: DesktopRuntimeUpdateStatus["state"],
    fields?: Partial<DesktopRuntimeUpdateStatus>,
  ): void {
    state = { state: nextState, currentVersion, channel: channel(), ...fields };
    publish();
  }

  async function discardDownloadedFiles(): Promise<void> {
    const paths = downloadedUpdateFiles.splice(0);
    downloadedUpdateAsset = undefined;
    for (const path of paths) await rm(path, { force: true }).catch(() => {});
  }

  function savedTransfer() {
    return partial?.bytes && nightlyAsset ? { transferred: partial.bytes, total: nightlyAsset.size } : null;
  }

  function reportError(error: unknown): void {
    if (installing) {
      installing = false;
      if (history.installAttempt?.result === "pending") {
        history.installAttempt = { ...history.installAttempt, result: "unknown", completedAt: Date.now() };
        history.reviewed = `${history.installAttempt.target.channel}:${history.installAttempt.target.version}`;
        options.saveHistory?.(history);
      }
      options.onInstallFailed?.();
    }
    if (activeGeneration !== undefined && generation !== activeGeneration) return;
    if (state.state === "downloading") {
      // Retain the exact offer for an explicit retry. No automatic transfer after an error.
      history.reviewed = candidateKey();
      options.saveHistory?.(history);
      const downloadFailure =
        error instanceof NightlyDownloadError
          ? error.kind
          : state.downloadPhase === "verifying" ||
              (distribution === "nightly" && asRecord(error)?.code === "ERR_CHECKSUM_MISMATCH")
            ? "verification"
            : null;
      setStatus("available", {
        ...state,
        state: "available",
        transfer: downloadFailure === "network" ? savedTransfer() : null,
        progressPercent: null,
        downloadFailed: true,
        downloadPhase: null,
        downloadFailure,
        ...(downloadFailure === "unavailable" ? { message: copy().updaterWithdrawn } : {}),
      });
      return;
    }
    retryAt = Date.now() + (distribution === "nightly" ? NIGHTLY_RETRY_DELAY : RETRY_DELAY);
    const message = (error instanceof Error ? error.message : copy().updaterCheckFailed).replace(/\s+/g, " ").trim();
    const detail = message.slice(0, 240) || copy().updaterCheckFailed;
    if (distribution === "nightly" && state.state === "downloaded" && work && downloadedUpdateAsset) {
      setStatus("downloaded", { ...state, message: detail });
    } else setStatus("error", { message: detail });
  }

  function nextCheck(): number {
    if (
      startedAt === undefined ||
      mode() === "manual" ||
      work ||
      validating ||
      installing ||
      state.state === "unsupported" ||
      (state.state === "downloaded" && distribution !== "nightly")
    )
      return Infinity;
    if (distribution === "nightly") {
      const due = retryAt ?? (lastAttemptAt === undefined ? 0 : lastAttemptAt + NIGHTLY_INTERVAL);
      return Math.max(startedAt + NIGHTLY_STARTUP_DELAY, due, pausedUntil());
    }
    const interval = channel() === "beta" ? 2 * HOUR : 4 * HOUR;
    const lastCheck = history.channel === channel() ? history.checkedAt : undefined;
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
    updater.autoInstallOnAppQuit = false;
    updater.on("update-available", (raw) => {
      const info = asRecord(raw);
      if (activeGeneration !== generation || state.state !== "checking" || !info || typeof info.version !== "string")
        return;
      if (distribution === "nightly") {
        try {
          if (!nightlyManifest || !nightlyTarget) throw new Error("Nightly update manifest was not verified");
          const asset = validateNightlyUpdateInfo(info, nightlyManifest, nightlyTarget);
          if (compareNightlyVersions(currentVersion, info.version) !== -1) {
            throw new Error("Nightly updater offered a non-newer version");
          }
          nightlyAsset = asset;
          const releaseSummary = metadataSummary(info.ramulusSummary, nightlyManifest.summary);
          offer = {
            availableVersion: info.version,
            downloadBytes: asset.size,
            ...(releaseSummary ? { releaseSummary } : {}),
            availableBuildSha: nightlyManifest.sha,
            urgency: hasImportantReleaseMarker(info.releaseName, info.ramulusSummary, nightlyManifest.summary)
              ? "important"
              : "normal",
          };
        } catch (error) {
          nightlyOfferError = error;
          offer = undefined;
        }
        return;
      }
      const files = Array.isArray(info.files) ? (info.files as { url?: string; size?: number }[]) : [];
      const size =
        files.length === 1
          ? files[0]?.size
          : files.find((file) => typeof file.url === "string" && file.url.endsWith(`-${process.arch}.zip`))?.size;
      offer = {
        availableVersion: info.version,
        ...(size && Number.isSafeInteger(size) && size > 0 ? { downloadBytes: size } : {}),
        ...(typeof info.ramulusSummary === "string"
          ? { releaseSummary: info.ramulusSummary.trim().slice(0, 160) }
          : {}),
        urgency: hasImportantReleaseMarker(info.releaseName, info.ramulusSummary) ? "important" : "normal",
      };
    });
    updater.on("update-downloaded", (raw) => {
      if (activeGeneration !== generation || state.state !== "downloading") return;
      const event = asRecord(raw);
      if (typeof event?.downloadedFile === "string") downloadedUpdateFiles = [event.downloadedFile];
    });
    updater.on("download-progress", (raw) => {
      if (activeGeneration !== generation || state.state !== "downloading") return;
      const { percent, total, transferred, bytesPerSecond } = (raw ?? {}) as Partial<
        Record<"percent" | "total" | "transferred" | "bytesPerSecond", number>
      >;
      if (typeof percent !== "number" || !Number.isFinite(percent)) return;
      if (state.downloadPhase) return;
      if (replayed && typeof transferred === "number" && transferred <= replayed) return;
      const progressPercent = Math.max(0, Math.min(100, Math.round(percent)));
      const speed =
        replayed && transferred && bytesPerSecond
          ? Math.round((bytesPerSecond * (transferred - replayed)) / transferred)
          : bytesPerSecond;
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
              ...(speed && Number.isFinite(speed) && speed > 0 ? { bytesPerSecond: speed } : {}),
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
  function run(task: () => Promise<void>): Promise<DesktopRuntimeUpdateStatus> {
    activeGeneration = generation;
    work = Promise.resolve()
      .then(task)
      .catch(reportError)
      .then(status)
      .finally(() => {
        work = null;
        activeGeneration = undefined;
        manualRequest = false;
        quietTransfer = false;
        schedule();
      });
    return work;
  }

  async function loadUpdater(): Promise<ElectronAutoUpdaterLike | null> {
    updaterPromise ??= (options.loadAutoUpdater ?? loadAutoUpdater)()
      .then((loaded) => loaded && bind(loaded))
      .catch((error) => {
        updaterPromise = undefined;
        throw error;
      });
    return updaterPromise;
  }

  async function configureNightlyUpdater(loaded: ElectronAutoUpdaterLike, fresh?: NightlyManifest): Promise<void> {
    if (!nightlyTarget) throw new Error("Nightly updates are not available for this platform or architecture");
    if (typeof loaded.setFeedURL !== "function") throw new Error("Nightly update feed cannot be configured");
    nightlyManifest = fresh ?? (await (options.fetchNightlyManifest ?? fetchManifest)(nightlyTarget));
    selectNightlyDesktopAsset(nightlyManifest, nightlyTarget);
    // GenericProvider appends the platform suffix itself (e.g. nightly-mac.yml).
    loaded.setFeedURL({ provider: "generic", url: NIGHTLY_FEED_URL, channel: "nightly" });
    loaded.channel = "nightly";
    loaded.allowPrerelease = true;
    loaded.allowDowngrade = false;
    loaded.disableDifferentialDownload = true;
  }

  async function verifyDownloadedNightlyFiles(files: string[]): Promise<void> {
    if (!nightlyAsset || !nightlyTarget)
      throw new Error("Nightly update package was not selected from the verified manifest");
    const selected = nightlyAsset;
    const candidates = files.filter((path) => {
      const fileName = basename(path).toLowerCase();
      return (
        (fileName === selected.name.toLowerCase() ||
          (nightlyTarget.platform === "darwin" && fileName === "update.zip")) &&
        fileName.endsWith(nightlyTarget.installerExtension.toLowerCase())
      );
    });
    if (candidates.length !== 1) throw new Error("Nightly updater did not return exactly one verified installer file");
    downloadedUpdateFiles = candidates;
    try {
      await verifyPackage(candidates[0] as string, selected);
    } catch (error) {
      await discardDownloadedFiles();
      throw error;
    }
  }

  function verifyPackage(path: string, asset: NightlyManifestAsset) {
    if (options.verifyNightlyFile) return options.verifyNightlyFile(path, asset);
    return verifyNightlyUpdateFile(path, asset, platform, {
      appId: options.appId ?? NIGHTLY_DESKTOP_APP_ID,
      ...(options.currentExecutable ? { currentExecutable: options.currentExecutable } : {}),
    });
  }

  async function transfer(loaded: ElectronAutoUpdaterLike) {
    if (activeGeneration !== generation || !state.availableVersion) return;
    validatedInstallVersion = undefined;
    downloadedUpdateFiles = [];
    downloadedUpdateAsset = undefined;
    const saved = savedTransfer();
    replayed = saved?.transferred ?? 0;
    setStatus("downloading", {
      ...state,
      state: "downloading",
      downloadFailed: false,
      downloadFailure: null,
      downloadPhase: null,
      transfer: saved,
      progressPercent: saved ? Math.floor((saved.transferred / saved.total) * 100) : 0,
    });
    const asset = distribution === "nightly" ? nightlyAsset : undefined;
    const session = asset && loaded.netSession;
    const downloaded =
      asset && session
        ? await downloadNightlyPackage(
            session,
            asset,
            () => loaded.downloadUpdate(),
            (retrying, received) => {
              if (activeGeneration !== generation || state.state !== "downloading") return;
              replayed = Math.min(replayed, received);
              setStatus("downloading", {
                ...state,
                downloadPhase: retrying ? "retrying" : null,
                transfer: { transferred: received, total: asset.size },
                progressPercent: Math.floor((received / asset.size) * 100),
              });
            },
            partial,
          )
        : await loaded.downloadUpdate();
    if (activeGeneration !== generation) return;
    const paths = [...new Set([...downloadedPaths(downloaded), ...downloadedUpdateFiles])];
    if (distribution === "nightly") {
      setStatus("downloading", { ...state, downloadPhase: "verifying", progressPercent: 100, transfer: null });
      await verifyDownloadedNightlyFiles(paths);
      downloadedUpdateAsset = nightlyAsset;
    }
    setStatus("downloaded", {
      ...state,
      state: "downloaded",
      downloadPhase: null,
      progressPercent: 100,
      transfer: null,
    });
  }

  function download(requestedChannel: string, version: string) {
    const loaded = updater;
    if (
      work ||
      installing ||
      !loaded ||
      state.state !== "available" ||
      requestedChannel !== state.channel ||
      version !== state.availableVersion
    )
      return Promise.resolve(status() as DesktopUpdateStatus);
    delete history.dismissed;
    options.saveHistory?.(history);
    return run(() => transfer(loaded)) as Promise<DesktopUpdateStatus>;
  }

  async function inspectPendingNightly() {
    if (!nightlyTarget || !downloadedUpdateAsset || downloadedUpdateFiles.length !== 1) {
      throw new Error("Downloaded Nightly package is missing its verified update record");
    }
    const fresh = await (options.fetchNightlyManifest ?? fetchManifest)(nightlyTarget);
    const asset = selectNightlyDesktopAsset(fresh, nightlyTarget);
    if (
      fresh.version === state.availableVersion &&
      fresh.sha === state.availableBuildSha &&
      asset.url === downloadedUpdateAsset.url &&
      asset.size === downloadedUpdateAsset.size &&
      asset.sha256 === downloadedUpdateAsset.sha256 &&
      asset.sha512 === downloadedUpdateAsset.sha512 &&
      asset.signing === downloadedUpdateAsset.signing
    )
      return { kind: "current" as const, asset, version: fresh.version };
    const newer = compareNightlyVersions(state.availableVersion ?? "", fresh.version) === -1;
    validatedInstallVersion = undefined;
    await discardDownloadedFiles();
    delete history.pending;
    options.saveHistory?.(history);
    return newer ? { kind: "newer" as const, fresh } : { kind: "withdrawn" as const };
  }

  async function check(manual = true): Promise<DesktopUpdateStatus> {
    if (!canUpdate || installing || validating || (state.state === "downloaded" && distribution !== "nightly"))
      return status() as DesktopUpdateStatus;
    if (work) {
      if (activeGeneration === generation) manualRequest ||= manual;
      else if (manual) {
        await work;
        return check();
      }
      return work as Promise<DesktopUpdateStatus>;
    }
    manualRequest = manual;
    lastAttemptAt = Date.now();
    return run(async () => {
      if (activeGeneration !== generation) return;
      let fresh: NightlyManifest | undefined;
      if (state.state === "downloaded") {
        validatedInstallVersion = undefined;
        const pending = await inspectPendingNightly();
        retryAt = undefined;
        if (pending.kind !== "newer") {
          history.checkedAt = Date.now();
          history.channel = channel();
          options.saveHistory?.(history);
          if (pending.kind === "withdrawn") {
            setStatus("not_available", { availableVersion: null, message: copy().updaterWithdrawn });
          } else {
            setStatus("downloaded", { ...state, message: null });
          }
          return;
        }
        fresh = pending.fresh;
      }
      offer = undefined;
      nightlyOfferError = undefined;
      if (!manual && distribution === "nightly" && state.state === "available") {
        state = { state: "checking", currentVersion, channel: channel() };
      } else setStatus("checking");
      const loaded = await loadUpdater();
      if (activeGeneration !== generation) return;
      if (!loaded) {
        setStatus("unsupported", { message: copy().updaterUnconfigured });
        return;
      }
      if (distribution === "nightly") {
        await configureNightlyUpdater(loaded, fresh);
      } else {
        loaded.channel = policy.updateChannel === "beta" ? "beta" : "latest";
        loaded.allowPrerelease = policy.updateChannel === "beta";
        loaded.allowDowngrade = false;
      }
      const result = await loaded.checkForUpdates();
      if (activeGeneration !== generation) return;
      if (result === null) {
        setStatus("unsupported", { message: copy().updaterUnconfigured });
        return;
      }
      if (nightlyOfferError) throw nightlyOfferError;
      restorePending = false;
      retryAt = undefined;
      history.checkedAt = Date.now();
      history.channel = channel();
      const found = offer as DesktopUpdateOffer | undefined;
      partial = undefined;
      if (
        distribution === "nightly" &&
        options.nightlyPartialDirectory &&
        loaded.netSession &&
        !loaded.netSession.protocol.isProtocolHandled("https")
      ) {
        partial = await NightlyPartial.open(options.nightlyPartialDirectory, found ? nightlyAsset : undefined);
        if (activeGeneration !== generation) return;
      }
      if (!found) {
        delete history.pending;
        options.saveHistory?.(history);
        setStatus("not_available");
        return;
      }
      const key = `${channel()}:${found.availableVersion}`;
      history.pending = key;
      if (manualRequest) history.reviewed = key;
      options.saveHistory?.(history);
      state = {
        state: "available",
        currentVersion,
        channel: channel(),
        ...found,
        ...(partial?.bytes ? { transfer: savedTransfer() } : {}),
      };
      if (!manualRequest && autoInstall() && !dismissed() && history.reviewed !== key) {
        quietTransfer = distribution === "nightly" && state.urgency !== "important";
        await transfer(loaded);
      } else publish();
    }) as Promise<DesktopUpdateStatus>;
  }

  async function revalidateForInstall(): Promise<boolean> {
    if (!canUpdate || state.state !== "downloaded" || work || installing || validating) return false;
    if (distribution !== "nightly") return true;
    validating = true;
    validatedInstallVersion = undefined;
    let verifyingFile = false;
    try {
      const pending = await inspectPendingNightly();
      if (pending.kind !== "current") {
        if (pending.kind === "newer") retryAt = Date.now();
        setStatus("not_available", {
          availableVersion: null,
          message: pending.kind === "withdrawn" ? copy().updaterWithdrawn : null,
        });
        return false;
      }
      verifyingFile = true;
      await verifyPackage(downloadedUpdateFiles[0] as string, pending.asset);
      validatedInstallVersion = pending.version;
      validatedInstallUntil = Date.now() + INSTALL_REVALIDATION_TTL;
      return true;
    } catch (error) {
      validatedInstallVersion = undefined;
      validatedInstallUntil = 0;
      const message = (error instanceof Error ? error.message : copy().updaterCheckFailed).replace(/\s+/g, " ").trim();
      retryAt = Date.now() + NIGHTLY_RETRY_DELAY;
      if (verifyingFile) {
        await discardDownloadedFiles();
        history.reviewed = candidateKey();
        options.saveHistory?.(history);
        setStatus("error", { message: message.slice(0, 240) || copy().updaterCheckFailed });
      } else setStatus("downloaded", { ...state, message: message.slice(0, 240) || copy().updaterCheckFailed });
      return false;
    } finally {
      validating = false;
      schedule();
    }
  }

  function createInstallAttempt(): DesktopUpgradeAttempt | null {
    const asset = downloadedUpdateAsset;
    const manifest = nightlyManifest;
    if (
      distribution !== "nightly" ||
      !nightlyTarget ||
      !manifest ||
      !isSafeDesktopBuildSha(options.buildSha) ||
      !isSafeDesktopBuildSha(manifest.sha) ||
      !state.availableVersion ||
      !asset ||
      !isSafeDesktopUpdateDigest({ sha256: asset.sha256, sha512: asset.sha512 })
    ) {
      return null;
    }
    return {
      result: "pending",
      source: {
        version: currentVersion,
        sha: options.buildSha,
        channel: "nightly",
        architecture: currentArchitecture ?? nightlyTarget.target,
      },
      target: {
        version: state.availableVersion,
        sha: manifest.sha,
        channel: "nightly",
        architecture: nightlyTarget.target,
      },
      validatedDigest: { sha256: asset.sha256, sha512: asset.sha512 },
      attemptedAt: Date.now(),
    };
  }

  function install(relaunch: boolean): boolean {
    if (
      !updater ||
      state.state !== "downloaded" ||
      work ||
      installing ||
      (distribution === "nightly" &&
        (validatedInstallVersion !== state.availableVersion || validatedInstallUntil < Date.now()))
    )
      return false;
    try {
      if (distribution === "nightly") {
        const attempt = createInstallAttempt();
        if (!attempt) {
          setStatus("error", { message: copy().updaterInstallUnknown });
          return false;
        }
        // Keep the current version running unless the next launch can verify this installation.
        if (options.saveHistory?.({ ...history, installAttempt: attempt }) !== true) {
          validatedInstallVersion = undefined;
          validatedInstallUntil = 0;
          setStatus("error", { message: copy().updaterInstallRecordFailed });
          return false;
        }
        history.installAttempt = attempt;
      }
      installing = true;
      validatedInstallVersion = undefined;
      validatedInstallUntil = 0;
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
    status: () => status() as DesktopUpdateStatus,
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
    resume() {
      if (distribution !== "nightly" || !Number.isFinite(nextCheck()) || startedAt === undefined) return;
      const now = Date.now();
      if (pausedUntil() > now || now < startedAt + NIGHTLY_STARTUP_DELAY) return;
      if (lastAttemptAt !== undefined && now - lastAttemptAt < NIGHTLY_RESUME_COOLDOWN) return;
      void check(false);
    },
    setPolicy(next: UpdatePolicy) {
      const previousChannel = channel();
      policy = distribution === "nightly" ? { ...next, updateChannel: "stable" } : next;
      const channelChanged = channel() !== previousChannel;
      if (channelChanged && state.state !== "unsupported") {
        generation++;
        retryAt = undefined;
        restorePending = true;
        setStatus("idle");
      } else setStatus(state.state, { ...state, channel: channel() });
    },
    dismiss() {
      if (state.state !== "downloaded" && state.state !== "available") return status() as DesktopUpdateStatus;
      history.dismissed = `${candidateKey()}:${state.urgency}`;
      options.saveHistory?.(history);
      publish();
      return status() as DesktopUpdateStatus;
    },
    revalidateForInstall,
    install: () => install(true),
    shouldInstallOnQuit: () => installWhenQuitting(),
    recordStartupHostHealth(health: DesktopUpgradeHostHealth) {
      if (!startupAttemptNeedsHostHealth || !history.installAttempt) return;
      history.installAttempt = { ...history.installAttempt, hostHealth: health };
      startupAttemptNeedsHostHealth = false;
      options.saveHistory?.(history);
      publish();
    },
    needsStartupHostHealth: () => startupAttemptNeedsHostHealth,
    installOnQuit(): boolean {
      return installWhenQuitting() && install(false);
    },
  };
}
