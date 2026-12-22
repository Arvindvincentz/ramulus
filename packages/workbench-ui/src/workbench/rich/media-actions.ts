// Unified media & attachment download, Save As, original file/image clipboard, and filename resolution.
// Shared across ImageLightbox, InlineImage, Thread, AttachmentPreviewModal, MediaPreview,
// FileView, DocumentPreview, CompanionStream, CompanionArtifactPreviewModal, InlineGenui, and Files tree.
import type { HostStore, OriginalDownload } from "@ramulus/client";
import { MAX_BUFFERED_DOWNLOAD_BYTES } from "@ramulus/core";
import type { T } from "../../i18n.tsx";
import type {
  CopyClientImageMode,
  SaveClientFileMode,
  SaveClientFileResult,
  WorkbenchPlatform,
} from "../../platform.ts";
import { copyClientText, saveClientDownload, saveClientFileDetailed } from "../../platform-io.ts";
import { copyImageBlobToClipboard, transcodeImageBlobToPng } from "./image-clipboard.ts";
import { isLocalMediaHost } from "./image-policy.ts";
import type { MediaTransfer } from "./media-transfer.ts";

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
  "image/tiff": "tiff",
  "application/pdf": "pdf",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/webm": "webm",
  "application/zip": "zip",
  "application/x-tar": "tar",
  "application/gzip": "gz",
  "application/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/html": "html",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "xml",
  "csv",
  "tsv",
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "py",
  "rs",
  "go",
  "java",
  "c",
  "h",
  "cpp",
  "hpp",
  "sh",
  "bash",
  "zsh",
  "sql",
  "toml",
  "ini",
  "env",
  "log",
  "svg",
]);

const NATIVE_BITMAP_MIMES = new Set(["image/png", "image/jpeg", "image/jpg"]);
const EXT_RE = /\.([a-z0-9]{1,10})$/i;
const COMPOUND_EXT_RE = /\.(tar\.(?:gz|bz2|xz|zst)|d\.ts)$/i;
const MEDIA_STREAM_URL_RE = /^https?:\/\/[^/]+\/media-stream\/[A-Za-z0-9_-]{32,96}(?:[?#]|$)/i;

export type MediaActionsPlatform =
  Partial<Pick<WorkbenchPlatform, "kind" | "device" | "browser" | "revealPath" | "haptics">> | null | undefined;

export interface MediaToastSink {
  toast: (
    msg: string,
    opts?: {
      kind?: "ok" | "err" | "info";
      action?: { label: string; run: () => void };
      detail?: string;
      ms?: number;
      dedupeKey?: string;
    },
  ) => void;
}

function normalizeMime(raw?: string | null): string {
  return raw ? (raw.split(";", 1)[0]?.trim().toLowerCase() ?? "") : "";
}

function extractLeafName(raw?: string | null): string {
  if (!raw) return "";
  const clean = raw.split(/[?#]/, 1)[0]?.trim() ?? "";
  return clean.split(/[\\/]/).pop()?.trim() ?? "";
}

function hasFileExtension(name: string): boolean {
  return COMPOUND_EXT_RE.test(name) || EXT_RE.test(name);
}

function extFromMime(mime?: string | null): string | null {
  const norm = normalizeMime(mime);
  return norm ? (MIME_TO_EXT[norm] ?? null) : null;
}

function extFromPathOrUrl(raw?: string | null): string | null {
  const leaf = extractLeafName(raw);
  if (!leaf) return null;
  const compound = COMPOUND_EXT_RE.exec(leaf)?.[1];
  if (compound) return compound.toLowerCase();
  const simple = EXT_RE.exec(leaf)?.[1];
  return simple ? simple.toLowerCase() : null;
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += value[i];
  }
  return out;
}

function sanitizeClientFilename(raw: string): string {
  return stripControlChars(raw)
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/^\.+/, "")
    .trim();
}

export function decodeDataUrlToBlob(dataUrl: string): Blob | null {
  if (!dataUrl.startsWith("data:")) return null;
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 5) return null;
  const header = dataUrl.slice(5, commaIdx);
  const payload = dataUrl.slice(commaIdx + 1);
  const parts = header.split(";").map((part) => part.trim());
  const isBase64 = parts.some((part) => part.toLowerCase() === "base64");
  const mime = parts[0] && parts[0].includes("/") ? parts[0] : "application/octet-stream";
  try {
    if (isBase64) {
      const bin = atob(payload);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: mime });
    }
    return new Blob([decodeURIComponent(payload)], { type: mime });
  } catch {
    return null;
  }
}

