// Unified client I/O boundary for external URLs, clipboard text, and file exports/downloads.
// Routes through `WorkbenchPlatform` (Capacitor Browser, Clipboard, Filesystem+Share on Mobile;
// Electron shell on Desktop) and falls back cleanly to standard Web APIs on browsers.
// No other source file in `@ramulus/workbench-ui` should call `window.open`, `<a download>`,
// or `navigator.clipboard.writeText/readText` directly.
import { MAX_BUFFERED_DOWNLOAD_BYTES } from "@ramulus/core";
import type { SaveClientFileInput, SaveClientFileResult, WorkbenchPlatform } from "./platform.ts";

let activePlatform: WorkbenchPlatform | null = null;

/** Registers the mounted Workbench platform as the default fallback for standalone I/O helpers. */
export function registerActivePlatform(platform: WorkbenchPlatform | null): void {
  activePlatform = platform;
}

/** Returns the currently mounted Workbench platform, if registered. */
export function getActivePlatform(): WorkbenchPlatform | null {
  return activePlatform;
}

function resolvePlatform(
  explicit?: Partial<Pick<WorkbenchPlatform, "kind" | "openExternal" | "device">> | null,
): Partial<Pick<WorkbenchPlatform, "kind" | "openExternal" | "device">> | null {
  return explicit ?? activePlatform;
}

/** Opens an external URL via the platform bridge (Capacitor Browser / Electron shell) or a safe new tab. */
export function openExternalUrl(url: string, platform?: Pick<WorkbenchPlatform, "openExternal"> | null): void {
  const target = url.trim();
  if (!target) return;
  const resolved = resolvePlatform(platform);
  if (resolved?.openExternal) {
    resolved.openExternal(target);
    return;
  }
  globalThis.open?.(target, "_blank", "noopener,noreferrer");
}

/** Clipboard bridge baked into a standalone HTML export running outside the Workbench. */
export const standaloneClipboardCopy =
  "async function(text){try{await navigator.clipboard.writeText(text);return true}catch{return false}}";

