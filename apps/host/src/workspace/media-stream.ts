// Signed ticket media streaming for workspace files and attachments.
// Served under `/media-stream/:ticket` (outside `/api/*`, zero cookies, strict containment,
// strict CSP/CORP/CORS headers, grant revocation binding, and full RFC 9110 HTTP Range 206 support).
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { type MediaStreamTicket, Routes } from "@ramulus/core";
import { FileAccessError, openPreviewRange, parseByteRange, previewEtagMatches } from "./files.ts";

export { parseByteRange };

const IDLE_TTL_MS = 15 * 60_000;
const MAX_TTL_MS = 2 * 60 * 60_000;
const MAX_TICKETS = 512;
const TICKET_RE = /^[A-Za-z0-9_-]{32,96}$/;

const SAFE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/svg+xml",
]);

const SAFE_ATTACHMENT_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
]);

const SAFE_DOCUMENT_MIMES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

const SAFE_AV_MIME_RE = /^(?:video|audio)\/[a-z0-9.+_-]+$/;

/** Normalizes and validates a MIME type for `/media-stream/:ticket` (never allows HTML or executable scripts). */
function sanitizeStreamMime(rawMime: string): string | null {
  const mime = rawMime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!mime) return null;
  if (SAFE_AV_MIME_RE.test(mime)) return mime;
  if (SAFE_IMAGE_MIMES.has(mime)) return mime;
  if (SAFE_DOCUMENT_MIMES.has(mime)) return mime;
  return null;
}

/** Checks whether an attachment MIME type is eligible for direct signed media streaming. */
export function isStreamableAttachmentMime(rawMime: string): boolean {
  const mime = rawMime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!mime) return false;
  if (SAFE_AV_MIME_RE.test(mime)) return true;
  if (mime === "application/pdf") return true;
  return SAFE_ATTACHMENT_IMAGE_MIMES.has(mime);
}

type WorkspaceTicketEntry = {
  kind: "workspace";
  root: string;
  rel: string;
  filename: string | null;
  mime: string;
  maxBytes: number;
  forceDownload: boolean;
  grantId: string | null;
  expiresAt: number;
  maxExpiresAt: number;
};

type AttachmentTicketEntry = {
  kind: "attachment";
  absPath: string;
  filename: string | null;
  mime: string;
  etag: string;
  size: number;
  forceDownload: boolean;
  grantId: string | null;
  expiresAt: number;
  maxExpiresAt: number;
};

type TicketEntry = WorkspaceTicketEntry | AttachmentTicketEntry;

export interface MediaStreamTicketServiceOptions {
  now?: () => number;
  isGrantActive?: (grantId: string) => boolean;
  maxEntries?: number;
  idleTtlMs?: number;
  maxTtlMs?: number;
}

export type MediaStreamResponse =
  | {
      status: 200 | 206;
      headers: Record<string, string>;
      body: ReadableStream<Uint8Array> | null;
    }
  | {
      status: 304 | 400 | 403 | 404 | 405 | 413 | 416;
      headers: Record<string, string>;
      body: null;
    };

export function attachmentDispositionHeader(filename?: string | null): string {
  const raw = (filename ?? "").replace(/[\r\n\0]+/g, "").trim();
  const base = raw.split(/[\\/]/).pop()?.trim() ?? "";
  if (!base) return "attachment";
  const ascii =
    base
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\]/g, "_")
      .slice(0, 180) || "download";
  const encoded = encodeURIComponent(base.slice(0, 180));
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function securityHeadersForMime(
  mime: string,
  downloadFilename?: string | null,
  forceDownload = false,
): Record<string, string> {
  const effectiveMime = forceDownload ? "application/octet-stream" : mime;
  const csp =
    forceDownload || mime === "image/svg+xml"
      ? "default-src 'none'; sandbox"
      : "default-src 'none'; media-src 'self'; img-src 'self'; sandbox";
  return {
    "content-type": effectiveMime,
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "cross-origin",
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "accept-ranges, content-range, content-length, content-disposition, etag",
    "content-security-policy": csp,
    "cache-control": "private, no-cache",
    ...(forceDownload || downloadFilename !== undefined
      ? { "content-disposition": attachmentDispositionHeader(downloadFilename) }
      : {}),
  };
}

export class MediaStreamTicketService {
  private readonly now: () => number;
  private readonly isGrantActive: ((grantId: string) => boolean) | undefined;
  private readonly maxEntries: number;
  private readonly idleTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly entries = new Map<string, TicketEntry>();

