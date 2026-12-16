// @vitest-environment happy-dom
import {
  type CacheScope,
  createClientCacheStorage,
  createHostClient,
  createHostStore,
  MediaFetchScheduler,
} from "@ramulus/client";
import { CompanionCustomAvatar } from "@ramulus/core";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";
import { useCompanionAvatarAssetUrls } from "./companion-avatar-assets.ts";

const avatar = CompanionCustomAvatar.parse({ kind: "still", assetId: "photo", rev: "a", slots: ["idle"] });
const request = { companionId: "peer~pet", customAvatar: avatar, slots: ["idle"], progressive: true };
const teardowns: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const close of teardowns.splice(0)) close();
  mediaUrlPool.purgeScope("*");
  vi.restoreAllMocks();
});

function remote() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createHostClient({ baseUrl: "https://peer.example", fetch, retryDelaysMs: [] });
  const cache = createClientCacheStorage({ disableIdb: true });
  const host = createHostStore(client, { cache, treeCacheKey: null });
  const scheduler = new MediaFetchScheduler(cache, { constrained: true });
  const subscribers = new Set<() => void>();
  const scope: CacheScope = { hostId: "peer", dataEpoch: "epoch-1", grantId: "device-1" };
  let live = true;
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:avatar-${++seq}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const store = {
    ...host,
    scopeForResource: () => ({ ...scope }),
    mediaSchedulerForResource: vi.fn(() => scheduler),
    isLocalResource: () => false,
    subscribeTree: (listener: () => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    getState: () => ({ ...host.getState(), connection: live ? ("live" as const) : ("reconnecting" as const) }),
  };
  const wrapper = ({ children }: { children: ReactNode }) => <HostProvider store={store}>{children}</HostProvider>;
  teardowns.push(() => {
    host.stop();
    cache.close();
  });
  return {
    wrapper,
    fetch,
    store,
    scheduler,
    scope,
    cache,
    refresh: (connected = true) =>
      act(() => {
        live = connected;
        for (const notify of subscribers) notify();
      }),
  };
}

function image(name: string) {
  return new Response(name, { headers: { "content-type": "image/png" } });
}

it("shares the remote thumbnail and original across surfaces, then reuses the cached bytes without the network", async () => {
  const { fetch, wrapper, store, scheduler } = remote();
  let finish!: (response: Response) => void;
  const original = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  fetch.mockImplementation(async (url) => (String(url).endsWith("/thumb") ? image("thumb") : original));
  const load = vi.spyOn(scheduler, "load");
  const mount = () => renderHook(() => useCompanionAvatarAssetUrls(request), { wrapper });
  const a = mount(),
    b = mount();
  await waitFor(() => expect(a.result.current.thumb).toBeTruthy());
  expect(a.result.current.idle).toBeUndefined();
  expect(store.mediaSchedulerForResource).toHaveBeenCalledWith("peer~pet");
  expect(load).toHaveBeenCalledWith(
    expect.objectContaining({ scope: { hostId: "peer", dataEpoch: "epoch-1", grantId: "device-1" } }),
  );
  a.unmount();
  finish(image("full"));
  await waitFor(() => expect(b.result.current.idle).toBeTruthy());
  expect(b.result.current.idle).not.toBe(b.result.current.thumb);
  b.unmount();
  mediaUrlPool.trimUnused();
  const c = mount();
  await waitFor(() => expect(c.result.current.idle).toBeTruthy());
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("hides a retired grant immediately and drops late responses after a Host change", async () => {
  const { fetch, wrapper, scope, refresh, cache } = remote();
  let resolveLate!: (value: Response) => void;
  fetch
    .mockResolvedValueOnce(image("device one"))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    )
    .mockResolvedValueOnce(image("other host"));
  const { result } = renderHook(() => useCompanionAvatarAssetUrls({ ...request, progressive: false }), { wrapper });
  await waitFor(() => expect(result.current.idle).toBeTruthy());
  const previous = result.current.idle;
  scope.grantId = "device-2";
  refresh();
  expect(result.current.idle).toBeUndefined();
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  scope.hostId = "other";
  refresh();
  await waitFor(() => expect(result.current.idle).toBeTruthy());
  const current = result.current.idle;
  expect(current).not.toBe(previous);
  await act(async () => resolveLate(image("late")));
  expect(result.current.idle).toBe(current);
  await act(async () => cache.purgeScope(scope));
  expect(result.current.idle).toBeUndefined();
});

it("renders the complete base rig before slow blink artwork and retries a missing expression on reconnect", async () => {
  const { fetch, wrapper, refresh } = remote();
  let miss = true;
  fetch.mockImplementation(async (url) => {
    if (miss && String(url).endsWith("/eyes_closed")) return new Response(null, { status: 404 });
    return image("layer");
  });
  const { result } = renderHook(
    () =>
      useCompanionAvatarAssetUrls({
        ...request,
        progressive: false,
        customAvatar: { ...avatar, kind: "layered_svg" },
        slots: ["eyes_closed", "head", "eyes_open"],
      }),
    { wrapper },
  );
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  expect(result.current.head).toBeTruthy();
  expect(result.current.eyes_open).toBeTruthy();
  expect(result.current.eyes_closed).toBeUndefined();
  expect(String(fetch.mock.calls[2]?.[0])).toMatch(/eyes_closed$/);
  refresh(false);
  miss = false;
  refresh(true);
  await waitFor(() => expect(result.current.eyes_closed).toBeTruthy());
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/head"))).toHaveLength(1);
});

it("fetches one prepared texture across remote sizes and falls back to the original if it is missing", async () => {
  const { wrapper, fetch, refresh } = remote();
  const prepared = { ...request, slots: ["thumb"], customAvatar: { ...avatar, hasThumb: true } };
  fetch.mockResolvedValueOnce(image("cutout"));
  const { result, rerender } = renderHook((props: typeof prepared) => useCompanionAvatarAssetUrls(props), {
    wrapper,
    initialProps: prepared,
  });
  await waitFor(() => expect(result.current.thumb).toBeTruthy());
  const warm = renderHook(() => useCompanionAvatarAssetUrls({ ...prepared, progressive: false }), { wrapper });
  await waitFor(() => expect(warm.result.current.thumb).toBe(result.current.thumb));
  refresh(false);
  refresh(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(image("source"));
  rerender({ ...prepared, customAvatar: { ...prepared.customAvatar, assetId: "other" } });
  await waitFor(() => expect(result.current.idle).toBeTruthy());
  expect(result.current.thumb).toBeUndefined();
  expect(fetch.mock.calls.map(([url]) => String(url).split("/").at(-1))).toEqual(["thumb", "thumb", "idle"]);
});
