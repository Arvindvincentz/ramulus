// A pair of uniform ink shapes on a single painted surface can move independently
// of the rest of a scene. Ambiguous marks keep the normal portrait relief.
import type { HeadPose } from "./companion-attention.ts";
import { bilinearSampler, type PortraitEyes, type portraitFit } from "./portrait-depth.ts";

interface Point {
  x: number;
  y: number;
}

const clamp = (value: number) => Math.max(0, Math.min(1, value));

function sampleEye(image: ImageData, center: Point, span: number) {
  const { data, width: n } = image;
  const radius = span * 0.28;
  if (Math.min(center.x, center.y, n - 1 - center.x, n - 1 - center.y) < radius + 1) return null;
  const at = (x: number, y: number) => 4 * (Math.round(center.y + y) * n + Math.round(center.x + x));
  const sample = (i: number) => [Number(data[i]), Number(data[i + 1]), Number(data[i + 2])];
  const core = sample(at(0, 0));
  const ring: number[][] = [];
  // Require a uniform dark core and a continuous pale ring. Outlines,
  // occluded eyes and textured portraits should keep the ordinary relief.
  for (let k = 0; k < 20; k++) {
    const angle = (k * Math.PI) / 10;
    const dx = Math.cos(angle) * radius,
      dy = Math.sin(angle) * radius;
    const i = at(dx, dy);
    if (data[i + 3] !== 255 || data[at(dx * 0.27, dy * 0.27) + 3] !== 255) return null;
    const inner = sample(at(dx * 0.27, dy * 0.27));
    if (inner.some((v, c) => Math.abs(v - Number(core[c])) > 30)) return null;
    ring.push(sample(i));
  }
  const fill = core.map((_, c) => ring.reduce((sum, p) => sum + Number(p[c]), 0) / ring.length);
  if (ring.some((p) => p.some((v, c) => Math.abs(v - Number(fill[c])) > 32))) return null;
  const contrast = fill.reduce((sum, v, c) => sum + v - Number(core[c]), 0) / 3;
  if (contrast < 52) return null;
  return { ...center, fill, contrast };
}

