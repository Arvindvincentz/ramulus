// iOS/iPadOS Safari & Standalone PWA-safe native file/photo/camera picker helper.
// Prevents WebKit standalone picker lockups (reusing stale `capture="environment"` nodes,
// triggering `display: none` 0x0 inputs at (0,0) for iPadOS UIPopoverPresentationController,
// or colliding with an open virtual keyboard / residual focus halo).
import type { ClientOS, RuntimeHost } from "../../shell/environment.ts";
import { isEditableElement } from "../../shell/keyboard.ts";

export interface PwaFilePickerOptions {
  anchor?: HTMLElement | null | undefined;
  os?: ClientOS | undefined;
  runtime?: RuntimeHost | undefined;
  mode: "camera" | "photos" | "file";
  onFiles: (files: File[]) => void;
}

const HEIC_MIME_RE = /^image\/hei[cf]$/i;
const HEIC_EXT_RE = /\.hei[cf]$/i;
let dismissCameraPicker: (() => void) | undefined;

function isAppleTouchPlatform(os: ClientOS | undefined): boolean {
  if (os === "ios" || os === "ipados") return true;
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const maxTouch = typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : 0;
  return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && maxTouch > 1);
}

function positionInputNearAnchor(input: HTMLInputElement, anchor?: HTMLElement | null): void {
  if (typeof window === "undefined") return;
  if (!anchor || !anchor.isConnected) {
    input.style.left = "16px";
    input.style.top = "16px";
    return;
  }
  const rect = anchor.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return;
  const x = Math.round(Math.min(Math.max(16, rect.left + rect.width / 2), Math.max(16, window.innerWidth - 16)));
  const y = Math.round(Math.min(Math.max(16, rect.top + rect.height / 2), Math.max(16, window.innerHeight - 16)));
  input.style.left = `${x}px`;
  input.style.top = `${y}px`;
}

/**
 * Extracts selected files, clears `.value` so re-picking the same file fires `change`,
 * and blurs the hidden input so iOS/iPadOS WebKit never leaves a stuck focus ring.
 */
export function finalizeFileInputSelection(input: HTMLInputElement): File[] {
  const picked = Array.from(input.files ?? []);
  input.value = "";
  try {
    input.blur();
  } catch {
    // ignore
  }
  return picked;
}

/**
 * Triggers a native file/photo/camera input safely across Desktop, Mobile, Tablet H5, and iOS/iPadOS PWA.
 * On iOS/iPadOS standalone PWAs, spawns a fresh ephemeral camera input node to avoid WebKit's stale
 * capture-stream black-screen / stuck-shutter-overlay bug after background/foreground transitions.
 */
export function triggerPwaFilePicker(input: HTMLInputElement | null, opts: PwaFilePickerOptions): void {
  const appleTouch = isAppleTouchPlatform(opts.os);

  // Dismiss an active soft keyboard cleanly before opening the native iOS/iPadOS Photos/Camera sheet
  // so WebKit does not collide keyboard focus restoration with UIPopoverPresentationController.
  if (appleTouch && typeof document !== "undefined") {
    const active = document.activeElement;
    if (isEditableElement(active)) {
      try {
        active.blur();
      } catch {
        // ignore
      }
    }
  }

  // On iOS/iPadOS standalone PWA, never reuse a stale `capture="environment"` input element.
  if (appleTouch && opts.runtime === "pwa-standalone" && opts.mode === "camera" && typeof document !== "undefined") {
    // Older pickers may omit cancel. A new capture supersedes the previous one.
    // Window focus also returns after a permission prompt, before a photo is taken.
    dismissCameraPicker?.();
    const ephemeral = document.createElement("input");
    ephemeral.type = "file";
    ephemeral.accept = "image/*";
    ephemeral.setAttribute("capture", "environment");
    ephemeral.className = "rm-file-input";
    ephemeral.tabIndex = -1;
    ephemeral.setAttribute("aria-hidden", "true");
    positionInputNearAnchor(ephemeral, opts.anchor);

    const cleanup = () => {
      dismissCameraPicker = undefined;
      window.removeEventListener("pagehide", cleanup);
      ephemeral.removeEventListener("change", onChange);
      ephemeral.removeEventListener("cancel", cleanup);
      ephemeral.remove();
    };
    const onChange = () => {
      const picked = finalizeFileInputSelection(ephemeral);
      cleanup();
      if (picked.length > 0) opts.onFiles(picked);
    };
    dismissCameraPicker = cleanup;
    ephemeral.addEventListener("change", onChange, { once: true });
    ephemeral.addEventListener("cancel", cleanup, { once: true });
    window.addEventListener("pagehide", cleanup, { once: true });
    document.body.appendChild(ephemeral);
    ephemeral.click();
    return;
  }

  if (!input) return;
  input.value = "";
  if (appleTouch) positionInputNearAnchor(input, opts.anchor);
  input.click();
}

export function isHeicImageFile(file: File): boolean {
  const mime = (file.type || "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return HEIC_MIME_RE.test(mime) || (!mime && HEIC_EXT_RE.test(file.name)) || HEIC_EXT_RE.test(file.name);
}

/**
 * Best-effort client-side HEIC/HEIF -> JPEG conversion on browsers that natively decode HEIC
 * (Safari / iOS / iPadOS WebKit) when a user picks an original `.heic` photo via Files/iCloud.
 * Falls back to the original File when decoding is unavailable.
 */
export async function normalizePickedImageFile(file: File): Promise<File> {
  if (!isHeicImageFile(file) || typeof document === "undefined") return file;
  try {
    let source: CanvasImageSource | null = null;
    let width = 0;
    let height = 0;
    let release = () => {};
    if (typeof createImageBitmap === "function") {
      try {
        const bmp = await createImageBitmap(file);
        source = bmp;
        width = bmp.width;
        height = bmp.height;
        release = () => bmp.close();
      } catch {
        source = null;
      }
    }
    if (!source && typeof Image !== "undefined" && typeof URL !== "undefined") {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = url;
        });
        source = img;
        width = img.naturalWidth;
        height = img.naturalHeight;
        release = () => URL.revokeObjectURL(url);
      } catch {
        URL.revokeObjectURL(url);
        return file;
      }
    }
    if (!source || width <= 0 || height <= 0) {
      release();
      return file;
    }
    try {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.drawImage(source, 0, 0, width, height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), "image/jpeg", 0.92));
      if (!blob || blob.size <= 0) return file;
      const nextName = file.name.replace(HEIC_EXT_RE, ".jpg") || `photo-${Date.now()}.jpg`;
      return new File([blob], nextName, { type: "image/jpeg", lastModified: file.lastModified });
    } finally {
      release();
    }
  } catch {
    return file;
  }
}
