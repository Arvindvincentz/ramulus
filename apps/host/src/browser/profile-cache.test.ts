import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserProfileCache } from "./profile-cache.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

describe("Host Chromium cache maintenance", () => {
  const idle = () => false;
  const empty = { prunedProfiles: [], bytesFreed: 0 };
  const all = { maxTotalCacheBytes: 0 };
  let tmp: string;
  let root: string;
  let cache: BrowserProfileCache;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "ramulus-profile-cache-"));
    root = join(tmp, "browser-profiles");
    cache = new BrowserProfileCache();
  });

  afterEach(() => {
    vi.mocked(rm).mockReset();
    rmSync(tmp, { recursive: true, force: true });
  });

  function seed(relative: string, bytes = 8) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x".repeat(bytes));
    return path;
  }

  it("counts downloaded models and component archives, keeping installed components and durable data", async () => {
    const remove = [
      seed("default/optimization_guide_model_store/42/version/model.tflite"),
      seed("default/component_crx_cache/archive"),
      seed("default/Default/DawnGraphiteCache/data"),
    ];
    const keep = [
      "profiles.json",
      "default/Local State",
      "default/WasmTtsEngine/version/manifest.json",
      "default/Default/Login Data",
      "default/Default/History",
      "default/Default/Preferences",
      "default/Default/Network/Cookies",
      "default/Default/Local Storage/leveldb/data",
      "default/Default/IndexedDB/origin/data",
      "default/Default/Service Worker/CacheStorage/data",
      "default/Default/Extensions/item",
      "default/OtherCache/item",
    ].map((path) => seed(path));
    expect(await cache.prune(root, idle, { maxTotalCacheBytes: 24 })).toEqual(empty);
    expect(await cache.prune(root, idle, { maxTotalCacheBytes: 23 })).toEqual({
      prunedProfiles: ["default"],
      bytesFreed: 24,
    });
    for (const path of remove) expect(existsSync(path)).toBe(false);
    for (const path of keep) expect(readFileSync(path, "utf8")).toBe("xxxxxxxx");
  });

  it("handles oversized profiles first so they cannot evict smaller caches unnecessarily", async () => {
    const small = seed("a/Default/Cache/data");
    seed("b/Default/Code Cache/js/data", 18);
    expect(await cache.prune(root, idle, { maxProfileCacheBytes: 16, maxTotalCacheBytes: 20 })).toEqual({
      prunedProfiles: ["b"],
      bytesFreed: 18,
    });
    expect(existsSync(small)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("requires positive evidence before treating a lock as stale", async () => {
    for (const [id, target] of Object.entries({
      live: `${hostname()}-${process.pid}`,
      stale: `${hostname()}-99999999`,
      remote: "other-host.invalid-99999999",
      malformed: `${hostname()}-99999999unknown`,
    })) {
      seed(`${id}/ShaderCache/data`);
      symlinkSync(target, join(root, id, "SingletonLock"));
    }
    expect(await cache.prune(root, idle, all)).toEqual({ prunedProfiles: ["stale"], bytesFreed: 8 });
    expect(readlinkSync(join(root, "stale", "SingletonLock"))).toBe(`${hostname()}-99999999`);
  });

  it("never traverses a linked root, profile, Default, cache or nested directory", async () => {
    const outside = join(tmp, "outside");
    const external = join(outside, "Default", "Cache");
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "file"), "retain");
    mkdirSync(root);
    const link = (from: string, to: string) => {
      mkdirSync(dirname(to), { recursive: true });
      symlinkSync(from, to, "junction");
    };
    link(root, join(tmp, "alias"));
    link(outside, join(root, "profile"));
    link(join(outside, "Default"), join(root, "parent", "Default"));
    link(external, join(root, "leaf", "Default", "Cache"));
    link(external, join(root, "nested", "Default", "Cache", "sub"));
    const own = seed("own/Default/Cache/file");
    expect(await cache.prune(join(tmp, "alias"), idle, all)).toEqual(empty);
    expect(existsSync(own)).toBe(true);
    expect(await cache.prune(root, idle, all)).toEqual({ prunedProfiles: ["own"], bytesFreed: 8 });
    expect(readFileSync(join(external, "file"), "utf8")).toBe("retain");
  });

  it("exempts profiles opened during a scan, honors shutdown and permits a subsequent sweep", async () => {
    const path = seed("reused/Default/Cache/data");
    const scan = cache.prune(root, idle, all);
    expect(cache.beforeOpen("reused")).toBeUndefined();
    expect(await scan).toEqual(empty);
    const controller = new AbortController();
    const cancelled = cache.prune(root, idle, { ...all, signal: controller.signal });
    controller.abort();
    expect(await cancelled).toEqual(empty);
    expect(existsSync(path)).toBe(true);
    expect(await cache.prune(root, idle, all)).toEqual({ prunedProfiles: ["reused"], bytesFreed: 8 });
  });

  it("serializes a same-profile launch with removal and skips the remaining targets", async () => {
    seed("race/Default/Cache/data");
    const code = seed("race/Default/Code Cache/data");
    let pending: Promise<boolean> | undefined;
    vi.mocked(rm).mockImplementationOnce(async (path) => {
      await Promise.resolve();
      expect(cache.beforeOpen("other")).toBeUndefined();
      pending = cache.beforeOpen("race");
      rmSync(path, { recursive: true });
    });
    expect(await cache.prune(root, idle, all)).toEqual({ prunedProfiles: ["race"], bytesFreed: 8 });
    expect(await pending).toBe(true);
    expect(existsSync(code)).toBe(true);
  });

  it("only reports successful removals and retries busy directories on the next sweep", async () => {
    const path = seed("busy/Default/GPUCache/data");
    vi.mocked(rm).mockRejectedValueOnce(new Error("busy"));
    expect(await cache.prune(root, idle, all)).toEqual(empty);
    expect(existsSync(path)).toBe(true);
    expect(await cache.prune(root, idle, all)).toEqual({ prunedProfiles: ["busy"], bytesFreed: 8 });
  });
});
