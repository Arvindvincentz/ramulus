import { cacheScopeKey, type HostStore } from "@ramulus/client";
import type { CompanionCustomAvatar } from "@ramulus/core";
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { useOptionalHostStore } from "../host.tsx";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";

type SlotUrls = Readonly<Record<string, string>>;
const EMPTY_URLS: SlotUrls = {};
const noSubscription = () => () => {};
const extraEyes = new Set(["eyes_closed", "eyes_sleep", "eyes_happy", "eyes_oops"]);

function avatarUrlKey(id: string, assetId: string, rev: string, slot: string) {
  return `companion-avatar:${id}:${assetId}:${rev}:${slot}`;
}

// Seed the same short-lived pool as normal reads, only after Host acceptance.
// Never prime transformed/sanitized SVG bytes or reuse a retired grant.
export function warmUploadedPortrait(
  store: HostStore,
  id: string,
  avatar: CompanionCustomAvatar,
  initialScope: ReturnType<NonNullable<HostStore["scopeForResource"]>> | undefined,
  idle: Blob,
  thumb: Blob,
) {
  if (!initialScope || !avatar.hasThumb || !avatar.crop.subjectThumb) return;
  const current = store.scopeForResource?.(id);
  const scope = cacheScopeKey(initialScope);
  if (!current || cacheScopeKey(current) !== scope || !/^image\/(jpeg|webp|png)$/i.test(idle.type)) return;
  for (const [slot, blob] of [
    ["idle", idle],
    ["thumb", thumb],
  ] as const) {
    const url = mediaUrlPool.acquire(scope, avatarUrlKey(id, avatar.assetId, avatar.rev, slot), blob);
    mediaUrlPool.release(url);
  }
}

function online(store: HostStore, companionId: string) {
  const state = store.getState();
  const owner = store.scopeForResource?.(companionId)?.hostId;
  const connection = owner ? state.hostSources?.find((source) => source.host?.id === owner)?.connection : undefined;
  return (connection ?? state.connection) === "live";
}

/** Use the owning Host's scoped media scheduler for local and remote reads.
 * Local previews never enter the pool. A missing slot retries on reconnect. */
export function useCompanionAvatarAssetUrls(opts: {
  companionId?: string | null | undefined;
  customAvatar?: CompanionCustomAvatar | null | undefined;
  slots: readonly string[];
  previewOverrides?: SlotUrls | null | undefined;
  progressive?: boolean;
}): SlotUrls {
  const store = useOptionalHostStore();
  const { companionId, customAvatar, slots, previewOverrides, progressive } = opts;
  const assetId = customAvatar?.assetId ?? "";
  const rev = customAvatar?.rev ?? "";
  const slotKey = slots.filter((slot) => !previewOverrides?.[slot]).join(",");
  const id = useMemo(() => {
    if (companionId) return companionId;
    if (!store || !assetId) return "";
    const { allCompanions, companions } = store.getState();
    const match = (allCompanions ?? companions ?? []).find((p) => p.appearance.customAvatar?.assetId === assetId);
    return match?.companionId ?? "";
  }, [assetId, store, companionId]);

  const reader = id && assetId && slotKey ? store : null;
  const subscribe = reader?.subscribeTree ?? reader?.subscribe ?? noSubscription;
  const localKey = useId();
  const scopeKey = useSyncExternalStore(
    subscribe,
    () => {
      const scope = reader?.scopeForResource?.(id);
      return scope ? cacheScopeKey(scope) : localKey;
    },
    () => localKey,
  );
  const connected = useSyncExternalStore(
    subscribe,
    () => (reader ? online(reader, id) : false),
    () => false,
  );
  const identity = JSON.stringify([scopeKey, id, assetId, rev]);
  const [fetched, setFetched] = useState<{ identity: string; urls: SlotUrls } | null>(null);
  const layered = customAvatar?.kind === "layered_svg";
  const useThumbnail =
    progressive && slotKey !== "thumb" && customAvatar?.hasThumb && reader?.isLocalResource?.(id) === false;
  const fallbackToIdle = slotKey === "thumb" && customAvatar?.kind === "still" && customAvatar.slots.includes("idle");

  useEffect(() => {
    const fetchAsset = reader?.client.companion?.avatarAsset;
    if (!reader || !fetchAsset) return;
    const scope = reader.scopeForResource?.(id) ?? null;
    if ((scope ? cacheScopeKey(scope) : localKey) !== scopeKey) return;
    const scheduler = reader.mediaSchedulerForResource?.(id) ?? reader.mediaScheduler;
    const controller = new AbortController();
    const { signal } = controller;
    const held: Record<string, string> = {};
    const key = (slot: string) => avatarUrlKey(id, assetId, rev, slot);
    const missing = slotKey.split(",").filter((slot) => {
      const url = mediaUrlPool.retain(scopeKey, key(slot));
      if (url) held[slot] = url;
      return !url;
    });

    let assembling = layered && missing.some((slot) => !extraEyes.has(slot));
    function publish() {
      if (!signal.aborted)
        setFetched({ identity, urls: assembling ? (held.thumb ? { thumb: held.thumb } : EMPTY_URLS) : { ...held } });
    }

    const load = async (slot: string) => {
      try {
        const blob = await fetchAsset(id, assetId, slot, {
          scope,
          signal,
          ...(scheduler ? { scheduler } : {}),
          priority: !connected || extraEyes.has(slot) ? 2 : 1,
        });
        if (signal.aborted) return;
        held[slot] = mediaUrlPool.acquire(scopeKey, key(slot), blob);
      } catch {
        // A missing or evicted cutout must not leave the avatar blank.
        if (!signal.aborted && slot === "thumb" && fallbackToIdle) {
          const full = mediaUrlPool.retain(scopeKey, key("idle"));
          if (full) held.idle = full;
          else await load("idle");
        }
      }
    };
    if (useThumbnail && missing.length && !held.idle && !held.head && !held.sheet && !held.thumb) {
      const thumbnail = mediaUrlPool.retain(scopeKey, key("thumb"));
      if (thumbnail) held.thumb = thumbnail;
      else void load("thumb").then(publish);
    }
    publish();
    if (layered) {
      // Keep the face intact on a slow link. Optional expressions are not
      // required to display the head and open eyes.
      const base = missing.filter((slot) => !extraEyes.has(slot));
      const expressions = missing.filter((slot) => extraEyes.has(slot));
      void Promise.all(base.map(load)).then(() => {
        if (signal.aborted) return;
        assembling = false;
        if (base.length) publish();
        if (expressions.length) void Promise.all(expressions.map(load)).then(publish);
      });
    } else {
      for (const slot of missing) void load(slot).then(publish);
    }
    const purge = reader.cache?.onScopePurged((purged) => {
      if (purged === "*" || purged === scopeKey) {
        controller.abort();
        setFetched(null);
      }
    });
    return () => {
      purge?.();
      controller.abort();
      for (const url of Object.values(held)) mediaUrlPool.release(url);
    };
  }, [
    assetId,
    connected,
    id,
    identity,
    layered,
    localKey,
    reader,
    rev,
    scopeKey,
    slotKey,
    useThumbnail,
    fallbackToIdle,
  ]);

  // Do not display a prior grant, Host or asset while the new effect mounts.
  const urls = fetched?.identity === identity ? fetched.urls : EMPTY_URLS;
  return useMemo(() => (previewOverrides ? { ...urls, ...previewOverrides } : urls), [urls, previewOverrides]);
}
