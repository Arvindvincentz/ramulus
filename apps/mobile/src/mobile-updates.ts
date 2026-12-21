import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import type { MobileUpdateChannel, MobileUpdateStatus, MobileUpdates } from "@ramulus/workbench-ui";

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RESUME_COOLDOWN_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFERRED_KEY = "ramulus.mobile.deferredUpdate";

interface MobileUpdateOptions {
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

function validApk(asset: ReleaseAsset | undefined, name: string) {
  return (
    asset?.name === name &&
    typeof asset.size === "number" &&
    Number.isSafeInteger(asset.size) &&
    asset.size > 0 &&
    typeof asset.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(asset.sha256)
  );
}

type Destination = { source: "store" | "download"; url: string };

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
    if (releaseVersion(version)?.channel !== channel) return null;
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
    targets.push({ source: "download", url });
    summary = manifest.summary;
  } else {
    const entry = manifest.channels?.[channel];
    if (!entry || releaseVersion(entry.version)?.channel !== channel || entry.tag !== `v${entry.version}`) return null;
    // Host-only releases carry forward the previous mobile component and its own version.
    const mobile = entry.mobile;
    version = mobile?.[platform]?.version;
    if (releaseVersion(version)?.channel !== channel) return null;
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
          if (url === mirror || url === github) targets.push({ source: "download", url });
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
  let inFlight: Promise<MobileUpdateStatus> | undefined;
  let request: AbortController | undefined;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let deferred: string | null = null;
  try {
    deferred = localStorage.getItem(DEFERRED_KEY);
  } catch {
    // Restricted storage keeps the preference for this session only.
  }

  function publish(next: MobileUpdateStatus) {
    if (disposed) return state;
    state = next;
    for (const listener of listeners) listener();
    return state;
  }

  async function runCheck() {
    const { currentVersion, channel } = state;
    let identity = { currentVersion, channel };
    publish({ ...identity, state: "checking" });
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    targets = [];
    try {
      const info = await App.getInfo().catch(() => null);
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
      targets = release.targets;
      return publish({
        ...identity,
        state: "available",
        checkedAt,
        availableVersion: release.version,
        source: release.source,
        releaseSummary: release.summary,
        deferred: deferred === release.version,
      });
    } catch {
      return publish({ ...identity, state: "error", checkedAt: Date.now() });
    } finally {
      clearTimeout(timeout);
      request = undefined;
    }
  }

  function check() {
    if (disposed) return Promise.resolve(state);
    inFlight ??= runCheck().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  }

  function maybeCheck() {
    if (disposed || document.hidden || navigator.onLine === false) return;
    if (state.checkedAt && Date.now() - state.checkedAt < RESUME_COOLDOWN_MS) return;
    void check();
  }

  function reconnect() {
    if (state.state === "error" && !document.hidden) void check();
    else maybeCheck();
  }

  function openWebsite() {
    const path = state.channel === "stable" ? "/download/" : `/download/${state.channel}/`;
    options.openExternal(ramulusSiteUrl(`${path}#mobile`, options.locale()));
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check,
    defer() {
      if (state.state !== "available") return;
      deferred = state.availableVersion;
      try {
        localStorage.setItem(DEFERRED_KEY, deferred);
      } catch {
        // In-memory deferral still works.
      }
      publish({ ...state, deferred: true });
    },
    openWebsite,
    async openUpdate() {
      for (const target of targets) {
        if (disposed) return;
        try {
          await Browser.open({ url: target.url });
          return;
        } catch {
          // An accepted browser handoff cannot report a subsequent HTTP or installation failure.
        }
      }
      if (!disposed) openWebsite();
    },
    start() {
      if (disposed || pollTimer !== undefined) return;
      window.addEventListener("ramulus:app-resume", maybeCheck);
      window.addEventListener("online", reconnect);
      initialTimer = setTimeout(maybeCheck, 1_500);
      pollTimer = setInterval(maybeCheck, CHECK_INTERVAL_MS);
    },
    dispose() {
      disposed = true;
      clearTimeout(initialTimer);
      clearInterval(pollTimer);
      request?.abort();
      window.removeEventListener("ramulus:app-resume", maybeCheck);
      window.removeEventListener("online", reconnect);
      listeners.clear();
    },
  } satisfies MobileUpdates & { start(): void; dispose(): void };
}
