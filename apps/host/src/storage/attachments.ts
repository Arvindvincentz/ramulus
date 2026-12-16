// Content-addressed attachment storage for workspace multimodal turns.
// Blobs live under <dataDir>/attachments/<sha256[0..2]>/<sha256>.<ext> with optional .thumb.webp.
// Metadata and workspace/agent ownership live in SQLite `attachments` table.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { access, mkdir, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { AttachmentKind, AttachmentRef, ResolvedAttachment } from "@ramulus/core";
import { newId } from "../util/ids.ts";
import type { Db } from "./db.ts";
import { DocumentExtractor, EXTRACTOR_VERSION } from "./document-extractor.ts";

export const MAX_IMAGE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_FILE_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_THUMB_BYTES = 512 * 1024;

const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

const ALLOWED_FILE_MIMES: Record<string, string> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "text/csv": "csv",
  "application/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/plain": "txt",
  "text/markdown": "md",
  "application/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
  "application/yaml": "yaml",
  "text/yaml": "yaml",
  "application/x-yaml": "yaml",
  "text/html": "html",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "text/typescript": "ts",
  "application/typescript": "ts",
  "text/x-python": "py",
  "application/x-python-code": "py",
  "application/x-sh": "sh",
  "text/x-shellscript": "sh",
  "application/sql": "sql",
  "text/x-sql": "sql",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/ogg": "ogg",
  "audio/webm": "webm",
  "video/webm": "webm",
  "video/mp4": "mp4",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/x-tar": "tar",
  "application/gzip": "gz",
  "application/x-gzip": "gz",
};

const ALLOWED_PLAIN_TEXT_EXTENSIONS = new Set([
  "csv",
  "tsv",
  "txt",
  "md",
  "json",
  "xml",
  "yaml",
  "yml",
  "html",
  "css",
  "js",
  "ts",
  "tsx",
  "jsx",
  "py",
  "rs",
  "go",
  "java",
  "sh",
  "sql",
]);

const ALLOWED_FILE_EXTENSIONS = new Set([
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  ...ALLOWED_PLAIN_TEXT_EXTENSIONS,
  "mp3",
  "m4a",
  "wav",
  "ogg",
  "webm",
  "mp4",
  "zip",
  "tar",
  "gz",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "avif",
  "svg",
]);

const ALLOWED_STORED_EXTENSIONS = new Set([...ALLOWED_FILE_EXTENSIONS, "bin"]);

