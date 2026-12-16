// Local foreground selection. Sample once at a bounded resolution, then
// reuse the same alpha mask for every frame, including blinks and turns.

import type { CompanionAvatarCrop } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import type { PortraitEyes } from "./portrait-depth.ts";

export type SubjectPoint = NonNullable<CompanionAvatarCrop["focus"]>;
export interface SubjectMask {
  url: string;
  x: number;
  y: number;
  scale: number;
}

const indexAt = (value: number, n: number) => Math.min(n - 1, Math.max(0, Math.floor(value * n)));

// The connected region around the marked face is the foreground. Closing
// small gaps first keeps outlined ears, then an outside flood preserves eyes
// and markings of other colors enclosed inside the subject.
export function selectSubject({ width: w, height: h, data }: ImageData, focus?: SubjectPoint, eyes?: PortraitEyes) {
  const length = w * h;
  const opaque = new Uint8Array(length);
  let clear = 0;
  for (let i = 0; i < length; i++) {
    if (Number(data[i * 4 + 3]) < 32) clear++;
    else opaque[i] = 1;
  }
  if (!focus && clear > length * 0.06) return opaque;
  const [u, v] =
    focus ?? (eyes ? [(eyes[0][0] + eyes[1][0]) * 0.5, (eyes[0][1] + eyes[1][1]) * 0.5 - 0.04] : [0.5, 0.37]);
  let x = indexAt(u, w),
    y = indexAt(v, h);
  // Prefer a broad color patch around the face instead of a dark line.
  if (!focus) {
    const counts = new Map<number, number>();
    let best = 0;
    for (let j = -4; j <= 4; j++) {
      for (let k = -4; k <= 4; k++) {
        const sx = indexAt(u + k * 0.026, w),
          sy = indexAt(v + j * 0.026, h),
          offset = (sy * w + sx) * 4;
        const key =
          (Number(data[offset]) >> 5) * 64 + (Number(data[offset + 1]) >> 5) * 8 + (Number(data[offset + 2]) >> 5);
        const score = (counts.get(key) ?? 0) + 1 / (3 + j * j + k * k);
        counts.set(key, score);
        if (score > best) {
          best = score;
          x = sx;
          y = sy;
        }
      }
    }
  }
  const seed = y * w + x;
  if (!opaque[seed]) return null;
  const channel = (i: number, c: number) => Number(data[i * 4 + c]);
  const raw = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    if (!opaque[i]) continue;
    const dr = channel(i, 0) - channel(seed, 0),
      dg = channel(i, 1) - channel(seed, 1),
      db = channel(i, 2) - channel(seed, 2);
    if (dr * dr + dg * dg + db * db < 85 * 85) raw[i] = 1;
  }
  const grown = new Uint8Array(length);
  const radius = Math.max(1, Math.round(Math.min(w, h) / 95));
  for (let i = 0; i < length; i++) {
    if (!raw[i]) continue;
    const px = i % w,
      py = Math.floor(i / w);
    for (let row = Math.max(0, py - radius); row <= Math.min(h - 1, py + radius); row++) {
      grown.fill(1, row * w + Math.max(0, px - radius), row * w + Math.min(w, px + radius + 1));
    }
  }
  const queue = new Int32Array(length);
  let count = 0;
  function visit(i: number, from: number, to: number) {
    if (grown[i] !== from) return;
    grown[i] = to;
    queue[count++] = i;
  }
  function fill(from: number, to: number) {
    for (let j = 0; j < count; j++) {
      const i = Number(queue[j]);
      if (i % w) visit(i - 1, from, to);
      if (i % w < w - 1) visit(i + 1, from, to);
      if (i >= w) visit(i - w, from, to);
      if (i + w < length) visit(i + w, from, to);
    }
  }
  visit(seed, 1, 2);
  fill(1, 2);
  if (count < length * 0.012 || count > length * 0.925) return null;
  for (let i = 0; i < length; i++) if (grown[i] !== 2) grown[i] = 0;
  count = 0;
  for (let i = 0; i < length; i++) if (i < w || i >= length - w || i % w === 0 || i % w === w - 1) visit(i, 0, 3);
  fill(0, 3);
  for (let i = 0; i < length; i++) grown[i] = grown[i] === 3 ? 0 : 1;
  return grown;
}

export function subjectKey(src: string, crop: CompanionAvatarCrop, eyes?: PortraitEyes) {
  // A trace and a manual seed are independent of subsequent gaze edits.
  return JSON.stringify([src, crop.outline ?? crop.focus ?? eyes ?? null]);
}

const masks = new Map<string, { src: string; task: Promise<SubjectMask | null> }>();
export function forgetSubject(src: string) {
  for (const [key, entry] of masks) if (entry.src === src) masks.delete(key);
}

export function subjectMask(src: string, crop: CompanionAvatarCrop, eyes?: PortraitEyes) {
  const key = subjectKey(src, crop, eyes);
  const cached = masks.get(key);
  if (cached) {
    masks.delete(key);
    masks.set(key, cached);
    return cached.task;
  }
  const task = buildMask(src, crop, eyes).catch(() => null);
  masks.set(key, { src, task });
  if (masks.size > 24) masks.delete(masks.keys().next().value ?? "");
  return task;
}