  constructor(options: MediaStreamTicketServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.isGrantActive = options.isGrantActive;
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_TICKETS);
    this.idleTtlMs = Math.max(1_000, options.idleTtlMs ?? IDLE_TTL_MS);
    this.maxTtlMs = Math.max(this.idleTtlMs, options.maxTtlMs ?? MAX_TTL_MS);
  }

  private evictExpiredAndOverflow(t: number): void {
    for (const [ticket, entry] of this.entries) {
      if (entry.expiresAt <= t || entry.maxExpiresAt <= t) {
        this.entries.delete(ticket);
      }
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private storeTicket(entry: TicketEntry, size: number, etag: string): MediaStreamTicket {
    const ticket = randomBytes(32).toString("base64url");
    this.entries.set(ticket, entry);
    this.evictExpiredAndOverflow(this.now());
    return {
      ticket,
      path: Routes.mediaStream(ticket),
      size,
      mime: entry.mime,
      etag,
      expiresAt: entry.expiresAt,
    };
  }

  issueWorkspaceTicket(params: {
    root: string;
    rel: string;
    filename?: string | null;
    mime: string;
    maxBytes: number;
    size: number;
    etag: string;
    grantId: string | null;
    forceDownload?: boolean;
  }): MediaStreamTicket {
    const forceDownload = params.forceDownload === true;
    const mime = sanitizeStreamMime(params.mime) ?? (forceDownload ? "application/octet-stream" : null);
    if (!mime) throw new FileAccessError(400, "Unsupported media stream format");
    const t = this.now();
    const fallbackName = params.rel.split(/[\\/]/).pop() ?? null;
    return this.storeTicket(
      {
        kind: "workspace",
        root: params.root,
        rel: params.rel,
        filename: params.filename ?? fallbackName,
        mime,
        maxBytes: params.maxBytes,
        forceDownload,
        grantId: params.grantId,
        expiresAt: t + this.idleTtlMs,
        maxExpiresAt: t + this.maxTtlMs,
      },
      params.size,
      params.etag,
    );
  }

  issueAttachmentTicket(params: {
    absPath: string;
    filename?: string | null;
    mime: string;
    etag: string;
    size: number;
    grantId: string | null;
    forceDownload?: boolean;
  }): MediaStreamTicket {
    const forceDownload = params.forceDownload === true;
    const mime = sanitizeStreamMime(params.mime) ?? (forceDownload ? "application/octet-stream" : null);
    if (!mime) throw new FileAccessError(400, "Unsupported media stream format");
    const t = this.now();
    return this.storeTicket(
      {
        kind: "attachment",
        absPath: params.absPath,
        filename: params.filename ?? null,
        mime,
        etag: params.etag,
        size: params.size,
        forceDownload,
        grantId: params.grantId,
        expiresAt: t + this.idleTtlMs,
        maxExpiresAt: t + this.maxTtlMs,
      },
      params.size,
      params.etag,
    );
  }

  /** Immediately revokes all active streaming tickets issued under `grantId`. */
  revokeGrant(grantId: string): number {
    let removed = 0;
    for (const [ticket, entry] of this.entries) {
      if (entry.grantId === grantId) {
        this.entries.delete(ticket);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  async serveRequest(
    ticket: string,
    method: string,
    rangeHeader: string | null,
    ifNoneMatch: string | null,
    signal: AbortSignal,
    options?: { download?: boolean },
  ): Promise<MediaStreamResponse> {
    if (method !== "GET" && method !== "HEAD") {
      return { status: 405, headers: { allow: "GET, HEAD", "cache-control": "no-store" }, body: null };
    }
    if (!TICKET_RE.test(ticket)) {
      return { status: 404, headers: { "cache-control": "no-store" }, body: null };
    }
    const entry = this.entries.get(ticket);
    if (!entry) {
      return { status: 404, headers: { "cache-control": "no-store" }, body: null };
    }
    const t = this.now();
    if (entry.expiresAt <= t || entry.maxExpiresAt <= t) {
      this.entries.delete(ticket);
      return { status: 404, headers: { "cache-control": "no-store" }, body: null };
    }
    if (entry.grantId !== null && this.isGrantActive && !this.isGrantActive(entry.grantId)) {
      this.revokeGrant(entry.grantId);
      return { status: 404, headers: { "cache-control": "no-store" }, body: null };
    }

    // Slide idle TTL up to absolute maxExpiresAt and refresh LRU recency.
    entry.expiresAt = Math.min(entry.maxExpiresAt, t + this.idleTtlMs);
    this.entries.delete(ticket);
    this.entries.set(ticket, entry);

    const downloadMode = entry.forceDownload || Boolean(options?.download);
    const baseHeaders = securityHeadersForMime(
      entry.mime,
      downloadMode ? entry.filename : undefined,
      entry.forceDownload,
    );
    const headOnly = method === "HEAD";

    if (entry.kind === "workspace") {
      try {
        const result = await openPreviewRange(entry.root, entry.rel, signal, {
          rangeHeader,
          ifNoneMatch,
          headOnly,
          maxBytesOverride: entry.maxBytes,
          allowAnyFormat: entry.forceDownload,
        });
        if (result.status === 304) {
          return {
            status: 304,
            headers: {
              etag: result.etag,
              "cache-control": "private, no-cache",
              "accept-ranges": "bytes",
              "access-control-allow-origin": "*",
              "cross-origin-resource-policy": "cross-origin",
              "referrer-policy": "no-referrer",
              "x-content-type-options": "nosniff",
            },
            body: null,
          };
        }
        if (result.status === 416) {
          return {
            status: 416,
            headers: { ...baseHeaders, etag: result.etag, "content-range": `bytes */${result.size}` },
            body: null,
          };
        }
        if (result.status === 206) {
          return {
            status: 206,
            headers: {
              ...baseHeaders,
              etag: result.etag,
              "content-range": `bytes ${result.start}-${result.end}/${result.size}`,
              "content-length": String(result.length),
            },
            body: result.body,
          };
        }
        return {
          status: 200,
          headers: {
            ...baseHeaders,
            etag: result.etag,
            "content-length": String(result.length),
          },
          body: result.body,
        };
      } catch (err) {
        if (err instanceof FileAccessError) {
          const status =
            err.status === 400 || err.status === 403 || err.status === 404 || err.status === 413 ? err.status : 404;
          return { status, headers: { "cache-control": "no-store" }, body: null };
        }
        throw err;
      }
    }

    // Attachment ticket: open live with O_RDONLY | O_NOFOLLOW (never follow symlinks) and stream safely.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fh = await open(entry.absPath, flags).catch(() => null);
    if (!fh) {
      return { status: 404, headers: { "cache-control": "no-store" }, body: null };
    }
    let handoff = false;
    try {
      signal.throwIfAborted();
      const st = await fh.stat();
      if (!st.isFile()) {
        return { status: 404, headers: { "cache-control": "no-store" }, body: null };
      }
      const size = st.size;
      const etag = entry.etag;
      if (ifNoneMatch && previewEtagMatches(ifNoneMatch, etag)) {
        return {
          status: 304,
          headers: {
            etag,
            "cache-control": "private, no-cache",
            "accept-ranges": "bytes",
            "access-control-allow-origin": "*",
            "cross-origin-resource-policy": "cross-origin",
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
          },
          body: null,
        };
      }
      if (rangeHeader) {
        const parsed = parseByteRange(rangeHeader, size);
        if (!parsed.ok) {
          return {
            status: 416,
            headers: { ...baseHeaders, etag, "content-range": `bytes */${size}` },
            body: null,
          };
        }
        const length = parsed.end - parsed.start + 1;
        const headers = {
          ...baseHeaders,
          etag,
          "content-range": `bytes ${parsed.start}-${parsed.end}/${size}`,
          "content-length": String(length),
        };
        if (headOnly) {
          return { status: 206, headers, body: null };
        }
        signal.throwIfAborted();
        const stream = fh.createReadStream({ start: parsed.start, end: parsed.end, signal, autoClose: true });
        const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
        handoff = true;
        return { status: 206, headers, body };
      }
      const headers = {
        ...baseHeaders,
        etag,
        "content-length": String(size),
      };
      if (headOnly || size === 0) {
        return { status: 200, headers, body: null };
      }
      signal.throwIfAborted();
      const stream = fh.createReadStream({ start: 0, end: size - 1, signal, autoClose: true });
      const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
      handoff = true;
      return { status: 200, headers, body };
    } finally {
      if (!handoff) await fh.close().catch(() => {});
    }
  }
}
