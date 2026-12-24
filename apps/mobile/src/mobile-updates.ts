import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { type CheckRollout, RAMULUS_URLS, ramulusSiteUrl, type UpdateCandidate } from "@ramulus/core";
import type { MobileUpdateChannel, MobileUpdateStatus, MobileUpdates } from "@ramulus/workbench-ui";

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RESUME_COOLDOWN_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFERRED_KEY = "ramulus.mobile.deferredUpdate";
const STALL_MS = 60_000;
const AUTO_APK = "ramulus.mobile.nightlyPrefetch";
const PREFETCHED_APK = "ramulus.mobile.prefetchedVersion";

type Apk = { version: string; size: number; sha256: string; github: boolean };
type ApkResult =
  | { phase: "idle" }
  | { phase: "failed" | "invalid" }
  | { phase: "downloading"; bytes: number; waiting?: boolean }
  | { phase: "ready"; name: string };

export interface AndroidApkUpdate {
  start(apk: Apk & { background?: true }): Promise<ApkResult>;
  status(apk: Apk & { open: boolean }): Promise<ApkResult>;
  cancel(apk: Apk): Promise<void>;
  showDownloads(): Promise<void>;
}

// A stalled native call must not pin the shared updater in a busy state.
async function bounded<T>(work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("Update timed out")), REQUEST_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface MobileUpdateOptions {
  checkRollout?: CheckRollout | undefined;
  apk?: AndroidApkUpdate | null;
  platform: "android" | "ios";
  buildVersion: string | undefined;
  nightly: boolean;
  locale(): string;
  openExternal(url: string): void;
}

interface ReleaseAsset {
  name?: unknown;
  url?: unknown;
  fallbackUrl?: unknown;
  sha256?: unknown;
  size?: unknown;
  kind?: unknown;
  target?: unknown;
  signing?: unknown;
}

interface ChannelEntry {
  version?: unknown;
  tag?: unknown;
  summary?: unknown;
  mobile?: {
    android?: { version?: unknown; tag?: unknown; playStoreUrl?: unknown; apk?: ReleaseAsset };
    ios?: { version?: unknown; appStoreUrl?: unknown; testflightUrl?: unknown };
  };
}

interface Manifest {
  schema?: unknown;
  channels?: { stable?: ChannelEntry; beta?: ChannelEntry };
  channel?: unknown;
  version?: unknown;
  summary?: unknown;
  android?: unknown;
  signing?: { android?: unknown };
  assets?: ReleaseAsset[];
}

function releaseVersion(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(beta|nightly)\.(0|[1-9]\d*))?$/.exec(value);
  if (!match) return null;
  const channel: MobileUpdateChannel = match[4] === "nightly" ? "nightly" : match[4] === "beta" ? "beta" : "stable";
  if (channel === "nightly" && match[5] === "0") return null;
  // Android uses the global Nightly sequence as versionCode across base version changes.
  const parts = channel === "nightly" ? [match[5]] : [match[1], match[2], match[3], match[5] ?? "0"];
  return { version: value, channel, parts: parts.map((part) => BigInt(part ?? "0")) };
}

function validApk(
  asset: ReleaseAsset | undefined,
  name: string,
): asset is ReleaseAsset & { size: number; sha256: string } {
  return (
    asset?.name === name &&
    typeof asset.size === "number" &&
    Number.isSafeInteger(asset.size) &&
    asset.size > 0 &&
    typeof asset.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(asset.sha256)
  );
}

type Destination = { source: "store"; url: string } | { source: "download"; url: string; apk: Apk };

