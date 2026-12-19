// The recorder consumes the original MediaStream. This sink only owns the
// floating preview and can drop frames without stalling the recording.
type Bridge = {
  previewFrame?(frame: ArrayBuffer, maskOnly?: boolean): void;
  directPreview?: boolean;
};

function draw(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, video: HTMLVideoElement) {
  const factor = Math.max(ctx.canvas.width / video.videoWidth, ctx.canvas.height / video.videoHeight);
  const w = video.videoWidth * factor,
    h = video.videoHeight * factor;
  ctx.drawImage(video, (ctx.canvas.width - w) / 2, (ctx.canvas.height - h) / 2, w, h);
}

export function startPreview(video: HTMLVideoElement, portrait: () => boolean, failed: () => void) {
  const bridge = (window as Window & { ramulusStudio?: Bridge }).ramulusStudio;
  const session = bridge?.directPreview ? crypto.randomUUID?.() : undefined;
  const waitUntil = session ? performance.now() + 300 : 0;
  let closed = false;
  let port: MessagePort | undefined;
  let connecting = !!session;
  let surface: OffscreenCanvas | undefined;
  const pending: number[] = [];
  let encoding = false;
  let nextMask = 0;
  let jpeg: HTMLCanvasElement | undefined;
  let callback: number | undefined;
  const videoClock = typeof video.requestVideoFrameCallback === "function";
  const disconnect = () => {
    port?.close();
    port = undefined;
    surface = undefined;
    pending.length = 0;
  };
  const connect = (event: MessageEvent) => {
    if (event.source !== window || event.data?.studioPreview !== session || !event.ports[0]) return;
    window.removeEventListener("message", connect);
    connecting = false;
    const channel = event.ports[0];
    port = channel;
    channel.onmessageerror = disconnect;
    channel.onmessage = ({ data }) => {
      if (data === "painted") pending.shift();
      else disconnect();
    };
  };
  // Only cutout samples and the compatibility path need a CPU-readable
  // thumbnail. Never queue a second encode behind the first one.
  function sample(maskOnly: boolean) {
    if (encoding) return;
    const size = maskOnly ? 256 : 360;
    jpeg ??= document.createElement("canvas");
    if (jpeg.width !== size) jpeg.width = jpeg.height = size;
    const ctx = jpeg.getContext("2d");
    if (!ctx) return;
    draw(ctx, video);
    encoding = true;
    jpeg.toBlob(
      async (blob) => {
        try {
          if (closed || !blob || blob.size > 131072) return;
          const frame = await blob.arrayBuffer();
          if (closed) return;
          if (maskOnly) {
            if (portrait()) bridge?.previewFrame?.(frame, true);
          } else if (!port) bridge?.previewFrame?.(frame);
        } catch {
          if (!closed && !maskOnly) failed();
        } finally {
          encoding = false;
        }
      },
      "image/jpeg",
      0.82,
    );
  }
  function present(now: number) {
    if (connecting && now < waitUntil) return;
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    // Allow the next frame while the previous draw acknowledgement is
    // crossing processes. Never build an unbounded queue on a slow popup.
    const oldest = pending[0];
    if (oldest !== undefined && now - oldest >= 750) disconnect();
    if (pending.length >= 2) return;
    if (port) {
      let bitmap: ImageBitmap | undefined;
      try {
        surface ??= new OffscreenCanvas(360, 360);
        const ctx = surface.getContext("2d", { alpha: false });
        if (!ctx) throw Error();
        draw(ctx, video);
        bitmap = surface.transferToImageBitmap();
        port.postMessage(bitmap, [bitmap]);
        pending.push(now);
      } catch {
        bitmap?.close();
        disconnect();
      }
    }
    try {
      if (!port) sample(false);
      else if (portrait() && now >= nextMask) {
        // Sample at most 20 times per second. The popup can reuse the last
        // mask on intervening frames without slowing the video clock.
        nextMask = now + 50;
        sample(true);
      }
    } catch {
      if (!port)
        queueMicrotask(() => {
          if (!closed) failed();
        });
    }
  }
  let lastTime = -1;
  function tick(now: number) {
    if (closed) return;
    callback = videoClock ? video.requestVideoFrameCallback(tick) : window.requestAnimationFrame(tick);
    if (!videoClock && video.currentTime === lastTime) return;
    lastTime = video.currentTime;
    present(now);
  }
  if (session) window.addEventListener("message", connect);
  window.dispatchEvent(new CustomEvent("ramulus:studio-camera", { detail: { active: true, session } }));
  if (bridge?.previewFrame) tick(performance.now());
  return () => {
    closed = true;
    window.removeEventListener("message", connect);
    disconnect();
    if (callback === undefined) return;
    if (videoClock) video.cancelVideoFrameCallback(callback);
    else window.cancelAnimationFrame(callback);
  };
}
