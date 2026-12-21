import type { FilesystemPlugin, ReaddirResult } from "@capacitor/filesystem";
import type { SharePlugin } from "@capacitor/share";
import type { SaveClientFileInput } from "@ramulus/workbench-ui";

export type CapacitorSharePlugin = Partial<SharePlugin> & {
  share?(options: {
    title?: string;
    text?: string;
    url?: string;
    files?: string[];
    dialogTitle?: string;
  }): Promise<unknown>;
};

export type CapacitorFilesystemPlugin = Partial<FilesystemPlugin> & {
  writeFile?(options: {
    path: string;
    data: string;
    directory?: string;
    encoding?: string;
    recursive?: boolean;
  }): Promise<{ uri?: string } | null | undefined>;
  appendFile?(options: { path: string; data: string; directory: string; encoding?: string }): Promise<void>;
  deleteFile?(options: { path: string; directory: string }): Promise<void>;
  rmdir?(options: { path: string; directory: string; recursive?: boolean }): Promise<void>;
  readdir?(options: { path: string; directory: string }): Promise<ReaddirResult>;
  getUri?(options: { path: string; directory?: string }): Promise<{ uri?: string } | null | undefined>;
};

function sanitizeExportFilename(filename: string): string {
  const base = filename
    .trim()
    .replace(/[/\\:*?"<>|]+/g, "_")
    .replace(/^\.+/, "");
  return (base || "ramulus-export.bin").slice(0, 96);
}

const EXPORT_CHUNK_BYTES = 192 * 1024;
const EXPORT_DIRECTORY = "ramulus-exports";
const HOUR_MS = 60 * 60 * 1000;
const EXPORT_RETENTION_MS = 24 * HOUR_MS;
const EXPORT_CACHE_BYTES = 128 * 1024 * 1024;
const ownedFolder = /^export-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const ownedFilename = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}-[^/\\]+$/i;
type CacheState = { leases: Map<string, number>; lastScan?: number; running?: Promise<void> };
const caches = new WeakMap<CapacitorFilesystemPlugin, CacheState>();

function getCacheState(fs: CapacitorFilesystemPlugin): CacheState {
  let state = caches.get(fs);
  if (!state) {
    state = { leases: new Map() };
    caches.set(fs, state);
  }
  return state;
}

/** Sweeps only files created by this adapter. A recent share can still be reading its URI. */
export function maintainNativeExportCache(fs: CapacitorFilesystemPlugin | null): Promise<void> {
  if (!fs?.readdir || !fs.deleteFile) return Promise.resolve();
  const now = Date.now();
  const state = getCacheState(fs);
  if (state.running) return state.running;
  if (state.lastScan !== undefined && now >= state.lastScan && now - state.lastScan < HOUR_MS) return Promise.resolve();
  state.lastScan = now;
  for (const [name, expiry] of state.leases) if (expiry <= now) state.leases.delete(name);
  const readdir = fs.readdir.bind(fs);
  const deleteFile = fs.deleteFile.bind(fs);
  state.running = (async () => {
    const listing = await readdir({ path: EXPORT_DIRECTORY, directory: "CACHE" });
    const files: { name: string; mtime: number; size: number; folder?: string }[] = [];
    for (const entry of listing.files) {
      // Older exports had a UUID prefix on the file itself. Keep reclaiming those too.
      if (entry.type === "file" && ownedFilename.test(entry.name)) {
        files.push(entry);
      } else if (entry.type === "directory" && ownedFolder.test(entry.name)) {
        const path = `${EXPORT_DIRECTORY}/${entry.name}`;
        const children = await readdir({ path, directory: "CACHE" }).catch(() => null);
        if (!children) continue;
        if (!children.files.length && now - entry.mtime >= HOUR_MS) {
          await fs.rmdir?.({ path, directory: "CACHE", recursive: false }).catch(() => {});
        }
        for (const child of children.files) {
          if (child.type !== "file" || !child.name || sanitizeExportFilename(child.name) !== child.name) continue;
          files.push({ ...child, name: `${entry.name}/${child.name}`, folder: path });
        }
      }
    }
    const validFiles = files.filter(
      (file) => Number.isFinite(file.mtime) && file.mtime > 0 && Number.isFinite(file.size) && file.size >= 0,
    );
    validFiles.sort((a, b) => a.mtime - b.mtime);
    let total = validFiles.reduce((sum, file) => sum + file.size, 0);
    for (const file of validFiles) {
      const age = now - file.mtime;
      if (age < EXPORT_RETENTION_MS && total <= EXPORT_CACHE_BYTES) break;
      if (age < HOUR_MS || state.leases.has(file.name)) continue;
      try {
        await deleteFile({ path: `${EXPORT_DIRECTORY}/${file.name}`, directory: "CACHE" });
        total -= file.size;
        if (file.folder) await fs.rmdir?.({ path: file.folder, directory: "CACHE", recursive: false }).catch(() => {});
      } catch {
        // The OS may have reclaimed the file independently.
      }
    }
  })()
    .catch(() => {})
    .finally(() => {
      delete state.running;
    }); // The cache directory may not exist yet.
  return state.running;
}

async function* exportChunks(input: SaveClientFileInput): AsyncGenerator<Uint8Array> {
  if (input.blob) {
    // WebViews choose their own Blob.stream chunk sizes. Slice before materializing bytes.
    for (let start = 0; start < input.blob.size; start += EXPORT_CHUNK_BYTES) {
      yield new Uint8Array(await input.blob.slice(start, start + EXPORT_CHUNK_BYTES).arrayBuffer());
    }
    return;
  }
  let stream = input.stream;
  if (!stream) {
    if (!input.url) throw new Error("Missing export source");
    const response = await fetch(input.url);
    if (!response.ok) throw new Error(`Unable to fetch export (HTTP ${response.status})`);
    if (response.status === 204 || response.headers.get("content-length") === "0") return;
    if (!response.body) throw new Error("Export response is missing a readable body");
    stream = response.body;
  }
  const reader = stream.getReader();
  try {
    // Fetch can deliver very small chunks. Combine them into one bounded native append.
    const block = new Uint8Array(EXPORT_CHUNK_BYTES);
    let used = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (let start = 0; start < value.byteLength; ) {
        const count = Math.min(block.length - used, value.byteLength - start);
        block.set(value.subarray(start, start + count), used);
        start += count;
        used += count;
        if (used === block.length) {
          yield block;
          used = 0;
        }
      }
    }
    if (used) yield block.subarray(0, used);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function createChunkEncoder(): (bytes: Uint8Array) => string {
  const native = (Uint8Array.prototype as Uint8Array & { toBase64?: () => string }).toBase64;
  if (native) return (bytes) => native.call(bytes);

  // Older WebViews lack toBase64. Reuse one ASCII buffer and avoid spreading bytes onto the JS stack.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const ascii = new Uint8Array((EXPORT_CHUNK_BYTES / 3) * 4);
  const decoder = new TextDecoder();
  return (bytes) => {
    let out = 0;
    for (let i = 0; i < bytes.length; i += 3) {
      const bits = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
      ascii[out++] = alphabet.charCodeAt(bits >>> 18);
      ascii[out++] = alphabet.charCodeAt((bits >>> 12) & 63);
      ascii[out++] = alphabet.charCodeAt((bits >>> 6) & 63);
      ascii[out++] = alphabet.charCodeAt(bits & 63);
    }
    const tail = bytes.length % 3;
    if (tail) ascii[out - 1] = 61;
    if (tail === 1) ascii[out - 2] = 61;
    return decoder.decode(ascii.subarray(0, out));
  };
}

async function* exportPayloads(input: SaveClientFileInput): AsyncGenerator<string> {
  if (input.text !== undefined) {
    // Each UTF-16 code unit costs at most three UTF-8 bytes. Keep surrogate pairs in the same native write.
    const maxUnits = EXPORT_CHUNK_BYTES / 3;
    for (let start = 0; start < input.text.length; ) {
      let end = Math.min(start + maxUnits, input.text.length);
      const last = input.text.charCodeAt(end - 1);
      const next = input.text.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
      yield input.text.slice(start, end);
      start = end;
    }
    return;
  }
  const encode = createChunkEncoder();
  for await (const bytes of exportChunks(input)) yield encode(bytes);
}

function checkShareCancellation(error: unknown) {
  if (error instanceof Error && /share cancel(?:ed|led)/i.test(error.message)) {
    throw new DOMException("Share canceled", "AbortError");
  }
}

export async function saveFileNatively(
  input: SaveClientFileInput,
  fs: CapacitorFilesystemPlugin | null,
  share: CapacitorSharePlugin | null,
): Promise<boolean> {
  if (!fs?.writeFile || !share?.share || (input.text === undefined && !input.blob && !input.url && !input.stream))
    return false;

  const safeName = sanitizeExportFilename(input.filename);
  const folder = `export-${crypto.randomUUID()}`;
  const name = `${folder}/${safeName}`;
  const relPath = `${EXPORT_DIRECTORY}/${name}`;
  const leases = fs.readdir && fs.deleteFile ? getCacheState(fs).leases : undefined;
  leases?.set(name, Infinity);

  let keepForRecipient = false;
  try {
    let uri: string | undefined;
    const destination = { path: relPath, directory: "CACHE", ...(input.text !== undefined && { encoding: "utf8" }) };
    let started = false;
    for await (const data of exportPayloads(input)) {
      if (started) {
        if (!fs.appendFile) throw new Error("Native filesystem cannot append to the export");
        await fs.appendFile({ ...destination, data });
      } else {
        uri = (await fs.writeFile({ ...destination, data, recursive: true }))?.uri;
        started = true;
      }
    }
    if (!started) uri = (await fs.writeFile({ ...destination, data: "", recursive: true }))?.uri;
    uri ??= (await fs.getUri?.({ path: relPath, directory: "CACHE" }))?.uri;
    if (!uri) return false;
    try {
      await share.share({ title: input.filename, files: [uri], dialogTitle: input.filename });
    } catch (error) {
      // Both Capacitor platforms report this exact cancellation. Respect the dismissed sheet.
      checkShareCancellation(error);
      try {
        await share.share({ title: input.filename, url: uri, dialogTitle: input.filename });
      } catch (fallbackError) {
        checkShareCancellation(fallbackError);
        return false;
      }
    }
    keepForRecipient = true;
    return true;
  } finally {
    // A successful recipient may still be reading its content URI after the share callback.
    if (keepForRecipient) {
      leases?.set(name, Date.now() + HOUR_MS);
    } else {
      leases?.delete(name);
      await fs.deleteFile?.({ path: relPath, directory: "CACHE" }).catch(() => {});
      await fs.rmdir?.({ path: `${EXPORT_DIRECTORY}/${folder}`, directory: "CACHE", recursive: false }).catch(() => {});
    }
    void maintainNativeExportCache(fs);
  }
}
