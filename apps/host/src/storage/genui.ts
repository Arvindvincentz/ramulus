// Content-addressed storage for Ramulus GenUI (`ramulus-genui`) inline visual surfaces.
// HTML payloads live under <dataDir>/genui/<sha256[0..2]>/<sha256>.html; metadata & ownership
// live in SQLite `genui_surfaces` with idempotent opId support and refcount-safe orphan GC.
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { extname, isAbsolute, join, relative } from "node:path";
import {
  formatGenuiDirective,
  type GenuiKind,
  type GenuiLib,
  GenuiLib as GenuiLibSchema,
  type GenuiOwnerKind,
  GenuiPublishInput,
  type GenuiSurfaceDocument,
  type GenuiSurfaceMeta,
  isAbsoluteLocalPath,
  lintGenuiHtml,
  MAX_GENUI_HTML_BYTES,
  normalizeLocalFileUri,
} from "@ramulus/core";
import { newId } from "../util/ids.ts";
import type { Db } from "./db.ts";

export class GenuiConflictError extends Error {
  readonly code = "genui_op_conflict";
  constructor(message: string) {
    super(message);
    this.name = "GenuiConflictError";
  }
}

export class GenuiValidationError extends Error {
  readonly code = "invalid_genui";
  constructor(message: string) {
    super(message);
    this.name = "GenuiValidationError";
  }
}

interface GenuiRow {
  id: string;
  owner_kind: string;
  owner_id: string;
  workspace_id: string | null;
  turn_id: string | null;
  op_id: string | null;
  title: string;
  summary: string | null;
  kind: string;
  libs_json: string;
  height_hint: number | null;
  sha256: string;
  size_bytes: number;
  created_at: number;
}

const VALID_KINDS = new Set<GenuiKind>(["chart", "diagram", "report", "interactive", "mockup", "card", "custom"]);

function parseLibsJson(raw: string): GenuiLib[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: GenuiLib[] = [];
    for (const item of parsed) {
      const check = GenuiLibSchema.safeParse(item);
      if (check.success && !out.includes(check.data)) out.push(check.data);
    }
    return out;
  } catch {
    return [];
  }
}

function rowToMeta(row: GenuiRow): GenuiSurfaceMeta {
  const kind: GenuiKind = VALID_KINDS.has(row.kind as GenuiKind) ? (row.kind as GenuiKind) : "custom";
  return {
    id: row.id,
    ownerKind: row.owner_kind === "companion" ? "companion" : "agent",
    ownerId: row.owner_id,
    workspaceId: row.workspace_id,
    turnId: row.turn_id,
    title: row.title,
    summary: row.summary,
    kind,
    libs: parseLibsJson(row.libs_json),
    heightHint: row.height_hint,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
    ref: formatGenuiDirective(row.id, row.title),
  };
}

export interface PublishGenuiRecordInput {
  ownerKind: GenuiOwnerKind;
  ownerId: string;
  workspaceId: string | null;
  turnId?: string | null | undefined;
  title: string;
  html: string;
  summary?: string | null | undefined;
  kind?: GenuiKind | undefined;
  libs?: readonly GenuiLib[] | undefined;
  heightHint?: number | null | undefined;
  opId?: string | null | undefined;
  /** When true (default), archives authorized local image/media paths referenced in HTML. */
  bundleAssets?: boolean | undefined;
  /** Host-supplied path resolver enforcing workspace/media authorization; returns an absolute path or null. */
  resolveLocalAssetPath?: ((rawPath: string) => string | null) | undefined;
}

export interface GenuiAssetInfo {
  filePath: string;
  mime: string;
  size: number;
  etag: string;
}