export class AttachmentError extends Error {
  readonly code: string;
  readonly status: 400 | 404 | 413;
  constructor(status: 400 | 404 | 413, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface AttachmentRow {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  sha256: string;
  kind: string;
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  lqip: string | null;
  meta_json: string | null;
  bound_at: number | null;
  created_at: number;
}

export const SAFE_INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);

const VALID_MIME_RE = /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/;
const VALID_LQIP_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

interface AttachmentMeta {
  sourcePath?: string | null;
  lineStart?: number | null;
  lineEnd?: number | null;
  language?: string | null;
  url?: string | null;
  selector?: string | null;
  lineCount?: number | null;
  hasThumb?: boolean;
  thumbSha?: string | null;
  thumbMime?: string | null;
  ext?: string | null;
}

export interface CreateAttachmentInput {
  kind: AttachmentKind;
  name: string;
  mime: string;
  bytes: Buffer;
  thumbBytes?: Buffer | null;
  sha256?: string | null;
  width?: number | null;
  height?: number | null;
  lqip?: string | null;
  sourcePath?: string | null;
  lineStart?: number | null;
  lineEnd?: number | null;
  language?: string | null;
  url?: string | null;
  selector?: string | null;
  lineCount?: number | null;
}

export interface StoredAttachment {
  ref: AttachmentRef;
  workspaceId: string;
  agentId: string | null;
  filePath: string;
  thumbPath: string | null;
  thumbMime: string | null;
}

function normalizeMime(mime: string): string {
  return mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function sanitizeFilenameExtension(name: string | null | undefined): string | null {
  if (!name) return null;
  const base = basename(name.replace(/\\/g, "/")).trim();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot >= base.length - 1) return null;
  const raw = base.slice(dot + 1).toLowerCase();
  if (!/^[a-z0-9]{1,10}$/.test(raw)) return null;
  return ALLOWED_FILE_EXTENSIONS.has(raw) ? raw : null;
}

export function resolveAttachmentExtension(
  kind: AttachmentKind,
  mime: string,
  name?: string | null,
  strict = false,
): string {
  if (strict && !VALID_MIME_RE.test(mime)) {
    throw new AttachmentError(400, "invalid_mime", `Invalid MIME type: ${mime || "unknown"}`);
  }
  if (kind === "image" || kind === "browser_capture") {
    const ext = ALLOWED_IMAGE_MIMES[mime];
    if (!ext) {
      if (strict) throw new AttachmentError(400, "unsupported_mime", `Unsupported image format: ${mime || "unknown"}`);
      return "bin";
    }
    return ext;
  }
  if (mime === "text/plain") {
    const fromName = sanitizeFilenameExtension(name);
    if (fromName && ALLOWED_PLAIN_TEXT_EXTENSIONS.has(fromName)) return fromName;
    return "txt";
  }
  const fromMime = ALLOWED_FILE_MIMES[mime] ?? ALLOWED_IMAGE_MIMES[mime];
  if (fromMime) return fromMime;
  return sanitizeFilenameExtension(name) ?? "bin";
}

function sniffRasterThumb(bytes: Buffer): { mime: string; ext: string } | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: "image/png", ext: "png" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (bytes.subarray(0, 4).toString("ascii") === "GIF8") {
    return { mime: "image/gif", ext: "gif" };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}

function sniffImageMime(bytes: Buffer, declaredMime: string): boolean {
  if (bytes.length < 4) return false;
  if (declaredMime === "image/png") {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  }
  if (declaredMime === "image/jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (declaredMime === "image/gif") {
    return bytes.subarray(0, 4).toString("ascii") === "GIF8";
  }
  if (declaredMime === "image/webp") {
    return (
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  if (declaredMime === "image/avif") {
    if (bytes.length < 12 || bytes.subarray(4, 8).toString("ascii") !== "ftyp") return false;
    const brands = bytes.subarray(8, Math.min(bytes.length, 32)).toString("ascii");
    return brands.includes("avif") || brands.includes("avis") || brands.includes("mif1");
  }
  if (declaredMime === "image/svg+xml") {
    let head = bytes
      .subarray(0, Math.min(bytes.length, 1024))
      .toString("utf8")
      .replace(/^\uFEFF/, "");
    let searchFrom = 0;
    while (true) {
      const idx = head.indexOf("<!--", searchFrom);
      if (idx === -1) break;
      const end = head.indexOf("-->", idx + 4);
      if (end === -1) break;
      head = head.slice(0, idx) + head.slice(end + 3);
      searchFrom = Math.max(0, idx - 3);
    }
    const rawHead = head.trimStart().toLowerCase();
    return rawHead.startsWith("<svg") || (rawHead.startsWith("<?xml") && rawHead.includes("<svg"));
  }
  return false;
}

function sanitizeLqip(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length > 8_192 || !VALID_LQIP_RE.test(trimmed)) return null;
  return trimmed;
}

function parseMeta(raw: string | null): AttachmentMeta {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as AttachmentMeta) : {};
  } catch {
    return {};
  }
}

export class AttachmentStore {
  private readonly db: Db;
  private readonly root: string;
  private readonly now: () => number;
  readonly extractor: DocumentExtractor;

