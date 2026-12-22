// Shared media quality & local-first resolution policy across InlineImage, DocumentPreview,
// Composer, CompanionComposer, ComputerLiveCard, and CompanionStream.
import type { HostStore } from "@ramulus/client";
import type { PlatformKind } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";

const LOCAL_INLINE_FULL_MAX_BYTES = 8 * 1024 * 1024;
const REMOTE_EXTREME_ASPECT_FULL_MAX_BYTES = 2 * 1024 * 1024;
export const EXTREME_ASPECT_RATIO = 2.2;

type NetworkInfo = { saveData?: boolean; effectiveType?: string };

function readNetworkInfo(): NetworkInfo | undefined {
  const nav = globalThis.navigator as (Navigator & { connection?: NetworkInfo }) | undefined;
  return nav?.connection;
}

export function isSaveDataEnabled(): boolean {
  return readNetworkInfo()?.saveData === true;
}

function isSlowCellularNetwork(): boolean {
  const effectiveType = readNetworkInfo()?.effectiveType;
  return effectiveType === "slow-2g" || effectiveType === "2g" || effectiveType === "3g";
}

/** Check the owning Host when the slide becomes a neighbor. A gallery can
 * stay open across a Wi-Fi handoff, route failover or data-saver change. */
export function adjacentImagePrefetch(
  api: Pick<ShellApi, "host" | "ui"> | null,
  resourceId: string,
  load: (signal: AbortSignal) => Promise<Blob>,
) {
  return async (signal: AbortSignal): Promise<Blob | undefined> => {
    if (!api || signal.aborted || isSaveDataEnabled()) return;
    const { host } = api;
    const route = host.routeKindForResource ? host.routeKindForResource(resourceId) : host.client.getRouteKind?.();
    if (route === "relay") return;
    if (!isLocalMediaHost(host, resourceId)) {
      const mode = api.ui?.getState().prefs.lowBandwidthMode ?? "auto";
      if (mode === "on") return;
      const hostId = host.scopeForResource?.(resourceId)?.hostId;
      const owner = hostId ? host.getState().hostSources?.find((source) => source.host?.id === hostId) : undefined;
      if (owner && owner.connection !== "live") return;
      const quality = owner?.linkQuality ?? (host.directory ? undefined : host.client.getLinkQuality?.());
      if (mode === "auto" && (quality?.constrained ?? isSlowCellularNetwork())) return;
    }
    return load(signal);
  };
}

export function effectiveDevicePixelRatio(): number {
  const raw = typeof window !== "undefined" ? window.devicePixelRatio : globalThis.devicePixelRatio;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 1;
  return Math.min(3, Math.max(1, raw));
}

export function isLocalMediaHost(
  host: Pick<HostStore, "isLocalResource" | "isLocalWorkspace"> | null | undefined,
  resourceId?: string,
): boolean {
  if (!host) return false;
  if (typeof host.isLocalResource === "function") return host.isLocalResource(resourceId);
  if (resourceId && typeof host.isLocalWorkspace === "function") return host.isLocalWorkspace(resourceId);
  return false;
}

function isCompactMobileWeb(): boolean {
  if (typeof window === "undefined") return false;
  if (window.innerWidth <= 0 || window.innerWidth > 720) return false;
  if (typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(hover: none)").matches;
}

/**
 * Downscale/recompress large uploaded originals on remote/non-local Hosts when running on
 * native mobile, compact touch web/H5 browsers (e.g. phone Safari/Chrome over Tailscale),
 * Save-Data mode, or slow cellular links. Local loopback Hosts and Desktop preserve originals.
 */
export function shouldMobileOptimizeUpload(opts: {
  fileSize: number;
  thresholdBytes: number;
  platformKind?: PlatformKind | undefined;
  isLocalHost: boolean;
  compactViewport?: boolean | undefined;
  saveData?: boolean | undefined;
  slowNetwork?: boolean | undefined;
}): boolean {
  if (opts.isLocalHost) return false;
  if (opts.fileSize <= opts.thresholdBytes) return false;
  const saveData = opts.saveData ?? isSaveDataEnabled();
  const slowNetwork = opts.slowNetwork ?? isSlowCellularNetwork();
  if (opts.platformKind === "mobile" || saveData || slowNetwork) return true;
  if (opts.platformKind === "web") {
    return opts.compactViewport ?? isCompactMobileWeb();
  }
  return false;
}

/**
 * Decides whether an inline chat attachment should load its full original directly instead of
 * the thumbnail variant. Local loopback Hosts serve originals up to 8 MiB directly (bypassing
 * lossy thumbnails and legacy 512px thumbs); remote non-Save-Data Hosts also bypass thumbs for
 * extreme-aspect long screenshots (<= 2 MiB) whose short edge would otherwise collapse.
 */
export function shouldLoadFullInlineAttachment(opts: {
  isLocalHost: boolean;
  saveData: boolean;
  sizeBytes?: number | null | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
}): boolean {
  if (opts.saveData) return false;
  if (opts.isLocalHost) {
    return opts.sizeBytes == null || opts.sizeBytes <= LOCAL_INLINE_FULL_MAX_BYTES;
  }
  if (opts.width && opts.height && opts.width > 0 && opts.height > 0) {
    const aspect = Math.max(opts.width, opts.height) / Math.min(opts.width, opts.height);
    if (
      aspect >= EXTREME_ASPECT_RATIO &&
      (opts.sizeBytes == null || opts.sizeBytes <= REMOTE_EXTREME_ASPECT_FULL_MAX_BYTES)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Skip expensive client-side WebP thumbnail synthesis when uploading directly to a local loopback
 * Host within the local full-resolution threshold (`<= 8 MiB`), since `shouldLoadFullInlineAttachment`
 * serves the lossless original directly on local Hosts without ever requesting the thumbnail variant.
 */
export function shouldSkipClientThumbnail(opts: { isLocalHost: boolean; fileSize: number }): boolean {
  return opts.isLocalHost && opts.fileSize <= LOCAL_INLINE_FULL_MAX_BYTES;
}

/** Local loopback Hosts serve workspace images directly without subprocess thumbnail transcoding. */
export function shouldLoadFullWorkspaceImage(opts: { isLocalHost: boolean; saveData: boolean }): boolean {
  return opts.isLocalHost && !opts.saveData;
}

/** DPR-aware thumbnail edge request for remote workspace image surfaces. */
export function desiredWorkspaceThumbEdge(
  surface: "single" | "gallery" | "document",
  dpr = effectiveDevicePixelRatio(),
  compact?: boolean,
): number {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.min(3, Math.max(1, dpr)) : 1;
  const isCompact =
    compact ??
    ((typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth <= 500) ||
      isSaveDataEnabled() ||
      isSlowCellularNetwork());
  const effDpr = isCompact ? Math.min(2, safeDpr) : safeDpr;
  switch (surface) {
    case "document":
      return isCompact
        ? Math.min(1280, Math.max(720, Math.round(640 * effDpr)))
        : Math.min(2560, Math.max(1200, Math.round(980 * safeDpr)));
    case "single":
      return isCompact
        ? Math.min(960, Math.max(640, Math.round(420 * effDpr)))
        : Math.min(1920, Math.max(960, Math.round(520 * safeDpr)));
    case "gallery":
      return isCompact
        ? Math.min(640, Math.max(400, Math.round(240 * effDpr)))
        : Math.min(1280, Math.max(640, Math.round(320 * safeDpr)));
  }
}