const MAX_GENUI_PER_OWNER = 200;
const MAX_GENUI_ASSETS_PER_SURFACE = 16;
const MAX_GENUI_IMAGE_ASSET_BYTES = 10 * 1024 * 1024;
const MAX_GENUI_MEDIA_ASSET_BYTES = 25 * 1024 * 1024;
const GENUI_ASSET_PREFIX = "genui-asset:";
const GENUI_ASSET_KEY_RE = /^([a-f0-9]{64})\.([a-z0-9]{2,6})$/;
const GENUI_ASSET_ATTR_RE =
  /\b(data-rm-img|data-src|data-before|data-after|data-poster|data-rm-video|data-rm-audio)\s*=\s*(?:"([^"\r\n]{1,1024})"|'([^'\r\n]{1,1024})')/gi;
const GENUI_RAW_MEDIA_TAG_RE = /<(img|video|audio)\b([^>]*)>/gi;
const GENUI_RAW_SRC_ATTR_RE = /(?<![A-Za-z0-9_-])src\s*=\s*(?:"([^"\r\n]{1,1024})"|'([^'\r\n]{1,1024})')/i;
const GENUI_NON_MARKUP_BLOCK_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi;
const GENUI_ASSET_REF_SCAN_RE = /\bgenui-asset:([a-f0-9]{64}\.[a-z0-9]{2,6})\b/gi;
const GENUI_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".bmp", ".ico", ".svg"]);
const GENUI_VIDEO_EXTS = new Set([".mp4", ".m4v", ".webm", ".mov", ".ogv"]);
const GENUI_AUDIO_EXTS = new Set([".mp3", ".wav", ".ogg", ".opus", ".m4a", ".aac", ".flac", ".weba"]);

