// Native Desktop file save, clipboard image/file write, and local reveal controller.
// Enforces strict local-Host workspace containment, signed `/media-stream/` allowlisting,
// atomic Downloads/Save-As writes, zero-copy local file fast paths, and OS file pasteboard writes.
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { MAX_BUFFERED_DOWNLOAD_BYTES, MAX_WORKSPACE_DOWNLOAD_BYTES } from "@ramulus/core";
import type { SaveClientFileMode, SaveClientFileResult } from "@ramulus/workbench-ui";
import {
  type BrowserWindow,
  ClipboardItem as ElectronClipboardItem,
  clipboard as electronClipboard,
  dialog as electronDialog,
  nativeImage as electronNativeImage,
  shell as electronShell,
} from "electron";

export const MAX_IPC_SAVE_BYTES = MAX_BUFFERED_DOWNLOAD_BYTES;
export const MAX_STREAM_SAVE_BYTES = MAX_WORKSPACE_DOWNLOAD_BYTES;
export const MAX_CLIPBOARD_FILE_BYTES = 100 * 1024 * 1024;
const STREAM_IDLE_TIMEOUT_MS = 120_000;
const CLIPBOARD_STAGE_DIR = "clipboard-stage";
const CLIPBOARD_STAGE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const CLIPBOARD_STAGE_MAX_ENTRIES = 40;
const MAX_TRACKED_SAVED_PATHS = 256;
const MEDIA_STREAM_PATH_RE = /^\/media-stream\/[A-Za-z0-9_-]{32,96}$/;
const COMPOUND_EXT_RE = /\.(tar\.(?:gz|bz2|xz|zst)|d\.ts)$/i;

export interface DesktopSaveFileIpcPayload {
  filename: string;
  mimeType?: string;
  mode?: SaveClientFileMode;
  bytes?: Uint8Array | ArrayBuffer;
  text?: string;
  url?: string;
  localPath?: string;
}

export interface DesktopCopyFileIpcPayload {
  filename: string;
  mimeType?: string;
  bytes?: Uint8Array | ArrayBuffer;
  text?: string;
  url?: string;
  localPath?: string;
}

export interface DesktopCopyImageIpcPayload {
  mode: "image" | "file" | "image+file";
  filename: string;
  mimeType?: string;
  bytes?: Uint8Array | ArrayBuffer;
  pngBytes?: Uint8Array | ArrayBuffer;
  url?: string;
  localPath?: string;
}

export interface LocalHostFileContext {
  hostId: string;
  baseUrl: string;
  workspacePaths: string[];
  companionWorkspacePaths: string[];
  profileDirs: string[];
  agentConfigPaths: string[];
}

export interface DesktopFileIoDeps {
  desktopData: string;
  getDownloadsDir: () => string;
  getLocalHostContext: () => Promise<LocalHostFileContext | null>;
  getAllowedStreamOrigins: () => Promise<Set<string>>;
  isWindowValid: (win: BrowserWindow) => boolean;
  clipboard?: typeof electronClipboard;
  ClipboardItemCtor?: typeof ElectronClipboardItem;
  nativeImage?: typeof electronNativeImage;
  dialog?: Pick<typeof electronDialog, "showSaveDialog">;
  shell?: Pick<typeof electronShell, "showItemInFolder">;
  fetchImpl?: typeof fetch;
  now?: () => number;
  platform?: NodeJS.Platform;
}

