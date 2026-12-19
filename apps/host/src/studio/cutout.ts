import { spawn } from "node:child_process";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileInput, type MediaJob } from "./media.ts";

// Use Apple's on-device person segmentation through the system JavaScript
// bridge. No compiler, model download, Apple Events or device access. This
// program sees only uniformly sized BMP frames on stdin and emits a sequence
// of gray masks. The request is stateful, so never share it across clips.
const segmentPerson = `
ObjC.import("CoreGraphics");
ObjC.import("Vision");
ObjC.import("CoreImage");
function run() {
  const req = $.VNGeneratePersonSegmentationRequest.alloc.init;
  // Match the preview even when JXA omits the Vision enum symbols.
  req.qualityLevel = $.VNGeneratePersonSegmentationRequestQualityLevelBalanced ?? 1;
  const tasks = $.NSArray.arrayWithObject(req);
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const out = $.NSFileHandle.fileHandleWithStandardOutput;
  const context = $.CIContext.contextWithOptions($.NSDictionary.alloc.init);
  const plane = $.NSMutableData.dataWithLength(320 * 320);
  const bytes = 320 * 320 * 3 + 54;
  for (;;) {
    const data = $.NSMutableData.alloc.init;
    while (data.length < bytes) {
      const chunk = input.readDataOfLength(bytes - data.length);
      if (+chunk.length === 0) break;
      data.appendData(chunk);
    }
    if (+data.length === 0) break;
    if (+data.length !== bytes) throw Error("truncated");
    const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(data, $.NSDictionary.alloc.init);
    if (!handler.performRequestsError(tasks, null)) throw Error("prediction");
    const ci = $.CIImage.imageWithCVPixelBuffer(req.results.firstObject.pixelBuffer);
    const transform = $.CGAffineTransformMakeScale(320 / ci.extent.size.width, 320 / ci.extent.size.height);
    const mask = ci.imageByApplyingTransform(transform);
    context.renderToBitmapRowBytesBoundsFormatColorSpace(mask, plane.mutableBytes, 320,
      $.CGRectMake(0, 0, 320, 320), $.kCIFormatL8, null);
    out.writeData(plane);
  }
}
`;

export async function personMatte(
  job: MediaJob,
  camera: string,
  startMs: number,
  rate: number,
  fps: number,
  frames: number,
) {
  if (process.platform !== "darwin") return undefined;
  job.signal?.throwIfAborted();
  const path = join(job.cwd, "person.mkv");
  const results: Promise<void>[] = [];
  function start(cmd: string, args: string[]) {
    const child = spawn(cmd, args, { cwd: job.cwd, timeout: 15 * 60_000, killSignal: "SIGKILL", signal: job.signal });
    results.push(
      new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("studio_cutout_failed"))));
      }),
    );
    child.stderr.resume();
    return child;
  }
  const base = ["-v", "error", "-nostdin", "-y", "-threads", "2", "-filter_threads", "1"];
  const read = start("ffmpeg", [
    ...base,
    ...fileInput,
    "-ss",
    String(startMs / 1000),
    "-noaccurate_seek",
    "-i",
    camera,
    "-map",
    "0:v:0",
    "-vf",
    `settb=AVTB,setpts=PTS/${rate},fps=${fps}:start_time=0,scale=320:320:force_original_aspect_ratio=increase,crop=320:320`,
    "-frames:v",
    String(frames),
    "-pix_fmt",
    "bgr24",
    "-c:v",
    "bmp",
    "-f",
    "image2pipe",
    "pipe:1",
  ]);
  const predict = start("/usr/bin/osascript", ["-l", "JavaScript", "-e", segmentPerson]);
  const write = start("ffmpeg", [
    ...base,
    "-f",
    "rawvideo",
    "-video_size",
    "320x320",
    "-pixel_format",
    "gray",
    "-framerate",
    String(fps),
    "-i",
    "pipe:0",
    "-c:v",
    "ffv1",
    "-threads",
    "2",
    path,
  ]);
  // Keep memory bounded and avoid writing unmasked intermediate images.
  let hasSubject = false;
  predict.stdout.on("data", (chunk: Buffer) => {
    if (!hasSubject && chunk.some((pixel) => pixel > 127)) hasSubject = true;
  });
  read.stdin.end();
  write.stdout.resume();
  results.push(pipeline(read.stdout, predict.stdin), pipeline(predict.stdout, write.stdin));
  try {
    await Promise.all(results);
    return hasSubject ? path : undefined;
  } catch {
    for (const child of [read, predict, write]) child.kill("SIGKILL");
    await Promise.allSettled(results);
    job.signal?.throwIfAborted();
    return undefined;
  }
}
