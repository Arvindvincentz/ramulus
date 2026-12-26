import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { chromiumProfileLock } from "./driver.ts";

const MAX_PROFILE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

// Only rebuildable data under a Host-owned Chromium user-data-dir. Keep installed
// components, extensions, site storage and the profile itself across task closes.
const CACHE_DIRS = [
  ["Default", "Cache"],
  ["Default", "Code Cache"],
  ["Default", "GPUCache"],
  ["Default", "DawnGraphiteCache"],
  ["Default", "DawnWebGPUCache"],
  ["ShaderCache"],
  ["GrShaderCache"],
  ["GraphiteDawnCache"],
  ["optimization_guide_model_store"],
  ["component_crx_cache"],
] as const;

export interface ProfileCacheLimits {
  maxProfileCacheBytes?: number;
  maxTotalCacheBytes?: number;
  signal?: AbortSignal;
}

interface CacheUsage {
  bytes: number;
  modified: number;
}

interface ProfileUsage extends CacheUsage {
  id: string;
  targets: { parts: readonly string[]; bytes: number }[];
}

async function isDirectory(path: string): Promise<boolean> {
  return lstat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );
}

// Check each ancestor too. A symlink at Default would otherwise redirect a
// perfectly ordinary Cache directory outside the managed profile.
async function cacheDirectory(root: string, id: string, parts: readonly string[]): Promise<string | undefined> {
  let path = root;
  for (const part of [id, ...parts]) {
    path = join(path, part);
    if (!(await isDirectory(path))) return;
  }
  return path;
}

async function measure(dir: string, signal?: AbortSignal): Promise<CacheUsage> {
  let bytes = 0;
  let modified = 0;
  const pending = [dir];
  while (pending.length && !signal?.aborted) {
    const current = pending.pop();
    if (!current) break;
    const entries = await readdir(current, { withFileTypes: true });
    // Bound outstanding filesystem work even for large, flat HTTP caches.
    for (let i = 0; i < entries.length && !signal?.aborted; i += 16) {
      await Promise.all(
        entries.slice(i, i + 16).map(async (entry) => {
          const path = join(current, entry.name);
          if (entry.isDirectory()) pending.push(path);
          if (!entry.isFile()) return;
          const file = await lstat(path);
          if (!file.isFile()) return;
          bytes += file.size;
          modified = Math.max(modified, file.mtimeMs);
        }),
      );
    }
  }
  return { bytes, modified };
}

export class BrowserProfileCache {
  private opened: Set<string> | undefined;
  private removing: { id: string; done: Promise<boolean> } | undefined;

  // A launch during a scan exempts that profile for the rest of the sweep.
  // If removal already started, wait only for the current directory.
  beforeOpen(id: string): Promise<boolean> | undefined {
    this.opened?.add(id);
    if (this.removing?.id === id) return this.removing.done;
  }

  async prune(root: string, inUse: (id: string) => boolean, options: ProfileCacheLimits) {
    const result = { prunedProfiles: [] as string[], bytesFreed: 0 };
    const { signal } = options;
    if (this.opened || signal?.aborted) return result;
    const maxProfile = Math.max(0, options.maxProfileCacheBytes ?? MAX_PROFILE_BYTES);
    const maxTotal = Math.max(0, options.maxTotalCacheBytes ?? MAX_TOTAL_BYTES);
    const opened = new Set<string>();
    this.opened = opened;
    const busy = (id: string) => opened.has(id) || inUse(id) || chromiumProfileLock(join(root, id)) === "busy";
    try {
      if (!(await isDirectory(root))) return result;
      const profiles: ProfileUsage[] = [];
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (signal?.aborted) return result;
        const id = entry.name;
        if (!entry.isDirectory() || !/^[a-z0-9_-]{1,32}$/.test(id) || busy(id)) continue;
        const profile: ProfileUsage = { id, targets: [], bytes: 0, modified: 0 };
        for (const parts of CACHE_DIRS) {
          if (signal?.aborted || opened.has(id)) break;
          const dir = await cacheDirectory(root, id, parts);
          if (!dir) continue;
          const usage = await measure(dir, signal).catch(() => null);
          if (!usage?.bytes) continue;
          profile.targets.push({ parts, bytes: usage.bytes });
          profile.bytes += usage.bytes;
          profile.modified = Math.max(profile.modified, usage.modified);
        }
        if (profile.bytes) profiles.push(profile);
      }

      // Satisfy the per-profile ceiling first so a single oversized cache
      // doesn't cause unnecessary eviction of other, smaller profiles.
      if (signal?.aborted) return result;
      const inactive = profiles.filter(({ id }) => !busy(id));
      let total = inactive.reduce((sum, profile) => sum + profile.bytes, 0);
      inactive.sort(
        (a, b) =>
          Number(b.bytes > maxProfile) - Number(a.bytes > maxProfile) ||
          a.modified - b.modified ||
          a.id.localeCompare(b.id),
      );
      for (const profile of inactive) {
        if (signal?.aborted || (profile.bytes <= maxProfile && total <= maxTotal)) break;
        const { id } = profile;
        let freed = 0;
        for (const target of profile.targets) {
          if (signal?.aborted || !(await isDirectory(root))) break;
          const dir = await cacheDirectory(root, id, target.parts);
          if (signal?.aborted || busy(id)) break;
          if (!dir) continue;
          const done = rm(dir, { recursive: true }).then(
            () => true,
            () => false,
          );
          this.removing = { id, done };
          if (await done) freed += target.bytes;
          this.removing = undefined;
        }
        if (freed) {
          result.prunedProfiles.push(id);
          result.bytesFreed += freed;
        }
        total -= busy(id) ? profile.bytes : freed;
      }
      return result;
    } finally {
      this.opened = undefined;
    }
  }
}