  constructor(db: Db, dataDir: string, now: () => number = Date.now, extractor?: DocumentExtractor) {
    this.db = db;
    this.root = join(dataDir, "attachments");
    this.now = now;
    this.extractor = extractor ?? new DocumentExtractor(db, { now });
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  private blobPath(sha256: string, ext: string): string {
    return join(this.root, sha256.slice(0, 2), `${sha256}.${ext}`);
  }

  private thumbPath(sha256: string, ext = "webp"): string {
    return join(this.root, sha256.slice(0, 2), `${sha256}.thumb.${ext}`);
  }

  private storedExt(row: Pick<AttachmentRow, "kind" | "name" | "mime" | "meta_json">): string {
    const meta = parseMeta(row.meta_json);
    if (meta.ext && ALLOWED_STORED_EXTENSIONS.has(meta.ext)) return meta.ext;
    return resolveAttachmentExtension(row.kind as AttachmentKind, normalizeMime(row.mime), row.name, false);
  }

  private toStored(row: AttachmentRow): StoredAttachment {
    const meta = parseMeta(row.meta_json);
    const kind = row.kind as AttachmentKind;
    const ext = this.storedExt(row);
    const filePath = this.blobPath(row.sha256, ext);
    let tPath: string | null = null;
    let thumbMime: string | null = null;
    if (meta.thumbSha && meta.thumbMime) {
      const tExt = ALLOWED_IMAGE_MIMES[meta.thumbMime] ?? "webp";
      tPath = this.thumbPath(meta.thumbSha, tExt);
      thumbMime = meta.thumbMime;
    } else if (meta.hasThumb) {
      tPath = this.thumbPath(row.sha256, "webp");
      thumbMime = "image/webp";
    }
    const safeLqip = sanitizeLqip(row.lqip);
    const ref: AttachmentRef = {
      id: row.id,
      kind,
      name: row.name,
      mime: row.mime,
      size: row.size,
      sha256: row.sha256,
      ...(row.width !== null ? { width: row.width } : {}),
      ...(row.height !== null ? { height: row.height } : {}),
      ...(safeLqip !== null ? { lqip: safeLqip } : {}),
      ...(meta.sourcePath != null ? { sourcePath: meta.sourcePath } : {}),
      ...(meta.lineStart != null ? { lineStart: meta.lineStart } : {}),
      ...(meta.lineEnd != null ? { lineEnd: meta.lineEnd } : {}),
      ...(meta.language != null ? { language: meta.language } : {}),
      ...(meta.url != null ? { url: meta.url } : {}),
      ...(meta.selector != null ? { selector: meta.selector } : {}),
      ...(meta.lineCount != null ? { lineCount: meta.lineCount } : {}),
    };
    const resolvedThumbPath = tPath && existsSync(tPath) ? tPath : null;
    return {
      ref,
      workspaceId: row.workspace_id,
      agentId: row.agent_id,
      filePath,
      thumbPath: resolvedThumbPath,
      thumbMime: resolvedThumbPath ? thumbMime : null,
    };
  }

  findByHash(workspaceId: string, sha256: string): AttachmentRef | null {
    if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
    const row = this.db
      .stmt<[string, string], AttachmentRow>(
        "SELECT * FROM attachments WHERE workspace_id = ? AND sha256 = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(workspaceId, sha256);
    if (!row) return null;
    const stored = this.toStored(row);
    if (!existsSync(stored.filePath)) return null;
    // Refresh timestamp on unbound rows so dedupe-reused attachments aren't prematurely swept by orphan GC.
    if (row.bound_at === null) {
      this.db.stmt<[number, string]>("UPDATE attachments SET created_at = ? WHERE id = ?").run(this.now(), row.id);
    }
    return stored.ref;
  }

  get(id: string): StoredAttachment | null {
    const row = this.db.stmt<[string], AttachmentRow>("SELECT * FROM attachments WHERE id = ?").get(id);
    if (!row) return null;
    const stored = this.toStored(row);
    return existsSync(stored.filePath) ? stored : null;
  }

  private prepareAttachment(input: CreateAttachmentInput): {
    mime: string;
    isImage: boolean;
    ext: string;
    sha256: string;
    targetDir: string;
    targetPath: string;
    thumb: { sha: string; mime: string; dir: string; path: string; bytes: Buffer } | null;
    safeLqip: string | null;
  } {
    const mime = normalizeMime(input.mime);
    const isImage = input.kind === "image" || input.kind === "browser_capture";
    const maxBytes = isImage ? MAX_IMAGE_ATTACHMENT_BYTES : MAX_FILE_ATTACHMENT_BYTES;
    if (input.bytes.length === 0)
      throw new AttachmentError(400, "empty_attachment", "Attachment content cannot be empty");
    if (input.bytes.length > maxBytes) {
      throw new AttachmentError(
        413,
        "attachment_too_large",
        `Attachment exceeds size limit (max ${Math.round(maxBytes / 1024 / 1024)} MB)`,
      );
    }
    const ext = resolveAttachmentExtension(input.kind, mime, input.name, true);
    if (isImage && !sniffImageMime(input.bytes, mime)) {
      throw new AttachmentError(400, "invalid_image", "Image content does not match declared format");
    }
    if (input.thumbBytes && input.thumbBytes.length > MAX_THUMB_BYTES) {
      throw new AttachmentError(413, "thumb_too_large", "Thumbnail exceeds size limit");
    }

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    if (input.sha256 && input.sha256 !== sha256) {
      throw new AttachmentError(400, "hash_mismatch", "Attachment checksum does not match content");
    }

    const targetDir = join(this.root, sha256.slice(0, 2));
    const targetPath = this.blobPath(sha256, ext);

    let thumb: { sha: string; mime: string; dir: string; path: string; bytes: Buffer } | null = null;
    if (isImage && input.thumbBytes && input.thumbBytes.length > 0) {
      const sniffed = sniffRasterThumb(input.thumbBytes);
      if (sniffed) {
        const thumbSha = createHash("sha256").update(input.thumbBytes).digest("hex");
        thumb = {
          sha: thumbSha,
          mime: sniffed.mime,
          dir: join(this.root, thumbSha.slice(0, 2)),
          path: this.thumbPath(thumbSha, sniffed.ext),
          bytes: input.thumbBytes,
        };
      }
    }

    const safeLqip = isImage ? sanitizeLqip(input.lqip) : null;
    return { mime, isImage, ext, sha256, targetDir, targetPath, thumb, safeLqip };
  }

  private commitAttachmentRow(
    workspaceId: string,
    input: CreateAttachmentInput,
    prepared: ReturnType<AttachmentStore["prepareAttachment"]>,
  ): AttachmentRef {
    const { mime, ext, sha256, thumb, safeLqip } = prepared;
    const thumbSha = thumb?.sha ?? null;
    const thumbMime = thumb?.mime ?? null;

    // Deduplicate identical workspace + sha256 + kind + name if already present.
    const existing = this.db
      .stmt<[string, string, string, string], AttachmentRow>(
        "SELECT * FROM attachments WHERE workspace_id = ? AND sha256 = ? AND kind = ? AND name = ? LIMIT 1",
      )
      .get(workspaceId, sha256, input.kind, input.name);
    if (existing) {
      const existingMeta = parseMeta(existing.meta_json);
      let metaUpdated = false;
      if (thumbSha && thumbMime && !existingMeta.thumbSha) {
        existingMeta.thumbSha = thumbSha;
        existingMeta.thumbMime = thumbMime;
        existingMeta.hasThumb = true;
        metaUpdated = true;
      }
      if (metaUpdated || existing.bound_at === null || (safeLqip && !existing.lqip)) {
        this.db
          .stmt<[string | null, string | null, number, string]>(
            "UPDATE attachments SET meta_json = ?, lqip = coalesce(lqip, ?), created_at = CASE WHEN bound_at IS NULL THEN ? ELSE created_at END WHERE id = ?",
          )
          .run(
            Object.keys(existingMeta).length ? JSON.stringify(existingMeta) : existing.meta_json,
            safeLqip,
            this.now(),
            existing.id,
          );
        const refreshed = this.db
          .stmt<[string], AttachmentRow>("SELECT * FROM attachments WHERE id = ?")
          .get(existing.id) as AttachmentRow;
        return this.toStored(refreshed).ref;
      }
      return this.toStored(existing).ref;
    }

    const id = newId("att");
    const meta: AttachmentMeta = {
      ext,
      ...(input.sourcePath != null ? { sourcePath: input.sourcePath } : {}),
      ...(input.lineStart != null ? { lineStart: input.lineStart } : {}),
      ...(input.lineEnd != null ? { lineEnd: input.lineEnd } : {}),
      ...(input.language != null ? { language: input.language } : {}),
      ...(input.url != null ? { url: input.url } : {}),
      ...(input.selector != null ? { selector: input.selector } : {}),
      ...(input.lineCount != null ? { lineCount: input.lineCount } : {}),
      ...(thumbSha && thumbMime ? { hasThumb: true, thumbSha, thumbMime } : {}),
    };
    const safeName = input.name.slice(0, 260) || `attachment.${ext}`;
    const createdAt = this.now();
    this.db
      .stmt<
        [
          string,
          string,
          string,
          string,
          string,
          string,
          number,
          number | null,
          number | null,
          string | null,
          string | null,
          number,
        ]
      >(
        `INSERT INTO attachments
         (id, workspace_id, agent_id, sha256, kind, name, mime, size, width, height, lqip, meta_json, bound_at, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        workspaceId,
        sha256,
        input.kind,
        safeName,
        mime,
        input.bytes.length,
        input.width ?? null,
        input.height ?? null,
        safeLqip,
        Object.keys(meta).length ? JSON.stringify(meta) : null,
        createdAt,
      );

    const row = this.db
      .stmt<[string], AttachmentRow>("SELECT * FROM attachments WHERE id = ?")
      .get(id) as AttachmentRow;
    return this.toStored(row).ref;
  }

  create(workspaceId: string, input: CreateAttachmentInput): AttachmentRef {
    const prepared = this.prepareAttachment(input);
    mkdirSync(prepared.targetDir, { recursive: true, mode: 0o700 });
    if (!existsSync(prepared.targetPath)) {
      const tmp = `${prepared.targetPath}.${newId("tmp")}`;
      writeFileSync(tmp, input.bytes, { mode: 0o600 });
      renameSync(tmp, prepared.targetPath);
    }
    if (prepared.thumb) {
      mkdirSync(prepared.thumb.dir, { recursive: true, mode: 0o700 });
      if (!existsSync(prepared.thumb.path)) {
        const tmp = `${prepared.thumb.path}.${newId("tmp")}`;
        writeFileSync(tmp, prepared.thumb.bytes, { mode: 0o600 });
        renameSync(tmp, prepared.thumb.path);
      }
    }
    return this.commitAttachmentRow(workspaceId, input, prepared);
  }

  /** Non-blocking file-I/O attachment creation for HTTP upload handlers so multi-MB writes never stall the Host event loop. */
  async createAsync(workspaceId: string, input: CreateAttachmentInput): Promise<AttachmentRef> {
    const prepared = this.prepareAttachment(input);
    const writeBlobIfMissing = async (dir: string, targetPath: string, bytes: Buffer): Promise<void> => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const present = await access(targetPath).then(
        () => true,
        () => false,
      );
      if (present) return;
      const tmp = `${targetPath}.${newId("tmp")}`;
      await writeFile(tmp, bytes, { mode: 0o600 });
      await rename(tmp, targetPath);
    };
    const writes: Promise<void>[] = [writeBlobIfMissing(prepared.targetDir, prepared.targetPath, input.bytes)];
    if (prepared.thumb) {
      writes.push(writeBlobIfMissing(prepared.thumb.dir, prepared.thumb.path, prepared.thumb.bytes));
    }
    await Promise.all(writes);
    return this.commitAttachmentRow(workspaceId, input, prepared);
  }

  /** Verify every attachment belongs to `workspaceId` and resolve on-disk path / inline text / cached extraction. */
  resolveForWorkspace(workspaceId: string, refs?: readonly AttachmentRef[]): ResolvedAttachment[] {
    if (!refs || refs.length === 0) return [];
    const resolved: ResolvedAttachment[] = [];
    for (const ref of refs) {
      const stored = this.get(ref.id);
      if (!stored || stored.workspaceId !== workspaceId) {
        throw new AttachmentError(400, "attachment_not_found", `Workspace attachment not found: ${ref.name}`);
      }
      let inlineText: string | null = null;
      if (stored.ref.kind === "snippet" && stored.ref.size <= 256 * 1024) {
        try {
          inlineText = readFileSync(stored.filePath, "utf8");
        } catch {
          inlineText = null;
        }
      }
      const cached =
        inlineText === null && stored.ref.kind !== "image" && stored.ref.kind !== "browser_capture"
          ? this.extractor.getCached(stored.ref.sha256, EXTRACTOR_VERSION)
          : null;
      resolved.push({
        ...stored.ref,
        filePath: stored.filePath,
        ...(inlineText !== null ? { inlineText } : {}),
        ...(cached
          ? {
              extractedText: cached.text,
              extractedSummary: cached.summary,
              pageCount: cached.pageCount,
              sheetNames: cached.sheetNames,
              truncated: cached.truncated,
              extractorVersion: cached.extractorVersion,
            }
          : {}),
      });
    }
    return resolved;
  }

  /**
   * Verify workspace ownership and populate deterministic document extraction results (cached in SQLite)
   * on every non-image attachment before dispatching a turn to built-in Engine or external Agents.
   */
  async resolveWithExtractionForWorkspace(
    workspaceId: string,
    refs?: readonly AttachmentRef[],
  ): Promise<ResolvedAttachment[]> {
    const resolved = this.resolveForWorkspace(workspaceId, refs);
    if (resolved.length === 0) return [];
    return Promise.all(
      resolved.map(async (att): Promise<ResolvedAttachment> => {
        if (
          att.kind === "image" ||
          att.kind === "browser_capture" ||
          att.inlineText != null ||
          !att.filePath ||
          att.extractorVersion === EXTRACTOR_VERSION
        ) {
          return att;
        }
        try {
          const extracted = await this.extractor.extractFile({
            filePath: att.filePath,
            name: att.name,
            mime: att.mime,
            sha256: att.sha256,
          });
          if (extracted) {
            return {
              ...att,
              extractedText: extracted.text,
              extractedSummary: extracted.summary,
              pageCount: extracted.pageCount,
              sheetNames: extracted.sheetNames,
              truncated: extracted.truncated,
              extractorVersion: extracted.extractorVersion,
            };
          }
          return att;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ...att,
            extractedSummary: `Extraction unavailable: ${msg}`,
          };
        }
      }),
    );
  }

  /** Mark attachments as durably bound to an Agent so orphan GC retains them. */
  bindToAgent(workspaceId: string, agentId: string, refs?: readonly AttachmentRef[]): void {
    if (!refs || refs.length === 0) return;
    const now = this.now();
    const stmt = this.db.stmt<[string, number, string, string]>(
      "UPDATE attachments SET agent_id = coalesce(agent_id, ?), bound_at = coalesce(bound_at, ?) WHERE id = ? AND workspace_id = ?",
    );
    for (const ref of refs) stmt.run(agentId, now, ref.id, workspaceId);
  }

  /** Delete unbound attachments older than `maxAgeMs`; unlink physical blobs only when DB refcount hits zero. */
  gcOrphans(maxAgeMs = 24 * 60 * 60_000): number {
    const cutoff = this.now() - maxAgeMs;
    const orphans = this.db
      .stmt<[number], AttachmentRow>("SELECT * FROM attachments WHERE bound_at IS NULL AND created_at < ?")
      .all(cutoff);
    if (orphans.length === 0) return 0;

    const del = this.db.stmt<[string]>("DELETE FROM attachments WHERE id = ?");
    const checkBlobs = new Map<string, { sha256: string; ext: string }>();
    const checkThumbs = new Map<string, { thumbSha: string; ext: string; legacySha: string | null }>();
    const deletedShas = new Set<string>();

    this.db.transaction(() => {
      for (const row of orphans) {
        del.run(row.id);
        deletedShas.add(row.sha256);
        const ext = this.storedExt(row);
        checkBlobs.set(`${row.sha256}:${ext}`, { sha256: row.sha256, ext });
        const meta = parseMeta(row.meta_json);
        if (meta.thumbSha && meta.thumbMime) {
          const tExt = ALLOWED_IMAGE_MIMES[meta.thumbMime] ?? "webp";
          checkThumbs.set(`${meta.thumbSha}:${tExt}`, { thumbSha: meta.thumbSha, ext: tExt, legacySha: null });
        } else if (meta.hasThumb) {
          checkThumbs.set(`${row.sha256}:webp`, { thumbSha: row.sha256, ext: "webp", legacySha: row.sha256 });
        }
      }
    })();

    // Only inspect remaining rows for the deleted sha256 hashes via the `attachments_sha256` index.
    const bySha = this.db.stmt<[string], Pick<AttachmentRow, "kind" | "name" | "mime" | "meta_json">>(
      "SELECT kind, name, mime, meta_json FROM attachments WHERE sha256 = ?",
    );
    const liveBlobs = new Set<string>();
    const liveThumbs = new Set<string>();
    for (const sha256 of deletedShas) {
      for (const r of bySha.all(sha256)) {
        const ext = this.storedExt(r);
        liveBlobs.add(`${sha256}:${ext}`);
        if (r.meta_json) {
          const meta = parseMeta(r.meta_json);
          if (meta.thumbSha && meta.thumbMime) {
            liveThumbs.add(`${meta.thumbSha}:${ALLOWED_IMAGE_MIMES[meta.thumbMime] ?? "webp"}`);
          } else if (meta.hasThumb) {
            liveThumbs.add(`${sha256}:webp`);
          }
        }
      }
    }

    for (const [key, info] of checkBlobs) {
      if (liveBlobs.has(key)) continue;
      try {
        unlinkSync(this.blobPath(info.sha256, info.ext));
      } catch {
        /* already removed */
      }
    }
    const thumbRef = this.db.stmt<[string], { one: number }>(
      "SELECT 1 AS one FROM attachments WHERE meta_json IS NOT NULL AND instr(meta_json, ?) > 0 LIMIT 1",
    );
    for (const [key, info] of checkThumbs) {
      if (liveThumbs.has(key)) continue;
      if (info.legacySha === null && thumbRef.get(`"thumbSha":"${info.thumbSha}"`)) continue;
      try {
        unlinkSync(this.thumbPath(info.thumbSha, info.ext));
      } catch {
        /* already removed */
      }
    }
    return orphans.length;
  }
}
