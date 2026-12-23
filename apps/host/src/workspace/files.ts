// Scoped read/write access to files inside a Workspace. Paths are workspace-relative and may not escape it,
// including through symbolic links. Protected metadata paths (.git) cannot be mutated through file APIs.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import {
  binaryFilePreview,
  type FileContent,
  type FileCreateResult,
  type FileEntry,
  type FileRenameResult,
  MAX_WORKSPACE_DOWNLOAD_BYTES,
  normalizeRelativePath,
  resumableBinarySuffix,
  type WorkspaceTree,
} from "@ramulus/core";
import { isWindowsDeviceName, relativePathInside } from "../util/paths.ts";

export class FileAccessError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 503;
  readonly code: string;
  readonly current?: FileContent | undefined;
  constructor(
    status: 400 | 401 | 403 | 404 | 409 | 413 | 503,
    message: string,
    options?: { code?: string; current?: FileContent | undefined },
  ) {
    super(message);
    this.status = status;
    this.code = options?.code ?? "file_access";
    this.current = options?.current;
  }
}

const MAX_ENTRIES = 2000;
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const HIDDEN = new Set([".git", ".DS_Store"]);
const LIST_DIR_CONCURRENCY = 16;
const TREE_WALK_CONCURRENCY = 16;
const DEFAULT_TREE_MAX_FILES = 5_000;
const DEFAULT_TREE_MAX_DEPTH = 10;
const TREE_SKIP_DIRS = new Set([
  ".git",
  ".DS_Store",
  "node_modules",
  ".turbo",
  "dist",
  ".next",
  "target",
  ".cache",
  "__pycache__",
  ".venv",
  ".nuxt",
  ".svelte-kit",
  ".parcel-cache",
  ".pnpm-store",
]);

function isInside(root: string, target: string): boolean {
  const back = relative(root, target);
  return back !== ".." && !back.startsWith(`..${sep}`) && !isAbsolute(back);
}

function isProtectedPath(norm: string): boolean {
  return norm === ".git" || norm.startsWith(".git/");
}

function hashTextVersion(buf: Buffer): string {
  return `sha256:${createHash("sha256").update(buf).digest("hex").slice(0, 24)}`;
}

function statVersion(size: number, mtimeMs: number): string {
  return `stat:${size}:${Math.trunc(mtimeMs)}`;
}

export async function resolveInside(root: string, rel: string): Promise<{ root: string; abs: string; rel: string }> {
  const norm = normalizeRelativePath(rel);
  if (norm === null) throw new FileAccessError(400, "Path cannot escape the workspace");
  let realRoot: string;
  let abs: string;
  try {
    realRoot = await realpath(root);
    abs = await realpath(join(realRoot, norm));
  } catch {
    throw new FileAccessError(404, "File not found");
  }
  if (!isInside(realRoot, abs)) throw new FileAccessError(403, "Path cannot escape the workspace");
  return { root: realRoot, abs, rel: norm };
}

/**
 * Resolves a mutation path inside the workspace without requiring the final target to already exist.
 * Rejects empty paths, `.git` paths, and any ancestor symlink escaping the workspace.
 */
export async function resolveMutationTarget(
  root: string,
  rel: string,
): Promise<{ root: string; abs: string; rel: string }> {
  const norm = normalizeRelativePath(rel);
  if (!norm) throw new FileAccessError(400, "Provide a valid workspace-relative path");
  if (isProtectedPath(norm)) throw new FileAccessError(403, "Cannot directly modify files inside .git");
  const realRoot = await realpath(root).catch(() => {
    throw new FileAccessError(404, "Workspace not found");
  });
  const segments = norm.split("/");
  if (
    process.platform === "win32" &&
    segments.some(
      (part) =>
        isWindowsDeviceName(part) || /[<>:"|?*]|[. ]$/.test(part) || [...part].some((ch) => ch.charCodeAt(0) < 32),
    )
  ) {
    throw new FileAccessError(400, "Invalid Windows file or folder name");
  }
  if (norm.includes("\0")) {
    throw new FileAccessError(400, "Path contains invalid characters");
  }
  // Walk existing ancestors to ensure no existing symlink redirects outside realRoot.
  let cur = realRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    cur = join(cur, segments[i] as string);
    const st = await lstat(cur).catch(() => null);
    if (!st) break;
    if (st.isSymbolicLink()) {
      const target = await realpath(cur).catch(() => null);
      if (!target || !isInside(realRoot, target)) throw new FileAccessError(403, "Path cannot escape the workspace");
    } else if (!st.isDirectory()) {
      throw new FileAccessError(400, "Parent path is not a directory");
    }
  }
  const abs = join(realRoot, ...segments);
  if (!isInside(realRoot, abs) || abs === realRoot) throw new FileAccessError(403, "Path cannot escape the workspace");
  return { root: realRoot, abs, rel: norm };
}

