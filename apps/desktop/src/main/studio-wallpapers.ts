import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { probeImageDimensionsFromBytes } from "@ramulus/core";

const run = promisify(execFile);
const limit = 32 * 1024 * 1024;
type Item = { id: string; source: string; name: string };
type Entry = { item: Item; path: string; thumb: string; systemName: string | undefined; preview?: Promise<string> };
const tahoeRoot = "/System/Library/ExtensionKit/Extensions/NeptuneOneWallpaper.appex/Contents/Resources";

// Only system originals and images explicitly placed in the Studio collection.
// The renderer gets opaque revision IDs, never paths or a general file reader.
async function original(path: string) {
  if ((await realpath(path)) !== path) throw Error("studio_invalid_wallpaper");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > limit) throw Error("studio_invalid_wallpaper");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw Error("studio_invalid_wallpaper");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function jpeg(path: string, thumbnail: boolean) {
  // System originals are immutable. Let ImageIO read them directly instead of
  // copying a multi-frame HEIC through the main process and the temp volume.
  const systemFile = path.startsWith("/System/Library/") && (await realpath(path)) === path;
  const bytes = systemFile ? undefined : await original(path);
  const size = bytes && probeImageDimensionsFromBytes(bytes, "image/jpeg");
  const edge = thumbnail ? 320 : 4096;
  if (bytes && size && Math.max(size.width, size.height) <= edge && (!thumbnail || bytes.length <= 128 * 1024))
    return bytes;
  const dir = await mkdtemp(join(tmpdir(), "ramulus-wallpaper-"));
  try {
    const output = join(dir, "wall.jpg");
    const input = bytes ? join(dir, "source") : path;
    if (bytes) await writeFile(input, bytes, { flag: "wx" });
    await run(
      "/usr/bin/sips",
      [
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        thumbnail ? "84" : "92",
        "-Z",
        String(edge),
        input,
        "--out",
        output,
      ],
      { timeout: thumbnail ? 15000 : 60000 },
    );
    const data = await readFile(output);
    if (data.length > (thumbnail ? 128 * 1024 : limit) || !probeImageDimensionsFromBytes(data, "image/jpeg"))
      throw Error("studio_invalid_wallpaper");
    return data;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Convert the small Apple previews in one child instead of starting a process per tile.
async function systemPreviews(root: string, names: string[]) {
  const result = new Map<string, Buffer>();
  const folder = join(root, ".thumbnails");
  const files = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const inputs = files.filter((f) => f.isFile() && /\.heic$/i.test(f.name) && names.includes(f.name));
  if (!inputs.length) return result;
  const dir = await mkdtemp(join(tmpdir(), "ramulus-previews-"));
  try {
    await run(
      "/usr/bin/sips",
      [
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        "84",
        "-Z",
        "320",
        ...inputs.map((f) => join(folder, f.name)),
        "--out",
        dir,
      ],
      { timeout: 15000 },
    );
    for (const file of inputs) {
      const bytes = await readFile(join(dir, file.name.replace(/\.heic$/i, ".jpg"))).catch(() => null);
      if (bytes && bytes.length <= 128 * 1024 && probeImageDimensionsFromBytes(bytes, "image/jpeg"))
        result.set(file.name, bytes);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return result;
}

// Discover metadata only. Decoding every installed album here can delay the first frame by seconds.
export function studioWallpapers(pictures: string, system = "/System/Library/Desktop Pictures", tahoe = tahoeRoot) {
  const root = join(pictures, "Ramulus", "Wallpapers");
  let entries = new Map<string, Entry>();
  let scanning: Promise<Item[]> | undefined;
  let systemThumbs: Promise<Map<string, Buffer>> | undefined;
  async function scan() {
    const next = new Map<string, Entry>();
    const describe = async (source: string, folder: string, file: string, name: string): Promise<Entry | undefined> => {
      const path = join(folder, file);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || !info.size || info.size > limit) return;
      const revision = folder === system || source === "Raycast" ? source : folder;
      const id = createHash("sha256").update(`${revision}/${file}/${info.size}/${info.mtimeMs}`).digest("hex");
      const item = { source, id, name };
      const thumb = join(folder, ".thumbnails", file);
      return entries.get(id) ?? { path, item, thumb, systemName: folder === system ? file : undefined };
    };
    async function files(folder: string) {
      if ((await realpath(folder).catch(() => null)) !== folder) return [];
      return (await readdir(folder, { withFileTypes: true }).catch(() => []))
        .filter((f) => !f.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    }
    async function album(source: string, folder: string, skip?: Set<string>) {
      const images = (await files(folder))
        .filter((f) => f.isFile() && /\.(jpe?g|png|heic)$/i.test(f.name))
        .slice(0, 64);
      // Bound metadata reads to a single folder. Keep natural order even if stat finishes out of order.
      const filesInOrder = await Promise.all(
        images.map((file) => {
          const stem = file.name.replace(/\.[^.]+$/, "");
          const name =
            source === "Raycast" ? stem.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase()) : stem;
          return skip?.has(name) ? undefined : describe(source, folder, file.name, name);
        }),
      );
      for (const entry of filesInOrder) if (entry) next.set(entry.item.id, entry);
    }
    const folders = (await files(root)).filter((f) => f.isDirectory());
    if (folders.some((f) => f.name === "Raycast")) await album("Raycast", join(root, "Raycast"));
    if (folders.some((f) => f.name === "macOS")) await album("macOS", join(root, "macOS"));
    const prepared = new Set([...next.values()].filter((e) => e.item.source === "macOS").map((e) => e.item.name));
    // Fixed resource locations only. A descriptor or thumbnail alone is never an original.
    for (const [folder, file, name] of [
      [tahoe, "TahoeLight.heic", "Tahoe Light"],
      [tahoe, "TahoeDark.heic", "Tahoe Dark"],
      [join(system, ".wallpapers", "Sonoma Horizon"), "Sonoma Horizon.heic", "Sonoma Horizon"],
    ] as const) {
      if (prepared.has(name) || (await realpath(join(folder, file)).catch(() => null)) !== join(folder, file)) continue;
      const entry = await describe("macOS", folder, file, name);
      if (entry) {
        next.set(entry.item.id, entry);
        prepared.add(name);
      }
    }
    await album("macOS", system, prepared);
    for (const folder of folders.filter((f) => f.name !== "Raycast" && f.name !== "macOS").slice(0, 12))
      await album(folder.name, join(root, folder.name));
    entries = next;
    return [...next.values()].map((e) => e.item);
  }
  async function preview(entry: Entry) {
    let bytes: Buffer | undefined;
    if (entry.systemName) {
      systemThumbs ??= systemPreviews(
        system,
        [...entries.values()].flatMap((e) => (e.systemName ? [e.systemName] : [])),
      ).catch(() => new Map<string, Buffer>());
      bytes = (await systemThumbs).get(entry.systemName);
    } else bytes = await jpeg(entry.thumb, true).catch(() => undefined);
    bytes ??= await jpeg(entry.path, true);
    return `data:image/jpeg;base64,${bytes.toString("base64")}`;
  }
  return {
    list() {
      scanning ??= scan().finally(() => {
        scanning = undefined;
      });
      return scanning;
    },
    async previews(ids: unknown) {
      const result: Record<string, string> = {};
      if (!Array.isArray(ids) || ids.length > 12) return result;
      for (const id of ids) {
        const entry = typeof id === "string" ? entries.get(id) : undefined;
        if (!entry) continue;
        try {
          entry.preview ??= preview(entry);
          result[entry.item.id] = await entry.preview;
        } catch {
          delete entry.preview;
        }
      }
      return result;
    },
    async image(id: unknown) {
      const entry = typeof id === "string" && entries.get(id);
      if (!entry) throw Error("studio_invalid_wallpaper");
      const data = await jpeg(entry.path, false);
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    },
  };
}
