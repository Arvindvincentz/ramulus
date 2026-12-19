import { spawn } from "node:child_process";

// The preview uses the same local Vision model as export. This worker only
// receives fixed-size, zero-padded thumbnails. No camera or filesystem access.
const bytes = 131072;
const size = 160;
const program = `
ObjC.import("Vision");
ObjC.import("CoreImage");
ObjC.import("CoreGraphics");
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  const options = $.NSDictionary.alloc.init;
  const context = $.CIContext.contextWithOptions(options);
  const request = $.VNGeneratePersonSegmentationRequest.alloc.init;
  // JXA can omit the enum symbols. Assigning undefined silently selects
  // accurate (0). Use Vision's balanced (1) for video without losing detail.
  request.qualityLevel = $.VNGeneratePersonSegmentationRequestQualityLevelBalanced ?? 1;
  const requests = $.NSArray.arrayWithObject(request);
  const mask = $.NSMutableData.dataWithLength(${size * size});
  for (;;) {
    const data = $.NSMutableData.alloc.init;
    while (data.length < ${bytes}) {
      const chunk = input.readDataOfLength(${bytes} - data.length);
      if (!+chunk.length) return;
      data.appendData(chunk);
    }
    const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(data, options);
    if (!handler.performRequestsError(requests, null)) throw Error("portrait");
    const ci = $.CIImage.imageWithCVPixelBuffer(request.results.firstObject.pixelBuffer);
    const scale = $.CGAffineTransformMakeScale(${size}/ci.extent.size.width, ${size}/ci.extent.size.height);
    context.renderToBitmapRowBytesBoundsFormatColorSpace(ci.imageByApplyingTransform(scale), mask.mutableBytes,
      ${size}, $.CGRectMake(0, 0, ${size}, ${size}), $.kCIFormatL8, null);
    output.writeData(mask);
  }
}`;

export function previewMatte(onMask: (mask: Uint8Array | null) => void) {
  const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", program], { stdio: ["pipe", "pipe", "ignore"] });
  let stopped = false;
  let next = 0;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let received = 0;
  const plane = new Uint8Array(size * size);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(pending);
    child.kill();
  };
  const fail = () => {
    if (stopped) return;
    stop();
    onMask(null);
  };
  child.once("error", fail);
  child.once("exit", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stdout.on("data", (chunk: Buffer) => {
    if (stopped) return;
    if (!pending || received + chunk.length > plane.length) return fail();
    plane.set(chunk, received);
    received += chunk.length;
    if (received !== plane.length) return;
    received = 0;
    clearTimeout(pending);
    pending = undefined;
    onMask(plane);
  });
  return {
    offer(frame: ArrayBuffer) {
      if (stopped || pending || frame.byteLength > bytes || Date.now() < next) return;
      // The direct sender already samples. Cap the JPEG fallback too, but
      // leave room for IPC jitter and never queue behind a busy prediction.
      next = Date.now() + 33;
      pending = setTimeout(fail, 10000);
      const jpeg = Buffer.alloc(bytes);
      jpeg.set(new Uint8Array(frame));
      child.stdin.write(jpeg);
    },
    stop,
  };
}
