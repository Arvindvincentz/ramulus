// Client-side image inspection, animated-format detection, dominant glow extraction,
// crisp static thumbnail generation, and safe compression for Custom Companion Avatars.

import { MAX_AVATAR_FILE_BYTES } from "@ramulus/companion";
import type { CompanionAvatarCrop, CompanionAvatarFrameMode } from "@ramulus/core";

export interface ProbedAvatarImage {
  width: number;
  height: number;
  animated: boolean;
  mime: string;
  dominantGlow: string | null;
  image: HTMLImageElement;
}

/** Detects whether raw image bytes contain an animated GIF, Animated WebP (ANIM chunk), or APNG (acTL chunk). */
export function isAnimatedImageBytes(bytes: Uint8Array, mime: string): boolean {
  const m = mime.toLowerCase();
  if (m === "image/gif") return true;
  if (m === "image/webp" && bytes.length > 30) {
    // WebP VP8X animation flag (bit 1 at offset 20) or "ANIM" chunk
    for (let i = 12; i < Math.min(bytes.length - 4, 256); i++) {
      if (bytes[i] === 0x41 && bytes[i + 1] === 0x4e && bytes[i + 2] === 0x49 && bytes[i + 3] === 0x4d) {
        return true;
      }
    }
  }
  if (m === "image/png" && bytes.length > 40) {
    // APNG carries an `acTL` chunk before the first `IDAT`
    for (let i = 8; i < Math.min(bytes.length - 4, 512); i++) {
      if (bytes[i] === 0x61 && bytes[i + 1] === 0x63 && bytes[i + 2] === 0x54 && bytes[i + 3] === 0x4c) {
        return true;
      }
    }
  }
  return false;
}

function toHex2(v: number): string {
  return Math.max(0, Math.min(255, Math.round(v)))
    .toString(16)
    .padStart(2, "0");
}

/**
 * Extracts a calm, well-balanced dominant glow hex color from an uploaded Companion image
 * (ignoring transparent pixels and extreme pure-black/white outliers).
 */
export function extractDominantGlowColor(img: HTMLImageElement): string | null {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, 32, 32);
    const data = ctx.getImageData(0, 0, 32, 32).data;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let wSum = 0;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3] ?? 0;
      if (a < 64) continue;
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max === 0 ? 0 : (max - min) / max;
      const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      // Favor mid-tone expressive hues over background greys/whites
      const lumaWeight = luma > 0.12 && luma < 0.92 ? 1 : 0.25;
      const weight = (a / 255) * (0.35 + sat * 1.65) * lumaWeight;
      rSum += r * weight;
      gSum += g * weight;
      bSum += b * weight;
      wSum += weight;
    }
    if (wSum <= 0.1) return null;
    return `#${toHex2(rSum / wSum)}${toHex2(gSum / wSum)}${toHex2(bSum / wSum)}`;
  } catch {
    return null;
  }
}

export async function probeImageBlob(blob: Blob): Promise<ProbedAvatarImage> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const animated = isAnimatedImageBytes(bytes, blob.type || "");
  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Failed to decode image"));
      img.src = url;
    });
    const dominantGlow = extractDominantGlowColor(image);
    return {
      width: image.naturalWidth || 192,
      height: image.naturalHeight || 208,
      animated,
      mime: blob.type || "image/png",
      dominantGlow,
      image,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Optimizes an uploaded static image if overly large while preserving animated GIF/WebP/APNG
 * and SVGs untouched (within the 2 MiB per-file limit).
 */
export async function prepareAvatarSlotBlob(
  file: File,
  opts?: { maxEdge?: number; preserveSpriteSheet?: boolean },
): Promise<{ blob: Blob; probed: ProbedAvatarImage }> {
  const probed = await probeImageBlob(file);
  const mime = (file.type || probed.mime).toLowerCase();

  // Keep SVG, animated images, and sprite sheets crisp & untouched when within size budget.
  if (
    mime === "image/svg+xml" ||
    probed.animated ||
    (opts?.preserveSpriteSheet && file.size <= MAX_AVATAR_FILE_BYTES)
  ) {
    if (file.size > MAX_AVATAR_FILE_BYTES) {
      throw new Error("Image exceeds 2 MiB file limit");
    }
    return { blob: file, probed };
  }

  const maxEdge = opts?.maxEdge ?? 768;
  const needsResize = Math.max(probed.width, probed.height) > maxEdge;
  if (!needsResize && file.size <= 512 * 1024) {
    return { blob: file, probed };
  }

  const scale = Math.min(1, maxEdge / Math.max(probed.width, probed.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(probed.width * scale));
  canvas.height = Math.max(1, Math.round(probed.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return { blob: file, probed };
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(probed.image, 0, 0, canvas.width, canvas.height);

  const webp = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.9));
  const png =
    webp && webp.size < file.size
      ? webp
      : await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  const chosen = png && png.size <= MAX_AVATAR_FILE_BYTES ? png : file;
  if (chosen.size > MAX_AVATAR_FILE_BYTES) {
    throw new Error("Image exceeds 2 MiB file limit after compression");
  }
  return { blob: chosen, probed };
}

/** Generates a crisp 96×104 static WebP/PNG thumbnail for compact chrome surfaces (rail/list/bubbles). */
export async function generateStaticAvatarThumb(
  img: HTMLImageElement,
  opts?: { frameMode?: CompanionAvatarFrameMode; crop?: Partial<CompanionAvatarCrop> },
): Promise<Blob | null> {
  try {
    const w = 96;
    const h = 104;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    const frameMode = opts?.frameMode ?? "cutout";
    const scale = opts?.crop?.scale ?? 1;
    const ox = ((opts?.crop?.offsetX ?? 0) / 100) * w;
    const oy = ((opts?.crop?.offsetY ?? 0) / 100) * h;

    ctx.save();
    if (frameMode === "medallion") {
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, 42, 0, Math.PI * 2);
      ctx.clip();
    } else if (frameMode === "squircle") {
      const r = 24;
      const x = 6;
      const y = 10;
      const bw = 84;
      const bh = 84;
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + bw - r, y);
      ctx.quadraticCurveTo(x + bw, y, x + bw, y + r);
      ctx.lineTo(x + bw, y + bh - r);
      ctx.quadraticCurveTo(x + bw, y + bh, x + bw - r, y + bh);
      ctx.lineTo(x + r, y + bh);
      ctx.quadraticCurveTo(x, y + bh, x, y + bh - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
      ctx.clip();
    }

    const fit =
      frameMode === "cutout"
        ? Math.min(w / Math.max(1, img.naturalWidth), h / Math.max(1, img.naturalHeight))
        : Math.max(w / Math.max(1, img.naturalWidth), h / Math.max(1, img.naturalHeight));
    const dw = img.naturalWidth * fit * scale;
    const dh = img.naturalHeight * fit * scale;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, (w - dw) / 2 + ox, (h - dh) / 2 + oy, dw, dh);
    ctx.restore();

    const webp = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.86));
    if (webp) return webp;
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  } catch {
    return null;
  }
}