/** Copies plain text via native clipboard bridge first, then Web Clipboard API, then legacy execCommand fallback. */
export async function copyClientText(
  text: string,
  platform?: Pick<WorkbenchPlatform, "device"> | null,
): Promise<boolean> {
  const resolved = resolvePlatform(platform);
  if (resolved?.device?.writeClipboardText) {
    try {
      await resolved.device.writeClipboardText(text);
      return true;
    } catch {
      // Fall through to Web Clipboard API
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document !== "undefined" && document.body) {
    const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0;pointer-events:none;";
    document.body.appendChild(area);
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    try {
      return typeof document.execCommand === "function" && document.execCommand("copy");
    } catch {
      return false;
    } finally {
      area.remove();
      if (previousActive && document.contains(previousActive)) {
        previousActive.focus({ preventScroll: true });
      }
    }
  }
  return false;
}

/** Reads plain text via native clipboard bridge first, then Web Clipboard API. */
export async function readClientText(platform?: Pick<WorkbenchPlatform, "device"> | null): Promise<string | null> {
  const resolved = resolvePlatform(platform);
  if (resolved?.device?.readClipboardText) {
    try {
      const val = await resolved.device.readClipboardText();
      if (typeof val === "string") return val;
    } catch {
      // Fall through to Web Clipboard API
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return null;
    }
  }
  return null;
}

/** Returns true when reading plain text from the clipboard is plausibly supported on this client. */
export function canReadClientClipboard(platform?: Pick<WorkbenchPlatform, "device"> | null): boolean {
  const resolved = resolvePlatform(platform);
  if (resolved?.device?.readClipboardText) return true;
  if (typeof navigator === "undefined") return false;
  return typeof navigator.clipboard?.readText === "function" || typeof navigator.clipboard?.read === "function";
}

function normalizeDownloadUrl(rawUrl: string): string {
  if (!/^https?:\/\//i.test(rawUrl) && !rawUrl.startsWith("/")) return rawUrl;
  try {
    const base = typeof globalThis.location?.href === "string" ? globalThis.location.href : "http://localhost";
    const parsed = new URL(rawUrl, base);
    if (parsed.pathname.startsWith("/media-stream/") && !parsed.searchParams.has("download")) {
      parsed.searchParams.set("download", "1");
      return rawUrl.startsWith("/") ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
    }
  } catch {
    // Keep original URL
  }
  return rawUrl;
}

function triggerBrowserAnchorDownload(input: SaveClientFileInput): boolean {
  if (typeof document === "undefined") return false;
  let href = input.url ? normalizeDownloadUrl(input.url) : "";
  let objectUrl: string | null = null;
  if (!href) {
    const blob =
      input.blob ??
      (input.bytes !== undefined
        ? new Blob([new Uint8Array(input.bytes)], { type: input.mimeType ?? "application/octet-stream" })
        : input.text !== undefined
          ? new Blob([input.text], { type: input.mimeType ?? "text/plain;charset=utf-8" })
          : null);
    if (!blob || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return false;
    }
    objectUrl = URL.createObjectURL(blob);
    href = objectUrl;
  }

  const a = document.createElement("a");
  a.href = href;
  a.download = input.filename;
  a.rel = "noopener noreferrer";
  a.style.display = "none";
  document.body.appendChild(a);
  try {
    a.click();
    return true;
  } finally {
    a.remove();
    if (objectUrl) {
      const toRevoke = objectUrl;
      setTimeout(() => {
        try {
          URL.revokeObjectURL(toRevoke);
        } catch {
          // Ignore cleanup errors
        }
      }, 60_000);
    }
  }
}

/** Large transfers never take the Blob/IPC path. The selected destination commits only on a clean close. */
export async function saveClientDownload(
  filename: string,
  download: { size: number; body: ReadableStream<Uint8Array> },
  mode: SaveClientFileInput["mode"],
  platform?: Partial<Pick<WorkbenchPlatform, "kind" | "device">> | null,
): Promise<SaveClientFileResult> {
  const { size, body } = download;
  const resolved = resolvePlatform(platform);
  try {
    if (resolved?.kind === "mobile" && resolved.device?.saveFile) {
      return await saveClientFileDetailed({ filename, stream: body }, resolved);
    }
    if (size <= MAX_BUFFERED_DOWNLOAD_BYTES) {
      const blob = await new Response(body).blob();
      if (blob.size !== size) throw new Error("Incomplete download");
      return await saveClientFileDetailed({ filename, blob, ...(mode ? { mode } : {}) }, resolved);
    }
    const browser = window as Window & {
      showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<FileSystemFileHandle>;
    };
    if (!browser.showSaveFilePicker) throw new DOMException("Streaming save unavailable", "NotSupportedError");
    let handle: FileSystemFileHandle;
    try {
      handle = await browser.showSaveFilePicker({ suggestedName: filename });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return { saved: false, canceled: true };
      throw error;
    }
    await body.pipeTo(await handle.createWritable());
    return { saved: true, filename: handle.name };
  } finally {
    if (!body.locked) await body.cancel().catch(() => {});
  }
}

/**
 * Exports or saves a file with structured outcome metadata (saved path, deduplicated filename, cancellation).
 * Uses `platform.device.saveFile` on native shells (Desktop Downloads / Save As; Mobile Filesystem + Share)
 * and falls back cleanly to `<a download>` in browsers.
 */
export async function saveClientFileDetailed(
  input: SaveClientFileInput,
  platform?: Partial<Pick<WorkbenchPlatform, "kind" | "device">> | null,
): Promise<SaveClientFileResult> {
  const resolved = resolvePlatform(platform);
  if (resolved?.device?.saveFile) {
    try {
      const raw = await resolved.device.saveFile(input);
      if (typeof raw === "boolean") {
        if (raw) return { saved: true, filename: input.filename };
      } else if (raw && typeof raw === "object") {
        if (raw.canceled) return { saved: false, canceled: true };
        if (raw.saved) return raw;
      }
      if (resolved.kind === "desktop" || input.stream) {
        return { saved: false };
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return { saved: false, canceled: true };
      }
      if (resolved.kind === "desktop" || input.stream) {
        throw error;
      }
      // Fall through to browser download fallback on non-desktop runtimes
    }
  }
  const saved = triggerBrowserAnchorDownload(input);
  return saved ? { saved: true, filename: input.filename } : { saved: false };
}

/**
 * Exports or saves a client-generated file (JSON, CSV, Markdown, PNG, archive, or artifact URL).
 * Uses `platform.device.saveFile` on native shells (e.g. Capacitor Filesystem + Share sheet on Android/iOS,
 * native Downloads / Save As on Desktop) and falls back to `<a download>` in browsers.
 */
export async function saveClientFile(
  input: SaveClientFileInput,
  platform?: Partial<Pick<WorkbenchPlatform, "kind" | "device">> | null,
): Promise<boolean> {
  const res = await saveClientFileDetailed(input, platform);
  return res.saved;
}