export function modelInkFace(image: ImageData, fit: ReturnType<typeof portraitFit>, marks: PortraitEyes) {
  const { data, width: n } = image;
  const point = ([x, y]: [number, number]) => ({ x: fit.x + fit.w * x - 0.5, y: fit.y + fit.h * y - 0.5 });
  const a = point(marks[0]),
    b = point(marks[1]);
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const span = Math.hypot(dx, dy);
  if (span < 16 || Math.abs(dy) > Math.abs(dx)) return null;
  const left = sampleEye(image, dx > 0 ? a : b, span);
  const right = sampleEye(image, dx > 0 ? b : a, span);
  if (!left || !right || left.fill.some((v, c) => Math.abs(v - Number(right.fill[c])) > 30)) return null;

  const cos = Math.abs(dx) / span,
    sin = (dy * Math.sign(dx)) / span;
  const cx = (left.x + right.x) * 0.5,
    cy = (left.y + right.y) * 0.5;
  const plate = data.slice();
  const opacity = new Float32Array(n * n);
  const radius = span * 0.28;
  for (const eye of [left, right]) {
    const level = eye.fill.reduce((s, v) => s + v, 0) / 3;
    let area = 0;
    for (let y = Math.ceil(eye.y - radius); y <= eye.y + radius; y++) {
      for (let x = Math.ceil(eye.x - radius); x <= eye.x + radius; x++) {
        const d = Math.hypot(x - eye.x, y - eye.y) / radius;
        if (d > 1) continue;
        const i = y * n + x,
          j = i * 4;
        if (data[j + 3] !== 255) return null;
        const ink = (level - (Number(data[j]) + Number(data[j + 1]) + Number(data[j + 2])) / 3) / eye.contrast;
        if (d > 0.95 && ink > 0.32) return null;
        // Inpaint slightly beyond the ink. JPEG chroma fringes extend into
        // apparently bright pixels and otherwise leave a ring during blinks.
        const mix = clamp((1 - d) * 12);
        if (ink > 0.5) area++;
        opacity[i] = mix * clamp((ink - 0.045) * 6);
        for (let c = 0; c < 3; c++) plate[j + c] = Number(data[j + c]) * (1 - mix) + Number(eye.fill[c]) * mix;
      }
    }
    if (area < span * span * 0.028 || area > span * span * 0.17) return null;
  }

  // A soft key light follows the normal of the rounded face. Its contribution
  // fades to zero at the paint boundary, so props and the backdrop stay put.
  const normals = new Float32Array(n * n * 2);
  const depth = new Float32Array(n * n);
  const sample = bilinearSampler(plate, n);
  const stride = n + 1;
  const material = new Float32Array(stride * stride);
  const fill = left.fill.map((v, c) => (v + Number(right.fill[c])) / 2);
  const x0 = Math.max(0, Math.floor(cx - span * 1.3)),
    x1 = Math.min(n, Math.ceil(cx + span * 1.3));
  const y0 = Math.max(0, Math.floor(cy - span * 1.25)),
    y1 = Math.min(n, Math.ceil(cy + span));
  for (let y = y0; y < y1; y++) {
    let row = 0;
    for (let x = x0; x < x1; x++) {
      const u = (x - cx) / span,
        v = (y - cy) / span;
      const i = y * n + x;
      let distance = 0;
      for (let c = 0; c < 3; c++) distance += (Number(plate[i * 4 + c]) - Number(fill[c])) ** 2;
      const paint = clamp(1 - distance / 2200);
      row += paint;
      material[(y + 1) * stride + x + 1] = row + Number(material[y * stride + x + 1]);
      const below = -u * sin + v * cos;
      const mask = paint * clamp(1 - u * u - v * v) * clamp((0.36 - below) / 0.2);
      normals[2 * i] = u * mask;
      normals[2 * i + 1] = v * mask;
    }
  }

  // Project a shallow forehead and cheeks in eye-line coordinates. A
  // neighborhood of matching paint carries the contours along, while
  // the lower face falls off quickly at potential foreground occlusions.
  // Restrict each pass to paint that can move, including both eyes over
  // their whole travel. The canvas border and stationary props are drawn once.
  const first = new Uint16Array(n).fill(n);
  const end = new Uint16Array(n);
  const eyeMargin = Math.ceil(span * 0.45) + 1;
  let start = Math.max(0, Math.floor(Math.min(left.y, right.y) - eyeMargin)),
    stop = Math.min(n, Math.ceil(Math.max(left.y, right.y) + eyeMargin + 1));
  const r = Math.max(1, Math.round(span * 0.21));
  for (let y = y0; y < y1; y++) {
    const top = Math.max(y0, y - r) * stride,
      bottom = Math.min(y1, y + r) * stride;
    for (let x = x0; x < x1; x++) {
      const u = ((x - cx) * cos + (y - cy) * sin) / span;
      const v = (-(x - cx) * sin + (y - cy) * cos) / span;
      const dome = clamp(1 - (u / 1.3) ** 2 - (v / (v > 0 ? 0.36 : 1.1)) ** 2);
      const l = Math.max(x0, x - r),
        h = Math.min(x1, x + r);
      const cover =
        (Number(material[bottom + h]) -
          Number(material[bottom + l]) -
          Number(material[top + h]) +
          Number(material[top + l])) /
        (4 * r * r);
      const i = y * n + x;
      depth[i] = 0.29 * span * dome * dome * clamp(cover * 1.7);
      if (depth[i] || normals[2 * i] || normals[2 * i + 1]) {
        if (first[y] === n) first[y] = x;
        end[y] = x + 1;
        start = Math.min(start, y);
        stop = Math.max(stop, y + 1);
      }
    }
  }

  function drawEye(out: Uint8ClampedArray, eye: Point, side: number, pose: HeadPose, closed: number, smile: boolean) {
    const { head, eyes } = pose;
    // Project the two centers about the tilted eye line, then let the eyes
    // lead the head. Preserve the original ink texture and relative sizes.
    const yaw = head.x * 0.22;
    const offset = side * (Math.cos(yaw) - 1) * span * 0.5;
    const xCenter = eye.x + span * (0.044 * head.x + 0.057 * eyes.x) + cos * offset;
    const yCenter = eye.y + span * (0.033 * head.y + 0.034 * eyes.y) + sin * offset;
    const width = 1 - 0.08 * side * head.x;
    const opening = 1 - 0.88 * closed;
    const extent = radius * 1.15;
    for (let y = Math.max(0, Math.ceil(yCenter - extent)); y <= Math.min(n - 1, yCenter + extent); y++) {
      for (let x = Math.max(0, Math.ceil(xCenter - extent)); x <= Math.min(n - 1, xCenter + extent); x++) {
        const u = ((x - xCenter) * cos + (y - yCenter) * sin) / width;
        const arc = (0.035 * span - (1.9 * u * u) / span) * closed * (smile ? -1 : 1);
        const v = ((y - yCenter) * cos - (x - xCenter) * sin - arc) / opening;
        if (u * u + v * v > radius * radius) continue;
        const sx = eye.x + cos * u - sin * v,
          sy = eye.y + sin * u + cos * v;
        const px = Math.floor(sx),
          py = Math.floor(sy),
          fx = sx - px,
          fy = sy - py;
        const from = py * n + px,
          to = (y * n + x) * 4;
        const w0 = (1 - fx) * (1 - fy) * Number(opacity[from]),
          w1 = fx * (1 - fy) * Number(opacity[from + 1]);
        const w2 = (1 - fx) * fy * Number(opacity[from + n]),
          w3 = fx * fy * Number(opacity[from + n + 1]);
        const background = 1 - w0 - w1 - w2 - w3;
        if (background === 1) continue;
        for (let c = 0; c < 3; c++) {
          const p = from * 4 + c;
          out[to + c] =
            Number(out[to + c]) * background +
            Number(data[p]) * w0 +
            Number(data[p + 4]) * w1 +
            Number(data[p + 4 * n]) * w2 +
            Number(data[p + 4 * n + 4]) * w3;
        }
      }
    }
  }
  const dirty = [x0, start, x1 - x0, stop - start] as const;
  return (out: ImageData, pose: HeadPose, closed = 0, smile = false) => {
    const pixels = out.data;
    pixels.set(plate);
    const tx = Math.sin(pose.head.x * 0.22),
      ty = Math.sin(pose.head.y * 0.16);
    if (tx || ty)
      for (let y = start; y < stop; y++) {
        const limit = Number(end[y]);
        for (let x = Number(first[y]); x < limit; x++) {
          const i = y * n + x;
          const light = 1 - 0.27 * (Number(normals[2 * i]) * pose.head.x + Number(normals[2 * i + 1]) * pose.head.y);
          const z = Number(depth[i]);
          if (light === 1 && !z) continue;
          const u = Math.max(0, Math.min(n - 1, x - z * tx)),
            v = Math.max(0, Math.min(n - 1, y - z * ty));
          const sx = Math.min(n - 2, Math.floor(u)),
            sy = Math.min(n - 2, Math.floor(v));
          const start = 4 * (sy * n + sx);
          for (let c = 0; c < 3; c++) pixels[4 * i + c] = sample(start + c, u - sx, v - sy) * light;
        }
      }
    drawEye(pixels, left, -1, pose, closed, smile);
    drawEye(pixels, right, 1, pose, closed, smile);
    return dirty;
  };
}
