// Zero-CLS InlineImage & adaptive ImageGallery supporting all 4 image sources:
// (1) Host attachment refs, (2) workspace-relative files, (3) inline data:image/*, (4) external https://.
// Integrates with Client SDK MediaFetchScheduler (P1 thumb in stream, P0 full in Lightbox) & ObjectUrlPool.
import { type CacheScope, cacheScopeKey, HostRequestError } from "@ramulus/client";
import type { AttachmentRef } from "@ramulus/core";
import { memo, type MouseEvent as ReactMouseEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { type LightboxImageItem, useImageLightbox } from "./ImageLightbox.tsx";
import { getCachedImageDim, isUrlDecoded, markUrlDecoded, predecodeImageUrl } from "./image-decode-cache.ts";
import { formatImageBytes } from "./image-format.ts";
import {
  desiredWorkspaceThumbEdge,
  isLocalMediaHost,
  isSaveDataEnabled,
  shouldLoadFullInlineAttachment,
  shouldLoadFullWorkspaceImage,
} from "./image-policy.ts";
import {
  canCopyFileNatively,
  canSaveAsNatively,
  copyMediaImage,
  isSvgMedia,
  resolveDownloadFilename,
  resolveLocalWorkspaceFilePath,
  saveMediaFile,
} from "./media-actions.ts";
import { mediaUrlPool } from "./media-pool.ts";
import { getPreparedImageBlobSync, prepareImageBlobForImg } from "./svg-utils.ts";

export type InlineImageSource =
  | { kind: "attachment"; ref: AttachmentRef; onQuote?: (() => void) | undefined }
  | { kind: "workspace"; workspaceId: string; path: string; alt?: string; onLocate?: (() => void) | undefined }
  | { kind: "data"; url: string; alt?: string }
  | { kind: "url"; url: string; alt?: string }
  | { kind: "unavailable"; path: string; alt?: string };

function sourceKey(src: InlineImageSource): string {
  switch (src.kind) {
    case "attachment":
      return `att:${src.ref.id}`;
    case "workspace":
      return `ws:${src.workspaceId}:${src.path}`;
    case "data":
      return `data:${src.url.slice(0, 48)}:${src.url.length}`;
    case "url":
      return `url:${src.url}`;
    case "unavailable":
      return `unavail:${src.path}`;
  }
}

function sourceName(src: InlineImageSource): string {
  switch (src.kind) {
    case "attachment":
      return src.ref.name;
    case "workspace":
      return src.alt || src.path.split("/").pop() || src.path;
    case "data":
    case "url":
      return src.alt || "image";
    case "unavailable":
      return src.alt || src.path.split("/").pop() || src.path;
  }
}

function sourceFileName(src: InlineImageSource): string {
  switch (src.kind) {
    case "attachment":
      return resolveDownloadFilename({
        fileName: src.ref.name,
        sourcePath: src.ref.sourcePath,
        mime: src.ref.mime,
        fallbackBase: "image",
      });
    case "workspace":
      return resolveDownloadFilename({
        fileName: src.path.split("/").pop(),
        sourcePath: src.path,
        name: src.alt,
        fallbackBase: "image",
      });
    case "data": {
      const mime = /^data:([^;,]+)/i.exec(src.url)?.[1];
      return resolveDownloadFilename({ name: src.alt, mime, fallbackBase: "image" });
    }
    case "url":
      return resolveDownloadFilename({ name: src.alt, url: src.url, fallbackBase: "image" });
    case "unavailable":
      return resolveDownloadFilename({ sourcePath: src.path, name: src.alt, fallbackBase: "image" });
  }
}

const SAFE_LQIP_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

function resourceOwnerId(src?: InlineImageSource): string | undefined {
  if (!src) return undefined;
  if (src.kind === "attachment") return src.ref.id;
  if (src.kind === "workspace") return src.workspaceId;
  return undefined;
}

type ThumbnailCapableClient = {
  readFileThumbnail?: (
    workspaceId: string,
    path: string,
    opts?: { maxEdge?: number; signal?: AbortSignal; previous?: Blob; allowLarge?: boolean },
  ) => Promise<Blob>;
};

function isSvgImageSource(src: InlineImageSource): boolean {
  switch (src.kind) {
    case "attachment":
      return src.ref.mime.toLowerCase().includes("svg") || /\.svg$/i.test(src.ref.name);
    case "workspace":
      return /\.svg$/i.test(src.path);
    case "data":
      return src.url.toLowerCase().startsWith("data:image/svg+xml");
    case "url":
      return /\.svg(?:[?#]|$)/i.test(src.url);
    case "unavailable":
      return false;
  }
}

function workspacePreviewResourceKey(workspaceId: string, path: string): string {
  return `filePreview:${workspaceId}:${path}`;
}

function workspaceThumbResourceKey(workspaceId: string, path: string): string {
  return `fileThumb:${workspaceId}:${path}`;
}

function getReadFileThumbnail(host: ReturnType<typeof useShell>["host"]) {
  const client = host.client as ThumbnailCapableClient | undefined;
  return typeof client?.readFileThumbnail === "function" ? client.readFileThumbnail.bind(client) : null;
}

function readWorkspacePreviewBlob(
  host: ReturnType<typeof useShell>["host"],
  workspaceId: string,
  path: string,
  opts?: { signal?: AbortSignal; force?: boolean; allowLarge?: boolean },
): Promise<Blob> {
  const resKey = workspacePreviewResourceKey(workspaceId, path);
  const previewOpts = opts?.allowLarge ? { allowLarge: true } : undefined;
  if (host.resources) {
    return host.resources.read(
      resKey,
      (sig) => {
        const prev = host.resources?.peek<Blob>(resKey)?.data;
        if (previewOpts) {
          return host.client.readFilePreview(
            workspaceId,
            path,
            sig,
            prev instanceof Blob ? prev : undefined,
            previewOpts,
          );
        }
        return prev instanceof Blob
          ? host.client.readFilePreview(workspaceId, path, sig, prev)
          : host.client.readFilePreview(workspaceId, path, sig);
      },
      {
        staleTimeMs: 30_000,
        gcTimeMs: 300_000,
        tags: [`files:${workspaceId}`],
        ...(opts?.force || opts?.allowLarge ? { force: true } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
  }
  return previewOpts
    ? host.client.readFilePreview(workspaceId, path, opts?.signal, undefined, previewOpts)
    : host.client.readFilePreview(workspaceId, path, opts?.signal);
}

function readWorkspaceThumbBlob(
  host: ReturnType<typeof useShell>["host"],
  workspaceId: string,
  path: string,
  opts?: { maxEdge?: number; signal?: AbortSignal; force?: boolean; allowLarge?: boolean },
): Promise<Blob> {
  const readThumb = getReadFileThumbnail(host);
  if (!readThumb) {
    return readWorkspacePreviewBlob(host, workspaceId, path, opts);
  }
  const maxEdge = opts?.maxEdge ?? desiredWorkspaceThumbEdge("single");
  const resKey = workspaceThumbResourceKey(workspaceId, path);
  if (host.resources) {
    return host.resources.read(
      resKey,
      (sig) => {
        const prev = host.resources?.peek<Blob>(resKey)?.data;
        return readThumb(workspaceId, path, {
          maxEdge,
          signal: sig,
          ...(prev instanceof Blob ? { previous: prev } : {}),
          ...(opts?.allowLarge ? { allowLarge: true } : {}),
        });
      },
      {
        staleTimeMs: 30_000,
        gcTimeMs: 300_000,
        tags: [`files:${workspaceId}`],
        ...(opts?.force || opts?.allowLarge ? { force: true } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
  }
  return readThumb(workspaceId, path, {
    maxEdge,
    ...(opts?.allowLarge ? { allowLarge: true } : {}),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
}

function useScope(resourceId?: string): CacheScope | null {
  const api = useShell();
  const host = useHostTree((s) => s.host);
  return useMemo(() => {
    const resolved = api.host.scopeForResource?.(resourceId);
    if (resolved) return resolved;
    return host?.id ? { hostId: host.id, dataEpoch: host.dataEpoch ?? "", grantId: null } : null;
  }, [api.host, host?.id, host?.dataEpoch, resourceId]);
}

function useResolvedImage(
  source: InlineImageSource,
  active: boolean,
  retrySeq: number,
  inGallery: boolean,
  saveData: boolean,
  allowLargeOverRelay: boolean,
) {
  const api = useShell();
  const ownerId = resourceOwnerId(source);
  const scope = useScope(ownerId);
  const scopeKey = scope ? cacheScopeKey(scope) : "anon";
  const srcKind = source.kind;
  const attId = source.kind === "attachment" ? source.ref.id : null;
  const attSize = source.kind === "attachment" ? source.ref.size : null;
  const attWidth = source.kind === "attachment" ? source.ref.width : null;
  const attHeight = source.kind === "attachment" ? source.ref.height : null;
  const wsId = source.kind === "workspace" ? source.workspaceId : null;
  const wsPath = source.kind === "workspace" ? source.path : null;
  const rawUrl = source.kind === "data" || source.kind === "url" ? source.url : null;
  const srcKey = sourceKey(source);
  const isLocalHost = isLocalMediaHost(api.host, ownerId);
  const preferFull =
    srcKind === "attachment"
      ? shouldLoadFullInlineAttachment({
          isLocalHost,
          saveData,
          sizeBytes: attSize,
          width: attWidth,
          height: attHeight,
        })
      : srcKind === "workspace"
        ? shouldLoadFullWorkspaceImage({ isLocalHost, saveData })
        : false;
  const fullPoolKey = `${srcKey}:full`;
  const thumbPoolKey = `${srcKey}:thumb`;
  const poolKey = preferFull ? fullPoolKey : thumbPoolKey;
  const thumbMaxEdge = desiredWorkspaceThumbEdge(inGallery ? "gallery" : "single");
  const cacheKey = `${scopeKey}|${poolKey}`;

  // Synchronous warm lookup avoids any LQIP/blank flash on tab return or virtualized remount.
  // Prefer an already-warm `:full` URL even on thumbnail tiles so viewing full-res never regresses.
  const peekWarmUrl =
    srcKind === "data" || srcKind === "url" || srcKind === "unavailable"
      ? null
      : (mediaUrlPool.peek(scopeKey, fullPoolKey) ?? (preferFull ? null : mediaUrlPool.peek(scopeKey, thumbPoolKey)));
  const warmLatchRef = useRef<{ key: string; warm: boolean }>({ key: cacheKey, warm: peekWarmUrl !== null });
  if (warmLatchRef.current.key !== cacheKey) {
    warmLatchRef.current = { key: cacheKey, warm: peekWarmUrl !== null };
  }
  const warmHit = warmLatchRef.current.warm;
  const [url, setUrl] = useState<string | null>(() =>
    srcKind === "data" ? rawUrl : srcKind === "url" ? (active ? rawUrl : null) : peekWarmUrl,
  );
  const [error, setError] = useState(srcKind === "unavailable");
  const [relayLargeMedia, setRelayLargeMedia] = useState(false);
  const prevCacheKeyRef = useRef(cacheKey);
  const prevSrcKeyRef = useRef(srcKey);

  useEffect(() => {
    const keyChanged = prevCacheKeyRef.current !== cacheKey;
    const sourceChanged = prevSrcKeyRef.current !== srcKey;
    prevCacheKeyRef.current = cacheKey;
    prevSrcKeyRef.current = srcKey;

    if (srcKind === "unavailable") {
      setUrl(null);
      setError(true);
      return;
    }
    if (srcKind === "data") {
      setUrl(rawUrl);
      setError(false);
      return;
    }
    if (srcKind === "url") {
      // Never mutate presigned external URLs with retry query parameters; rely on React `key={retrySeq}` on <img>.
      if (keyChanged && !active) {
        setUrl(null);
        setError(false);
      } else if (active) {
        setUrl(rawUrl);
        setError(false);
      }
      return;
    }

    if (keyChanged) {
      setError(false);
      setRelayLargeMedia(false);
    }

    let acquiredUrl: string | null = null;

    if (retrySeq === 0) {
      const retained =
        mediaUrlPool.retain(scopeKey, fullPoolKey) ?? (preferFull ? null : mediaUrlPool.retain(scopeKey, thumbPoolKey));
      if (retained !== null) {
        acquiredUrl = retained;
        setUrl(retained);
        setError(false);
        if (srcKind === "attachment") {
          return () => {
            mediaUrlPool.release(retained);
          };
        }
        if (srcKind === "workspace" && wsId && wsPath) {
          const hasThumb = !preferFull && getReadFileThumbnail(api.host) !== null;
          const warmRes =
            api.host.resources?.peek<Blob>(workspacePreviewResourceKey(wsId, wsPath)) ??
            (hasThumb ? api.host.resources?.peek<Blob>(workspaceThumbResourceKey(wsId, wsPath)) : null) ??
            null;
          if ((warmRes && !warmRes.stale) || !active) {
            return () => {
              mediaUrlPool.release(retained);
            };
          }
        }
      } else if (srcKind === "workspace" && wsId && wsPath) {
        const hasThumb = !preferFull && getReadFileThumbnail(api.host) !== null;
        const warmFull = api.host.resources?.peek<Blob>(workspacePreviewResourceKey(wsId, wsPath));
        const warmThumb = hasThumb ? api.host.resources?.peek<Blob>(workspaceThumbResourceKey(wsId, wsPath)) : null;
        const warmRes = warmFull && !warmFull.stale ? warmFull : warmThumb && !warmThumb.stale ? warmThumb : null;
        if (warmRes) {
          const fastBlob = getPreparedImageBlobSync(warmRes.data);
          if (fastBlob) {
            const warmKey = warmRes === warmFull ? fullPoolKey : thumbPoolKey;
            const objUrl = mediaUrlPool.acquire(scopeKey, warmKey, fastBlob);
            acquiredUrl = objUrl;
            setUrl(objUrl);
            setError(false);
            return () => {
              mediaUrlPool.release(objUrl);
            };
          }
        }
      }
    }

    if (!active) {
      if (sourceChanged && acquiredUrl === null) setUrl(null);
      return () => {
        if (acquiredUrl !== null) mediaUrlPool.release(acquiredUrl);
      };
    }

    // Active fetch or manual retry: clear previous error (and stale URL ONLY on manual retry or actual source change,
    // never when Host scope hydrates on reconnect while the same image is already displayed).
    setError(false);
    setRelayLargeMedia(false);
    if (retrySeq > 0 || (sourceChanged && acquiredUrl === null)) {
      setUrl(null);
    }

    const ac = new AbortController();

    const fetchBlob = async (signal: AbortSignal): Promise<Blob> => {
      if (srcKind === "attachment" && attId) {
        if (!api.host.client.readAttachment) throw new Error("Attachment read unavailable");
        return api.host.client.readAttachment(attId, { variant: preferFull ? "full" : "thumb", signal });
      }
      if (srcKind === "workspace" && wsId && wsPath) {
        if (preferFull) {
          return readWorkspacePreviewBlob(api.host, wsId, wsPath, {
            signal,
            force: retrySeq > 0,
            allowLarge: allowLargeOverRelay,
          });
        }
        return readWorkspaceThumbBlob(api.host, wsId, wsPath, {
          maxEdge: thumbMaxEdge,
          signal,
          force: retrySeq > 0,
          allowLarge: allowLargeOverRelay,
        });
      }
      throw new Error("Unsupported image source");
    };

    const run = async () => {
      try {
        const scheduler = api.host.mediaSchedulerForResource?.(ownerId) ?? api.host.mediaScheduler;
        // Use persistent MediaFetchScheduler IDB cache ONLY for immutable content-addressed attachments;
        // mutable workspace files rely on ResourceCache SWR with `files:<wsId>` invalidation so edits reflect immediately.
        const rawBlob =
          scheduler && retrySeq === 0 && srcKind === "attachment"
            ? await scheduler.load({ scope, key: poolKey, priority: 1, fetcher: fetchBlob, signal: ac.signal })
            : await fetchBlob(ac.signal);
        if (ac.signal.aborted) return;
        const blob = await prepareImageBlobForImg(rawBlob);
        if (ac.signal.aborted) return;
        const prevAcquired = acquiredUrl;
        // Acquire new hold first, then pre-decode before swapping an already-visible image so SWR updates never flash.
        const objUrl = mediaUrlPool.acquire(scopeKey, poolKey, blob);
        acquiredUrl = objUrl;
        if (prevAcquired !== null && prevAcquired !== objUrl) {
          await predecodeImageUrl(objUrl, ac.signal);
          if (ac.signal.aborted) return;
        }
        if (prevAcquired !== null) {
          mediaUrlPool.release(prevAcquired);
        }
        setUrl(objUrl);
      } catch (err) {
        if (ac.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
        if (acquiredUrl === null) {
          setRelayLargeMedia(err instanceof HostRequestError && err.code === "relay_large_media");
          setError(true);
        }
      }
    };

    void run();
    return () => {
      ac.abort();
      if (acquiredUrl !== null) {
        mediaUrlPool.release(acquiredUrl);
      }
    };
  }, [
    active,
    allowLargeOverRelay,
    api.host,
    attId,
    cacheKey,
    fullPoolKey,
    ownerId,
    poolKey,
    preferFull,
    rawUrl,
    retrySeq,
    scope,
    scopeKey,
    srcKey,
    srcKind,
    thumbMaxEdge,
    thumbPoolKey,
    wsId,
    wsPath,
  ]);

  const buildLightboxItem = (): LightboxImageItem => {
    const id = srcKey;
    const name = sourceName(source);
    const fileName = sourceFileName(source);
    const isRelay = (api.host.routeKindForResource?.(ownerId) ?? api.host.client.getRouteKind?.()) === "relay";
    if (source.kind === "attachment") {
      const loadRawWithPriority = async (priority: 0 | 2, signal: AbortSignal) => {
        const scheduler = api.host.mediaSchedulerForResource?.(source.ref.id) ?? api.host.mediaScheduler;
        const fetcher = (sig: AbortSignal) => {
          if (!api.host.client.readAttachment) throw new Error("Attachment read unavailable");
          return api.host.client.readAttachment(source.ref.id, { variant: "full", signal: sig });
        };
        return scheduler ? scheduler.load({ scope, key: `${id}:full`, priority, fetcher, signal }) : fetcher(signal);
      };
      const loadWithPriority = async (priority: 0 | 2, signal: AbortSignal) =>
        prepareImageBlobForImg(await loadRawWithPriority(priority, signal));
      const createAttTicket = api.host.client.createAttachmentStreamTicket;
      const loadStreamUrl =
        typeof createAttTicket === "function"
          ? () =>
              createAttTicket(source.ref.id, { download: true })
                .then((ticket) => ticket?.url ?? null)
                .catch(() => null)
          : undefined;
      return {
        id,
        name,
        fileName,
        mime: source.ref.mime,
        previewUrl: url ?? source.ref.lqip ?? null,
        width: source.ref.width ?? null,
        height: source.ref.height ?? null,
        size: source.ref.size,
        sourcePath: source.ref.sourcePath ?? null,
        onQuote: source.onQuote,
        loadFull: (signal) => loadWithPriority(0, signal),
        loadRawFull: (signal) => loadRawWithPriority(0, signal),
        ...(loadStreamUrl ? { loadStreamUrl } : {}),
        ...(!isRelay ? { prefetch: (signal) => loadWithPriority(2, signal) } : {}),
      };
    }
    if (source.kind === "workspace") {
      const loadRawWorkspace = (signal: AbortSignal, allowLarge: boolean) =>
        readWorkspacePreviewBlob(api.host, source.workspaceId, source.path, {
          signal,
          allowLarge,
        });
      const loadWorkspace = async (signal: AbortSignal, allowLarge: boolean) =>
        prepareImageBlobForImg(await loadRawWorkspace(signal, allowLarge));
      const localPath = resolveLocalWorkspaceFilePath(api.host, source.workspaceId, source.path);
      const createFileTicket = api.host.client.createFileStreamTicket;
      const loadStreamUrl =
        typeof createFileTicket === "function"
          ? () =>
              createFileTicket(source.workspaceId, source.path, { download: true })
                .then((ticket) => ticket?.url ?? null)
                .catch(() => null)
          : undefined;
      return {
        id,
        name,
        fileName,
        previewUrl: url,
        sourcePath: source.path,
        ...(localPath ? { localPath } : {}),
        ...(localPath && api.platform.revealPath ? { onReveal: () => api.platform.revealPath?.(localPath) } : {}),
        onLocate: source.onLocate,
        loadFull: (signal) => loadWorkspace(signal, true),
        loadRawFull: (signal) => loadRawWorkspace(signal, true),
        ...(loadStreamUrl ? { loadStreamUrl } : {}),
        ...(!isRelay ? { prefetch: (signal) => loadWorkspace(signal, false) } : {}),
      };
    }
    if (source.kind === "unavailable") {
      return { id, name, fileName, previewUrl: null, sourcePath: source.path };
    }
    return {
      id,
      name,
      fileName,
      mime: source.kind === "data" ? (/^data:([^;,]+)/i.exec(source.url)?.[1] ?? null) : null,
      previewUrl: source.url,
    };
  };

  return { url, error, relayLargeMedia, warmHit, buildLightboxItem };
}

const MAX_DIM_CACHE_ENTRIES = 256;
const inlineImageDimCache = new Map<string, { w: number; h: number }>();

function cacheInlineImageDim(key: string, dim: { w: number; h: number }): void {
  if (inlineImageDimCache.has(key)) inlineImageDimCache.delete(key);
  inlineImageDimCache.set(key, dim);
  if (inlineImageDimCache.size > MAX_DIM_CACHE_ENTRIES) {
    const first = inlineImageDimCache.keys().next().value;
    if (first !== undefined) inlineImageDimCache.delete(first);
  }
}

export const InlineImage = memo(function InlineImage({
  source,
  inGallery = false,
  overflowBadge = 0,
  onClick,
}: {
  source: InlineImageSource;
  inGallery?: boolean;
  overflowBadge?: number;
  onClick?: ((lbItem: LightboxImageItem) => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const lightbox = useImageLightbox();
  const wrapRef = useRef<HTMLButtonElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const mountedRef = useRef(true);
  const decodeGenRef = useRef(0);
  const srcKey = sourceKey(source);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      decodeGenRef.current += 1;
    };
  }, []);
  // Lazy-load off-screen images for attachment, workspace, AND external URLs (only inline data: starts active).
  const [inView, setInView] = useState(source.kind === "data");
  const [userRequestedLoad, setUserRequestedLoad] = useState(false);
  const [allowLargeOverRelay, setAllowLargeOverRelay] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [naturalDim, setNaturalDim] = useState<{ w: number; h: number } | null>(
    () => inlineImageDimCache.get(srcKey) ?? null,
  );

  const saveData = source.kind !== "data" && source.kind !== "unavailable" && isSaveDataEnabled();
  const allowFetch = source.kind !== "unavailable" && ((inView && !saveData) || userRequestedLoad);
  const { url, error, relayLargeMedia, warmHit, buildLightboxItem } = useResolvedImage(
    source,
    allowFetch,
    retrySeq,
    inGallery,
    saveData,
    allowLargeOverRelay,
  );
  const urlAlreadyDecoded = Boolean(url && isUrlDecoded(url));
  const isWarmReveal = warmHit || urlAlreadyDecoded;
  const cachedDecodedDim = urlAlreadyDecoded ? getCachedImageDim(url) : null;
  const [loaded, setLoaded] = useState(() => isWarmReveal);
  const gatedBySaveData = saveData && !userRequestedLoad && !warmHit && !url;
  const failed = source.kind === "unavailable" || error || imgError;

  // Reset per-image state synchronously during render when the slot switches to a different source.
  const [prevSrcKey, setPrevSrcKey] = useState(srcKey);
  if (prevSrcKey !== srcKey) {
    setPrevSrcKey(srcKey);
    setInView(source.kind === "data");
    setUserRequestedLoad(false);
    setAllowLargeOverRelay(false);
    setImgError(false);
    setRetrySeq(0);
    setNaturalDim(
      inlineImageDimCache.get(srcKey) ??
        (cachedDecodedDim ? { w: cachedDecodedDim.width, h: cachedDecodedDim.height } : null),
    );
    setLoaded(isWarmReveal);
  } else if (!loaded && urlAlreadyDecoded) {
    if (cachedDecodedDim && !naturalDim) {
      const dim = { w: cachedDecodedDim.width, h: cachedDecodedDim.height };
      cacheInlineImageDim(srcKey, dim);
      setNaturalDim(dim);
    }
    setLoaded(true);
  }

  // Clear stale <img> decode errors when a fresh URL resolves, and detect already-complete cached images.
  // biome-ignore lint/correctness/useExhaustiveDependencies: retrySeq keys <img>, requiring decode check on remount
  useLayoutEffect(() => {
    decodeGenRef.current += 1;
    if (!url) return;
    setImgError(false);
    const imgEl = imgRef.current;
    if (imgEl?.complete && imgEl.naturalWidth > 0) {
      const dim = imgEl.naturalHeight > 0 ? { w: imgEl.naturalWidth, h: imgEl.naturalHeight } : null;
      const commitReady = () => {
        if (dim) {
          cacheInlineImageDim(srcKey, dim);
          markUrlDecoded(url, { width: dim.w, height: dim.h });
          setNaturalDim(dim);
        } else {
          markUrlDecoded(url);
        }
        setLoaded(true);
      };
      if (isWarmReveal || typeof imgEl.decode !== "function") {
        commitReady();
      } else {
        const gen = decodeGenRef.current;
        void imgEl
          .decode()
          .catch(() => {})
          .then(() => {
            if (mountedRef.current && decodeGenRef.current === gen) {
              commitReady();
            }
          });
      }
    }
  }, [url, retrySeq, isWarmReveal, srcKey]);

  // Latch `inView` once the tile enters the viewport margin; never flip back to false when
  // swapping to the broken fallback pill (prevents DOM-detach IntersectionObserver oscillation loops).
  useEffect(() => {
    if (source.kind === "data" || source.kind === "unavailable" || failed || inView) return;
    const el = wrapRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setInView(true);
          obs.disconnect();
        }
      },
      { rootMargin: "260px 0px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [failed, inView, source.kind]);

  const effectiveDim =
    naturalDim ?? (cachedDecodedDim ? { w: cachedDecodedDim.width, h: cachedDecodedDim.height } : null);
  const att = source.kind === "attachment" ? source.ref : null;
  const dimW = att?.width ?? effectiveDim?.w ?? null;
  const dimH = att?.height ?? effectiveDim?.h ?? null;
  const isSvg = isSvgImageSource(source);
  // Preserve intrinsic aspectRatio on single images (with stable 4/3 placeholder before metadata arrives) to prevent CLS.
  const aspectRatio = dimW && dimH ? `${dimW} / ${dimH}` : !inGallery ? "4 / 3" : undefined;
  const isLongImage = !inGallery && dimW !== null && dimH !== null && dimW > 0 && dimH / dimW >= 2.4;
  // Never upscale small raster single-images to 480px, and let portrait single-images hug their 360px max-height cleanly.
  const singleMaxWidth =
    !inGallery && !isLongImage && !isSvg && dimW !== null && dimH !== null && dimW > 0 && dimH > 0
      ? Math.max(84, Math.min(480, dimW, Math.round(360 * (dimW / dimH))))
      : null;
  const rawLqip = att?.lqip ?? null;
  const lqip = rawLqip && SAFE_LQIP_RE.test(rawLqip) ? rawLqip : null;
  const name = sourceName(source);

  const open = () => {
    if (gatedBySaveData) {
      setUserRequestedLoad(true);
      return;
    }
    if (failed) return;
    const item = buildLightboxItem();
    if (onClick) onClick(item);
    else lightbox?.open([item], 0);
  };

  const handleContextMenu = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (failed || gatedBySaveData) return;
    const anchor = wrapRef.current;
    if (!anchor) return;
    e.preventDefault();
    e.stopPropagation();

    const lbItem = buildLightboxItem();
    const downloadFilename = lbItem.fileName || sourceFileName(source);
    const resolveRawFullBlob = async (): Promise<Blob | null> => {
      if (lbItem.rawBlob) return lbItem.rawBlob;
      if (lbItem.loadRawFull) {
        try {
          const ac = new AbortController();
          return await lbItem.loadRawFull(ac.signal);
        } catch {
          // Fall back below if full raw fetch fails.
        }
      }
      if (lbItem.blob) return lbItem.blob;
      if (lbItem.loadFull) {
        try {
          const ac = new AbortController();
          return await lbItem.loadFull(ac.signal);
        } catch {
          // Fall back to displayed preview URL below.
        }
      }
      const fallbackSrc = url ?? lbItem.previewUrl;
      if (fallbackSrc) {
        const res = await fetch(fallbackSrc);
        if (res.ok) return res.blob();
      }
      return null;
    };

    const runCopy = (mode: "image" | "file" | "svg-source") => {
      void copyMediaImage({
        mode,
        filename: downloadFilename,
        mimeType: lbItem.mime,
        localPath: lbItem.localPath,
        loadStreamUrl: lbItem.loadStreamUrl,
        loadBlob: resolveRawFullBlob,
        platform: api.platform,
        overlays: api.overlays,
        t,
      });
    };

    const runDownload = (mode: "downloads" | "save-as") => {
      void saveMediaFile({
        filename: downloadFilename,
        mimeType: lbItem.mime,
        mode,
        localPath: lbItem.localPath,
        loadStreamUrl: lbItem.loadStreamUrl,
        loadBlob: resolveRawFullBlob,
        url: !lbItem.loadRawFull && !lbItem.loadFull ? (url ?? lbItem.previewUrl) : null,
        platform: api.platform,
        overlays: api.overlays,
        t,
      });
    };

    const items: MenuItem[] = [{ label: t("media.lightbox.copy"), icon: "copy", run: () => runCopy("image") }];
    if (canCopyFileNatively(api.platform)) {
      items.push({ label: t("media.copyOriginalImage"), icon: "file", run: () => runCopy("file") });
    }
    if (isSvg || isSvgMedia(lbItem.mime, downloadFilename)) {
      items.push({ label: t("media.copySvgSource"), icon: "code", run: () => runCopy("svg-source") });
    }
    if (source.kind === "attachment" && source.onQuote) {
      const onQuote = source.onQuote;
      items.push({ label: t("media.lightbox.quote"), icon: "reply", run: () => onQuote() });
    }
    items.push({ label: t("media.lightbox.download"), icon: "download", run: () => runDownload("downloads") });
    if (canSaveAsNatively(api.platform)) {
      items.push({ label: t("media.saveAs"), icon: "download", run: () => runDownload("save-as") });
    }
    if (lbItem.onReveal) {
      const onReveal = lbItem.onReveal;
      items.push({ label: t("ws.reveal"), icon: "folder", run: () => onReveal() });
    }
    if (source.kind === "workspace" && source.onLocate) {
      const onLocate = source.onLocate;
      items.push({ label: t("media.lightbox.locate"), icon: "file", run: () => onLocate() });
    }
    if (lightbox || onClick) {
      items.push({ sep: true }, { label: t("media.previewAttachment"), icon: "read", run: () => open() });
    }

    api.overlays.menu(anchor, items, { point: { x: e.clientX, y: e.clientY } });
  };

  if (failed) {
    const canRetry = source.kind !== "unavailable";
    const titlePath =
      source.kind === "unavailable" ? source.path : source.kind === "workspace" ? source.path : undefined;
    return (
      <div
        className="inline-img-broken"
        role="status"
        aria-label={relayLargeMedia ? t("preview.relayLargeMediaTitle") : t("media.loadFailed")}
        title={titlePath}
      >
        <Icon name="info" cls="sm" />
        <span className="ell">{relayLargeMedia ? `${name} · ${t("preview.relayLargeMediaTitle")}` : name}</span>
        {canRetry ? (
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              if (relayLargeMedia) setAllowLargeOverRelay(true);
              setImgError(false);
              setLoaded(false);
              setInView(true);
              setUserRequestedLoad(true);
              setRetrySeq((n) => n + 1);
            }}
          >
            {relayLargeMedia ? t("preview.relayLargeMediaLoad") : t("media.retry")}
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <button
      ref={wrapRef}
      type="button"
      className={`inline-img-tile inline-img-frame${inGallery ? " in-gallery" : " is-single"}${isLongImage ? " is-long" : ""}${loaded ? " is-loaded" : ""}${gatedBySaveData ? " is-savedata" : ""}`}
      data-warm={isWarmReveal ? "true" : undefined}
      data-placeholder={!loaded && !gatedBySaveData && !lqip ? "true" : undefined}
      style={{
        ...(aspectRatio && !inGallery && !isLongImage ? { aspectRatio } : {}),
        ...(singleMaxWidth !== null ? { maxWidth: `min(${singleMaxWidth}px, 100%)` } : {}),
      }}
      title={gatedBySaveData ? t("media.saveDataHint") : undefined}
      aria-label={gatedBySaveData ? `${t("media.tapToLoad")} · ${name}` : name}
      onClick={open}
      onContextMenu={handleContextMenu}
    >
      {lqip ? (
        <span
          className="inline-img-lqip"
          data-loaded={loaded ? "true" : undefined}
          style={{ backgroundImage: `url("${lqip}")` }}
          aria-hidden="true"
        />
      ) : null}
      {gatedBySaveData ? (
        <span className="inline-img-savedata-cta">
          <Icon name="download" cls="xs" />
          <span>{t("media.tapToLoad")}</span>
          {att?.size ? <span className="num">{formatImageBytes(att.size)}</span> : null}
        </span>
      ) : url ? (
        <img
          ref={imgRef}
          key={retrySeq}
          src={url}
          alt={name}
          width={dimW ?? undefined}
          height={dimH ?? undefined}
          loading={url.startsWith("blob:") || url.startsWith("data:") ? "eager" : "lazy"}
          decoding="async"
          onLoad={(ev) => {
            const imgEl = ev.currentTarget;
            const dim =
              imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0
                ? { w: imgEl.naturalWidth, h: imgEl.naturalHeight }
                : null;
            const commitReady = () => {
              if (dim) {
                cacheInlineImageDim(srcKey, dim);
                markUrlDecoded(url, { width: dim.w, height: dim.h });
                setNaturalDim(dim);
              } else {
                markUrlDecoded(url);
              }
              setLoaded(true);
            };
            if (isWarmReveal || typeof imgEl.decode !== "function") {
              commitReady();
              return;
            }
            const gen = decodeGenRef.current;
            void imgEl
              .decode()
              .catch(() => {})
              .then(() => {
                if (mountedRef.current && decodeGenRef.current === gen) {
                  commitReady();
                }
              });
          }}
          onError={() => setImgError(true)}
        />
      ) : null}
      {isLongImage && overflowBadge <= 0 ? <span className="inline-img-long-badge">{t("media.longImage")}</span> : null}
      {overflowBadge > 0 ? (
        <span className="inline-img-more num">{t("media.moreCount", { n: overflowBadge })}</span>
      ) : null}
    </button>
  );
});

const MAX_GALLERY_TILES = 6;

export const ImageGallery = memo(function ImageGallery({
  sources,
  getGallery,
}: {
  sources: InlineImageSource[];
  getGallery?: ((index: number) => { sources: InlineImageSource[]; index: number }) | undefined;
}) {
  const lightbox = useImageLightbox();
  const api = useShell();
  const fallbackScope = useScope(resourceOwnerId(sources[0]));
  if (!sources.length) return null;

  const visible = sources.length > MAX_GALLERY_TILES ? sources.slice(0, MAX_GALLERY_TILES) : sources;
  const overflow = sources.length > MAX_GALLERY_TILES ? sources.length - MAX_GALLERY_TILES : 0;
  const layout =
    sources.length === 1 ? "single" : sources.length <= 3 ? "row" : sources.length === 4 ? "grid" : "grid-3";

  const openAt = (clickedIndex: number, clickedItem: LightboxImageItem) => {
    if (!lightbox) return;
    const gallery = getGallery?.(clickedIndex) ?? { sources, index: clickedIndex };
    const items: LightboxImageItem[] = gallery.sources.map((src, idx) => {
      if (idx === gallery.index) return clickedItem;
      const id = sourceKey(src);
      const name = sourceName(src);
      const fileName = sourceFileName(src);
      if (src.kind === "attachment") {
        const itemScope = api.host.scopeForResource?.(src.ref.id) ?? fallbackScope;
        const loadRawWithPriority = async (priority: 0 | 2, signal: AbortSignal) => {
          const scheduler = api.host.mediaSchedulerForResource?.(src.ref.id) ?? api.host.mediaScheduler;
          const fetcher = (sig: AbortSignal) => {
            if (!api.host.client.readAttachment) throw new Error("Attachment read unavailable");
            return api.host.client.readAttachment(src.ref.id, { variant: "full", signal: sig });
          };
          return scheduler
            ? scheduler.load({ scope: itemScope, key: `${id}:full`, priority, fetcher, signal })
            : fetcher(signal);
        };
        const loadWithPriority = async (priority: 0 | 2, signal: AbortSignal) =>
          prepareImageBlobForImg(await loadRawWithPriority(priority, signal));
        const createAttTicket = api.host.client.createAttachmentStreamTicket;
        const loadStreamUrl =
          typeof createAttTicket === "function"
            ? () =>
                createAttTicket(src.ref.id, { download: true })
                  .then((ticket) => ticket?.url ?? null)
                  .catch(() => null)
            : undefined;
        return {
          id,
          name,
          fileName,
          mime: src.ref.mime,
          previewUrl:
            mediaUrlPool.peek(itemScope ? cacheScopeKey(itemScope) : "anon", `${id}:full`) ??
            mediaUrlPool.peek(itemScope ? cacheScopeKey(itemScope) : "anon", `${id}:thumb`) ??
            src.ref.lqip ??
            null,
          width: src.ref.width ?? null,
          height: src.ref.height ?? null,
          size: src.ref.size,
          sourcePath: src.ref.sourcePath ?? null,
          onQuote: src.onQuote,
          loadFull: (signal) => loadWithPriority(0, signal),
          loadRawFull: (signal) => loadRawWithPriority(0, signal),
          ...(loadStreamUrl ? { loadStreamUrl } : {}),
          prefetch: (signal) => loadWithPriority(2, signal),
        };
      }
      if (src.kind === "workspace") {
        const wsScope = api.host.scopeForResource?.(src.workspaceId) ?? fallbackScope;
        const wsScopeKey = wsScope ? cacheScopeKey(wsScope) : "anon";
        const loadRawWorkspace = (signal: AbortSignal) =>
          readWorkspacePreviewBlob(api.host, src.workspaceId, src.path, { signal, allowLarge: true });
        const loadWorkspace = async (signal: AbortSignal) => prepareImageBlobForImg(await loadRawWorkspace(signal));
        const localPath = resolveLocalWorkspaceFilePath(api.host, src.workspaceId, src.path);
        const createFileTicket = api.host.client.createFileStreamTicket;
        const loadStreamUrl =
          typeof createFileTicket === "function"
            ? () =>
                createFileTicket(src.workspaceId, src.path, { download: true })
                  .then((ticket) => ticket?.url ?? null)
                  .catch(() => null)
            : undefined;
        return {
          id,
          name,
          fileName,
          previewUrl: mediaUrlPool.peek(wsScopeKey, `${id}:full`) ?? mediaUrlPool.peek(wsScopeKey, `${id}:thumb`),
          sourcePath: src.path,
          ...(localPath ? { localPath } : {}),
          ...(localPath && api.platform.revealPath ? { onReveal: () => api.platform.revealPath?.(localPath) } : {}),
          onLocate: src.onLocate,
          loadFull: loadWorkspace,
          loadRawFull: loadRawWorkspace,
          ...(loadStreamUrl ? { loadStreamUrl } : {}),
          prefetch: (signal) => loadWorkspace(signal),
        };
      }
      if (src.kind === "unavailable") {
        return { id, name, fileName, previewUrl: null, sourcePath: src.path };
      }
      return {
        id,
        name,
        fileName,
        mime: src.kind === "data" ? (/^data:([^;,]+)/i.exec(src.url)?.[1] ?? null) : null,
        previewUrl: src.url,
      };
    });
    lightbox.open(items, gallery.index);
  };

  const seenTileKeys = new Map<string, number>();
  const keyedVisible = visible.map((src, pos) => {
    const base = sourceKey(src);
    const count = (seenTileKeys.get(base) ?? 0) + 1;
    seenTileKeys.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, src, pos };
  });

  return (
    <div className={`img-gallery is-${layout}`} data-count={sources.length}>
      {keyedVisible.map(({ key: tileKey, src, pos }) => (
        <InlineImage
          key={tileKey}
          source={src}
          inGallery={sources.length > 1}
          overflowBadge={pos === keyedVisible.length - 1 ? overflow : 0}
          onClick={(lbItem) => openAt(pos, lbItem)}
        />
      ))}
    </div>
  );
});
