import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { probeImageDimensionsFromBytes, StudioPointingHand, studioHandFrame } from "@ramulus/core";
import { encode, type MediaJob } from "./media.ts";

// Only the stock pointing hand. Never query the live cursor, another
// application's artwork or the screen. No Apple Events or user arguments.
const standardHand = `
ObjC.import("AppKit");
function run() {
  $.NSApplication.sharedApplication;
  const cursor=$.NSCursor.pointingHandCursor, image=cursor.image;
  const reps=image.representations;
  let best;
  for(let i=0;i<reps.count;i++){
    const rep=reps.objectAtIndex(i);
    if(!rep.isKindOfClass($.NSBitmapImageRep.class)) continue;
    if(!best || +rep.pixelsWide > +best.pixelsWide) best=rep;
  }
  if(!best) return "";
  const png=best.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.alloc.init);
  return JSON.stringify({
    png:ObjC.unwrap(png.base64EncodedStringWithOptions(0)),
    x:cursor.hotSpot.x/image.size.width,
    y:cursor.hotSpot.y/image.size.height,
    width:+best.pixelsWide,height:+best.pixelsHigh
  });
}
`;

async function readHand() {
  const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-l", "JavaScript", "-e", standardHand], {
    timeout: 2500,
    maxBuffer: 100_000,
    killSignal: "SIGKILL",
  });
  const hand = StudioPointingHand.parse(JSON.parse(stdout));
  const size = probeImageDimensionsFromBytes(Buffer.from(hand.png, "base64"), "image/png");
  return size?.width === hand.width && size.height === hand.height ? hand : undefined;
}

// Keep a single immutable snapshot for previews and exports in this Host.
// A missing graphical session or unsupported representation uses the built-in hand.
let cached: Promise<StudioPointingHand | undefined> | undefined;
export function pointingHand() {
  if (process.platform !== "darwin") return undefined;
  cached ??= readHand().catch(() => undefined);
  return cached;
}

export async function handTexture(job: MediaJob, size: number) {
  const hand = await pointingHand();
  if (!hand) return;
  job.signal?.throwIfAborted();
  try {
    return await rasterize(job, hand, size);
  } catch {
    // Optional PNG decoding must not turn a usable recording into a failed export.
    job.signal?.throwIfAborted();
    return undefined;
  }
}

async function rasterize(job: MediaJob, hand: StudioPointingHand, size: number) {
  const { width, height, x, y } = studioHandFrame(hand, size);
  const input = join(job.cwd, "hand.png"),
    output = join(job.cwd, "hand.rgba");
  await writeFile(input, Buffer.from(hand.png, "base64"), { mode: 0o600 });
  await encode(job, [
    "-protocol_whitelist",
    "file",
    "-f",
    "png_pipe",
    "-max_pixels",
    "262144",
    "-i",
    input,
    "-vf",
    `format=gbrap,premultiply=inplace=1,scale=${width}:${height}:flags=lanczos,unpremultiply=inplace=1,format=rgba`,
    "-frames:v",
    "1",
    "-threads",
    "1",
    "-f",
    "rawvideo",
    output,
  ]);
  const pixels = await readFile(output, { signal: job.signal });
  if (pixels.length !== width * height * 4) throw new Error("studio_invalid_media");
  return { width, height, x, y, pixels };
}