const GENUI_ASSET_EXT_SPEC: Record<string, { mime: string; maxBytes: number }> = {
  ".png": { mime: "image/png", maxBytes: MAX_GENUI_IMAGE_ASSET_BYTES },
  ".jpg": { mime: "image/jpeg", maxBytes: MAX_GENUI_IMAGE_ASSET_BYTES },
  ".jpeg": { mime: "image/jpeg", maxBytes: MAX_GENUI_IMAGE_ASSET_BYTES },
  ".webp": { mime: "image/webp", maxBytes: MAX_GENUI_IMAGE_ASSET_BYTES },
  ".gif": { mime: "image/gif", maxBytes: MAX_GENUI_IMAGE_ASSET_BYTES },
  ".avif": { mime: "image/avif", maxBytes: MAX_GENUI_IMAGE_ASSET_BYTES },
  ".bmp": { mime: "image/bmp", maxBytes: MAX_GENUI_IMAGE_ASSET_BYTES },
  ".ico": { mime: "image/x-icon", maxBytes: MAX_GENUI_IMAGE_ASSET_BYTES },
  ".svg": { mime: "image/svg+xml", maxBytes: MAX_GENUI_IMAGE_ASSET_BYTES },
  ".mp4": { mime: "video/mp4", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".m4v": { mime: "video/mp4", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".webm": { mime: "video/webm", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".mov": { mime: "video/quicktime", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".ogv": { mime: "video/ogg", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".mp3": { mime: "audio/mpeg", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".wav": { mime: "audio/wav", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".ogg": { mime: "audio/ogg", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".opus": { mime: "audio/ogg", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".m4a": { mime: "audio/mp4", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".aac": { mime: "audio/aac", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".flac": { mime: "audio/flac", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
  ".weba": { mime: "audio/webm", maxBytes: MAX_GENUI_MEDIA_ASSET_BYTES },
};

export function isAllowedGenuiAssetExt(filePath: string): boolean {
  const ext = extname(normalizeLocalFileUri(filePath)).toLowerCase();
  return Object.hasOwn(GENUI_ASSET_EXT_SPEC, ext);
}

/**
 * Resolves a local GenUI asset path against an optional root directory (Workspace or Companion directory):
 * accepts any allowed absolute path (including normalized `file://` URIs) and strictly root-contained relative paths.
 */
export function createWorkspaceLocalAssetResolver(
  rootDir: string | null | undefined,
): (rawPath: string) => string | null {
  return (rawPath: string): string | null => {
    const normalized = normalizeLocalFileUri(rawPath);
    if (!normalized || normalized.includes("\0") || !isAllowedGenuiAssetExt(normalized)) return null;
    if (isAbsolute(normalized)) return normalized;
    if (!rootDir) return null;
    const candidate = join(rootDir, normalized);
    const rel = relative(rootDir, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return candidate;
  };
}

const SURFACE_ASSET_KEYS_CACHE_MAX = 128;

export class GenuiStore {
  private readonly db: Db;
  private readonly rootDir: string;
  private readonly assetsDir: string;
  private readonly now: () => number;
  private readonly maxPerOwner: number;
  private readonly surfaceAssetKeysCache = new Map<string, Set<string>>();

  constructor(db: Db, dataDir: string, now: () => number = Date.now, maxPerOwner = MAX_GENUI_PER_OWNER) {
    this.db = db;
    this.rootDir = join(dataDir, "genui");
    this.assetsDir = join(this.rootDir, "assets");
    this.now = now;
    this.maxPerOwner = Math.max(1, Math.floor(maxPerOwner));
  }

  private blobPath(sha256: string): string {
    return join(this.rootDir, sha256.slice(0, 2), `${sha256}.html`);
  }

  private assetPath(assetKey: string): string {
    return join(this.assetsDir, assetKey.slice(0, 2), assetKey);
  }

  private writeFileAtomic(dest: string, dir: string, payload: Buffer): void {
    if (existsSync(dest)) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, payload, { mode: 0o600 });
      renameSync(tmp, dest);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure
      }
      if (!existsSync(dest)) throw err;
    }
  }

  private writeBlobAtomic(sha256: string, payload: Buffer): void {
    this.writeFileAtomic(this.blobPath(sha256), join(this.rootDir, sha256.slice(0, 2)), payload);
  }

  private writeAssetAtomic(assetKey: string, payload: Buffer): void {
    this.writeFileAtomic(this.assetPath(assetKey), join(this.assetsDir, assetKey.slice(0, 2)), payload);
  }

  private bundleReferencedLocalAssets(
    html: string,
    resolveLocalAssetPath: (rawPath: string) => string | null,
  ): { html: string; bundledCount: number; unarchivedRefs: string[] } {
    const rewrittenByRaw = new Map<string, string>();
    const bundledKeys = new Set<string>();
    const unarchivedRefs = new Set<string>();

    const archivePath = (rawVal: string, allowedExts?: ReadonlySet<string>): string | null => {
      const cached = rewrittenByRaw.get(rawVal);
      if (cached) return cached;
      if (bundledKeys.size >= MAX_GENUI_ASSETS_PER_SURFACE) return null;
      const normalized = normalizeLocalFileUri(rawVal);
      const ext = extname(normalized).toLowerCase();
      if (allowedExts && !allowedExts.has(ext)) return null;
      const spec = GENUI_ASSET_EXT_SPEC[ext];
      if (!spec) return null;
      const resolved = resolveLocalAssetPath(normalized);
      if (!resolved) {
        unarchivedRefs.add(rawVal);
        return null;
      }
      let realPath: string;
      try {
        realPath = realpathSync(resolved);
        const st = statSync(realPath);
        if (!st.isFile() || st.size <= 0 || st.size > spec.maxBytes) {
          unarchivedRefs.add(rawVal);
          return null;
        }
      } catch {
        unarchivedRefs.add(rawVal);
        return null;
      }
      const realExt = extname(realPath).toLowerCase();
      const effectiveSpec = GENUI_ASSET_EXT_SPEC[realExt] ?? spec;
      const effectiveExt = GENUI_ASSET_EXT_SPEC[realExt] ? realExt : ext;
      if (allowedExts && !allowedExts.has(effectiveExt)) {
        unarchivedRefs.add(rawVal);
        return null;
      }
      let bytes: Buffer;
      try {
        bytes = readFileSync(realPath);
        if (bytes.byteLength === 0 || bytes.byteLength > effectiveSpec.maxBytes) {
          unarchivedRefs.add(rawVal);
          return null;
        }
      } catch {
        unarchivedRefs.add(rawVal);
        return null;
      }
      const sha = createHash("sha256").update(bytes).digest("hex");
      const assetKey = `${sha}${effectiveExt}`;
      this.writeAssetAtomic(assetKey, bytes);
      const token = `${GENUI_ASSET_PREFIX}${assetKey}`;
      rewrittenByRaw.set(rawVal, token);
      bundledKeys.add(assetKey);
      return token;
    };

    const transformMarkupChunk = (chunk: string): string => {
      const withDeclarative = chunk.replace(
        GENUI_ASSET_ATTR_RE,
        (full, attrName: string, dblVal: string | undefined, sglVal: string | undefined) => {
          const quote = dblVal !== undefined ? '"' : "'";
          const rawVal = (dblVal ?? sglVal ?? "").trim();
          if (
            !rawVal ||
            rawVal.startsWith(GENUI_ASSET_PREFIX) ||
            /^(?:https?|data|blob|javascript|vbscript):/i.test(rawVal)
          ) {
            return full;
          }
          const token = archivePath(rawVal);
          return token ? `${attrName}=${quote}${token}${quote}` : full;
        },
      );
      return withDeclarative.replace(GENUI_RAW_MEDIA_TAG_RE, (full, rawTag: string, attrs: string) => {
        const tag = rawTag.toLowerCase();
        const targetAttr = tag === "img" ? "data-rm-img" : tag === "video" ? "data-rm-video" : "data-rm-audio";
        if (new RegExp(`\\b${targetAttr}\\b`, "i").test(attrs)) return full;
        const srcMatch = GENUI_RAW_SRC_ATTR_RE.exec(attrs);
        if (!srcMatch) return full;
        const quote = srcMatch[1] !== undefined ? '"' : "'";
        const rawVal = (srcMatch[1] ?? srcMatch[2] ?? "").trim();
        if (
          !rawVal ||
          rawVal.startsWith(GENUI_ASSET_PREFIX) ||
          /^(?:https?|data|blob|javascript|vbscript):/i.test(rawVal) ||
          rawVal.startsWith("//")
        ) {
          return full;
        }
        const allowedExts = tag === "img" ? GENUI_IMAGE_EXTS : tag === "video" ? GENUI_VIDEO_EXTS : GENUI_AUDIO_EXTS;
        const token = archivePath(rawVal, allowedExts);
        if (!token) return full;
        const nextAttrs = attrs.replace(GENUI_RAW_SRC_ATTR_RE, `${targetAttr}=${quote}${token}${quote}`);
        return `<${rawTag}${nextAttrs}>`;
      });
    };

    // Preserve <script>, <style>, and HTML comments verbatim while archiving markup asset attributes.
    let out = "";
    let cursor = 0;
    for (const m of html.matchAll(GENUI_NON_MARKUP_BLOCK_RE)) {
      const idx = m.index ?? 0;
      if (idx > cursor) out += transformMarkupChunk(html.slice(cursor, idx));
      out += m[0];
      cursor = idx + m[0].length;
    }
    if (cursor < html.length) out += transformMarkupChunk(html.slice(cursor));

    return { html: out, bundledCount: bundledKeys.size, unarchivedRefs: [...unarchivedRefs] };
  }

  private collectPublishWarnings(rawHtml: string, bundleAssets: boolean, unarchivedRefs: readonly string[]): string[] {
    const lint = lintGenuiHtml(rawHtml);
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (msg: string) => {
      if (!seen.has(msg) && out.length < 16) {
        seen.add(msg);
        out.push(msg);
      }
    };
    const alwaysSurfaceCodes = new Set([
      "raw_local_media_src",
      "local_script_or_stylesheet_src",
      "relative_fetch_blocked",
      "raw_local_href",
      "empty_media_attr_with_data_src",
      "file_uri_media_path",
      "relative_code_traversal",
    ]);
    for (const issue of [...lint.errors, ...lint.warnings]) {
      if (alwaysSurfaceCodes.has(issue.code)) {
        add(`[${issue.code}] ${issue.message}`);
      } else if (
        issue.code === "relative_media_path" &&
        (!bundleAssets ||
          unarchivedRefs.some((r) => !isAbsoluteLocalPath(normalizeLocalFileUri(r))) ||
          lint.localMediaRefs.some((r) => /^(?:\.\.?\/|\.\.?\\)/.test(r.trim())))
      ) {
        add(`[${issue.code}] ${issue.message}`);
      }
    }
    for (const ref of unarchivedRefs) {
      add(
        `[unarchived_local_asset] Local media path "${ref}" could not be archived (file missing, oversized, or relative path outside root); pass an exact absolute filesystem path`,
      );
    }
    return out;
  }

  publish(rawInput: PublishGenuiRecordInput): GenuiSurfaceMeta {
    const validated = GenuiPublishInput.safeParse({
      title: rawInput.title,
      html: rawInput.html,
      summary: rawInput.summary ?? null,
      kind: rawInput.kind ?? "custom",
      libs: rawInput.libs ?? [],
      heightHint: rawInput.heightHint ?? null,
      opId: rawInput.opId ?? null,
      turnId: rawInput.turnId ?? null,
    });
    if (!validated.success) {
      throw new GenuiValidationError(validated.error.issues[0]?.message ?? "Invalid GenUI payload");
    }
    const input = validated.data;
    let effectiveHtml = input.html;
    let bundledAssets = 0;
    let unarchivedRefs: string[] = [];
    const shouldBundle = rawInput.bundleAssets !== false;
    if (shouldBundle && rawInput.resolveLocalAssetPath) {
      const bundled = this.bundleReferencedLocalAssets(input.html, rawInput.resolveLocalAssetPath);
      effectiveHtml = bundled.html;
      bundledAssets = bundled.bundledCount;
      unarchivedRefs = bundled.unarchivedRefs;
    }
    const warnings = this.collectPublishWarnings(input.html, shouldBundle, unarchivedRefs);
    const payload = Buffer.from(effectiveHtml, "utf8");
    if (payload.byteLength === 0 || payload.byteLength > MAX_GENUI_HTML_BYTES) {
      throw new GenuiValidationError(`GenUI HTML must be between 1 and ${MAX_GENUI_HTML_BYTES} bytes`);
    }

    const sha256 = createHash("sha256").update(payload).digest("hex");
    const libsJson = JSON.stringify(input.libs);
    const opId = input.opId ?? null;
    const summary = input.summary && input.summary.length > 0 ? input.summary : null;

    if (opId) {
      const existing = this.db
        .stmt<[string, string, string], GenuiRow>(
          "SELECT * FROM genui_surfaces WHERE owner_kind = ? AND owner_id = ? AND op_id = ? LIMIT 1",
        )
        .get(rawInput.ownerKind, rawInput.ownerId, opId);
      if (existing) {
        if (
          existing.sha256 === sha256 &&
          existing.title === input.title &&
          existing.kind === input.kind &&
          existing.libs_json === libsJson
        ) {
          this.writeBlobAtomic(sha256, payload);
          const meta = rowToMeta(existing);
          return warnings.length > 0 ? { ...meta, warnings } : meta;
        }
        throw new GenuiConflictError(`GenUI opId "${opId}" was already used with a different payload`);
      }
    }

    const existingCountRow = this.db
      .stmt<[string, string], { cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM genui_surfaces WHERE owner_kind = ? AND owner_id = ?",
      )
      .get(rawInput.ownerKind, rawInput.ownerId);
    if ((existingCountRow?.cnt ?? 0) >= this.maxPerOwner) {
      throw new GenuiValidationError(
        `GenUI surface limit reached for this ${rawInput.ownerKind} (max ${this.maxPerOwner})`,
      );
    }

    this.writeBlobAtomic(sha256, payload);

    const id = newId("gen");
    const createdAt = this.now();
    this.db
      .stmt(
        `INSERT INTO genui_surfaces (
          id, owner_kind, owner_id, workspace_id, turn_id, op_id,
          title, summary, kind, libs_json, height_hint, sha256, size_bytes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        rawInput.ownerKind,
        rawInput.ownerId,
        rawInput.workspaceId,
        input.turnId ?? null,
        opId,
        input.title,
        summary,
        input.kind,
        libsJson,
        input.heightHint ?? null,
        sha256,
        payload.byteLength,
        createdAt,
      );

    return {
      id,
      ownerKind: rawInput.ownerKind,
      ownerId: rawInput.ownerId,
      workspaceId: rawInput.workspaceId,
      turnId: input.turnId ?? null,
      title: input.title,
      summary,
      kind: input.kind,
      libs: input.libs,
      heightHint: input.heightHint ?? null,
      sha256,
      sizeBytes: payload.byteLength,
      createdAt,
      ref: formatGenuiDirective(id, input.title),
      ...(bundledAssets > 0 ? { bundledAssets } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  private assetKeysForSurface(meta: GenuiSurfaceMeta): Set<string> | null {
    const cached = this.surfaceAssetKeysCache.get(meta.sha256);
    if (cached) {
      this.surfaceAssetKeysCache.delete(meta.sha256);
      this.surfaceAssetKeysCache.set(meta.sha256, cached);
      return cached;
    }
    const filePath = this.blobPath(meta.sha256);
    let html: string;
    try {
      html = readFileSync(filePath, "utf8");
    } catch {
      return null;
    }
    const keys = new Set<string>();
    GENUI_ASSET_REF_SCAN_RE.lastIndex = 0;
    for (let m = GENUI_ASSET_REF_SCAN_RE.exec(html); m !== null; m = GENUI_ASSET_REF_SCAN_RE.exec(html)) {
      if (m[1]) keys.add(m[1].toLowerCase());
    }
    if (this.surfaceAssetKeysCache.size >= SURFACE_ASSET_KEYS_CACHE_MAX) {
      const oldest = this.surfaceAssetKeysCache.keys().next();
      if (!oldest.done) this.surfaceAssetKeysCache.delete(oldest.value);
    }
    this.surfaceAssetKeysCache.set(meta.sha256, keys);
    return keys;
  }

  getAsset(surfaceId: string, rawAssetKey: string, preloadedMeta?: GenuiSurfaceMeta): GenuiAssetInfo | null {
    const key = rawAssetKey.trim().toLowerCase();
    const match = GENUI_ASSET_KEY_RE.exec(key);
    if (!match?.[1] || !match[2]) return null;
    const ext = `.${match[2]}`;
    const spec = GENUI_ASSET_EXT_SPEC[ext];
    if (!spec) return null;
    const meta = preloadedMeta ?? this.getMeta(surfaceId);
    if (!meta) return null;
    // Security invariant: caller may only read assets explicitly referenced by this authorized surface.
    const referencedKeys = this.assetKeysForSurface(meta);
    if (!referencedKeys || !referencedKeys.has(key)) return null;
    const filePath = this.assetPath(key);
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size <= 0) return null;
      return {
        filePath,
        mime: spec.mime,
        size: st.size,
        etag: `"genui-asset-${match[1]}"`,
      };
    } catch {
      return null;
    }
  }

  getMeta(id: string): GenuiSurfaceMeta | null {
    const row = this.db.stmt<[string], GenuiRow>("SELECT * FROM genui_surfaces WHERE id = ? LIMIT 1").get(id);
    return row ? rowToMeta(row) : null;
  }

  getDocument(id: string): GenuiSurfaceDocument | null {
    const meta = this.getMeta(id);
    if (!meta) return null;
    const filePath = this.blobPath(meta.sha256);
    try {
      const html = readFileSync(filePath, "utf8");
      return { ...meta, html };
    } catch {
      return null;
    }
  }

  listByOwner(ownerKind: GenuiOwnerKind, ownerId: string, limit = 100): GenuiSurfaceMeta[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .stmt<[string, string, number], GenuiRow>(
        "SELECT * FROM genui_surfaces WHERE owner_kind = ? AND owner_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
      )
      .all(ownerKind, ownerId, safeLimit);
    return rows.map(rowToMeta);
  }

  getMetaMapByIds(ids: readonly string[]): Map<string, GenuiSurfaceMeta> {
    const out = new Map<string, GenuiSurfaceMeta>();
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return out;
    if (unique.length === 1) {
      const onlyId = unique[0];
      if (onlyId !== undefined) {
        const meta = this.getMeta(onlyId);
        if (meta) out.set(onlyId, meta);
      }
      return out;
    }
    const rows = this.db
      .stmt<[string], GenuiRow>("SELECT * FROM genui_surfaces WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(unique));
    for (const row of rows) {
      out.set(row.id, rowToMeta(row));
    }
    return out;
  }

  deleteByOwner(ownerKind: GenuiOwnerKind, ownerId: string): number {
    const res = this.db
      .stmt<[string, string]>("DELETE FROM genui_surfaces WHERE owner_kind = ? AND owner_id = ?")
      .run(ownerKind, ownerId);
    return res.changes;
  }

  deleteByWorkspace(workspaceId: string): number {
    const res = this.db.stmt<[string]>("DELETE FROM genui_surfaces WHERE workspace_id = ?").run(workspaceId);
    return res.changes;
  }

  /** Removes unreferenced content-addressed HTML files older than `maxAgeMs`. */
  pruneOrphanFiles(maxAgeMs = 24 * 60 * 60 * 1000): number {
    if (!existsSync(this.rootDir)) return 0;
    const cutoff = this.now() - maxAgeMs;
    const hasRefStmt = this.db.stmt<[string], { hit: number }>(
      "SELECT 1 AS hit FROM genui_surfaces WHERE sha256 = ? LIMIT 1",
    );
    let removed = 0;
    let prefixes: string[];
    try {
      prefixes = readdirSync(this.rootDir);
    } catch {
      return 0;
    }
    for (const prefix of prefixes) {
      if (!/^[a-f0-9]{2}$/.test(prefix)) continue;
      const dir = join(this.rootDir, prefix);
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of files) {
        const m = /^([a-f0-9]{64})\.html$/.exec(name);
        if (!m?.[1]) continue;
        const sha = m[1];
        if (hasRefStmt.get(sha)) continue;
        const filePath = join(dir, name);
        try {
          const st = statSync(filePath);
          if (st.mtimeMs <= cutoff) {
            unlinkSync(filePath);
            removed++;
          }
        } catch {
          // Ignore concurrent races
        }
      }
    }

    // Prune orphan content-addressed assets no longer referenced by any live GenUI surface HTML.
    if (existsSync(this.assetsDir)) {
      const liveAssets = new Set<string>();
      const liveShas = this.db.stmt<[], { sha256: string }>("SELECT DISTINCT sha256 FROM genui_surfaces").all();
      for (const row of liveShas) {
        try {
          const html = readFileSync(this.blobPath(row.sha256), "utf8");
          for (const m of html.matchAll(GENUI_ASSET_REF_SCAN_RE)) {
            if (m[1]) liveAssets.add(m[1].toLowerCase());
          }
        } catch {
          // Missing blob
        }
      }
      let assetPrefixes: string[] = [];
      try {
        assetPrefixes = readdirSync(this.assetsDir);
      } catch {
        assetPrefixes = [];
      }
      for (const prefix of assetPrefixes) {
        if (!/^[a-f0-9]{2}$/.test(prefix)) continue;
        const dir = join(this.assetsDir, prefix);
        let assetFiles: string[];
        try {
          assetFiles = readdirSync(dir);
        } catch {
          continue;
        }
        for (const name of assetFiles) {
          const lower = name.toLowerCase();
          if (!GENUI_ASSET_KEY_RE.test(lower) || liveAssets.has(lower)) continue;
          const filePath = join(dir, name);
          try {
            const st = statSync(filePath);
            if (st.mtimeMs <= cutoff) {
              unlinkSync(filePath);
              removed++;
            }
          } catch {
            // Ignore concurrent races
          }
        }
      }
    }
    return removed;
  }

  /**
   * Non-blocking variant of `pruneOrphanFiles` for Host background maintenance.
   * Uses async fs APIs and yields periodically so scanning live GenUI HTML blobs never stalls the event loop.
   */
  async pruneOrphanFilesAsync(maxAgeMs = 24 * 60 * 60 * 1000): Promise<number> {
    if (!existsSync(this.rootDir)) return 0;
    const cutoff = this.now() - maxAgeMs;
    const hasRefStmt = this.db.stmt<[string], { hit: number }>(
      "SELECT 1 AS hit FROM genui_surfaces WHERE sha256 = ? LIMIT 1",
    );
    let removed = 0;
    let ops = 0;
    const yieldEvery = async () => {
      if (++ops % 16 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };

    let prefixes: string[];
    try {
      prefixes = await readdir(this.rootDir);
    } catch {
      return 0;
    }
    for (const prefix of prefixes) {
      if (!/^[a-f0-9]{2}$/.test(prefix)) continue;
      const dir = join(this.rootDir, prefix);
      let files: string[];
      try {
        files = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of files) {
        const m = /^([a-f0-9]{64})\.html$/.exec(name);
        if (!m?.[1]) continue;
        const sha = m[1];
        if (hasRefStmt.get(sha)) continue;
        const filePath = join(dir, name);
        try {
          const st = await stat(filePath);
          if (st.mtimeMs <= cutoff) {
            await unlink(filePath);
            removed++;
          }
        } catch {
          // Ignore concurrent races
        }
        await yieldEvery();
      }
    }

    if (existsSync(this.assetsDir)) {
      const liveAssets = new Set<string>();
      const liveShas = this.db.stmt<[], { sha256: string }>("SELECT DISTINCT sha256 FROM genui_surfaces").all();
      for (const row of liveShas) {
        try {
          const html = await readFile(this.blobPath(row.sha256), "utf8");
          for (const m of html.matchAll(GENUI_ASSET_REF_SCAN_RE)) {
            if (m[1]) liveAssets.add(m[1].toLowerCase());
          }
        } catch {
          // Missing blob
        }
        await yieldEvery();
      }
      let assetPrefixes: string[] = [];
      try {
        assetPrefixes = await readdir(this.assetsDir);
      } catch {
        assetPrefixes = [];
      }
      for (const prefix of assetPrefixes) {
        if (!/^[a-f0-9]{2}$/.test(prefix)) continue;
        const dir = join(this.assetsDir, prefix);
        let assetFiles: string[];
        try {
          assetFiles = await readdir(dir);
        } catch {
          continue;
        }
        for (const name of assetFiles) {
          const lower = name.toLowerCase();
          if (!GENUI_ASSET_KEY_RE.test(lower) || liveAssets.has(lower)) continue;
          const filePath = join(dir, name);
          try {
            const st = await stat(filePath);
            if (st.mtimeMs <= cutoff) {
              await unlink(filePath);
              removed++;
            }
          } catch {
            // Ignore concurrent races
          }
          await yieldEvery();
        }
      }
    }
    return removed;
  }
}