async function buildMask(src: string, crop: CompanionAvatarCrop, eyes?: PortraitEyes): Promise<SubjectMask | null> {
  if (!src.startsWith("blob:") && !src.startsWith("data:image/")) return null;
  const image = new Image();
  image.src = src;
  await image.decode();
  const n = 256,
    canvas = document.createElement("canvas");
  canvas.width = canvas.height = n;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || !image.naturalWidth || !image.naturalHeight) return null;
  const scale = n / Math.max(image.naturalWidth, image.naturalHeight);
  const w = Math.max(1, Math.round(scale * image.naturalWidth)),
    h = Math.max(1, Math.round(scale * image.naturalHeight));
  const dx = Math.floor((n - w) / 2),
    dy = Math.floor((n - h) / 2);
  if (crop.outline) {
    ctx.beginPath();
    for (const [x, y] of crop.outline) ctx.lineTo(dx + w * x, dy + h * y);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.drawImage(image, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h);
    const mask = selectSubject(data, crop.focus, eyes);
    if (!mask) return null;
    const pixels = ctx.createImageData(w, h);
    for (let i = 0; i < w * h; i++) pixels.data[4 * i + 3] = mask[i] ? 255 : 0;
    ctx.clearRect(0, 0, n, n);
    ctx.putImageData(pixels, dx, dy);
  }
  const pixels = ctx.getImageData(0, 0, n, n);
  let left = n,
    top = n,
    right = 0,
    bottom = 0;
  for (let i = 0; i < n * n; i++) {
    if (!pixels.data[4 * i + 3]) continue;
    const x = i % n,
      y = Math.floor(i / n);
    left = Math.min(x, left);
    right = Math.max(x, right);
    top = Math.min(y, top);
    bottom = Math.max(y, bottom);
  }
  if (right <= left || bottom <= top) return null;
  const zoom = Math.min(4, (0.9 * n) / Math.max(right - left + 1, bottom - top + 1));
  // Smooth the sampled contour without filtering any source pixels.
  const soft = document.createElement("canvas");
  soft.width = soft.height = n;
  const dest = soft.getContext("2d");
  if (!dest) return null;
  dest.filter = "blur(1px)";
  dest.drawImage(canvas, 0, 0);
  return {
    url: soft.toDataURL(),
    x: (0.5 - (left + right + 1) / (2 * n)) * zoom * 100,
    y: (0.5 - (top + bottom + 1) / (2 * n)) * zoom * 100,
    scale: zoom,
  };
}
export function useSubjectMask(src: string | undefined, crop: CompanionAvatarCrop | undefined, eyes?: PortraitEyes) {
  const request = useMemo(
    () => (src && crop?.mask === "subject" ? { key: subjectKey(src, crop, eyes), src, crop, eyes } : null),
    [src, crop, eyes],
  );
  const key = request?.key;
  const [selection, setSelection] = useState<{ key: string; mask: SubjectMask | null } | null>(null);
  useEffect(() => {
    if (!request || selection?.key === request.key) return;
    let live = true;
    void subjectMask(request.src, request.crop, request.eyes).then((mask) => {
      if (live) setSelection({ key: request.key, mask });
    });
    return () => {
      live = false;
    };
  }, [request, selection]);
  return selection && selection.key === key ? selection.mask : undefined;
}

type SubjectThumb = NonNullable<CompanionAvatarCrop["subjectThumb"]>;

// A change detector for the immutable thumb slot, never an asset or authorization key.
export function selectionTag(crop: CompanionAvatarCrop, eyes?: PortraitEyes) {
  const selection = subjectKey("", crop, eyes);
  let tag = 2166136261;
  for (let i = 0; i < selection.length; i++) tag = Math.imul(tag ^ selection.charCodeAt(i), 16777619);
  return (tag >>> 0).toString(16).padStart(8, "0");
}

export function preparedSubject(crop: CompanionAvatarCrop, eyes?: PortraitEyes) {
  const thumb = crop.subjectThumb;
  if (crop.mask !== "subject" || !thumb || thumb.selection !== selectionTag(crop, eyes)) return null;
  if (!eyes) return { eyes: undefined };
  const [x, y, w, h] = thumb.rect;
  const projected: PortraitEyes = [
    [x + w * eyes[0][0], y + h * eyes[0][1]],
    [x + w * eyes[1][0], y + h * eyes[1][1]],
  ];
  return { eyes: projected.every((point) => point.every((v) => v >= 0 && v <= 1)) ? projected : undefined };
}

/** Apply the same centered transform as the live editor. Scale/pan stay
 * editable. All viewing clients can use this single bounded alpha texture. */
export async function bakeSubject(
  image: HTMLImageElement,
  mask: SubjectMask,
  crop: CompanionAvatarCrop,
  eyes?: PortraitEyes,
) {
  try {
    const alpha = new Image();
    alpha.src = mask.url;
    await alpha.decode();
    const max = Math.max(image.naturalWidth, image.naturalHeight);
    if (!max) return null;
    const w = (image.naturalWidth / max) * mask.scale,
      h = (image.naturalHeight / max) * mask.scale;
    const x = 0.5 + mask.x / 100 - w / 2,
      y = 0.5 + mask.y / 100 - h / 2;
    const info: SubjectThumb = { version: 1, selection: selectionTag(crop, eyes), rect: [x, y, w, h] };
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const edge = Math.max(96, Math.min(384, Math.round(max / mask.scale)));
    for (const n of [edge, Math.min(224, edge)]) {
      canvas.width = canvas.height = n;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(image, x * n, y * n, w * n, h * n);
      ctx.globalCompositeOperation = "destination-in";
      ctx.drawImage(
        alpha,
        (0.5 + mask.x / 100 - mask.scale / 2) * n,
        (0.5 + mask.y / 100 - mask.scale / 2) * n,
        n * mask.scale,
        n * mask.scale,
      );
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.93));
      if (blob?.size && blob.size <= 160 * 1024) return { info, blob };
      if (n <= 224) break;
    }
  } catch {
    // Keep the source and the standard thumbnail when alpha encoding fails.
  }
  return null;
}