function buildDarwinFilenamesPlist(filePath: string): string {
  const escaped = filePath
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><array><string>${escaped}</string></array></plist>`;
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += value[i];
  }
  return out;
}

export function sanitizeDownloadFilename(rawName: unknown, fallback = "download"): string {
  const input = typeof rawName === "string" ? rawName : "";
  const leaf = stripControlChars(input).split(/[\\/]/).pop()?.trim() ?? "";
  let cleaned = leaf
    .replace(/[<>:"|?*]+/g, "_")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = fallback;
  }
  if (cleaned.length <= 180) return cleaned;
  const compound = COMPOUND_EXT_RE.exec(cleaned)?.[0];
  const ext = compound ?? extname(cleaned);
  if (ext && ext.length < 24 && ext.length < cleaned.length) {
    const stem = cleaned.slice(0, cleaned.length - ext.length).slice(0, 180 - ext.length);
    return `${stem || fallback}${ext}`;
  }
  return cleaned.slice(0, 180);
}

function splitNameStemAndExt(filename: string): { stem: string; ext: string } {
  const compound = COMPOUND_EXT_RE.exec(filename)?.[0];
  if (compound && compound.length < filename.length) {
    return { stem: filename.slice(0, filename.length - compound.length), ext: compound };
  }
  const ext = extname(filename);
  if (ext && ext.length < filename.length) {
    return { stem: filename.slice(0, filename.length - ext.length), ext };
  }
  return { stem: filename, ext: "" };
}

export async function allocateUniqueFilePath(dir: string, filename: string): Promise<string> {
  const safe = sanitizeDownloadFilename(filename);
  const { stem, ext } = splitNameStemAndExt(safe);
  const first = join(dir, safe);
  if (!(await pathExists(first))) return first;
  for (let i = 1; i <= 999; i++) {
    const candidate = join(dir, `${stem} (${i})${ext}`);
    if (!(await pathExists(candidate))) return candidate;
  }
  return join(dir, `${stem}-${Date.now()}${ext}`);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

export function isStrictSubpath(rootReal: string, candidateReal: string): boolean {
  if (rootReal === candidateReal) return false;
  const rel = relative(rootReal, candidateReal);
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel) && candidateReal.startsWith(`${rootReal}${sep}`));
}

export function isAuthorizedMediaStreamUrl(rawUrl: unknown, allowedOrigins: ReadonlySet<string>): URL | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed) return null;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!MEDIA_STREAM_PATH_RE.test(parsed.pathname)) return null;
  if (!allowedOrigins.has(parsed.origin)) return null;
  return parsed;
}

function toUint8Array(raw: unknown, maxBytes: number): Uint8Array | null {
  if (raw === undefined || raw === null) return null;
  let bytes: Uint8Array;
  if (raw instanceof Uint8Array) {
    bytes = raw;
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else {
    throw new Error("Invalid binary payload");
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error("Payload exceeds size limit");
  }
  return bytes;
}

function hasPngSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}

function buildSaveDialogFilters(filename: string): Electron.FileFilter[] | undefined {
  const ext = extname(filename).replace(/^\./, "").toLowerCase();
  if (!ext || !/^[a-z0-9]{1,10}$/.test(ext)) return undefined;
  return [
    { name: ext.toUpperCase(), extensions: [ext] },
    { name: "All Files", extensions: ["*"] },
  ];
}

export function createDesktopFileIoController(deps: DesktopFileIoDeps) {
  const clipboard = deps.clipboard ?? electronClipboard;
  const ClipboardItemCtor = deps.ClipboardItemCtor ?? ElectronClipboardItem;
  const nativeImage = deps.nativeImage ?? electronNativeImage;
  const dialog = deps.dialog ?? electronDialog;
  const shell = deps.shell ?? electronShell;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const hostPlatform = deps.platform ?? process.platform;

  const savedPaths = new Set<string>();
  const stageRoot = join(deps.desktopData, CLIPBOARD_STAGE_DIR);

  const trackSavedPath = (p: string) => {
    if (savedPaths.has(p)) savedPaths.delete(p);
    savedPaths.add(p);
    while (savedPaths.size > MAX_TRACKED_SAVED_PATHS) {
      const oldest = savedPaths.values().next().value;
      if (oldest === undefined) break;
      savedPaths.delete(oldest);
    }
  };

  async function resolveAuthorizedPath(
    rawPath: unknown,
    opts: { allowDirectories: boolean; allowSavedFiles: boolean; allowProfileAndConfig: boolean },
  ): Promise<string | null> {
    if (typeof rawPath !== "string" || !rawPath || rawPath.includes("\0") || !isAbsolute(rawPath)) {
      return null;
    }

    if (opts.allowSavedFiles && savedPaths.has(rawPath)) {
      const canonical = await realpath(rawPath).catch(() => null);
      const info = canonical ? await lstat(canonical).catch(() => null) : null;
      if (canonical && canonical === rawPath && info?.isFile()) {
        return canonical;
      }
      savedPaths.delete(rawPath);
    }

    const ctx = await deps.getLocalHostContext().catch(() => null);
    if (!ctx) return null;

    const canonical = await realpath(rawPath).catch(() => null);
    const info = canonical ? await lstat(canonical).catch(() => null) : null;
    if (!canonical || !info) return null;
    if (!info.isFile() && !(opts.allowDirectories && info.isDirectory())) return null;

    const roots = [...ctx.workspacePaths, ...ctx.companionWorkspacePaths];
    for (const root of roots) {
      if (!root || !isAbsolute(root)) continue;
      const rootReal = await realpath(root).catch(() => null);
      // Reject redirected/symlinked roots (matches desktop boundary tests).
      if (!rootReal || rootReal !== root) continue;
      if (canonical === rootReal) {
        if (opts.allowDirectories && info.isDirectory() && canonical === rawPath) return canonical;
        continue;
      }
      if (isStrictSubpath(rootReal, canonical)) {
        return canonical;
      }
    }

    if (opts.allowProfileAndConfig) {
      if (ctx.profileDirs.includes(rawPath) && canonical === rawPath && info.isDirectory()) {
        return canonical;
      }
      if (ctx.agentConfigPaths.includes(rawPath) && canonical === rawPath && (info.isFile() || info.isDirectory())) {
        return canonical;
      }
    }

    return null;
  }

  async function streamUrlToFile(rawUrl: string, destFile: string, maxBytes: number): Promise<void> {
    const allowedOrigins = await deps.getAllowedStreamOrigins();
    const parsed = isAuthorizedMediaStreamUrl(rawUrl, allowedOrigins);
    if (!parsed) {
      throw new Error("Unauthorized download stream URL");
    }
    if (!parsed.searchParams.has("download")) {
      parsed.searchParams.set("download", "1");
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), STREAM_IDLE_TIMEOUT_MS);
    try {
      const res = await fetchImpl(parsed.toString(), {
        method: "GET",
        redirect: "error",
        signal: ac.signal,
      });
      const length = res.headers.get("content-length");
      if (
        res.status !== 200 ||
        !res.body ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))
      ) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Download failed (${res.status})`);
      }
      let total = 0;
      const limiter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          // Slow links can take much longer than the idle deadline to finish a large download.
          timer.refresh();
          total += chunk.byteLength;
          if (total > maxBytes) {
            cb(new Error("Downloaded file exceeds size limit"));
            return;
          }
          cb(null, chunk);
        },
      });
      const nodeReadable = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>);
      await pipeline(nodeReadable, limiter, createWriteStream(destFile, { mode: 0o644 }));
      if (length !== null && total !== Number(length)) throw new Error("Incomplete download");
    } finally {
      clearTimeout(timer);
    }
  }

  async function writeSourceToFile(
    source: {
      localPath?: unknown;
      url?: unknown;
      bytes?: unknown;
      text?: unknown;
    },
    destFile: string,
    maxBytes: number,
  ): Promise<void> {
    if (typeof source.localPath === "string" && source.localPath.trim()) {
      const authorized = await resolveAuthorizedPath(source.localPath.trim(), {
        allowDirectories: false,
        allowSavedFiles: true,
        allowProfileAndConfig: false,
      });
      if (authorized) {
        const st = await stat(authorized);
        if (st.size > maxBytes) throw new Error("File exceeds size limit");
        await copyFile(authorized, destFile);
        if ((await stat(destFile)).size !== st.size) throw new Error("File changed during download");
        return;
      }
      // Fall through if caller also passed url/bytes/text (e.g. remote host or stale path).
      if (!source.url && source.bytes == null && source.text === undefined) {
        throw new Error("Local file path is unavailable or unauthorized");
      }
    }
    if (typeof source.url === "string" && source.url.trim()) {
      await streamUrlToFile(source.url, destFile, maxBytes);
      return;
    }
    const ipcLimit = Math.min(maxBytes, MAX_IPC_SAVE_BYTES);
    const bytes = toUint8Array(source.bytes, ipcLimit);
    if (bytes) {
      await writeFile(destFile, bytes);
      return;
    }
    if (typeof source.text === "string") {
      if (Buffer.byteLength(source.text, "utf8") > ipcLimit) {
        throw new Error("Text payload exceeds size limit");
      }
      await writeFile(destFile, source.text, "utf8");
      return;
    }
    throw new Error("No file source provided");
  }

  async function pruneClipboardStage(): Promise<void> {
    const entries = await readdir(stageRoot, { withFileTypes: true }).catch(() => null);
    if (!entries?.length) return;
    const cutoff = now() - CLIPBOARD_STAGE_MAX_AGE_MS;
    const dated: Array<{ name: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = join(stageRoot, entry.name);
      const st = await stat(full).catch(() => null);
      if (!st) continue;
      if (st.mtimeMs < cutoff) {
        await rm(full, { recursive: true, force: true }).catch(() => {});
      } else {
        dated.push({ name: entry.name, mtimeMs: st.mtimeMs });
      }
    }
    if (dated.length > CLIPBOARD_STAGE_MAX_ENTRIES) {
      dated.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = dated.slice(0, dated.length - CLIPBOARD_STAGE_MAX_ENTRIES);
      for (const item of excess) {
        await rm(join(stageRoot, item.name), { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function stageFileForClipboard(
    safeName: string,
    source: {
      localPath?: unknown;
      url?: unknown;
      bytes?: unknown;
      text?: unknown;
    },
  ): Promise<string> {
    if (typeof source.localPath === "string" && source.localPath.trim()) {
      const authorized = await resolveAuthorizedPath(source.localPath.trim(), {
        allowDirectories: false,
        allowSavedFiles: true,
        allowProfileAndConfig: false,
      });
      if (authorized) {
        if (basename(authorized) === safeName) {
          return authorized;
        }
        const dir = join(stageRoot, randomUUID());
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const target = join(dir, safeName);
        try {
          await link(authorized, target);
        } catch {
          await copyFile(authorized, target);
        }
        void pruneClipboardStage();
        return target;
      }
      if (!source.url && source.bytes == null && source.text === undefined) {
        throw new Error("Local file path is unavailable or unauthorized");
      }
    }

    const dir = join(stageRoot, randomUUID());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, safeName);
    try {
      await writeSourceToFile(source, target, MAX_CLIPBOARD_FILE_BYTES);
    } catch (err) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    void pruneClipboardStage();
    return target;
  }

  async function revealPath(win: BrowserWindow, rawPath: unknown): Promise<boolean> {
    const canonical = await resolveAuthorizedPath(rawPath, {
      allowDirectories: true,
      allowSavedFiles: true,
      allowProfileAndConfig: true,
    });
    if (!canonical || !deps.isWindowValid(win)) return false;
    shell.showItemInFolder(canonical);
    return true;
  }

  async function saveFile(win: BrowserWindow, rawInput: unknown): Promise<SaveClientFileResult> {
    if (!rawInput || typeof rawInput !== "object") {
      throw new Error("Invalid save file payload");
    }
    const input = rawInput as DesktopSaveFileIpcPayload;
    const safeName = sanitizeDownloadFilename(input.filename, "download");
    const mode: SaveClientFileMode = input.mode === "save-as" ? "save-as" : "downloads";
    const downloadsDir = deps.getDownloadsDir();

    let destPath: string;
    if (mode === "save-as") {
      const filters = buildSaveDialogFilters(safeName);
      const res = await dialog.showSaveDialog(win, {
        defaultPath: join(downloadsDir, safeName),
        ...(filters ? { filters } : {}),
      });
      if (res.canceled || !res.filePath) {
        return { saved: false, canceled: true };
      }
      destPath = res.filePath;
    } else {
      await mkdir(downloadsDir, { recursive: true });
      destPath = await allocateUniqueFilePath(downloadsDir, safeName);
    }

    const tmpPath = `${destPath}.ramulus-${randomUUID().slice(0, 8)}.part`;
    try {
      await writeSourceToFile(input, tmpPath, MAX_STREAM_SAVE_BYTES);
      await rename(tmpPath, destPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }

    const canonical = await realpath(destPath).catch(() => destPath);
    trackSavedPath(canonical);
    return {
      saved: true,
      path: canonical,
      filename: basename(destPath),
    };
  }

  async function copyFileToClipboard(rawInput: unknown): Promise<boolean> {
    if (!rawInput || typeof rawInput !== "object") {
      throw new Error("Invalid copy file payload");
    }
    const input = rawInput as DesktopCopyFileIpcPayload;
    const safeName = sanitizeDownloadFilename(input.filename, "attachment");
    const stagedPath = await stageFileForClipboard(safeName, input);
    const fileUri = pathToFileURL(stagedPath).href;
    await clipboard.write([new ClipboardItemCtor({ "text/uri-list": fileUri })]);
    return true;
  }

  async function copyImageToClipboard(rawInput: unknown): Promise<boolean> {
    if (!rawInput || typeof rawInput !== "object") {
      throw new Error("Invalid copy image payload");
    }
    const input = rawInput as DesktopCopyImageIpcPayload;
    const mode =
      input.mode === "image" || input.mode === "file" || input.mode === "image+file" ? input.mode : "image+file";
    const safeName = sanitizeDownloadFilename(input.filename, "image.png");
    const needsFile = mode === "file" || mode === "image+file";
    const needsBitmap = mode === "image" || mode === "image+file";

    let stagedPath: string | null = null;
    if (needsFile) {
      stagedPath = await stageFileForClipboard(safeName, input);
    }

    let pngBytes: Uint8Array | null = null;
    if (needsBitmap) {
      const explicitPng = toUint8Array(input.pngBytes, MAX_CLIPBOARD_FILE_BYTES);
      if (explicitPng && explicitPng.byteLength > 0) {
        pngBytes = explicitPng;
      } else {
        const rawBytes = toUint8Array(input.bytes, MAX_CLIPBOARD_FILE_BYTES);
        if (rawBytes && hasPngSignature(rawBytes)) {
          pngBytes = rawBytes;
        } else if (stagedPath && typeof nativeImage?.createFromPath === "function") {
          const img = nativeImage.createFromPath(stagedPath);
          if (img && !img.isEmpty()) {
            const out = img.toPNG();
            if (out.byteLength > 0) pngBytes = new Uint8Array(out);
          }
        } else if (rawBytes && typeof nativeImage?.createFromBuffer === "function") {
          const img = nativeImage.createFromBuffer(Buffer.from(rawBytes));
          if (img && !img.isEmpty()) {
            const out = img.toPNG();
            if (out.byteLength > 0) pngBytes = new Uint8Array(out);
          }
        } else if (typeof input.localPath === "string" && input.localPath.trim()) {
          const authorized = await resolveAuthorizedPath(input.localPath.trim(), {
            allowDirectories: false,
            allowSavedFiles: true,
            allowProfileAndConfig: false,
          });
          if (authorized && typeof nativeImage?.createFromPath === "function") {
            const img = nativeImage.createFromPath(authorized);
            if (img && !img.isEmpty()) {
              const out = img.toPNG();
              if (out.byteLength > 0) pngBytes = new Uint8Array(out);
            }
          }
        }
      }
    }

    if (mode === "image") {
      if (!pngBytes) throw new Error("Unable to encode PNG bitmap for clipboard");
      await clipboard.write([
        new ClipboardItemCtor({ "image/png": new Blob([Buffer.from(pngBytes)], { type: "image/png" }) }),
      ]);
      return true;
    }

    if (!stagedPath) {
      throw new Error("Unable to stage file for clipboard");
    }
    const fileUri = pathToFileURL(stagedPath).href;
    if (mode === "file" || !pngBytes) {
      await clipboard.write([new ClipboardItemCtor({ "text/uri-list": fileUri })]);
      return true;
    }

    // Composite mode: write original file reference + PNG bitmap atomically so Finder/chat apps
    // paste the original file (preserving format/GIF/SVG/filename) while bitmap-only editors get PNG.
    // On macOS, emitting NSFilenamesPboardType + public.file-url before image/png keeps file-paste
    // precedence ahead of PNG in NSPasteboard while preserving public.png / public.tiff for bitmap apps.
    try {
      const pngBlob = new Blob([Buffer.from(pngBytes)], { type: "image/png" });
      if (hostPlatform === "darwin") {
        await clipboard.write([
          new ClipboardItemCtor({
            'electron application/osclipboard;format="NSFilenamesPboardType"': new Blob(
              [buildDarwinFilenamesPlist(stagedPath)],
              { type: "application/octet-stream" },
            ),
            'electron application/osclipboard;format="public.file-url"': new Blob([fileUri], {
              type: "application/octet-stream",
            }),
            "image/png": pngBlob,
          }),
        ]);
      } else {
        await clipboard.write([
          new ClipboardItemCtor({
            "text/uri-list": fileUri,
            "image/png": pngBlob,
          }),
        ]);
      }
      return true;
    } catch {
      await clipboard.write([new ClipboardItemCtor({ "text/uri-list": fileUri })]);
      return true;
    }
  }

  return {
    revealPath,
    saveFile,
    copyFileToClipboard,
    copyImageToClipboard,
    pruneClipboardStage,
    trackSavedPath,
    _stageRoot: stageRoot,
  };
}
