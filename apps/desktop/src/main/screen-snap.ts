// Instant screen / window capture ("Snap to Composer") via Electron desktopCapturer.
import type { DesktopScreenCaptureResult } from "@ramulus/workbench-ui";
import {
  BrowserWindow,
  clipboard,
  desktopCapturer,
  ClipboardItem as ElectronClipboardItem,
  screen,
  systemPreferences,
} from "electron";

export type ScreenSnapMode = "screen" | "window";

const FALLBACK_CAPTURE_THUMBNAIL_SIZE = { width: 1920, height: 1080 } as const;
const MAX_CAPTURE_WIDTH = 3840;
const MAX_CAPTURE_HEIGHT = 2400;
const MIN_CAPTURE_DIMENSION = 40;

function resolveCaptureThumbnailSize(preferredDisplayId?: string | null): { width: number; height: number } {
  try {
    const displays = screen?.getAllDisplays?.() ?? [];
    if (!displays.length) return FALLBACK_CAPTURE_THUMBNAIL_SIZE;
    const preferred = preferredDisplayId ? displays.find((d) => String(d.id) === preferredDisplayId) : null;
    const candidates = preferred ? [preferred] : displays;
    let maxW = 0;
    let maxH = 0;
    for (const d of candidates) {
      const scale = Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1;
      const pw = Math.round((d.size?.width ?? 0) * scale);
      const ph = Math.round((d.size?.height ?? 0) * scale);
      if (pw > maxW) maxW = pw;
      if (ph > maxH) maxH = ph;
    }
    if (maxW <= 0 || maxH <= 0) return FALLBACK_CAPTURE_THUMBNAIL_SIZE;
    const fit = Math.min(1, MAX_CAPTURE_WIDTH / maxW, MAX_CAPTURE_HEIGHT / maxH);
    return {
      width: Math.max(FALLBACK_CAPTURE_THUMBNAIL_SIZE.width, Math.round(maxW * fit)),
      height: Math.max(FALLBACK_CAPTURE_THUMBNAIL_SIZE.height, Math.round(maxH * fit)),
    };
  } catch {
    return FALLBACK_CAPTURE_THUMBNAIL_SIZE;
  }
}

const IGNORED_SYSTEM_WINDOW_NAMES = new Set([
  "window server",
  "notification center",
  "dock",
  "menubar",
  "menu bar",
  "statusindicator",
  "control center",
  "spotlight",
  "desktop",
]);

export interface CaptureDesktopScreenOptions {
  /** Explicit media source IDs belonging to Ramulus's own Electron windows. */
  ownWindowMediaSourceIds?: ReadonlySet<string>;
  /** Preferred display ID when capturing a screen on multi-display setups. */
  preferredDisplayId?: string | null;
  /**
   * Optional live macOS Screen Recording check (e.g. out-of-process TCC probe).
   * Avoids reading Electron's stale per-process `getMediaAccessStatus("screen")` cache.
   */
  probeScreenRecordingGranted?: () => Promise<boolean | null>;
  /** Also copy the captured image into the OS clipboard (defaults to `true`). */
  copyToClipboard?: boolean;
}

interface CapturerSourceLike {
  id: string;
  name: string;
  display_id?: string;
  thumbnail?: {
    isEmpty?: () => boolean;
    getSize?: () => { width: number; height: number };
    toPNG?: () => Buffer;
    toDataURL?: () => string;
  };
}

function collectOwnWindowSourceIds(explicit?: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>(explicit ?? []);
  try {
    for (const win of BrowserWindow.getAllWindows?.() ?? []) {
      if (win && !win.isDestroyed?.() && typeof win.getMediaSourceId === "function") {
        const id = win.getMediaSourceId();
        if (id) ids.add(id);
      }
    }
  } catch {
    // Ignore when BrowserWindow is partially mocked or unavailable.
  }
  return ids;
}

function isOwnRamulusWindowSource(
  source: Pick<CapturerSourceLike, "id" | "name">,
  ownIds: ReadonlySet<string>,
): boolean {
  if (source.id && ownIds.has(source.id)) return true;
  const normalized = (source.name ?? "").trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === "ramulus" ||
    normalized.startsWith("ramulus ") ||
    normalized.startsWith("ramulus—") ||
    normalized.startsWith("ramulus-") ||
    normalized.startsWith("ramulus:")
  );
}

function extractThumbnailDataUrl(
  source: CapturerSourceLike,
): { dataUrl: string; png: Buffer | null; width: number; height: number } | null {
  const thumb = source.thumbnail;
  if (!thumb) return null;
  if (typeof thumb.isEmpty === "function" && thumb.isEmpty()) return null;

  const size = typeof thumb.getSize === "function" ? thumb.getSize() : { width: 0, height: 0 };
  if (size.width <= 0 || size.height <= 0) return null;

  let dataUrl = "";
  let png: Buffer | null = null;
  if (typeof thumb.toPNG === "function") {
    const encodedPng = thumb.toPNG();
    if (encodedPng && encodedPng.length > 0) {
      png = encodedPng;
      dataUrl = `data:image/png;base64,${encodedPng.toString("base64")}`;
    }
  } else if (typeof thumb.toDataURL === "function") {
    dataUrl = thumb.toDataURL();
  }

  if (!dataUrl?.startsWith("data:image/")) return null;
  return { dataUrl, png, width: size.width, height: size.height };
}

