// Cached Host-backed Companion custom avatar asset URL loader built on `mediaUrlPool` (`ObjectUrlPool`)
// and `useOptionalHostStore()`. Works across local Host, remote Hosts, and standalone tests/Studio previews.
import type { CompanionCustomAvatar } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useOptionalHostStore } from "../host.tsx";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";

const EMPTY_URLS: Readonly<Record<string, string>> = {};

/**
 * Resolves a set of custom avatar asset slots (`idle`, `wave`, `sheet`, `thumb`, `body`, `head`, ...)
 * into pooled Object URLs. When `previewOverrides` is provided (e.g. inside Look Studio before saving),
 * preview URLs take immediate zero-latency precedence.
 */
export function useCompanionAvatarAssetUrls(opts: {
  companionId?: string | null | undefined;
  customAvatar?: CompanionCustomAvatar | null | undefined;
  slots: readonly string[];
  previewOverrides?: Readonly<Record<string, string>> | null | undefined;
}): Readonly<Record<string, string>> {
  const hostStore = useOptionalHostStore();
  const { companionId, customAvatar, slots, previewOverrides } = opts;

  const assetId = customAvatar?.assetId ?? "";
  const rev = customAvatar?.rev ?? "";
  const slotKey = slots.join(",");

  const resolvedCompanionId = useMemo(() => {
    if (companionId) return companionId;
    if (!hostStore || !assetId) return "";
    const companions = hostStore.getState().companions ?? [];
    const matched = companions.find((p) => p.appearance.customAvatar?.assetId === assetId);
    return matched?.companionId ?? "";
  }, [assetId, hostStore, companionId]);

  const [fetched, setFetched] = useState<Readonly<Record<string, string>>>(EMPTY_URLS);

  useEffect(() => {
    if (!assetId || !resolvedCompanionId || !hostStore?.client.companion?.avatarAsset || !slotKey) {
      setFetched(EMPTY_URLS);
      return;
    }

    const needed = slotKey.split(",").filter((s) => Boolean(s) && !(previewOverrides && s in previewOverrides));

    if (needed.length === 0) {
      setFetched(EMPTY_URLS);
      return;
    }

    let disposed = false;
    const controller = new AbortController();
    const leasedUrls: string[] = [];
    const scopeKey = `companion-avatar:${resolvedCompanionId}`;

    // Fast path: synchronously retain any already-warm pooled URLs before async fetch
    const initial: Record<string, string> = {};
    const missing: string[] = [];
    for (const slot of needed) {
      const poolKey = `${assetId}:${rev}:${slot}`;
      const warm = mediaUrlPool.retain(scopeKey, poolKey);
      if (warm) {
        leasedUrls.push(warm);
        initial[slot] = warm;
      } else {
        missing.push(slot);
      }
    }
    if (Object.keys(initial).length > 0) {
      setFetched(initial);
    }

    if (missing.length > 0) {
      const fetchAvatarAsset = hostStore.client.companion?.avatarAsset;
      if (!fetchAvatarAsset) return;
      void Promise.all(
        missing.map(async (slot) => {
          try {
            const blob = await fetchAvatarAsset(resolvedCompanionId, assetId, slot, {
              signal: controller.signal,
              ...(hostStore.mediaScheduler ? { scheduler: hostStore.mediaScheduler } : {}),
              priority: slot === "thumb" ? 1 : 0,
            });
            if (disposed) return null;
            const poolKey = `${assetId}:${rev}:${slot}`;
            const url = mediaUrlPool.acquire(scopeKey, poolKey, blob);
            leasedUrls.push(url);
            return [slot, url] as const;
          } catch {
            return null;
          }
        }),
      ).then((results) => {
        if (disposed) return;
        const next: Record<string, string> = { ...initial };
        let changed = false;
        for (const pair of results) {
          if (!pair) continue;
          next[pair[0]] = pair[1];
          changed = true;
        }
        if (changed) setFetched(next);
      });
    }

    return () => {
      disposed = true;
      controller.abort();
      for (const url of leasedUrls) {
        mediaUrlPool.release(url);
      }
    };
  }, [assetId, hostStore, previewOverrides, resolvedCompanionId, rev, slotKey]);

  return useMemo(() => {
    if (!previewOverrides || Object.keys(previewOverrides).length === 0) return fetched;
    return { ...fetched, ...previewOverrides };
  }, [fetched, previewOverrides]);
}
