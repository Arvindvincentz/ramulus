import { createResourceCache, type FilePlayback, type HostStore } from "@ramulus/client";
import { type FileEntry, MEDIA_PART_MAX_BYTES, RELAY_FREE_AUTO_PREVIEW_MAX_BYTES } from "@ramulus/core";
import { isLocalMediaHost, isSaveDataEnabled } from "../rich/image-policy.ts";

/** Desktop can display a remote workspace alongside the loopback Host. Decide
 * for the owner of this specific file, even when the local Host is primary. */
export function isLocalMediaSource(host: HostStore, id: string) {
  return (
    isLocalMediaHost(host, id) &&
    (host.routeKindForResource?.(id) ?? host.client.getRouteKind?.()) !== "relay" &&
    !isSaveDataEnabled()
  );
}

export function cachedLocalPreview(host: HostStore, ws: string, path: string) {
  if (!isLocalMediaSource(host, ws)) return;
  const entry = host.resources?.peek<Blob>(`filePreview:${ws}:${path}`);
  if (
    entry &&
    !entry.stale &&
    entry.data instanceof Blob &&
    entry.data.size > 0 &&
    entry.data.size <= RELAY_FREE_AUTO_PREVIEW_MAX_BYTES
  )
    return entry.data;
}

/** No extra stat request. Unknown sizes still use the bounded Host path. */
export function knownSmallPreview(host: HostStore, ws: string, path: string) {
  if (cachedLocalPreview(host, ws, path)) return true;
  if (!isLocalMediaSource(host, ws)) return false;
  const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const dir = host.resources?.peek<FileEntry[]>(`dir:${ws}:${parent}`);
  const size = dir && !dir.stale ? dir.data.find((item) => item.path === path)?.size : null;
  return size != null && size > 0 && size <= RELAY_FREE_AUTO_PREVIEW_MAX_BYTES;
}

/** The inline and expanded players share this revision-bound reader. Keep
 * only two recent parts while switching between them. Each consumer gets
 * its own transferable buffer, so postMessage cannot detach a cache hit. */
export function sharePlaybackParts(playback: FilePlayback): FilePlayback {
  const parts = createResourceCache({ maxEntries: 2, maxBytes: 2 * MEDIA_PART_MAX_BYTES });
  return {
    ...playback,
    async readPart(index, signal) {
      const data = await parts.read(String(index), (sig) => playback.readPart(index, sig), {
        signal,
        staleTimeMs: 30_000,
        gcTimeMs: 30_000,
        sizeOf: (part) => part.byteLength,
      });
      signal.throwIfAborted();
      return data.slice(0);
    },
  };
}