function selectRelease(manifest: Manifest, platform: MobileUpdateOptions["platform"], channel: MobileUpdateChannel) {
  if (manifest?.schema !== 1) return null;
  const targets: Destination[] = [];
  let version: unknown;
  let summary: unknown;
  if (channel === "nightly") {
    if (
      platform !== "android" ||
      manifest.channel !== channel ||
      manifest.android !== true ||
      manifest.signing?.android !== true ||
      !Array.isArray(manifest.assets)
    )
      return null;
    version = manifest.version;
    if (typeof version !== "string" || releaseVersion(version)?.channel !== channel) return null;
    const name = `Ramulus-Nightly-${version}-android.apk`;
    const url = `${RAMULUS_URLS.downloadNightly}builds/${version}/${name}`;
    const apk = manifest.assets.find((asset) => asset?.name === name);
    if (
      apk?.kind !== "android" ||
      apk.target !== "android" ||
      apk.signing !== "signed" ||
      apk.url !== url ||
      !validApk(apk, name)
    )
      return null;
    targets.push({ source: "download", url, apk: { version, size: apk.size, sha256: apk.sha256, github: false } });
    summary = manifest.summary;
  } else {
    const entry = manifest.channels?.[channel];
    if (!entry || releaseVersion(entry.version)?.channel !== channel || entry.tag !== `v${entry.version}`) return null;
    // Host-only releases carry forward the previous mobile component and its own version.
    const mobile = entry.mobile;
    version = mobile?.[platform]?.version;
    if (typeof version !== "string" || releaseVersion(version)?.channel !== channel) return null;
    if (version === entry.version) summary = entry.summary;
    if (platform === "ios") {
      const { appStoreUrl, testflightUrl } = mobile?.ios ?? {};
      const store =
        typeof appStoreUrl === "string" &&
        /^https:\/\/apps\.apple\.com\/(?:[a-z]{2}\/)?app\/(?:[\w%-]+\/)?id\d+\/?$/.test(appStoreUrl)
          ? appStoreUrl
          : null;
      const beta =
        typeof testflightUrl === "string" &&
        /^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9]+$/.test(testflightUrl)
          ? testflightUrl
          : null;
      for (const url of channel === "beta" ? [beta, store] : [store, beta]) {
        if (url) targets.push({ source: "store", url });
      }
    } else {
      const android = mobile?.android;
      const play = "https://play.google.com/store/apps/details?id=dev.ramulus.mobile";
      if (android?.playStoreUrl === play) targets.push({ source: "store", url: play });
      const apk = android?.apk;
      const name = `Ramulus-${version}-android.apk`;
      if (android?.tag === `v${version}` && apk && validApk(apk, name)) {
        const mirror = `${RAMULUS_URLS.releases}/v${version}/${name}`;
        const github = `${RAMULUS_URLS.githubReleases}/download/v${version}/${name}`;
        for (const url of new Set([apk.url, apk.fallbackUrl])) {
          if (url === mirror || url === github) {
            targets.push({
              source: "download",
              url,
              apk: { version, size: apk.size, sha256: apk.sha256, github: url === github },
            });
          }
        }
      }
    }
  }
  const release = releaseVersion(version);
  const first = targets[0];
  if (!release || !first) return null;
  return {
    ...release,
    targets,
    source: first.source,
    summary: typeof summary === "string" ? summary.trim().slice(0, 160) : null,
  };
}

function installedVersion(options: MobileUpdateOptions, nativeVersion?: string) {
  const build = releaseVersion(options.buildVersion);
  const native = releaseVersion(nativeVersion?.replace(/-debug$/, ""));
  // MARKETING_VERSION only contains the numeric prefix on TestFlight.
  if (options.platform === "ios" && build?.channel === "beta" && native?.version === build.version.split("-")[0]) {
    return build;
  }
  return native ?? build;
}

