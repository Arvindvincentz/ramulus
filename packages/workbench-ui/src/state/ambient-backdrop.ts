// Device-local Ambient Backdrop presets & custom wallpaper storage (IndexedDB + memory fallback)
// macOS blends the tint or photo over the live desktop without the opaque canvas.
import { useSyncExternalStore } from "react";

export const AMBIENT_BACKDROP_PRESETS = ["palette", "aurora", "dusk", "botanical", "linen", "custom", "none"] as const;

export type AmbientBackdropPreset = (typeof AMBIENT_BACKDROP_PRESETS)[number];

export const DEFAULT_AMBIENT_BACKDROP: AmbientBackdropPreset = "palette";

export interface AmbientBackdropMeta {
  id: AmbientBackdropPreset;
  labelKey:
    | "appearance.backdrop.desktop"
    | "appearance.backdrop.palette"
    | "appearance.backdrop.aurora"
    | "appearance.backdrop.dusk"
    | "appearance.backdrop.botanical"
    | "appearance.backdrop.linen"
    | "appearance.backdrop.custom"
    | "appearance.backdrop.none";
}

export const AMBIENT_BACKDROP_META: readonly AmbientBackdropMeta[] = [
  { id: "palette", labelKey: "appearance.backdrop.palette" },
  { id: "aurora", labelKey: "appearance.backdrop.aurora" },
  { id: "dusk", labelKey: "appearance.backdrop.dusk" },
  { id: "botanical", labelKey: "appearance.backdrop.botanical" },
  { id: "linen", labelKey: "appearance.backdrop.linen" },
  { id: "custom", labelKey: "appearance.backdrop.custom" },
  { id: "none", labelKey: "appearance.backdrop.none" },
] as const;

// The device-local default means the native desktop on macOS and palette mist elsewhere.
export const NATIVE_BACKDROP_META: readonly AmbientBackdropMeta[] = [
  { id: "palette", labelKey: "appearance.backdrop.desktop" },
  ...AMBIENT_BACKDROP_META.filter(({ id }) => id !== "palette" && id !== "none"),
];

export const MAX_WORKBENCH_BACKDROP_BYTES = 12 * 1024 * 1024;

export function isAmbientBackdropPreset(value: unknown): value is AmbientBackdropPreset {
  return typeof value === "string" && (AMBIENT_BACKDROP_PRESETS as readonly string[]).includes(value);
}

export const DEFAULT_BACKDROP_BLUR = 20;
export const MAX_BACKDROP_BLUR = 40;

export function defaultBackdropOpacity(native: boolean): number {
  return native ? 70 : 90;
}

const DB_NAME = "ramulus-workbench-backdrop-v1";
const STORE_NAME = "wallpaper";
const RECORD_KEY = "main";

// Undefined until the first local read, null when no photo is stored.
let memWallpaper: Blob | null | undefined;
let photoUrl: string | null | undefined;
let wallpaperDbPromise: Promise<IDBDatabase | null> | null = null;
const listeners = new Set<() => void>();

function publishPhoto(blob: Blob | null, decodedUrl?: string): void {
  memWallpaper = blob;
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  if (listeners.size === 0) {
    if (decodedUrl) URL.revokeObjectURL(decodedUrl);
    photoUrl = undefined;
    return;
  }
  photoUrl = blob ? (decodedUrl ?? URL.createObjectURL(blob)) : null;
  for (const listener of listeners) listener();
}

// The canvas, settings thumbnail and live preview share one read and one decoded image.
function subscribePhoto(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    void loadWorkbenchCustomBackdrop().then((blob) => {
      if (photoUrl === undefined && listeners.size && blob === memWallpaper) publishPhoto(blob);
    });
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      photoUrl = undefined;
    }
  };
}

function openBackdropDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (wallpaperDbPromise) return wallpaperDbPromise;
  let failedSync = false;
  const promise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        };
        db.onclose = () => {
          if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        resolve(null);
      };
    } catch {
      failedSync = true;
      resolve(null);
    }
  });
  if (!failedSync) wallpaperDbPromise = promise;
  return promise;
}

async function writePhoto(blob: Blob | null): Promise<boolean> {
  const db = await openBackdropDb();
  if (!db) return false;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    if (blob) store.put(blob, RECORD_KEY);
    else store.delete(RECORD_KEY);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  return true;
}

/** Validate before replacing the current image. False means session-only storage. */
export async function saveWorkbenchCustomBackdrop(blob: Blob): Promise<boolean> {
  if (blob.size > MAX_WORKBENCH_BACKDROP_BYTES) {
    throw new Error("Backdrop image exceeds 12 MiB limit");
  }
  if (!blob.type.startsWith("image/")) throw new Error("Invalid image type");
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const persisted = await writePhoto(blob);
    publishPhoto(blob, url);
    return persisted;
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export async function loadWorkbenchCustomBackdrop(): Promise<Blob | null> {
  if (memWallpaper !== undefined) return memWallpaper;
  const db = await openBackdropDb();
  const loaded = db
    ? await new Promise<Blob | null>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).get(RECORD_KEY);
          req.onsuccess = () => resolve(req.result instanceof Blob ? req.result : null);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      })
    : null;
  // A completed save or removal takes precedence over an earlier read.
  if (memWallpaper === undefined) memWallpaper = loaded;
  return memWallpaper;
}

export async function clearWorkbenchCustomBackdrop(): Promise<void> {
  await writePhoto(null);
  publishPhoto(null);
}

const snapshot = () => photoUrl;
const empty = () => null;

export function useWorkbenchCustomBackdropUrl(): string | null | undefined {
  return useSyncExternalStore(subscribePhoto, snapshot, empty);
}

export function resetWorkbenchBackdropMemoryForTest(): void {
  memWallpaper = undefined;
}