/** Ensures parent directories exist and stay inside realRoot without following external symlinks. */
async function ensureParentDirInside(realRoot: string, targetAbs: string): Promise<string> {
  const parent = dirname(targetAbs);
  if (!isInside(realRoot, parent)) throw new FileAccessError(403, "Path cannot escape the workspace");
  await mkdir(parent, { recursive: true });
  const realParent = await realpath(parent).catch(() => {
    throw new FileAccessError(404, "Target folder not found");
  });
  if (!isInside(realRoot, realParent)) throw new FileAccessError(403, "Path cannot escape the workspace");
  return realParent;
}

async function resolveDirEntry(realRoot: string, abs: string, base: string, d: Dirent): Promise<FileEntry | null> {
  const path = base ? `${base}/${d.name}` : d.name;
  if (d.isDirectory()) {
    return { name: d.name, path, kind: "dir", size: null };
  }
  if (d.isFile()) {
    const st = await lstat(join(abs, d.name)).catch(() => null);
    return st?.isFile() ? { name: d.name, path, kind: "file", size: st.size } : null;
  }
  if (d.isSymbolicLink()) {
    const child = join(abs, d.name);
    const target = await realpath(child).catch(() => null);
    if (!target || !isInside(realRoot, target)) return null;
    const st = await lstat(target).catch(() => null);
    if (st?.isFile()) return { name: d.name, path, kind: "file", size: st.size };
    if (st?.isDirectory()) return { name: d.name, path, kind: "dir", size: null };
  }
  return null;
}

export async function listDir(root: string, rel: string): Promise<FileEntry[]> {
  const { root: realRoot, abs, rel: base } = await resolveInside(root, rel);
  const dirents = await readdir(abs, { withFileTypes: true }).catch(() => {
    throw new FileAccessError(404, "Not a readable directory");
  });
  const candidates = dirents.filter((d) => !HIDDEN.has(d.name));
  const entries: FileEntry[] = [];
  for (let i = 0; i < candidates.length && entries.length < MAX_ENTRIES; i += LIST_DIR_CONCURRENCY) {
    const batch = candidates.slice(i, i + LIST_DIR_CONCURRENCY);
    const resolved = await Promise.all(batch.map((d) => resolveDirEntry(realRoot, abs, base, d)));
    for (const item of resolved) {
      if (!item) continue;
      entries.push(item);
      if (entries.length >= MAX_ENTRIES) break;
    }
  }
  return entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
}

export interface ReadWorkspaceTreeOptions {
  maxFiles?: number;
  maxDepth?: number;
  signal?: AbortSignal;
}

/**
 * Performs a single bounded async walk of a workspace directory, skipping build/vendor folders
 * and symlinks escaping the workspace, and computes a lightweight ETag from directory mtimes + count.
 */
