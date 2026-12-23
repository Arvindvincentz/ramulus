import type { VideoPreviewParts } from "./media-playback.ts";

export type VideoPreview = ReturnType<typeof createVideoPreview>;

// Serialized into the GenUI sandbox too. Never seek the visible movie for a
// thumbnail. Both the timeline and fullscreen swipes share one lazy decoder.
export function createVideoPreview(video: HTMLVideoElement & { previewParts?: VideoPreviewParts }) {
  let decoder: HTMLVideoElement | undefined;
  let canvas: HTMLCanvasElement | undefined;
  let target: HTMLElement | undefined;
  let source = "";
  let part = -1;
  let partUrl: string | undefined;
  let request: AbortController | undefined;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let release: ReturnType<typeof setTimeout> | undefined;
  let stale: ReturnType<typeof setTimeout> | undefined;
  let time = 0;
  let offset = 0;
  let drawn = -Infinity;
  let requested = -Infinity;

  function clearFrame() {
    clearTimeout(stale);
    stale = undefined;
    canvas?.remove();
    drawn = -Infinity;
  }
  function reset() {
    clearTimeout(pending);
    clearTimeout(release);
    request?.abort();
    request = undefined;
    if (decoder) {
      decoder.onloadedmetadata = decoder.onloadeddata = decoder.onseeked = decoder.onerror = null;
      decoder.removeAttribute("src");
      decoder.load();
      decoder = undefined;
    }
    if (partUrl) URL.revokeObjectURL(partUrl);
    partUrl = undefined;
    clearFrame();
    requested = -Infinity;
    source = "";
    part = -1;
  }
  function hide() {
    clearTimeout(release);
    target = undefined;
    clearFrame();
    if (!decoder) reset();
    else release = setTimeout(reset, 1200);
  }

  // A seek can take longer than a pointer sample. Coalesce to the latest
  // target and discard stale completions, including after switching clips.
  function paint() {
    if (!target || !decoder || decoder.seeking || decoder.readyState < 1 || source !== video.src) return;
    const end = Number.isFinite(decoder.duration) ? decoder.duration : video.duration;
    const local = Math.max(0, Math.min(time - offset, end - 0.001));
    // Even at zero, a metadata-only preload may still need a seek to decode.
    const distance = Math.abs(decoder.currentTime - local);
    if (decoder.readyState >= 2 && distance <= 0.25 && decoder.videoWidth && decoder.videoHeight) {
      draw(decoder, target);
    }
    if (!decoder || requested === local || (decoder.readyState >= 2 && distance <= 0.025)) return;
    try {
      requested = local;
      decoder.currentTime = local;
    } catch {
      reset();
    }
  }
  function draw(frame: HTMLVideoElement, container: HTMLElement) {
    try {
      if (!canvas) {
        canvas = document.createElement("canvas");
        canvas.setAttribute("aria-hidden", "true");
        const scale = Math.min(1, 384 / frame.videoWidth, 216 / frame.videoHeight);
        canvas.width = Math.max(1, Math.round(frame.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(frame.videoHeight * scale));
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
      clearTimeout(stale);
      stale = undefined;
      drawn = offset + frame.currentTime;
      if (canvas.parentElement !== container) {
        container.style.setProperty("--frame-ratio", String(canvas.width / canvas.height));
        container.prepend(canvas);
      }
    } catch {
      // A time label is still useful when the browser cannot draw this codec.
      reset();
    }
  }
  function load(url: string) {
    decoder = document.createElement("video");
    decoder.muted = true;
    decoder.playsInline = true;
    decoder.disableRemotePlayback = true;
    decoder.preload = "metadata";
    decoder.onloadedmetadata = decoder.onloadeddata = decoder.onseeked = paint;
    decoder.onerror = () => {
      // Avoid retrying a failed URL at pointer sampling frequency.
      const failedSource = source;
      const failedPart = part;
      reset();
      source = failedSource;
      part = failedPart;
    };
    decoder.src = url;
  }
  function show(container: HTMLElement, seconds: number) {
    clearTimeout(release);
    target = container;
    time = seconds;
    // Keep the card stable between nearby decoder frames during a fast drag.
    // A distant jump or a stalled decoder must not leave an unrelated image.
    const delta = Math.abs(drawn - time);
    if (canvas?.parentElement && delta > 0.25 && stale === undefined) {
      if (delta > 1) clearFrame();
      else stale = setTimeout(clearFrame, 120);
    }
    const parts = video.previewParts;
    const index = parts
      ? Math.min(Math.ceil(parts.duration / parts.partSeconds) - 1, Math.floor(time / parts.partSeconds))
      : -1;
    if (!video.src || video.srcObject || !video.videoWidth || !Number.isFinite(time)) return reset();
    if (source === video.src && part === index) {
      paint();
      return;
    }
    reset();
    source = video.src;
    part = index;
    offset = parts ? index * parts.partSeconds : 0;
    if (!parts) {
      load(source);
      return;
    }
    // A MediaSource URL cannot be attached twice. Decode one self-contained
    // MP4 part only after the pointer settles within its interval.
    const controller = new AbortController();
    request = controller;
    pending = setTimeout(async () => {
      try {
        const bytes = await parts.read(index, controller.signal);
        if (controller.signal.aborted) return;
        if (!bytes) return reset();
        partUrl = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
        load(partUrl);
      } catch {
        if (!controller.signal.aborted) reset();
      }
    }, 160);
  }
  return { show, hide, reset };
}