/**
 * Resolves a clean download/copy filename that preserves real file extensions.
 * Never lets Markdown `alt` text or GenUI captions strip `.png`/`.jpg`/`.svg` extensions.
 */
export function resolveDownloadFilename(opts: {
  fileName?: string | null | undefined;
  name?: string | null | undefined;
  sourcePath?: string | null | undefined;
  mime?: string | null | undefined;
  url?: string | null | undefined;
  fallbackBase?: string | undefined;
}): string {
  const explicitFile = sanitizeClientFilename(extractLeafName(opts.fileName));
  const sourceLeaf = sanitizeClientFilename(extractLeafName(opts.sourcePath));
  const displayLeaf = sanitizeClientFilename(extractLeafName(opts.name));
  const urlLeaf =
    opts.url && /^https?:\/\//i.test(opts.url) && !MEDIA_STREAM_URL_RE.test(opts.url)
      ? sanitizeClientFilename(extractLeafName(opts.url))
      : "";

  let base = "";
  if (explicitFile && hasFileExtension(explicitFile)) {
    base = explicitFile;
  } else if (sourceLeaf && hasFileExtension(sourceLeaf)) {
    base = sourceLeaf;
  } else if (explicitFile) {
    base = explicitFile;
  } else if (displayLeaf && hasFileExtension(displayLeaf)) {
    base = displayLeaf;
  } else if (urlLeaf && hasFileExtension(urlLeaf)) {
    base = urlLeaf;
  } else if (sourceLeaf) {
    base = sourceLeaf;
  } else if (displayLeaf) {
    base = displayLeaf;
  } else {
    base = sanitizeClientFilename(opts.fallbackBase ?? "file") || "file";
  }

  if (!hasFileExtension(base)) {
    const inferred = extFromPathOrUrl(opts.sourcePath) ?? extFromPathOrUrl(opts.url) ?? extFromMime(opts.mime);
    if (inferred) {
      base = `${base}.${inferred}`;
    }
  }
  return base;
}

