// SSRF-safe, proxy-aware, disk-cached GitHub avatar fetcher for Projects and Workspaces/Worktrees.
// Follows redirects strictly within github.com / *.githubusercontent.com (plus Gravatar redirect hops),
// verifies image magic bytes, serves fresh disk hits (15m TTL), conditionally revalidates stale entries via
// upstream If-None-Match (304), retains stale disk bytes as offline fallback, decouples single-flight fetches
// from individual caller aborts, paces concurrent upstream calls, and separates definitive 404 misses (10m TTL)
// from transient network/5xx/429 failures (15s backoff + retry).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isValidGitHubOwner } from "@ramulus/core";
import { createProxyAwareFetch } from "./proxy-fetch.ts";

const MAX_REDIRECTS = 4;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const FRESH_TTL_MS = 15 * 60_000;
const NEGATIVE_NOT_FOUND_TTL_MS = 10 * 60_000;
const NEGATIVE_TRANSIENT_TTL_MS = 15_000;
const STALE_REVALIDATE_BACKOFF_TTL_MS = 10 * 60_000;
const RETRY_DELAY_MS = 350;
const MAX_CONCURRENT_UPSTREAM = 6;

export interface CachedAvatarResult {
  bytes: Uint8Array;
  mime: string;
  etag: string;
  fetchedAt: number;
}

export type ResolveGitHubAvatarResult =
  | { kind: "ok"; avatar: CachedAvatarResult }
  | { kind: "not_found" }
  | { kind: "transient_error"; retryAfterSec: number };

interface DiskAvatarMeta {
  mime: string;
  etag: string;
  fetchedAt: number;
  upstreamUrl?: string;
  upstreamEtag?: string;
}

interface DiskAvatarEntry extends CachedAvatarResult {
  upstreamUrl?: string;
  upstreamEtag?: string;
}

interface NegativeCacheEntry {
  until: number;
  reason: "not_found" | "transient_error";
}

type FetchOutcome =
  | { kind: "fresh"; entry: DiskAvatarEntry }
  | { kind: "not_modified"; upstreamEtag?: string }
  | { kind: "not_found" }
  | { kind: "transient_error" };

export interface GitHubAvatarServiceOptions {
  dataDir: string;
  fetch?: typeof fetch;
  getEnv?: () => NodeJS.ProcessEnv;
  now?: () => number;
  /** Optional retry delay override for deterministic tests (defaults to 350ms). */
  retryDelayMs?: number;
}

function isAllowedAvatarUrl(raw: string, hop: number): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (host === "github.com" || host === "avatars.githubusercontent.com" || host.endsWith(".githubusercontent.com")) {
      return url;
    }
    // GitHub occasionally redirects legacy accounts with Gravatar linked to *.gravatar.com.
    if (hop > 0 && (host === "gravatar.com" || host === "secure.gravatar.com" || host === "www.gravatar.com")) {
      return url;
    }
    return null;
  } catch {
    return null;
  }
}

/** Validates raw raster magic bytes so HTML/SVG/text error pages can never slip through as images. */
export function detectSafeImageMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | "aborted"> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve("aborted");
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve("aborted");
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

export class GitHubAvatarService {
  private readonly cacheDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly retryDelayMs: number;
  private readonly inflight = new Map<string, Promise<ResolveGitHubAvatarResult>>();
  private readonly negativeCache = new Map<string, NegativeCacheEntry>();
  private activeUpstream = 0;
  private readonly upstreamQueue: Array<() => void> = [];

  constructor(options: GitHubAvatarServiceOptions) {
    this.cacheDir = join(options.dataDir, "avatars", "github");
    this.fetchImpl = options.fetch ?? createProxyAwareFetch(options.getEnv ? { getEnv: options.getEnv } : undefined);
    this.now = options.now ?? Date.now;
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  }