export function createMobileUpdates(options: MobileUpdateOptions) {
  const listeners = new Set<() => void>();
  const build = releaseVersion(options.buildVersion);
  let state: MobileUpdateStatus = {
    state: "idle",
    currentVersion: build?.version ?? "",
    channel: options.nightly ? "nightly" : (build?.channel ?? "stable"),
  };
  let targets: Destination[] = [];
  let candidate: UpdateCandidate | undefined;
  let manual = false;
  let prefetched: string | undefined;
  let automatic = false;
  try {
    prefetched = localStorage.getItem(PREFETCHED_APK) ?? undefined;
    automatic = localStorage.getItem(AUTO_APK) !== "off";
  } catch {
    /* Without a durable choice, use manual downloads. */
  }
  let inFlight: Promise<MobileUpdateStatus> | undefined;
  let request: AbortController | undefined;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  const bridge = options.platform === "android" ? options.apk : null;
  let download: Apk | undefined;
  let autoOpen = false;
  let inspecting: number | undefined;
  let lastProgress = 0;
  let generation = 0;
  let opening = false;
  let disposed = false;
  let deferred: string | null = null;
  let skipped: string | null = null;
  try {
    // Existing installations already silenced one exact version with this key.
    skipped = localStorage.getItem(DEFERRED_KEY);
  } catch {
    // Restricted storage keeps the preference for this session only.
  }

  function publish(next: MobileUpdateStatus) {
    if (disposed) return state;
    state = next;
    for (const listener of listeners) listener();
    return state;
  }

  function rememberDownload(version: string) {
    prefetched = version;
    try {
      localStorage.setItem(PREFETCHED_APK, version);
    } catch {
      /* Keep this session's cancellation. */
    }
  }

  function track(apk: Apk, result: ApkResult, open: boolean) {
    if (disposed || state.state !== "available" || state.availableVersion !== apk.version) return;
    clearTimeout(progressTimer);
    download = apk;
    autoOpen = open;
    if (result.phase === "downloading") {
      const prev = state.download;
      if (prev?.phase !== "downloading" || prev.bytes !== result.bytes) lastProgress = Date.now();
      const stalled = Date.now() - lastProgress >= STALL_MS;
      if (
        prev?.phase !== "downloading" ||
        prev.bytes !== result.bytes ||
        prev.stalled !== stalled ||
        prev.waiting !== result.waiting
      ) {
        publish({ ...state, download: { ...result, total: apk.size, stalled } });
      }
      progressTimer = setTimeout(
        () => {
          if (!document.hidden) void inspect(apk, open);
        },
        stalled ? 5000 : 1000,
      );
    } else {
      publish({
        ...state,
        deferred: deferred === apk.version || skipped === apk.version,
        download: result.phase === "idle" ? undefined : result,
      });
    }
  }

  // A handoff may follow a long download. Revalidate both the publication and the rollout.
  async function allowed(id: number) {
    if (!options.checkRollout) return true;
    const offer = candidate;
    if (!offer || state.state !== "available" || offer.version !== state.availableVersion) return false;
    try {
      const response = await fetch(
        options.nightly ? `${RAMULUS_URLS.downloadNightly}manifest.json` : RAMULUS_URLS.channelsManifest,
        { cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      );
      if (!response.ok) throw Error("No feed");
      const next = selectRelease(await response.json(), options.platform, offer.channel);
      if (
        next?.version === offer.version &&
        JSON.stringify(next.targets) === JSON.stringify(targets) &&
        (await options.checkRollout(offer)) !== "hold"
      )
        return !disposed && generation === id;
      if (generation === id) clearOffer("current");
    } catch {
      if (generation === id) clearOffer("error");
    }
    return false;
  }
  function clearOffer(result: "current" | "error") {
    candidate = undefined;
    targets = [];
    download = undefined;
    clearTimeout(progressTimer);
    publish({ state: result, currentVersion: state.currentVersion, channel: state.channel, checkedAt: Date.now() });
  }

  async function inspect(apk: Apk, open: boolean) {
    if (!bridge || disposed || inspecting === generation) return;
    clearTimeout(progressTimer);
    const id = ++generation;
    inspecting = id;
    let result = await bounded(bridge.status({ ...apk, open: open && !options.checkRollout })).catch(() => ({
      phase: "failed" as const,
    }));
    if (id === generation && !disposed && options.checkRollout && open && result.phase === "ready") {
      if (!(await allowed(id))) {
        if (inspecting === id) inspecting = undefined;
        return;
      }
      result = await bounded(bridge.status({ ...apk, open: true })).catch(() => ({ phase: "failed" as const }));
    }
    if (inspecting === id) inspecting = undefined;
    if (id === generation) track(apk, result, open);
  }

  async function runCheck() {
    const { currentVersion, channel } = state;
    let identity = { currentVersion, channel };
    publish({ ...identity, state: "checking" });
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    targets = [];
    candidate = undefined;
    download = undefined;
    generation++;
    try {
      const info = await bounded(App.getInfo()).catch(() => null);
      if (disposed) return state;
      const current = installedVersion(options, info?.version);
      if (!current || options.nightly !== (current.channel === "nightly")) throw Error("Unknown mobile build");
      identity = { currentVersion: current.version, channel: current.channel };
      const url = options.nightly ? `${RAMULUS_URLS.downloadNightly}manifest.json` : RAMULUS_URLS.channelsManifest;
      const response = await fetch(url, {
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) throw Error("Channel unavailable");
      const release = selectRelease(await response.json(), options.platform, current.channel);
      if (!release) throw Error("Missing mobile release");
      const difference = release.parts.map((part, i) => part - (current.parts[i] ?? 0n)).find((delta) => delta !== 0n);
      const checkedAt = Date.now();
      if (difference === undefined || difference < 0n) {
        return publish({ ...identity, state: "current", checkedAt });
      }
      const apk = release.targets.find((target) => target.source === "download")?.apk;
      const offer: UpdateCandidate = {
        component: options.platform,
        platform: options.platform,
        channel: current.channel,
        installed: current.version,
        version: release.version,
        sha256: apk?.sha256,
      };
      const disposition = options.checkRollout ? await options.checkRollout(offer) : "offer";
      if (disposed) return state;
      if (disposition === "hold") return publish({ ...identity, state: "current", checkedAt });
      candidate = offer;
      targets = release.targets;
      let existing = bridge && apk ? await bounded(bridge.status({ ...apk, open: false })).catch(() => null) : null;
      // Only Nightly is a direct distribution. Never background-open an installer or store.
      if (
        bridge &&
        apk &&
        existing?.phase === "idle" &&
        disposition === "prefetch" &&
        options.nightly &&
        automatic &&
        !manual &&
        !disposed &&
        !document.hidden &&
        skipped !== release.version &&
        deferred !== release.version &&
        !release.summary?.startsWith("[important] ") &&
        release.version !== prefetched &&
        current.version.split(".").slice(0, 2).join(".") === release.version.split(".").slice(0, 2).join(".")
      ) {
        rememberDownload(release.version);
        existing = await bounded(bridge.start({ ...apk, background: true })).catch(() => ({
          phase: "failed" as const,
        }));
      }
      publish({
        ...identity,
        state: "available",
        checkedAt,
        availableVersion: release.version,
        source: release.source,
        releaseSummary: release.summary,
        deferred:
          deferred === release.version ||
          skipped === release.version ||
          (prefetched === release.version && existing?.phase === "downloading"),
        skipped: skipped === release.version,
      });
      if (apk && existing && existing.phase !== "idle") track(apk, existing, false);
      return state;
    } catch {
      return publish({ ...identity, state: "error", checkedAt: Date.now() });
    } finally {
      clearTimeout(timeout);
      request = undefined;
    }
  }

  function check(userInitiated = true) {
    if (disposed || opening || (state.state === "available" && state.download?.phase === "downloading")) {
      return Promise.resolve(state);
    }
    manual = inFlight ? manual || userInitiated : userInitiated;
    inFlight ??= runCheck().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  }

  function maybeCheck() {
    if (disposed || document.hidden) return;
    if (download && state.state === "available" && state.download?.phase === "downloading") {
      if (!opening) void inspect(download, autoOpen);
      return;
    }
    if (navigator.onLine === false) return;
    if (state.checkedAt && Date.now() - state.checkedAt < RESUME_COOLDOWN_MS) return;
    void check(false);
  }

  function reconnect() {
    if (state.state === "error" && !document.hidden) void check(false);
    else maybeCheck();
  }

  function resumeDownload() {
    // The Android resume callback can arrive before the WebView becomes visible.
    if (state.state === "available" && state.download?.phase === "downloading") maybeCheck();
  }

  function openWebsite() {
    const path = state.channel === "stable" ? "/download/" : `/download/${state.channel}/`;
    options.openExternal(ramulusSiteUrl(`${path}#mobile`, options.locale()));
  }

  return {
    getState: () => state,
    ...(bridge && options.nightly && options.checkRollout
      ? {
          autoDownload: () => automatic,
          setAutoDownload(enabled: boolean) {
            localStorage.setItem(AUTO_APK, enabled ? "on" : "off");
            automatic = enabled;
            publish({ ...state });
          },
        }
      : {}),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check,
    defer() {
      if (state.state !== "available") return;
      deferred = state.availableVersion;
      publish({ ...state, deferred: true });
    },
    skip() {
      if (state.state !== "available") return;
      skipped = state.availableVersion;
      try {
        localStorage.setItem(DEFERRED_KEY, skipped);
      } catch {
        // Restricted storage keeps the preference for this session only.
      }
      publish({ ...state, deferred: true, skipped: true });
    },
    openWebsite,
    async cancelDownload() {
      if (!bridge || !download || opening || state.state !== "available" || state.download?.phase !== "downloading")
        return;
      opening = true;
      clearTimeout(progressTimer);
      const id = ++generation;
      rememberDownload(download.version);
      const result = await bounded(bridge.cancel(download)).then(
        () => "idle" as const,
        () => "failed" as const,
      );
      opening = false;
      if (id === generation) track(download, { phase: result }, false);
    },
    ...(bridge ? { showDownloads: () => bounded(bridge.showDownloads()) } : {}),
    async openUpdate() {
      if (opening || disposed || (state.state === "available" && state.download?.phase === "downloading")) return;
      opening = true;
      try {
        if (download && state.state === "available" && state.download?.phase === "ready") {
          await inspect(download, true);
          return;
        }
        if (options.checkRollout && !(await allowed(generation))) return;
        const retry = download && state.state === "available" && state.download;
        const attempts = retry ? targets.filter((target) => target.source === "download") : targets;
        // On retry, prefer the other pinned URL when the release provides a mirror.
        if (retry && attempts[0]?.source === "download" && attempts[0].apk === download) attempts.reverse();
        for (const target of attempts) {
          if (disposed) return;
          if (bridge && target.source === "download") {
            const id = ++generation;
            const result = await bounded(bridge.start(target.apk)).catch(() => ({ phase: "failed" as const }));
            if (id === generation) track(target.apk, result, true);
            return;
          }
          try {
            await bounded(Browser.open({ url: target.url }));
            return;
          } catch {
            // Legacy shells without a native APK bridge retain the browser fallback chain.
          }
        }
        if (!disposed) openWebsite();
      } finally {
        opening = false;
      }
    },
    start() {
      if (disposed || pollTimer !== undefined) return;
      window.addEventListener("ramulus:app-resume", maybeCheck);
      document.addEventListener("visibilitychange", resumeDownload);
      window.addEventListener("online", reconnect);
      initialTimer = setTimeout(maybeCheck, 1_500);
      pollTimer = setInterval(maybeCheck, CHECK_INTERVAL_MS);
    },
    dispose() {
      disposed = true;
      generation++;
      clearTimeout(progressTimer);
      clearTimeout(initialTimer);
      clearInterval(pollTimer);
      request?.abort();
      window.removeEventListener("ramulus:app-resume", maybeCheck);
      document.removeEventListener("visibilitychange", resumeDownload);
      window.removeEventListener("online", reconnect);
      listeners.clear();
    },
  } satisfies MobileUpdates & { start(): void; dispose(): void };
}
