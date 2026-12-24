// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { RELAY_FREE_AUTO_PREVIEW_MAX_BYTES } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { cachedLocalPreview, knownSmallPreview, sharePlaybackParts } from "./local-media.ts";

it("uses current, bounded previews only on the resource's own local Host", () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const host = createHostStore(client);
  const local = { ...host, isLocalResource: (id?: string) => id === "local" };
  const key = "filePreview:local:clip.mp4";
  const clip = new Blob(["clip"], { type: "video/mp4" });
  try {
    host.resources!.prime(key, clip);
    host.resources!.prime("filePreview:remote:clip.mp4", clip);
    expect(cachedLocalPreview(local, "local", "clip.mp4")).toBe(clip);
    expect(cachedLocalPreview(local, "remote", "clip.mp4")).toBeUndefined();
    expect(cachedLocalPreview({ ...local, routeKindForResource: () => "relay" }, "local", "clip.mp4")).toBeUndefined();
    host.resources!.invalidate(key);
    expect(knownSmallPreview(local, "local", "clip.mp4")).toBe(false);
    host.resources!.prime("dir:local:shots", [
      { path: "shots/a.png", size: 100 },
      { path: "shots/b.png", size: RELAY_FREE_AUTO_PREVIEW_MAX_BYTES + 1 },
    ]);
    expect(knownSmallPreview(local, "local", "shots/a.png")).toBe(true);
    expect(knownSmallPreview(local, "local", "shots/b.png")).toBe(false);
    expect(knownSmallPreview(local, "local", "shots/missing.png")).toBe(false);
    host.resources!.invalidate("dir:local:shots");
    expect(knownSmallPreview(local, "local", "shots/a.png")).toBe(false);
  } finally {
    host.stop();
    client.dispose();
  }
});

it("shares in-flight reads and the latest two parts without transferring cached bytes away", async () => {
  const readPart = vi.fn(async (index: number, signal: AbortSignal) => {
    await Promise.resolve();
    signal.throwIfAborted();
    return new Uint8Array([index + 1]).buffer;
  });
  const reader = sharePlaybackParts({
    size: 5000,
    duration: 12,
    partSeconds: 3.2,
    etag: "revision",
    hasAudio: false,
    readPart,
  });
  const cancelled = new AbortController();
  const first = reader.readPart(0, cancelled.signal);
  const read = (index: number) => reader.readPart(index, new AbortController().signal);
  const expanded = read(0);
  cancelled.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  const data = await expanded;
  structuredClone(data, { transfer: [data] });
  expect(new Uint8Array(await read(0))[0]).toBe(1);
  expect(readPart).toHaveBeenCalledOnce();
  await read(1);
  await read(2);
  await read(0);
  expect(readPart.mock.calls.map((c) => c[0])).toEqual([0, 1, 2, 0]);
});