  private async runWithUpstreamSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.activeUpstream >= MAX_CONCURRENT_UPSTREAM) {
      await new Promise<void>((resolve) => this.upstreamQueue.push(resolve));
    }
    this.activeUpstream += 1;
    try {
      return await task();
    } finally {
      this.activeUpstream = Math.max(0, this.activeUpstream - 1);
      const next = this.upstreamQueue.shift();
      next?.();
    }
  }

  private diskPaths(key: string): { binPath: string; metaPath: string } {
    return {
      binPath: join(this.cacheDir, `${key}.bin`),
      metaPath: join(this.cacheDir, `${key}.meta.json`),
    };
  }

  private readDisk(key: string): DiskAvatarEntry | null {
    const { binPath, metaPath } = this.diskPaths(key);
    if (!existsSync(binPath) || !existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<DiskAvatarMeta>;
      if (typeof meta.mime !== "string" || typeof meta.etag !== "string" || typeof meta.fetchedAt !== "number") {
        return null;
      }
      const bytes = new Uint8Array(readFileSync(binPath));
      if (!detectSafeImageMime(bytes)) return null;
      return {
        bytes,
        mime: meta.mime,
        etag: meta.etag,
        fetchedAt: meta.fetchedAt,
        ...(typeof meta.upstreamUrl === "string" && meta.upstreamUrl ? { upstreamUrl: meta.upstreamUrl } : {}),
        ...(typeof meta.upstreamEtag === "string" && meta.upstreamEtag ? { upstreamEtag: meta.upstreamEtag } : {}),
      };
    } catch {
      return null;
    }
  }

  private buildDiskMeta(entry: DiskAvatarEntry): DiskAvatarMeta {
    return {
      mime: entry.mime,
      etag: entry.etag,
      fetchedAt: entry.fetchedAt,
      ...(entry.upstreamUrl ? { upstreamUrl: entry.upstreamUrl } : {}),
      ...(entry.upstreamEtag ? { upstreamEtag: entry.upstreamEtag } : {}),
    };
  }

  private writeMeta(key: string, entry: DiskAvatarEntry): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      const { metaPath } = this.diskPaths(key);
      const tmpMeta = `${metaPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      writeFileSync(tmpMeta, JSON.stringify(this.buildDiskMeta(entry)), { mode: 0o600 });
      renameSync(tmpMeta, metaPath);
    } catch {
      // Best-effort metadata update; existing disk cache stays valid.
    }
  }

  private writeDisk(key: string, entry: DiskAvatarEntry): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      const { binPath, metaPath } = this.diskPaths(key);
      const tmpBin = `${binPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      const tmpMeta = `${metaPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      writeFileSync(tmpBin, entry.bytes, { mode: 0o600 });
      writeFileSync(tmpMeta, JSON.stringify(this.buildDiskMeta(entry)), { mode: 0o600 });
      renameSync(tmpBin, binPath);
      renameSync(tmpMeta, metaPath);
    } catch {
      // Best-effort disk cache write; still serve the live fetched image.
    }
  }

  private async fetchAvatarUrl(
    owner: string,
    initialUrl: string,
    conditional?: { url: string; etag: string },
  ): Promise<FetchOutcome> {
    let currentUrl = initialUrl;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), FETCH_TIMEOUT_MS);

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const checked = isAllowedAvatarUrl(currentUrl, hop);
        if (!checked) return { kind: "not_found" };
        const hopUrl = checked.toString();
        const conditionalMatch = conditional?.url === hopUrl ? conditional.etag : null;
        const headers: Record<string, string> = {
          accept: "image/png,image/webp,image/jpeg,image/gif;q=0.9,*/*;q=0.1",
          "user-agent": "Ramulus-Host/1.0",
          ...(conditionalMatch ? { "if-none-match": conditionalMatch } : {}),
        };
        const response = await this.fetchImpl(hopUrl, {
          method: "GET",
          redirect: "manual",
          headers,
          signal: timeoutController.signal,
        });

        if (response.status === 304) {
          await response.body?.cancel().catch(() => {});
          if (!conditionalMatch) return { kind: "transient_error" };
          const nextEtag = response.headers.get("etag")?.trim();
          return { kind: "not_modified", ...(nextEtag ? { upstreamEtag: nextEtag } : {}) };
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          if (!location || hop === MAX_REDIRECTS) return { kind: "not_found" };
          try {
            currentUrl = new URL(location, checked).toString();
          } catch {
            return { kind: "not_found" };
          }
          continue;
        }

        if (response.status === 404 || response.status === 410) {
          await response.body?.cancel().catch(() => {});
          return { kind: "not_found" };
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return { kind: "transient_error" };
        }

        const bytes = await readBoundedBytes(response, MAX_AVATAR_BYTES);
        if (!bytes) return { kind: "not_found" };
        const mime = detectSafeImageMime(bytes);
        if (!mime) return { kind: "not_found" };

        const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
        const upstreamEtag = response.headers.get("etag")?.trim();
        return {
          kind: "fresh",
          entry: {
            bytes,
            mime,
            etag: `"gh-${owner.toLowerCase()}-${digest}"`,
            fetchedAt: this.now(),
            upstreamUrl: hopUrl,
            ...(upstreamEtag ? { upstreamEtag } : {}),
          },
        };
      }
      return { kind: "not_found" };
    } catch {
      return { kind: "transient_error" };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fallback when `github.com/<owner>.png` encounters a transient failure: query GitHub's REST user API
   * (served from `api.github.com`, a distinct edge path) to resolve the canonical `avatars.githubusercontent.com` URL.
   */
  private async resolveAvatarUrlViaApi(owner: string): Promise<string | "not_found" | null> {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(`https://api.github.com/users/${encodeURIComponent(owner)}`, {
        method: "GET",
        redirect: "manual",
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "Ramulus-Host/1.0",
        },
        signal: timeoutController.signal,
      });
      if (res.status === 404 || res.status === 410) {
        await res.body?.cancel().catch(() => {});
        return "not_found";
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const data = (await res.json()) as { avatar_url?: unknown };
      if (typeof data.avatar_url !== "string" || !data.avatar_url.trim()) return null;
      const checked = isAllowedAvatarUrl(data.avatar_url.trim(), 1);
      if (!checked) return null;
      if (!checked.searchParams.has("s") && !checked.searchParams.has("size")) {
        checked.searchParams.set("s", "160");
      }
      return checked.toString();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchFromGitHub(
    owner: string,
    options?: {
      conditional?: { url: string; etag: string } | undefined;
      retryOnTransient?: boolean | undefined;
    },
  ): Promise<FetchOutcome> {
    const primaryUrl = `https://github.com/${encodeURIComponent(owner)}.png?size=160`;
    let outcome = await this.fetchAvatarUrl(owner, primaryUrl, options?.conditional);
    if (outcome.kind !== "transient_error" || !options?.retryOnTransient) {
      return outcome;
    }

    // Retry once after a brief delay for transient TLS/TCP/5xx/429 hiccups.
    await sleep(this.retryDelayMs);
    outcome = await this.fetchAvatarUrl(owner, primaryUrl, options?.conditional);
    if (outcome.kind !== "transient_error") {
      return outcome;
    }

    // Secondary fallback: resolve avatar_url via api.github.com if github.com web edge is impaired.
    const apiAvatarUrl = await this.resolveAvatarUrlViaApi(owner);
    if (apiAvatarUrl === "not_found") return { kind: "not_found" };
    if (apiAvatarUrl) {
      return this.fetchAvatarUrl(owner, apiAvatarUrl, options?.conditional);
    }
    return outcome;
  }

  private recordNegativeBackoff(key: string, ttlMs: number, reason: "not_found" | "transient_error"): void {
    const exp = this.now() + ttlMs;
    if (this.negativeCache.size >= 256) {
      const nowTs = this.now();
      for (const [k, entry] of this.negativeCache) {
        if (entry.until <= nowTs) this.negativeCache.delete(k);
      }
      if (this.negativeCache.size >= 256) {
        const oldest = this.negativeCache.keys().next().value;
        if (oldest !== undefined) this.negativeCache.delete(oldest);
      }
    }
    this.negativeCache.set(key, { until: exp, reason });
  }

  /**
   * Resolves a GitHub avatar with structured failure classification (`ok` | `not_found` | `transient_error`)
   * so HTTP callers can distinguish definitive 404s from retryable 503 upstream/network errors.
   */
  async resolve(
    owner: string,
    options?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<ResolveGitHubAvatarResult> {
    const trimmed = owner.trim();
    if (!isValidGitHubOwner(trimmed)) return { kind: "not_found" };
    const key = trimmed.toLowerCase();
    const now = this.now();
    const disk = this.readDisk(key);

    if (!options?.refresh) {
      if (disk && now - disk.fetchedAt < FRESH_TTL_MS) {
        return { kind: "ok", avatar: disk };
      }
      const neg = this.negativeCache.get(key);
      if (neg !== undefined && now < neg.until) {
        if (disk) return { kind: "ok", avatar: disk };
        if (neg.reason === "not_found") return { kind: "not_found" };
        return { kind: "transient_error", retryAfterSec: Math.max(1, Math.ceil((neg.until - now) / 1000)) };
      }
    }

    const inflightKey = options?.refresh ? `${key}:refresh` : key;
    let sharedPromise = this.inflight.get(inflightKey);
    if (!sharedPromise) {
      const conditional =
        !options?.refresh && disk?.upstreamUrl && disk?.upstreamEtag
          ? { url: disk.upstreamUrl, etag: disk.upstreamEtag }
          : undefined;
      // Retry transiently when the user has no cached avatar yet or explicitly requested refresh;
      // when a stale disk avatar is already available, a single non-intrusive revalidation suffices.
      const retryOnTransient = Boolean(options?.refresh || !disk);

      sharedPromise = this.runWithUpstreamSlot(async (): Promise<ResolveGitHubAvatarResult> => {
        const outcome = await this.fetchFromGitHub(trimmed, {
          ...(conditional ? { conditional } : {}),
          retryOnTransient,
        });
        if (outcome.kind === "fresh") {
          this.negativeCache.delete(key);
          this.writeDisk(key, outcome.entry);
          return { kind: "ok", avatar: outcome.entry };
        }
        if (outcome.kind === "not_modified" && disk) {
          const updated: DiskAvatarEntry = {
            ...disk,
            fetchedAt: this.now(),
            ...(outcome.upstreamEtag ? { upstreamEtag: outcome.upstreamEtag } : {}),
          };
          this.negativeCache.delete(key);
          this.writeMeta(key, updated);
          return { kind: "ok", avatar: updated };
        }
        if (outcome.kind === "not_found") {
          this.recordNegativeBackoff(key, NEGATIVE_NOT_FOUND_TTL_MS, "not_found");
          if (!options?.refresh && disk) return { kind: "ok", avatar: disk };
          return { kind: "not_found" };
        }
        // Transient upstream/network error:
        // - If stale disk avatar exists, serve it and back off revalidation for 10m.
        // - If no disk avatar exists yet, only back off for 15s so the UI recovers quickly!
        const backoffMs = disk ? STALE_REVALIDATE_BACKOFF_TTL_MS : NEGATIVE_TRANSIENT_TTL_MS;
        this.recordNegativeBackoff(key, backoffMs, "transient_error");
        if (!options?.refresh && disk) return { kind: "ok", avatar: disk };
        return { kind: "transient_error", retryAfterSec: Math.ceil(NEGATIVE_TRANSIENT_TTL_MS / 1000) };
      }).finally(() => {
        this.inflight.delete(inflightKey);
      });

      this.inflight.set(inflightKey, sharedPromise);
    }

    const awaited = await awaitWithAbort(sharedPromise, options?.signal);
    if (awaited === "aborted") {
      return !options?.refresh && disk ? { kind: "ok", avatar: disk } : { kind: "transient_error", retryAfterSec: 1 };
    }
    return awaited;
  }

  async get(owner: string, options?: { refresh?: boolean; signal?: AbortSignal }): Promise<CachedAvatarResult | null> {
    const res = await this.resolve(owner, options);
    return res.kind === "ok" ? res.avatar : null;
  }
}
