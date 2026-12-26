// Per-Companion chat ambient backdrop presets + device-local custom wallpaper storage (IndexedDB + memory fallback).
import type { CompanionBackdropPreset } from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";
import { normalizeBackdropImage } from "../state/backdrop-image.ts";

export interface CompanionBackdropPresetMeta {
  id: CompanionBackdropPreset;
  labelKey: string;
}

export const COMPANION_BACKDROP_PRESETS: readonly CompanionBackdropPresetMeta[] = [
  { id: "none", labelKey: "companion.backdrop.none" },
  { id: "paper_dots", labelKey: "companion.backdrop.paperDots" },
  { id: "warm_linen", labelKey: "companion.backdrop.warmLinen" },
  { id: "mist_aurora", labelKey: "companion.backdrop.mistAurora" },
  { id: "dusk_silk", labelKey: "companion.backdrop.duskSilk" },
  { id: "botanical_wash", labelKey: "companion.backdrop.botanicalWash" },
  { id: "custom", labelKey: "companion.backdrop.custom" },
] as const;

export interface CompanionBackdropStylePrefs {
  /** Image opacity (0.12–0.65) so prose always remains crisp and legible. */
  opacity: number;
  /** Backdrop blur in pixels (0–18). */
  blur: number;
}

const DEFAULT_STYLE_PREFS: CompanionBackdropStylePrefs = { opacity: 0.34, blur: 4 };
const DB_NAME = "ramulus-companion-wallpaper-v1";
const STORE_NAME = "wallpapers";
const STYLE_PREFIX = "ramulus.companion.backdrop.style.v1:";
const SCROLL_PREFIX = "ramulus.companion.scroll.v1:";

const MAX_MEM_WALLPAPERS = 8;
export const MAX_COMPANION_BACKDROP_BYTES = 8 * 1024 * 1024;
export const MAX_COMPANION_BACKDROP_EDGE = 2048;
export const MAX_COMPANION_BACKDROP_PIXELS = 8_000_000;
const MAX_MEM_WALLPAPER_BYTES = 32 * 1024 * 1024;
const memWallpapers = new Map<string, Blob>();
let memWallpaperBytes = 0;
type BackdropChange = { kind: "image" } | { kind: "style"; style: CompanionBackdropStylePrefs };
type BackdropListener = (change: BackdropChange) => void;
const listeners = new Map<string, Set<BackdropListener>>();
let wallpaperDbPromise: Promise<IDBDatabase | null> | null = null;

function forgetWallpaper(companionId: string): void {
  const previous = memWallpapers.get(companionId);
  if (!previous) return;
  memWallpapers.delete(companionId);
  memWallpaperBytes -= previous.size;
}

function rememberWallpaper(companionId: string, blob: Blob): boolean {
  if (blob.size > MAX_COMPANION_BACKDROP_BYTES) return false;
  forgetWallpaper(companionId);
  while (
    memWallpapers.size >= MAX_MEM_WALLPAPERS ||
    (memWallpaperBytes + blob.size > MAX_MEM_WALLPAPER_BYTES && memWallpapers.size > 0)
  ) {
    const oldest = memWallpapers.keys().next().value;
    if (oldest === undefined) break;
    forgetWallpaper(oldest);
  }
  memWallpapers.set(companionId, blob);
  memWallpaperBytes += blob.size;
  return true;
}

function notifyCompanionBackdrop(companionId: string, change: BackdropChange): void {
  const set = listeners.get(companionId);
  if (!set) return;
  for (const fn of set) fn(change);
}

function subscribeCompanionBackdrop(companionId: string, fn: BackdropListener): () => void {
  let set = listeners.get(companionId);
  if (!set) {
    set = new Set();
    listeners.set(companionId, set);
  }
  set.add(fn);
  return () => {
    set?.delete(fn);
    if (set?.size === 0) listeners.delete(companionId);
  };
}

function openWallpaperDb(): Promise<IDBDatabase | null> {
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
  wallpaperDbPromise = failedSync ? null : promise;
  return promise;
}