export async function readWorkspaceTree(
  root: string,
  options: ReadWorkspaceTreeOptions = {},
): Promise<{ tree: WorkspaceTree; etag: string }> {
  const maxFiles = Math.max(1, Math.trunc(options.maxFiles ?? DEFAULT_TREE_MAX_FILES));
  const maxDepth = Math.max(0, Math.trunc(options.maxDepth ?? DEFAULT_TREE_MAX_DEPTH));
  const signal = options.signal;
  signal?.throwIfAborted();

  const realRoot = await realpath(root).catch(() => {
    throw new FileAccessError(404, "Workspace not found");
  });

  const files: string[] = [];
  const dirMtimes: string[] = [];
  let truncated = false;
  const visitedDirs = new Set<string>([realRoot]);

  interface WalkDir {
    abs: string;
    rel: string;
    depth: number;
  }

  let frontier: WalkDir[] = [{ abs: realRoot, rel: "", depth: 0 }];

  while (frontier.length > 0 && !truncated) {
    signal?.throwIfAborted();
    const nextFrontier: WalkDir[] = [];
    for (let i = 0; i < frontier.length && !truncated; i += TREE_WALK_CONCURRENCY) {
      signal?.throwIfAborted();
      const batch = frontier.slice(i, i + TREE_WALK_CONCURRENCY);
      const scanned = await Promise.all(
        batch.map(async (dir) => {
          const [st, dirents] = await Promise.all([
            stat(dir.abs).catch(() => null),
            readdir(dir.abs, { withFileTypes: true }).catch(() => null),
          ]);
          return { dir, st, dirents };
        }),
      );
      for (const { dir, st, dirents } of scanned) {
        if (!dirents) continue;
        if (st) dirMtimes.push(`${dir.rel}:${Math.trunc(st.mtimeMs)}`);
        for (const d of dirents) {
          if (HIDDEN.has(d.name)) continue;
          const childRel = dir.rel ? `${dir.rel}/${d.name}` : d.name;
          const childAbs = join(dir.abs, d.name);
          if (d.isDirectory()) {
            if (TREE_SKIP_DIRS.has(d.name)) continue;
            if (dir.depth < maxDepth) {
              nextFrontier.push({ abs: childAbs, rel: childRel, depth: dir.depth + 1 });
            } else {
              truncated = true;
            }
            continue;
          }
          if (d.isFile()) {
            if (files.length >= maxFiles) {
              truncated = true;
              break;
            }
            files.push(childRel);
            continue;
          }
          if (d.isSymbolicLink()) {
            const target = await realpath(childAbs).catch(() => null);
            if (!target || !isInside(realRoot, target)) continue;
            const targetStat = await lstat(target).catch(() => null);
            if (targetStat?.isFile()) {
              if (files.length >= maxFiles) {
                truncated = true;
                break;
              }
              files.push(childRel);
            } else if (targetStat?.isDirectory()) {
              if (TREE_SKIP_DIRS.has(d.name)) continue;
              if (visitedDirs.has(target)) continue;
              if (dir.depth < maxDepth) {
                visitedDirs.add(target);
                nextFrontier.push({ abs: target, rel: childRel, depth: dir.depth + 1 });
              } else {
                truncated = true;
              }
            }
          }
        }
        if (truncated) break;
      }
    }
    frontier = nextFrontier;
  }

  files.sort();
  dirMtimes.sort();
  const hash = createHash("sha1");
  hash.update(String(files.length));
  hash.update("\0");
  hash.update(truncated ? "1" : "0");
  hash.update("\0");
  for (const dm of dirMtimes) {
    hash.update(dm);
    hash.update("\n");
  }
  const etag = `W/"tree-${hash.digest("hex").slice(0, 20)}"`;
  return {
    tree: { files, truncated, scannedAt: Date.now() },
    etag,
  };
}

export async function openWorkspaceFile(root: string, rel: string) {
  const { abs, rel: path } = await resolveInside(root, rel);
  const candidate = await lstat(abs).catch(() => null);
  if (!candidate) throw new FileAccessError(404, "File not found");
  if (!candidate.isFile()) throw new FileAccessError(400, "Not a file");
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fh = await open(abs, flags).catch(() => {
    throw new FileAccessError(404, "File not found");
  });
  return { fh, path, abs };
}

export async function readText(root: string, rel: string): Promise<FileContent> {
  const { fh, path } = await openWorkspaceFile(root, rel);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new FileAccessError(400, "Not a file");
    const len = Math.min(st.size, MAX_TEXT_BYTES);
    const buf = Buffer.alloc(len);
    let bytes = 0;
    while (bytes < len) {
      const { bytesRead } = await fh.read(buf, bytes, len - bytes, bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
    }
    const slice = buf.subarray(0, bytes);
    const binary = slice.subarray(0, Math.min(bytes, 8000)).includes(0);
    const truncated = st.size > MAX_TEXT_BYTES;
    return {
      path,
      size: st.size,
      text: binary ? null : slice.toString("utf8"),
      truncated,
      version: binary || truncated ? statVersion(st.size, st.mtimeMs) : hashTextVersion(slice),
    };
  } finally {
    await fh.close();
  }
}

