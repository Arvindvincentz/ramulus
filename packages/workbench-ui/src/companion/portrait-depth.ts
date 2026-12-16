import type { CompanionLayeredSvgPivots } from "@ramulus/core";
import type { HeadPose } from "./companion-attention.ts";

export type PortraitEyes = NonNullable<CompanionLayeredSvgPivots["portraitEyes"]>;

export function portraitFit(width: number, height: number, size: number, cover: boolean) {
  const ratio = size / (cover ? Math.min(width, height) : Math.max(width, height));
  const w = width * ratio;
  const h = height * ratio;
  return { x: (size - w) / 2, y: (size - h) / 2, w, h };
}

export function bilinearSampler(data: Uint8ClampedArray, n: number) {
  const strideRGBA = 4 * n;
  // Indices are bounded by the last 2x2 texture cell before sampling.
  return function sample(offset: number, fx: number, fy: number) {
    const a = Number(data[offset]);
    const b = Number(data[offset + 4]);
    const c = Number(data[offset + strideRGBA]);
    const d = Number(data[offset + strideRGBA + 4]);
    const top = a + (b - a) * fx;
    return top + (c + (d - c) * fx - top) * fy;
  };
}

// The input is a front view. Build a shallow relief with a rounded silhouette,
// a raised muzzle between/below the eyes and soft, local pupil weights. Keep
// the texture fixed at the frame edge so the turn never reveals a blank strip.
export function modelPortrait(
  image: ImageData,
  fit: ReturnType<typeof portraitFit>,
  eyes?: PortraitEyes,
  sculpted = false,
) {
  const { data, width: n } = image;
  const count = n * n;
  const z = new Float32Array(count);
  const startX = new Uint16Array(n).fill(n);
  const endX = new Uint16Array(n);
  const pupil = eyes ? new Float32Array(count) : null;
  const left = eyes?.[0];
  const right = eyes?.[1];
  const span = left && right ? Math.hypot((right[0] - left[0]) * fit.w, (right[1] - left[1]) * fit.h) : 0;
  const cx = left && right ? fit.x + ((left[0] + right[0]) / 2) * fit.w : n / 2;
  const cy = left && right ? fit.y + ((left[1] + right[1]) / 2) * fit.h + span * 0.22 : n * (sculpted ? 0.56 : 0.5);
  const radius = span ? Math.min(n * 0.72, Math.max(n * 0.24, span * 1.55)) : n * (sculpted ? 0.405 : 0.52);
  // Summed alpha lets fine cutouts and disconnected details taper toward the edge.
  const stride = n + 1;
  const alpha = new Float32Array(stride * stride);
  for (let y = 0; y < n; y++) {
    let row = 0;
    for (let x = 0; x < n; x++) {
      row += (data[(y * n + x) * 4 + 3] ?? 0) / 255;
      alpha[(y + 1) * stride + x + 1] = row + (alpha[y * stride + x + 1] ?? 0);
    }
  }
  const blur = Math.max(1, Math.round(n / (sculpted ? 14 : 9)));
  for (let y = 0; y < n; y++) {
    const top = Math.max(0, y - blur) * stride;
    const bottom = Math.min(n, y + blur) * stride;
    for (let x = 0; x < n; x++) {
      const a = Math.max(0, x - blur);
      const b = Math.min(n, x + blur);
      const coverage =
        ((alpha[bottom + b] ?? 0) - (alpha[top + b] ?? 0) - (alpha[bottom + a] ?? 0) + (alpha[top + a] ?? 0)) /
        (4 * blur * blur);
      const dx = (x - cx) / radius;
      const dy = (y - cy) / (radius * (sculpted ? 0.94 : 1.08));
      const dome = Math.max(0, 1 - dx * dx - dy * dy);
      const edge = Math.min(x, y, n - 1 - x, n - 1 - y) / (n * 0.18);
      const i = y * n + x;
      // Species artwork uses a deeper, broader cranium, ending just behind
      // the independently articulated eyes and muzzle at 0.17 and 0.19.
      z[i] = sculpted
        ? n * 0.18 * dome ** 0.65 * coverage
        : radius * (0.34 * dome ** 2 + 0.09 * dome ** 6) * coverage * Math.min(1, edge);
      if (eyes && pupil && span > 0) {
        for (const [u, v] of eyes) {
          const r2 = ((x - fit.x - u * fit.w) / (span * 0.3)) ** 2 + ((y - fit.y - v * fit.h) / (span * 0.23)) ** 2;
          if (r2 < 1) pupil[i] = Math.min(span * 0.048, n * 0.02) * (1 - r2) ** 2;
        }
      }
      if (z[i] || pupil?.[i]) {
        if (startX[y] === n) startX[y] = x;
        endX[y] = x + 1;
      }
    }
  }

  const sample = bilinearSampler(data, n);
  let x0 = n,
    y0 = n,
    x1 = 0,
    y1 = 0;
  for (let y = 0; y < n; y++) {
    if (!endX[y]) continue;
    y0 = Math.min(y0, y);
    y1 = y + 1;
    x0 = Math.min(x0, Number(startX[y]));
    x1 = Math.max(x1, Number(endX[y]));
  }
  const dirty = [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)] as const;

  // The frame itself rotates in CSS. Project depth onto its local plane,
  // inverse-sample the texture with bilinear filtering and relight the normals.
  // All working storage is allocated once, never on the animation path.
  return (out: ImageData, { head, eyes: gaze }: HeadPose) => {
    const tx = Math.tan((head.x * Math.PI) / (sculpted ? 12 : 15));
    const ty = Math.tan((head.y * Math.PI) / (sculpted ? 15 : 18));
    const pixels = out.data;
    const lx = (sculpted ? 0.09 : 0.065) + tx * 0.44;
    const ly = (sculpted ? 0.14 : 0.085) + ty * 0.44;
    // Copy the unchanged border in one native pass. Only the relief and
    // pupil footprints need projection, including for a transparent cutout.
    pixels.set(data);
    for (let y = y0; y < y1; y++) {
      const limit = endX[y] ?? 0;
      for (let x = startX[y] ?? n; x < limit; x++) {
        const i = y * n + x;
        const depth = Number(z[i]);
        const j = Math.round(y - depth * ty) * n + Math.round(x - depth * tx);
        const height = z[j] ?? depth;
        const iris = pupil?.[j] ?? 0;
        const u = Math.min(n - 1, Math.max(0, x - height * tx - iris * gaze.x));
        const v = Math.min(n - 1, Math.max(0, y - height * ty - iris * gaze.y));
        const lo = Math.min(u | 0, n - 2);
        const hi = Math.min(v | 0, n - 2);
        const fx = u - lo;
        const fy = v - hi;
        const start = (hi * n + lo) * 4;
        const nx = ((z[j - 1] ?? height) - (z[j + 1] ?? height)) * 0.5;
        const ny = ((z[j - n] ?? height) - (z[j + n] ?? height)) * 0.5;
        const light = Math.max(0.82, Math.min(1.22, 1 - nx * lx - ny * ly));
        const gain = light > 1 ? 2 - light : light;
        const lift = light > 1 ? 255 * (light - 1) : 0;
        const offset = 4 * i;
        pixels[offset] = sample(start, fx, fy) * gain + lift;
        pixels[offset + 1] = sample(start + 1, fx, fy) * gain + lift;
        pixels[offset + 2] = sample(start + 2, fx, fy) * gain + lift;
        pixels[offset + 3] = sample(start + 3, fx, fy);
      }
    }
    return dirty;
  };
}