export function isSvgMedia(mime?: string | null, name?: string | null): boolean {
  const norm = normalizeMime(mime);
  if (norm === "image/svg+xml") return true;
  return Boolean(name && /\.svg$/i.test(name.split(/[?#]/, 1)[0] ?? ""));
}

export function isTextLikeAttachment(mime?: string | null, name?: string | null): boolean {
  const norm = normalizeMime(mime);
  if (norm.startsWith("text/")) return true;
  if (
    norm === "application/json" ||
    norm === "application/xml" ||
    norm === "application/yaml" ||
    norm === "application/x-yaml" ||
    norm === "application/javascript" ||
    norm === "application/typescript" ||
    norm === "application/sql" ||
    norm === "application/x-sh" ||
    norm === "image/svg+xml"
  ) {
    return true;
  }
  const ext = extFromPathOrUrl(name);
  return Boolean(ext && TEXT_EXTENSIONS.has(ext));
}

export function canSaveAsNatively(platform?: MediaActionsPlatform): boolean {
  return Boolean(platform?.kind === "desktop" && platform.device?.saveFile);
}

export function canCopyFileNatively(platform?: MediaActionsPlatform): boolean {
  return Boolean(platform?.device?.copyFile);
}

export function canCopyImageNatively(platform?: MediaActionsPlatform): boolean {
  return Boolean(
    platform?.device?.copyImage ||
      platform?.browser?.copyImage ||
      (typeof ClipboardItem !== "undefined" && typeof navigator !== "undefined" && !!navigator.clipboard?.write),
  );
}

export function isMediaStreamUrl(url?: string | null): url is string {
  return Boolean(url && MEDIA_STREAM_URL_RE.test(url));
}

/**
 * Resolves an absolute local disk path for a file inside a local Host workspace (or local Companion workspace).
 * Returns `null` for remote Hosts or invalid paths so remote files never pass local filesystem paths.
 */
export function resolveLocalWorkspaceFilePath(
  host: Pick<HostStore, "getState" | "isLocalResource" | "isLocalWorkspace"> | null | undefined,
  workspaceId: string | null | undefined,
  relPath: string | null | undefined,
): string | null {
  if (!host || !workspaceId || !relPath) return null;
  if (!isLocalMediaHost(host, workspaceId)) return null;
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanRel || cleanRel.includes("\0")) return null;
  if (cleanRel.split("/").some((seg) => seg === "..")) return null;

  const state = host.getState();
  const ws = state.workspaces.find((w) => w.id === workspaceId);
  if (ws?.path) {
    return `${ws.path.replace(/\/+$/, "")}/${cleanRel}`;
  }
  if (workspaceId.startsWith("companion:")) {
    const cid = workspaceId.slice("companion:".length);
    const comp = state.companions?.find((c) => c.companionId === cid);
    if (comp?.workspacePath) {
      return `${comp.workspacePath.replace(/\/+$/, "")}/${cleanRel}`;
    }
  }
  return null;
}

export interface SaveMediaFileOptions {
  openDownload?: (() => Promise<OriginalDownload>) | undefined;
  transfer?: MediaTransfer | undefined;
  filename: string;
  mimeType?: string | null | undefined;
  mode?: SaveClientFileMode | undefined;
  localPath?: string | null | undefined;
  loadStreamUrl?: (() => Promise<string | null>) | undefined;
  url?: string | null | undefined;
  blob?: Blob | null | undefined;
  loadBlob?: (() => Promise<Blob | null>) | undefined;
  text?: string | undefined;
  platform?: MediaActionsPlatform;
  overlays?: MediaToastSink | undefined;
  t: T;
  silentSuccess?: boolean | undefined;
}

/**
 * Unified save/download pipeline across Desktop (Downloads fast-save + Reveal Toast, or Save As),
 * Mobile (Capacitor Filesystem + Share), and Web/H5 (streaming URL or Blob anchor).
 */
export async function saveMediaFile(opts: SaveMediaFileOptions): Promise<SaveClientFileResult> {
  const { platform, overlays, t } = opts;
  const mode: SaveClientFileMode = opts.mode ?? "downloads";
  const isDesktopNative = Boolean(platform?.kind === "desktop" && platform.device?.saveFile);
  const includeMode = isDesktopNative || opts.mode === "save-as";
  let resolvedFilename = opts.filename;
  if (opts.transfer && !opts.transfer.begin()) return { saved: false, canceled: true };

  try {
    let result: SaveClientFileResult | null = null;

    // 1. Desktop local-file zero-copy fast path (skips HTTP + renderer Blob heap entirely).
    if (isDesktopNative && opts.localPath) {
      result = await saveClientFileDetailed(
        {
          filename: resolvedFilename,
          ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
          ...(includeMode ? { mode } : {}),
          localPath: opts.localPath,
        },
        platform,
      );
    }

    // A player can keep its destination open and resume verified ranges.
    // Keep direct tickets for older Hosts and large files without a streaming sink.
    let opened: OriginalDownload | undefined;
    if (!result && opts.transfer && opts.openDownload && !opts.blob && opts.text === undefined) {
      opened = await opts.openDownload().catch((err: unknown) => {
        if (!opts.loadStreamUrl) throw err;
        return undefined;
      });
      if (
        opened?.readChunk &&
        (opened.size <= MAX_BUFFERED_DOWNLOAD_BYTES ||
          (platform?.kind === "mobile" && platform.device?.saveFile) ||
          (platform?.kind !== "desktop" && typeof window !== "undefined" && "showSaveFilePicker" in window))
      ) {
        try {
          result = await saveClientDownload(
            resolvedFilename,
            { size: opened.size, body: opts.transfer.stream(opened) },
            includeMode ? mode : undefined,
            platform,
          );
        } finally {
          await opened.body.cancel().catch(() => {});
        }
      }
    }

    // 2. Signed `/media-stream/` streaming path (zero renderer heap on Desktop, Web, and Mobile).
    if (!result) {
      let streamUrl = isMediaStreamUrl(opts.url) ? opts.url : null;
      if (!streamUrl && !opts.blob && opts.text === undefined && opts.loadStreamUrl) {
        streamUrl = await opts.loadStreamUrl().catch(() => null);
      }
      if (streamUrl) {
        await opened?.body.cancel().catch(() => {});
        result = await saveClientFileDetailed(
          {
            filename: resolvedFilename,
            ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
            ...(includeMode ? { mode } : {}),
            url: streamUrl,
          },
          platform,
        );
      }
    }

    if (!result && !opts.blob && opts.text === undefined && opts.openDownload) {
      result = await saveClientDownload(
        resolvedFilename,
        opened ?? (await opts.openDownload()),
        includeMode ? mode : undefined,
        platform,
      );
    }

    // 3. Raw Blob (already in memory or loaded on demand).
    if (!result) {
      const blob = opts.blob ?? (opts.loadBlob ? await opts.loadBlob() : null);
      if (blob) {
        resolvedFilename = resolveDownloadFilename({
          fileName: opts.filename,
          mime: opts.mimeType || blob.type,
        });
        result = await saveClientFileDetailed(
          {
            filename: resolvedFilename,
            ...(opts.mimeType || blob.type ? { mimeType: opts.mimeType || blob.type } : {}),
            ...(includeMode ? { mode } : {}),
            blob,
          },
          platform,
        );
      }
    }

    // 4. Plain text or direct URL fallback.
    if (!result && opts.text !== undefined) {
      result = await saveClientFileDetailed(
        {
          filename: resolvedFilename,
          ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
          ...(includeMode ? { mode } : {}),
          text: opts.text,
        },
        platform,
      );
    }
    if (!result && opts.url) {
      result = await saveClientFileDetailed(
        {
          filename: resolvedFilename,
          ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
          ...(includeMode ? { mode } : {}),
          url: opts.url,
        },
        platform,
      );
    }

    if (!result) {
      throw new Error("No downloadable media source available");
    }
    if (result.canceled) {
      return result;
    }
    if (!result.saved) {
      throw new Error("Save failed");
    }

    if (!opts.silentSuccess && overlays) {
      const displayName = result.filename || resolvedFilename;
      const savedPath = result.path;
      const revealFn = savedPath && platform?.revealPath ? platform.revealPath : null;
      overlays.toast(t("media.savedToast", { name: displayName }), {
        kind: "ok",
        ...(savedPath ? { detail: savedPath } : {}),
        ...(savedPath && revealFn
          ? {
              action: {
                label: t("media.revealInFolder"),
                run: () => revealFn(savedPath),
              },
              ms: 4200,
            }
          : {}),
      });
    }
    return result;
  } catch (error) {
    if (opts.transfer && error instanceof Error && error.name === "AbortError") return { saved: false, canceled: true };
    const unavailable = error instanceof Error && error.name === "NotSupportedError";
    overlays?.toast(t(unavailable ? "export.downloadUnavailable" : "media.downloadFailed"), { kind: "err" });
    return { saved: false };
  } finally {
    opts.transfer?.finish();
  }
}

export interface CopyMediaImageOptions {
  /** "auto" writes bitmap + original file on Desktop, or PNG bitmap on Web/Mobile. */
  mode?: "auto" | CopyClientImageMode | "svg-source";
  filename: string;
  mimeType?: string | null | undefined;
  localPath?: string | null | undefined;
  loadStreamUrl?: (() => Promise<string | null>) | undefined;
  blob?: Blob | null | undefined;
  loadBlob?: (() => Promise<Blob | null>) | undefined;
  /** Optional prepared display blob for Canvas rasterization (e.g. normalized SVG) when raw SVG lacks width/height. */
  displayBlob?: Blob | null | undefined;
  platform?: MediaActionsPlatform;
  overlays?: MediaToastSink | undefined;
  t: T;
  silentToast?: boolean | undefined;
}

/**
 * Copies an image to the system clipboard:
 * - Desktop (`auto` / `image+file`): writes original file reference + PNG bitmap atomically.
 * - Desktop (`file`): writes pure OS file reference preserving original format, animation, and filename.
 * - `svg-source`: copies raw SVG text markup.
 * - Web/Mobile (`image`): preserves browser transient user activation via `ClipboardItem` Promise.
 */
export async function copyMediaImage(opts: CopyMediaImageOptions): Promise<boolean> {
  const { platform, overlays, t } = opts;
  const requested = opts.mode ?? "auto";

  try {
    if (requested === "svg-source") {
      const blob = opts.blob ?? (opts.loadBlob ? await opts.loadBlob() : null);
      if (!blob) throw new Error("No SVG source blob");
      const text = await blob.text();
      const ok = await copyClientText(text, platform);
      if (!ok) throw new Error("Clipboard write failed");
      if (!opts.silentToast) overlays?.toast(t("media.svgSourceCopied"), { kind: "ok" });
      return true;
    }

    const nativeCopyImage = platform?.device?.copyImage;
    if (nativeCopyImage) {
      const effectiveMode: CopyClientImageMode = requested === "auto" ? "image+file" : requested;
      const normMime = normalizeMime(opts.mimeType || opts.blob?.type);
      const nativeDecodesDirectly = NATIVE_BITMAP_MIMES.has(normMime);

      if (effectiveMode === "file") {
        if (opts.localPath) {
          await nativeCopyImage({
            mode: "file",
            filename: opts.filename,
            ...(normMime ? { mimeType: normMime } : {}),
            localPath: opts.localPath,
          });
        } else {
          const streamUrl = !opts.blob && opts.loadStreamUrl ? await opts.loadStreamUrl().catch(() => null) : null;
          if (streamUrl) {
            await nativeCopyImage({
              mode: "file",
              filename: opts.filename,
              ...(normMime ? { mimeType: normMime } : {}),
              url: streamUrl,
            });
          } else {
            const blob = opts.blob ?? (opts.loadBlob ? await opts.loadBlob() : null);
            if (!blob) throw new Error("No image blob");
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const finalName = resolveDownloadFilename({ fileName: opts.filename, mime: normMime || blob.type });
            await nativeCopyImage({
              mode: "file",
              filename: finalName,
              ...(normMime || blob.type ? { mimeType: normMime || blob.type } : {}),
              bytes,
            });
          }
        }
        if (!opts.silentToast) overlays?.toast(t("media.fileCopied"), { kind: "ok" });
        return true;
      }

      // Fast path for PNG / JPEG on local workspace disk: zero renderer memory or Canvas transcoding.
      if (opts.localPath && nativeDecodesDirectly) {
        await nativeCopyImage({
          mode: effectiveMode,
          filename: opts.filename,
          ...(normMime ? { mimeType: normMime } : {}),
          localPath: opts.localPath,
        });
        if (!opts.silentToast) overlays?.toast(t("media.lightbox.copied"), { kind: "ok" });
        return true;
      }

      // Load raw bytes so original file is preserved verbatim, plus PNG raster fallback for WebP/GIF/AVIF/SVG.
      const rawBlob = opts.blob ?? (opts.loadBlob ? await opts.loadBlob() : null);
      if (!rawBlob) throw new Error("No image blob");
      const effMime = normalizeMime(opts.mimeType || rawBlob.type);
      const finalName = resolveDownloadFilename({ fileName: opts.filename, mime: effMime });
      const rawBytes = new Uint8Array(await rawBlob.arrayBuffer());

      let pngBytes: Uint8Array | undefined;
      if (effMime === "image/png") {
        pngBytes = rawBytes;
      } else if (!NATIVE_BITMAP_MIMES.has(effMime)) {
        try {
          const rasterSource = opts.displayBlob ?? rawBlob;
          const pngBlob = await transcodeImageBlobToPng(rasterSource);
          pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
        } catch {
          // If bitmap rasterization fails (e.g. exotic format), composite mode still writes the original file.
          if (effectiveMode === "image") throw new Error("PNG conversion failed");
        }
      }

      await nativeCopyImage({
        mode: effectiveMode,
        filename: finalName,
        ...(effMime ? { mimeType: effMime } : {}),
        ...(opts.localPath ? { localPath: opts.localPath } : { bytes: rawBytes }),
        ...(pngBytes ? { pngBytes } : {}),
      });
      if (!opts.silentToast) overlays?.toast(t("media.lightbox.copied"), { kind: "ok" });
      return true;
    }

    // Web / Mobile fallback: preserve transient user activation by passing a Promise<Blob>.
    if (requested === "file") {
      throw new Error("Native file clipboard unavailable");
    }
    const rasterSource = opts.displayBlob ?? opts.blob;
    const blobOrPromise =
      rasterSource ??
      Promise.resolve(opts.loadBlob?.()).then((b) => {
        if (!b) throw new Error("No image blob");
        return b;
      });
    await copyImageBlobToClipboard(blobOrPromise, platform);
    if (!opts.silentToast) overlays?.toast(t("media.lightbox.copied"), { kind: "ok" });
    return true;
  } catch {
    if (!opts.silentToast) {
      overlays?.toast(t(requested === "file" ? "media.fileCopyFailed" : "media.lightbox.copyFail"), { kind: "err" });
    }
    return false;
  }
}

export interface CopyMediaFileOptions {
  filename: string;
  mimeType?: string | null | undefined;
  localPath?: string | null | undefined;
  loadStreamUrl?: (() => Promise<string | null>) | undefined;
  blob?: Blob | null | undefined;
  loadBlob?: (() => Promise<Blob | null>) | undefined;
  text?: string | undefined;
  platform?: MediaActionsPlatform;
  overlays?: MediaToastSink | undefined;
  t: T;
}

/**
 * Copies an original file/attachment to the OS file clipboard on Desktop.
 * On Web/Mobile (or when `text` fallback is requested), copies text content for text-like files.
 */
export async function copyMediaFile(opts: CopyMediaFileOptions): Promise<boolean> {
  const { platform, overlays, t } = opts;
  try {
    const nativeCopyFile = platform?.device?.copyFile;
    if (nativeCopyFile) {
      if (opts.localPath) {
        await nativeCopyFile({
          filename: opts.filename,
          ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
          localPath: opts.localPath,
        });
        overlays?.toast(t("media.fileCopied"), { kind: "ok" });
        return true;
      }
      const streamUrl =
        !opts.blob && opts.text === undefined && opts.loadStreamUrl
          ? await opts.loadStreamUrl().catch(() => null)
          : null;
      if (streamUrl) {
        await nativeCopyFile({
          filename: opts.filename,
          ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
          url: streamUrl,
        });
        overlays?.toast(t("media.fileCopied"), { kind: "ok" });
        return true;
      }
      if (opts.text !== undefined) {
        await nativeCopyFile({
          filename: opts.filename,
          ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
          text: opts.text,
        });
        overlays?.toast(t("media.fileCopied"), { kind: "ok" });
        return true;
      }
      const blob = opts.blob ?? (opts.loadBlob ? await opts.loadBlob() : null);
      if (!blob) throw new Error("No file payload");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      await nativeCopyFile({
        filename: resolveDownloadFilename({ fileName: opts.filename, mime: opts.mimeType || blob.type }),
        ...(opts.mimeType || blob.type ? { mimeType: opts.mimeType || blob.type } : {}),
        bytes,
      });
      overlays?.toast(t("media.fileCopied"), { kind: "ok" });
      return true;
    }

    // Fallback for text-like attachments when OS file clipboard is unavailable.
    if (opts.text !== undefined) {
      const ok = await copyClientText(opts.text, platform);
      if (!ok) throw new Error("Clipboard write failed");
      overlays?.toast(t("preview.copied"), { kind: "ok" });
      return true;
    }
    if (isTextLikeAttachment(opts.mimeType, opts.filename)) {
      const blob = opts.blob ?? (opts.loadBlob ? await opts.loadBlob() : null);
      if (!blob) throw new Error("No text blob");
      const ok = await copyClientText(await blob.text(), platform);
      if (!ok) throw new Error("Clipboard write failed");
      overlays?.toast(t("preview.copied"), { kind: "ok" });
      return true;
    }
    throw new Error("Native file clipboard unavailable");
  } catch {
    overlays?.toast(t("media.fileCopyFailed"), { kind: "err" });
    return false;
  }
}

export async function copyMediaFileText(opts: {
  blob?: Blob | null | undefined;
  loadBlob?: (() => Promise<Blob | null>) | undefined;
  text?: string | undefined;
  platform?: MediaActionsPlatform;
  overlays?: MediaToastSink | undefined;
  t: T;
}): Promise<boolean> {
  try {
    const content =
      opts.text !== undefined ? opts.text : await (opts.blob ?? (opts.loadBlob ? await opts.loadBlob() : null))?.text();
    if (content === undefined) throw new Error("No text content");
    const ok = await copyClientText(content, opts.platform);
    if (!ok) throw new Error("Clipboard write failed");
    opts.overlays?.toast(opts.t("preview.copied"), { kind: "ok" });
    return true;
  } catch {
    opts.overlays?.toast(opts.t("common.copyFailed"), { kind: "err" });
    return false;
  }
}