export async function writeText(
  root: string,
  rel: string,
  text: string,
  expectedVersion?: string,
): Promise<FileContent> {
  const data = Buffer.from(text, "utf8");
  if (data.byteLength > MAX_TEXT_BYTES) {
    throw new FileAccessError(413, "File content exceeds maximum save size");
  }
  const { root: realRoot, abs, rel: path } = await resolveMutationTarget(root, rel);
  const existing = await lstat(abs).catch(() => null);
  let targetAbs = abs;
  let mode = 0o644;

  if (existing) {
    if (existing.isSymbolicLink()) {
      const resolved = await realpath(abs).catch(() => null);
      if (!resolved || !isInside(realRoot, resolved)) {
        throw new FileAccessError(403, "Path cannot escape the workspace");
      }
      const targetStat = await lstat(resolved).catch(() => null);
      if (!targetStat?.isFile()) throw new FileAccessError(400, "Not a file");
      targetAbs = resolved;
      mode = targetStat.mode & 0o777;
    } else if (!existing.isFile()) {
      throw new FileAccessError(400, "Not a file");
    } else {
      mode = existing.mode & 0o777;
    }

    if (expectedVersion !== undefined) {
      const current = await readText(root, path);
      if (current.version !== expectedVersion) {
        throw new FileAccessError(
          409,
          "File on disk was modified externally; review before overwriting or reloading.",
          {
            code: "file_conflict",
            current,
          },
        );
      }
    }
  } else if (expectedVersion !== undefined) {
    throw new FileAccessError(409, "File on disk no longer exists or was moved.", { code: "file_conflict" });
  } else {
    await ensureParentDirInside(realRoot, targetAbs);
  }

  const parentDir = dirname(targetAbs);
  const realParent = await realpath(parentDir).catch(() => {
    throw new FileAccessError(404, "Target folder not found");
  });
  if (!isInside(realRoot, realParent)) throw new FileAccessError(403, "Path cannot escape the workspace");

  const tempPath = join(realParent, `.ramulus-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let written = false;
  try {
    const fh = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    try {
      await fh.writeFile(data);
      await fh.sync().catch(() => {});
    } finally {
      await fh.close();
    }
    written = true;
    await rename(tempPath, targetAbs);
    written = false;
  } finally {
    if (written) await unlink(tempPath).catch(() => {});
  }

  return {
    path,
    size: data.byteLength,
    text,
    truncated: false,
    version: hashTextVersion(data),
  };
}

export async function createEntry(
  root: string,
  rel: string,
  kind: "file" | "dir",
  text = "",
): Promise<FileCreateResult> {
  const { root: realRoot, abs, rel: path } = await resolveMutationTarget(root, rel);
  const existing = await lstat(abs).catch(() => null);
  if (existing)
    throw new FileAccessError(409, "A file or folder with that name already exists", { code: "already_exists" });
  await ensureParentDirInside(realRoot, abs);
  const name = path.split("/").at(-1) ?? path;

  if (kind === "dir") {
    await mkdir(abs);
    return {
      entry: { name, path, kind: "dir", size: null },
      content: null,
    };
  }

  const data = Buffer.from(text, "utf8");
  if (data.byteLength > MAX_TEXT_BYTES) {
    throw new FileAccessError(413, "File content exceeds maximum save size");
  }
  const fh = await open(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === "EEXIST") {
        throw new FileAccessError(409, "A file or folder with that name already exists", { code: "already_exists" });
      }
      throw err;
    },
  );
  try {
    if (data.byteLength > 0) await fh.writeFile(data);
  } finally {
    await fh.close();
  }
  return {
    entry: { name, path, kind: "file", size: data.byteLength },
    content: {
      path,
      size: data.byteLength,
      text,
      truncated: false,
      version: hashTextVersion(data),
    },
  };
}

export async function renameEntry(root: string, fromRel: string, toRel: string): Promise<FileRenameResult> {
  const source = await resolveMutationTarget(root, fromRel);
  const dest = await resolveMutationTarget(root, toRel);
  if (source.rel === dest.rel) {
    const st = await lstat(source.abs).catch(() => null);
    if (!st) throw new FileAccessError(404, "File or folder not found");
    return { from: source.rel, to: dest.rel, kind: st.isDirectory() ? "dir" : "file" };
  }
  if (relativePathInside(source.abs, dest.abs)) {
    throw new FileAccessError(400, "Cannot move a folder into its own subdirectory");
  }
  const srcStat = await lstat(source.abs).catch(() => null);
  if (!srcStat) throw new FileAccessError(404, "File or folder not found");
  if (srcStat.isSymbolicLink()) {
    const target = await realpath(source.abs).catch(() => null);
    if (!target || !isInside(source.root, target)) throw new FileAccessError(403, "Path cannot escape the workspace");
  }
  const dstStat = await lstat(dest.abs).catch(() => null);
  if (dstStat) {
    // On case-insensitive volumes both lookups resolve to one entry. Distinct
    // hard links can also share an inode, so check the actual directory spelling.
    const from = basename(source.abs);
    const to = basename(dest.abs);
    const sameEntry =
      srcStat.dev === dstStat.dev &&
      srcStat.ino === dstStat.ino &&
      dirname(source.abs) === dirname(dest.abs) &&
      from.toLowerCase() === to.toLowerCase();
    const names = sameEntry ? await readdir(dirname(source.abs)) : [];
    if (!names.includes(from) || names.includes(to)) {
      throw new FileAccessError(409, "A file or folder with that name already exists at the destination", {
        code: "already_exists",
      });
    }
  }

  await ensureParentDirInside(dest.root, dest.abs);
  await rename(source.abs, dest.abs);
  return {
    from: source.rel,
    to: dest.rel,
    kind: srcStat.isDirectory() ? "dir" : "file",
  };
}

export async function deleteEntry(root: string, rel: string): Promise<{ path: string; kind: "file" | "dir" }> {
  const { root: realRoot, abs, rel: path } = await resolveMutationTarget(root, rel);
  const st = await lstat(abs).catch(() => null);
  if (!st) throw new FileAccessError(404, "File or folder not found");
  if (st.isSymbolicLink()) {
    const target = await realpath(abs).catch(() => null);
    if (target && !isInside(realRoot, target)) throw new FileAccessError(403, "Path cannot escape the workspace");
    await unlink(abs);
    return { path, kind: "file" };
  }
  if (st.isDirectory()) {
    await rm(abs, { recursive: true });
    return { path, kind: "dir" };
  }
  await unlink(abs);
  return { path, kind: "file" };
}

const execFileAsync = promisify(execFile);

type ParsedByteRange = { ok: true; start: number; end: number } | { ok: false };

/**
 * Parses an RFC 9110 single byte-range header (`bytes=0-1023`, `bytes=1024-`, `bytes=-512`).
 * Rejects invalid syntax, multi-ranges, empty files, and out-of-bounds ranges.
 */
export function parseByteRange(header: string | null, totalSize: number): ParsedByteRange {
  if (!header || !Number.isSafeInteger(totalSize) || totalSize <= 0) return { ok: false };
  const match = /^bytes=([0-9]*)-([0-9]*)$/i.exec(header.trim());
  if (!match) return { ok: false };
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (!startRaw && !endRaw) return { ok: false };
  let start: number;
  let end: number;
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else if (!endRaw) {
    start = Number(startRaw);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { ok: false };
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    end = Number(endRaw);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= totalSize) {
      return { ok: false };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { ok: true, start, end };
}

export function previewEtagMatches(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const target = etag.replace(/^W\//i, "");
  return trimmed.split(",").some((tag) => tag.trim().replace(/^W\//i, "") === target);
}

export interface OpenPreviewRangeOptions {
  rangeHeader?: string | null;
  ifNoneMatch?: string | null;
  headOnly?: boolean;
  maxBytesOverride?: number;
  allowAnyFormat?: boolean;
  wantReprDigest?: boolean;
}

export type PreviewRangeResult =
  | {
      status: 304;
      size: number;
      etag: string;
      mime: string;
      body: null;
    }
  | {
      status: 416;
      size: number;
      etag: string;
      mime: string;
      body: null;
    }
  | {
      status: 200;
      size: number;
      length: number;
      etag: string;
      mime: string;
      body: ReadableStream<Uint8Array> | null;
    }
  | {
      status: 206;
      reprDigest?: string;
      size: number;
      start: number;
      end: number;
      length: number;
      etag: string;
      mime: string;
      body: ReadableStream<Uint8Array> | null;
    };

export async function previewIdentity(fh: Awaited<ReturnType<typeof open>>, maxBytes: number) {
  const st = await fh.stat({ bigint: true });
  if (!st.isFile()) throw new FileAccessError(400, "Not a file");
  if (st.size > BigInt(maxBytes)) throw new FileAccessError(413, "File exceeds preview size limit");
  const version = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const etag = `W/"preview-${createHash("sha256").update(version).digest("base64url")}"`;
  return { size: Number(st.size), etag };
}

/** Use the authorized handle and positional reads. A size bound prevents
 * unbounded work if another process appends to the file during hashing. */
async function previewReprDigest(
  fh: Awaited<ReturnType<typeof open>>,
  size: number,
  etag: string,
  signal: AbortSignal,
) {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  while (offset < size) {
    signal.throwIfAborted();
    const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
    if (!bytesRead) throw new FileAccessError(409, "Preview changed during transfer");
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if ((await previewIdentity(fh, Number.MAX_SAFE_INTEGER)).etag !== etag)
    throw new FileAccessError(409, "Preview changed during transfer");
  signal.throwIfAborted();
  return `sha-256=:${hash.digest("base64")}:`;
}

export async function openPreviewRange(
  root: string,
  rel: string,
  signal: AbortSignal,
  options: OpenPreviewRangeOptions = {},
): Promise<PreviewRangeResult> {
  const format = binaryFilePreview(rel);
  if (!format && !options.allowAnyFormat) {
    throw new FileAccessError(400, "No dedicated preview is available for this file format");
  }
  const effectiveMime = format?.mime ?? "application/octet-stream";
  const { fh } = await openWorkspaceFile(root, rel);
  let handoff = false;
  try {
    signal.throwIfAborted();
    const maxBytes = options.maxBytesOverride ?? format?.maxBytes ?? MAX_WORKSPACE_DOWNLOAD_BYTES;
    const { size, etag } = await previewIdentity(fh, maxBytes);

    if (options.ifNoneMatch && previewEtagMatches(options.ifNoneMatch, etag)) {
      return { status: 304, size, etag, mime: effectiveMime, body: null };
    }

    if (options.rangeHeader) {
      const parsed = parseByteRange(options.rangeHeader, size);
      if (!parsed.ok) {
        return { status: 416, size, etag, mime: effectiveMime, body: null };
      }
      const { start, end } = parsed;
      const length = end - start + 1;
      if (options.headOnly) {
        return { status: 206, size, start, end, length, etag, mime: effectiveMime, body: null };
      }
      signal.throwIfAborted();
      const reprDigest =
        options.wantReprDigest && resumableBinarySuffix(size, start, end)
          ? await previewReprDigest(fh, size, etag, signal)
          : undefined;
      const stream = fh.createReadStream({ start, end, signal, autoClose: true });
      const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
      handoff = true;
      return {
        status: 206,
        size,
        start,
        end,
        length,
        etag,
        mime: effectiveMime,
        body,
        ...(reprDigest ? { reprDigest } : {}),
      };
    }

    if (options.headOnly || size === 0) {
      return { status: 200, size, length: size, etag, mime: effectiveMime, body: null };
    }
    signal.throwIfAborted();
    const stream = fh.createReadStream({ start: 0, end: size - 1, signal, autoClose: true });
    const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
    handoff = true;
    return { status: 200, size, length: size, etag, mime: effectiveMime, body };
  } finally {
    if (!handoff) await fh.close().catch(() => {});
  }
}

export interface ImageThumbnailResult {
  bytes: Buffer;
  mime: "image/jpeg" | "image/png" | "image/webp";
  etag: string;
}

export interface RasterHeaderInfo {
  width: number;
  height: number;
  hasAlpha: boolean;
}

const THUMB_MIN_SOURCE_BYTES = 512 * 1024;
const THUMB_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const THUMB_MAX_EDGE_CAP = 2560;
const THUMB_LONG_EDGE_CAP = 4096;
const THUMB_LONG_ASPECT_RATIO = 2.2;
const THUMB_HEADER_READ_BYTES = 64 * 1024;
const THUMB_CACHE_MAX_ENTRIES = 64;
const THUMB_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const THUMB_MAX_CONCURRENCY = 2;
const THUMB_TIMEOUT_MS = 3500;
const THUMB_JPEG_QUALITY = 88;

/** Fast pure-Node header probe for raster dimensions and alpha channel without spawning subprocesses. */
export function inspectRasterHeader(buf: Buffer, mime: string): RasterHeaderInfo | null {
  if (buf.length < 12) return null;

  // PNG: 8-byte signature + IHDR chunk (width at 16, height at 20, colorType at 25).
  if (
    buf.length >= 26 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[12] === 0x49 &&
    buf[13] === 0x48 &&
    buf[14] === 0x44 &&
    buf[15] === 0x52
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width <= 0 || height <= 0) return null;
    const colorType = buf[25] ?? 0;
    const hasAlpha = colorType === 4 || colorType === 6 || (colorType === 3 && buf.includes(Buffer.from("tRNS")));
    return { width, height, hasAlpha };
  }

  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X.
  if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X") {
      const hasAlpha = Boolean((buf[20] ?? 0) & 0x10);
      const width = 1 + ((buf[24] ?? 0) | ((buf[25] ?? 0) << 8) | ((buf[26] ?? 0) << 16));
      const height = 1 + ((buf[27] ?? 0) | ((buf[28] ?? 0) << 8) | ((buf[29] ?? 0) << 16));
      return width > 0 && height > 0 ? { width, height, hasAlpha } : null;
    }
    if (chunk === "VP8L" && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      const hasAlpha = Boolean((bits >>> 28) & 1);
      return width > 0 && height > 0 ? { width, height, hasAlpha } : null;
    }
    if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height, hasAlpha: false } : null;
    }
  }

  // JPEG: walk markers until SOF0..SOF15 (excluding DHT/DAC/JPG).
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let pos = 2;
    while (pos + 4 <= buf.length) {
      while (pos < buf.length && buf[pos] === 0xff) pos++;
      if (pos >= buf.length) break;
      const marker = buf[pos];
      if (marker === undefined) break;
      pos++;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (pos + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = buf.readUInt16BE(pos + 3);
        const width = buf.readUInt16BE(pos + 5);
        return width > 0 && height > 0 ? { width, height, hasAlpha: false } : null;
      }
      pos += segLen;
    }
  }

  // BMP: "BM" + DIB header.
  if (mime === "image/bmp" && buf.length >= 30 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const width = Math.abs(buf.readInt32LE(18));
    const height = Math.abs(buf.readInt32LE(22));
    const bpp = buf.readUInt16LE(28);
    return width > 0 && height > 0 ? { width, height, hasAlpha: bpp === 32 } : null;
  }

  return null;
}

/**
 * Computes the effective longest-edge cap for thumbnail resizing while protecting extreme
 * tall/wide screenshots from having their short axis crushed to unreadable widths.
 * Returns `null` when the source already fits cleanly and should be served untouched.
 */
export function resolveThumbnailTargetEdge(header: RasterHeaderInfo | null, clampedEdge: number): number | null {
  if (!header) return clampedEdge;
  const longSide = Math.max(header.width, header.height);
  const shortSide = Math.min(header.width, header.height);
  if (shortSide <= 0) return clampedEdge;
  const aspect = longSide / shortSide;
  if (aspect >= THUMB_LONG_ASPECT_RATIO) {
    // Keep the readable short axis up to `clampedEdge` (capped so the long axis stays <= 4096px).
    if (shortSide <= clampedEdge && longSide <= THUMB_LONG_EDGE_CAP) return null;
    const targetLong = Math.min(THUMB_LONG_EDGE_CAP, Math.round(clampedEdge * aspect));
    return longSide <= targetLong ? null : Math.max(clampedEdge, targetLong);
  }
  return longSide <= clampedEdge ? null : clampedEdge;
}

const thumbCache = new Map<string, ImageThumbnailResult>();
let thumbCacheBytes = 0;
const thumbInflight = new Map<string, Promise<ImageThumbnailResult | null>>();
let activeThumbJobs = 0;
const thumbWaitQueue: (() => void)[] = [];

function setThumbCache(key: string, entry: ImageThumbnailResult): void {
  if (entry.bytes.byteLength > THUMB_CACHE_MAX_BYTES) return;
  const prev = thumbCache.get(key);
  if (prev) {
    thumbCacheBytes -= prev.bytes.byteLength;
    thumbCache.delete(key);
  }
  thumbCache.set(key, entry);
  thumbCacheBytes += entry.bytes.byteLength;
  while (thumbCache.size > THUMB_CACHE_MAX_ENTRIES || thumbCacheBytes > THUMB_CACHE_MAX_BYTES) {
    const oldest = thumbCache.entries().next().value;
    if (!oldest) break;
    thumbCache.delete(oldest[0]);
    thumbCacheBytes -= oldest[1].bytes.byteLength;
  }
}

async function withThumbSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeThumbJobs >= THUMB_MAX_CONCURRENCY) {
    await new Promise<void>((resolve) => thumbWaitQueue.push(resolve));
  }
  activeThumbJobs++;
  try {
    return await fn();
  } finally {
    activeThumbJobs--;
    const next = thumbWaitQueue.shift();
    if (next) next();
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function generateThumbnailFile(
  abs: string,
  originalSize: number,
  targetLongEdge: number,
  outputFormat: "png" | "jpeg",
  etag: string,
): Promise<ImageThumbnailResult | null> {
  const ext = outputFormat === "png" ? "png" : "jpg";
  const mime: ImageThumbnailResult["mime"] = outputFormat === "png" ? "image/png" : "image/jpeg";
  const outPath = join(tmpdir(), `ramulus-thumb-${process.pid}-${randomBytes(8).toString("hex")}.${ext}`);
  try {
    let generated = false;
    if (process.platform === "darwin") {
      try {
        const sipsArgs =
          outputFormat === "png"
            ? ["-Z", String(targetLongEdge), "-s", "format", "png", "-o", outPath, abs]
            : [
                "-Z",
                String(targetLongEdge),
                "-s",
                "format",
                "jpeg",
                "-s",
                "formatOptions",
                String(THUMB_JPEG_QUALITY),
                "-o",
                outPath,
                abs,
              ];
        await execFileAsync("/usr/bin/sips", sipsArgs, { timeout: THUMB_TIMEOUT_MS, maxBuffer: 256 * 1024 });
        generated = true;
      } catch {
        // Fall through to ffmpeg fallback for formats not decoded by sips (e.g. WebP/AVIF).
      }
    }
    if (!generated) {
      try {
        const scaleFilter = `scale='min(${targetLongEdge},iw)':'min(${targetLongEdge},ih)':force_original_aspect_ratio=decrease:flags=lanczos`;
        const ffmpegArgs =
          outputFormat === "png"
            ? ["-v", "error", "-y", "-i", abs, "-vf", scaleFilter, "-frames:v", "1", outPath]
            : ["-v", "error", "-y", "-i", abs, "-vf", scaleFilter, "-frames:v", "1", "-q:v", "2", outPath];
        await execFileAsync("ffmpeg", ffmpegArgs, { timeout: THUMB_TIMEOUT_MS, maxBuffer: 256 * 1024 });
        generated = true;
      } catch {
        return null;
      }
    }
    const bytes = await readFile(outPath).catch(() => null);
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength >= originalSize) return null;
    return { bytes, mime, etag };
  } finally {
    await unlink(outPath).catch(() => {});
  }
}

export async function readImageThumbnail(
  root: string,
  rel: string,
  signal: AbortSignal,
  maxEdge = 1280,
): Promise<ImageThumbnailResult | null> {
  signal.throwIfAborted();
  const format = binaryFilePreview(rel);
  if (!format || format.kind !== "image") return null;
  if (format.mime === "image/svg+xml" || format.mime === "image/gif") return null;

  const { fh, abs } = await openWorkspaceFile(root, rel);
  let originalSize = 0;
  let cacheKey = "";
  let targetLongEdge: number | null = null;
  let outputFormat: "png" | "jpeg" = "jpeg";
  const clampedEdge = Math.min(
    THUMB_MAX_EDGE_CAP,
    Math.max(128, Math.round(Number.isFinite(maxEdge) ? maxEdge : 1280)),
  );
  try {
    signal.throwIfAborted();
    const st = await fh.stat({ bigint: true });
    if (!st.isFile()) throw new FileAccessError(400, "Not a file");
    if (st.size <= BigInt(THUMB_MIN_SOURCE_BYTES) || st.size > BigInt(THUMB_MAX_SOURCE_BYTES)) {
      return null;
    }
    originalSize = Number(st.size);
    const probeLen = Math.min(originalSize, THUMB_HEADER_READ_BYTES);
    const probeBuf = Buffer.allocUnsafe(probeLen);
    const { bytesRead } = await fh.read(probeBuf, 0, probeLen, 0);
    const header = inspectRasterHeader(probeBuf.subarray(0, bytesRead), format.mime);
    targetLongEdge = resolveThumbnailTargetEdge(header, clampedEdge);
    if (targetLongEdge === null) {
      // Source already fits within requested bounds — let caller serve the untouched original.
      return null;
    }
    outputFormat = format.mime === "image/png" || header?.hasAlpha ? "png" : "jpeg";
    cacheKey = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${targetLongEdge}:${outputFormat}`;
  } finally {
    await fh.close().catch(() => {});
  }

  const hit = thumbCache.get(cacheKey);
  if (hit) {
    thumbCache.delete(cacheKey);
    thumbCache.set(cacheKey, hit);
    return hit;
  }

  const etag = `W/"thumb-${createHash("sha256").update(cacheKey).digest("base64url")}"`;
  let inflight = thumbInflight.get(cacheKey);
  if (!inflight) {
    const resolvedEdge = targetLongEdge;
    inflight = withThumbSlot(async () => {
      const result = await generateThumbnailFile(abs, originalSize, resolvedEdge, outputFormat, etag);
      if (result) setThumbCache(cacheKey, result);
      return result;
    }).finally(() => {
      if (thumbInflight.get(cacheKey) === inflight) thumbInflight.delete(cacheKey);
    });
    thumbInflight.set(cacheKey, inflight);
  }
  return raceAbort(inflight, signal);
}
