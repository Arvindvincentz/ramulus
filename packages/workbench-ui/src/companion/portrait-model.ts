// Geometry and textures are immutable. Each mounted portrait owns only its
// output buffer, expression and pose. Retire derived data with the scoped URL.
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";
import { isAnimatedImageBytes } from "./companion-image-tools.ts";
import { modelPortrait, type PortraitEyes, portraitFit } from "./portrait-depth.ts";
import { modelInkFace } from "./portrait-ink.ts";
import { forgetSubject } from "./portrait-subject.ts";

type Model = {
  illustrated: boolean;
  draw: NonNullable<ReturnType<typeof modelInkFace>>;
};
interface ModelEntry {
  source: string;
  cost: number;
  task: Promise<Model | null>;
}

const formats = new Map<string, Promise<boolean>>();
const models = new Map<string, ModelEntry>();
let reserved = 0;
function drop(key: string, entry: ModelEntry) {
  if (models.get(key) !== entry) return;
  models.delete(key);
  reserved -= entry.cost;
}

export function forgetPortrait(src: string) {
  formats.delete(src);
  forgetSubject(src);
  for (const [key, entry] of models) if (entry.source === src) drop(key, entry);
}
mediaUrlPool.onDrop(forgetPortrait);

async function probe(src: string) {
  const blob = await (await fetch(src)).blob();
  if (!/^image\/(png|jpeg|webp)$/i.test(blob.type)) return false;
  return !isAnimatedImageBytes(new Uint8Array(await blob.slice(0, 512).arrayBuffer()), blob.type);
}

export function canModelPortrait(url: string): Promise<boolean> {
  if (!url.startsWith("blob:") && !url.startsWith("data:image/")) return Promise.resolve(false);
  // Inline legacy photos can be large. Do not keep their data URLs alive.
  if (!url.startsWith("blob:")) return probe(url).catch(() => false);
  const hit = formats.get(url);
  if (hit) return hit;
  const task = probe(url).catch(() => {
    if (formats.get(url) === task) formats.delete(url);
    return false;
  });
  formats.set(url, task);
  if (formats.size > 48) formats.delete(formats.keys().next().value ?? "");
  return task;
}

interface Source {
  src?: string | undefined;
  preset?: string | undefined;
  head?: Element | null | undefined;
  size: number;
  cover: boolean;
  eyes?: PortraitEyes | undefined;
}

async function compile({ src, head, size: n, cover, eyes }: Source): Promise<Model | null> {
  const img = new Image();
  if (src !== undefined) {
    if (!(await canModelPortrait(src))) return null;
    img.src = src;
  } else {
    if (!(head instanceof SVGSVGElement)) return null;
    const copy = head.cloneNode(true) as SVGSVGElement;
    copy.setAttribute("width", String(n));
    copy.setAttribute("height", String(n));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
  }
  await img.decode();
  if (!img.naturalWidth || !img.naturalHeight) return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = n;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const fit = portraitFit(img.naturalWidth, img.naturalHeight, n, cover);
  ctx.drawImage(img, fit.x, fit.y, fit.w, fit.h);
  const pixels = ctx.getImageData(0, 0, n, n);
  const ink = eyes ? modelInkFace(pixels, fit, eyes) : null;
  return { illustrated: !!ink, draw: ink ?? modelPortrait(pixels, fit, eyes, src === undefined) };
}

export function portraitModel(input: Source) {
  const source = input.src ?? input.preset;
  if (!source || source.startsWith("data:")) return compile(input).catch(() => null);
  const key = JSON.stringify([source, input.size, input.cover, input.eyes]);
  const hit = models.get(key);
  if (hit) {
    models.delete(key);
    models.set(key, hit);
    return hit.task;
  }

  // Conservative upper bound for the retained typed arrays (texture, plate,
  // depth, normals, iris weights). Pending work counts toward the budget too.
  const cost = input.size ** 2 * (input.eyes ? 28 : 10);
  const entry: ModelEntry = { source, cost, task: compile(input).catch(() => null) };
  models.set(key, entry);
  reserved += cost;
  const budget = (window.innerWidth < 720 ? 4 : 10) * 1024 * 1024;
  for (const [id, old] of models) {
    if (reserved <= budget && models.size <= 24) break;
    drop(id, old);
  }
  void entry.task.then((result) => {
    if (!result) drop(key, entry);
  });
  return entry.task;
}