async function saveCompanionCustomWallpaper(companionId: string, blob: Blob): Promise<void> {
  const normalized = await normalizeBackdropImage(blob, {
    maxBytes: MAX_COMPANION_BACKDROP_BYTES,
    maxEdge: MAX_COMPANION_BACKDROP_EDGE,
    maxPixels: MAX_COMPANION_BACKDROP_PIXELS,
  });
  if (!rememberWallpaper(companionId, normalized)) {
    throw new RangeError("Companion backdrop image exceeds the memory budget");
  }
  const db = await openWallpaperDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(normalized, companionId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  notifyCompanionBackdrop(companionId, { kind: "image" });
}

async function loadCompanionCustomWallpaper(companionId: string): Promise<Blob | null> {
  const cached = memWallpapers.get(companionId);
  if (cached) return cached;
  const db = await openWallpaperDb();
  if (!db) return null;
  const loaded = await new Promise<Blob | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(companionId);
      req.onsuccess = () => resolve(req.result instanceof Blob ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  if (!loaded) return null;
  try {
    const normalized = await normalizeBackdropImage(loaded, {
      maxBytes: MAX_COMPANION_BACKDROP_BYTES,
      maxEdge: MAX_COMPANION_BACKDROP_EDGE,
      maxPixels: MAX_COMPANION_BACKDROP_PIXELS,
    });
    if (!rememberWallpaper(companionId, normalized)) return null;
    return normalized;
  } catch {
    return null;
  }
}

async function clearCompanionCustomWallpaper(companionId: string): Promise<void> {
  forgetWallpaper(companionId);
  const db = await openWallpaperDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(companionId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  notifyCompanionBackdrop(companionId, { kind: "image" });
}

function readCompanionBackdropStyle(companionId: string): CompanionBackdropStylePrefs {
  try {
    const raw = localStorage.getItem(`${STYLE_PREFIX}${companionId}`);
    if (!raw) return DEFAULT_STYLE_PREFS;
    const parsed = JSON.parse(raw) as Partial<CompanionBackdropStylePrefs>;
    const opacity =
      typeof parsed.opacity === "number" && Number.isFinite(parsed.opacity)
        ? Math.min(0.65, Math.max(0.12, parsed.opacity))
        : DEFAULT_STYLE_PREFS.opacity;
    const blur =
      typeof parsed.blur === "number" && Number.isFinite(parsed.blur)
        ? Math.min(18, Math.max(0, parsed.blur))
        : DEFAULT_STYLE_PREFS.blur;
    return { opacity, blur };
  } catch {
    return DEFAULT_STYLE_PREFS;
  }
}

function writeCompanionBackdropStyle(companionId: string, prefs: CompanionBackdropStylePrefs): void {
  try {
    localStorage.setItem(`${STYLE_PREFIX}${companionId}`, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
  notifyCompanionBackdrop(companionId, { kind: "style", style: prefs });
}

export function useCompanionBackdrop(companionId: string, preset?: CompanionBackdropPreset | null) {
  const activePreset: CompanionBackdropPreset = preset ?? "none";
  const [customUrl, setCustomUrl] = useState<string | null>(null);
  const [style, setStyleState] = useState<CompanionBackdropStylePrefs>(() => readCompanionBackdropStyle(companionId));

  useEffect(() => {
    setStyleState(readCompanionBackdropStyle(companionId));
    return subscribeCompanionBackdrop(companionId, (change) => {
      if (change.kind === "style") setStyleState(change.style);
    });
  }, [companionId]);

  useEffect(() => {
    if (activePreset !== "custom") {
      setCustomUrl(null);
      return;
    }
    let disposed = false;
    let loadId = 0;
    let objectUrl: string | null = null;
    const revoke = () => {
      if (!objectUrl) return;
      const toRevoke = objectUrl;
      objectUrl = null;
      try {
        URL.revokeObjectURL(toRevoke);
      } catch {
        // ignore
      }
    };
    const loadWallpaper = () => {
      const currentLoad = ++loadId;
      void loadCompanionCustomWallpaper(companionId).then((blob) => {
        if (disposed || currentLoad !== loadId) return;
        if (!blob || typeof URL.createObjectURL !== "function") {
          revoke();
          setCustomUrl(null);
          return;
        }
        const nextUrl = URL.createObjectURL(blob);
        revoke();
        objectUrl = nextUrl;
        setCustomUrl(nextUrl);
      });
    };
    loadWallpaper();
    // Opacity and blur edits must retain the decoded image and its object URL.
    const unsub = subscribeCompanionBackdrop(companionId, (change) => {
      if (change.kind === "image") loadWallpaper();
    });
    return () => {
      disposed = true;
      loadId++;
      unsub();
      revoke();
    };
  }, [activePreset, companionId]);

  const setCustomImage = useCallback(
    async (blob: Blob) => {
      await saveCompanionCustomWallpaper(companionId, blob);
    },
    [companionId],
  );

  const clearCustomImage = useCallback(async () => {
    await clearCompanionCustomWallpaper(companionId);
  }, [companionId]);

  const setStyle = useCallback(
    (patch: Partial<CompanionBackdropStylePrefs>) => {
      const next = { ...readCompanionBackdropStyle(companionId), ...patch };
      writeCompanionBackdropStyle(companionId, next);
    },
    [companionId],
  );

  return {
    preset: activePreset,
    customUrl,
    style,
    setCustomImage,
    clearCustomImage,
    setStyle,
  };
}

// ── Per-Companion Persistent Reading Scroll Anchor ──

export interface CompanionSavedScrollAnchor {
  seq: number | null;
  atBottom: boolean;
  updatedAt: number;
}

export function loadCompanionSavedScrollAnchor(companionId: string): CompanionSavedScrollAnchor | null {
  try {
    const raw = localStorage.getItem(`${SCROLL_PREFIX}${companionId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CompanionSavedScrollAnchor>;
    if (typeof parsed.atBottom !== "boolean") return null;
    return {
      seq: typeof parsed.seq === "number" && Number.isFinite(parsed.seq) ? parsed.seq : null,
      atBottom: parsed.atBottom,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveCompanionScrollAnchor(companionId: string, anchor: CompanionSavedScrollAnchor): void {
  try {
    localStorage.setItem(`${SCROLL_PREFIX}${companionId}`, JSON.stringify(anchor));
  } catch {
    // ignore storage errors
  }
}