async function copyCapturedImageToClipboard(encoded: { dataUrl: string; png: Buffer | null }): Promise<void> {
  if (typeof clipboard?.write !== "function" || typeof ElectronClipboardItem !== "function") return;
  try {
    let png = encoded.png;
    if (!png && encoded.dataUrl.startsWith("data:image/png;base64,")) {
      png = Buffer.from(encoded.dataUrl.slice("data:image/png;base64,".length), "base64");
    }
    if (!png || png.length === 0) return;
    const bytes = new Uint8Array(png.buffer, png.byteOffset, png.byteLength).slice();
    await clipboard.write([new ElectronClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })]);
  } catch {
    // Best-effort clipboard copy: never fail screen capture if the OS clipboard is busy or unavailable.
  }
}

/**
 * Captures a screen or non-Ramulus foreground window thumbnail as a PNG data URL.
 * Returns `null` calmly on permission denial, missing sources, or headless environments.
 */
export async function captureDesktopScreen(
  mode: ScreenSnapMode,
  options: CaptureDesktopScreenOptions = {},
): Promise<DesktopScreenCaptureResult | null> {
  if (mode !== "screen" && mode !== "window") {
    throw new Error("Invalid screen capture mode");
  }

  if (process.platform === "darwin") {
    let liveScreenGranted: boolean | null = null;
    if (typeof options.probeScreenRecordingGranted === "function") {
      try {
        liveScreenGranted = await options.probeScreenRecordingGranted();
      } catch {
        liveScreenGranted = null;
      }
    }
    if (liveScreenGranted === false) {
      return null;
    }
    if (liveScreenGranted === null) {
      try {
        const access = systemPreferences?.getMediaAccessStatus?.("screen");
        if (access === "denied" || access === "restricted") {
          return null;
        }
      } catch {
        // Proceed to desktopCapturer if status probe is unavailable.
      }
    }
  }

  if (typeof desktopCapturer?.getSources !== "function") {
    return null;
  }

  let sources: CapturerSourceLike[];
  try {
    sources = (await desktopCapturer.getSources({
      types: [mode === "window" ? "window" : "screen"],
      thumbnailSize: resolveCaptureThumbnailSize(options.preferredDisplayId),
      fetchWindowIcons: false,
    })) as CapturerSourceLike[];
  } catch {
    // Permission denied or platform capturer failure — return calmly without crashing.
    return null;
  }

  if (!Array.isArray(sources) || sources.length === 0) {
    return null;
  }

  if (mode === "window") {
    const ownIds = collectOwnWindowSourceIds(options.ownWindowMediaSourceIds);
    for (const source of sources) {
      if (!source || isOwnRamulusWindowSource(source, ownIds)) continue;
      const normalizedName = (source.name ?? "").trim().toLowerCase();
      if (!normalizedName || IGNORED_SYSTEM_WINDOW_NAMES.has(normalizedName)) continue;
      // Check dimensions before paying for synchronous PNG encoding.
      const size = typeof source.thumbnail?.getSize === "function" ? source.thumbnail.getSize() : null;
      if (size && (size.width < MIN_CAPTURE_DIMENSION || size.height < MIN_CAPTURE_DIMENSION)) continue;
      const encoded = extractThumbnailDataUrl(source);
      if (!encoded) continue;
      if (encoded.width < MIN_CAPTURE_DIMENSION || encoded.height < MIN_CAPTURE_DIMENSION) continue;
      if (options.copyToClipboard !== false) {
        await copyCapturedImageToClipboard(encoded);
      }
      return {
        dataUrl: encoded.dataUrl,
        width: encoded.width,
        height: encoded.height,
        name: source.name.trim() || "Window",
      };
    }
    return null;
  }

  // Screen capture: pick the winning display by ID/dimensions FIRST before running synchronous PNG encoding.
  let chosen: (typeof sources)[number] | null = null;
  let bestArea = 0;

  for (const source of sources) {
    if (!source?.thumbnail || (typeof source.thumbnail.isEmpty === "function" && source.thumbnail.isEmpty())) continue;
    const size = typeof source.thumbnail.getSize === "function" ? source.thumbnail.getSize() : null;
    if (size && (size.width <= 0 || size.height <= 0)) continue;
    if (options.preferredDisplayId && source.display_id && source.display_id === options.preferredDisplayId) {
      chosen = source;
      break;
    }
    const area = size ? size.width * size.height : 1;
    if (area > bestArea) {
      bestArea = area;
      chosen = source;
    }
  }

  if (!chosen) return null;
  const encoded = extractThumbnailDataUrl(chosen);
  if (!encoded) return null;
  if (options.copyToClipboard !== false) {
    await copyCapturedImageToClipboard(encoded);
  }
  return {
    dataUrl: encoded.dataUrl,
    width: encoded.width,
    height: encoded.height,
    name: chosen.name?.trim() || "Screen",
  };
}
