import type { ComputerTarget } from "@ramulus/core";
import { startPreview } from "./camera-preview.ts";

export const isStudioDesktop = () =>
  (window as Window & { ramulusStudio?: { local?: boolean } }).ramulusStudio?.local === true;
export const cameraAllowed = (target: ComputerTarget | null) => target?.kind === "window" || target?.kind === "display";

export const cameraHeights = [720, 1080, 2160] as const;
type CameraSource = {
  stream: MediaStream;
  track: MediaStreamTrack;
  video: HTMLVideoElement;
  resolution: number;
  fps: 30 | 60;
  id: string;
};

function closeSource(source: CameraSource) {
  source.video.pause();
  source.video.srcObject = null;
  for (const track of source.stream.getTracks()) track.stop();
}

function hasFrame(video: HTMLVideoElement) {
  return video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
}

// A live track can still be negotiating its format, or never deliver pixels.
// Validate on the same video sink used to draw the floating preview.
function firstFrame({ track, video, stream }: CameraSource, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const finish = (ok: boolean) => {
      window.clearTimeout(timer);
      listeners.abort();
      if (ok) resolve();
      else reject(new Error("Camera did not deliver a frame"));
    };
    const fail = () => finish(false);
    let playing = false;
    const check = () => {
      if (playing && hasFrame(video) && track.readyState === "live") finish(true);
    };
    const timer = window.setTimeout(fail, 8000);
    signal.addEventListener("abort", fail, options);
    track.addEventListener("ended", fail, options);
    video.addEventListener("error", fail, options);
    video.addEventListener("loadeddata", check, options);
    video.addEventListener("playing", check, options);
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    void video.play().then(() => {
      playing = true;
      check();
    }, fail);
  });
}

// A take never includes the microphone here. Host records it on the screen clock.
export type CameraFile = { blob: Blob; offsetMs: number };
const avc = "video/mp4;codecs=avc1";
export class CameraTrack {
  private source: CameraSource | undefined;
  private opening: AbortController | undefined;
  private cancelPreview?: (() => void) | undefined;
  private visible = false;
  private end: (() => Promise<CameraFile>) | undefined;
  private onIssue: () => void;
  constructor(onIssue: () => void) {
    this.onIssue = onIssue;
  }
  get ready() {
    return this.source?.track.readyState === "live";
  }
  get previewVisible() {
    return this.visible;
  }
  get device() {
    if (!this.source) return undefined;
    const { id, track, video, resolution } = this.source;
    return {
      id,
      label: track.label,
      resolution,
      frameRate: track.getSettings().frameRate,
      actual: `${video.videoWidth} × ${video.videoHeight}`,
    };
  }
  preview(active: boolean) {
    if (!this.source || active === this.visible) return;
    this.visible = active;
    if (active) this.bindPreview(this.source.video);
    else {
      this.cancelPreview?.();
      this.cancelPreview = undefined;
      window.dispatchEvent(new CustomEvent("ramulus:studio-camera", { detail: { active: false } }));
    }
  }
  portrait = false;
  private bindPreview(video: HTMLVideoElement) {
    this.cancelPreview?.();
    this.cancelPreview = startPreview(
      video,
      () => this.portrait,
      () => {
        this.preview(false);
        window.dispatchEvent(new Event("ramulus:studio-preview-hide"));
      },
    );
  }
  private interrupted(source: CameraSource) {
    if (this.source !== source) return;
    this.release();
    this.onIssue();
  }
  // Studio serializes setup changes with start/resume. Keep the working
  // camera and its negotiated rate if a driver rejects a live format change.
  async setFrameRate(fps: 30 | 60) {
    const source = this.source;
    if (!source || this.end || source.fps === fps) return;
    try {
      await source.track.applyConstraints({ ...source.track.getConstraints(), frameRate: { ideal: fps, max: fps } });
      source.fps = fps;
    } catch {
      // getSettings() remains authoritative for the device readout.
    }
  }
  async open(id = "", resolution = 1080, visible = true, fps: 30 | 60 = 30) {
    if (this.end || !cameraHeights.some((h) => h === resolution)) throw Error();
    if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported("video/webm")) throw Error();
    this.opening?.abort();
    const request = new AbortController();
    this.opening = request;
    const width = (resolution * 16) / 9;
    let candidate: CameraSource | undefined;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          ...(id ? { deviceId: { exact: id } } : {}),
          width: { ideal: width, max: width },
          height: { ideal: resolution, max: resolution },
          frameRate: { ideal: fps },
        },
      });
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState !== "live" || request.signal.aborted) {
        for (const item of stream.getTracks()) item.stop();
        throw Error();
      }
      candidate = { stream, track, video: document.createElement("video"), resolution, id, fps };
      await firstFrame(candidate, request.signal);
      if (request.signal.aborted || track.readyState !== "live") throw Error();
      // Keep the old source (and the small window's position and visibility)
      // through preflight, including a failed device or resolution change.
      const old = this.source;
      const replacement = candidate;
      replacement.id = track.getSettings().deviceId || id;
      if (id && replacement.id !== id) throw Error();
      this.source = replacement;
      track.addEventListener("ended", () => this.interrupted(replacement), { once: true });
      if (old) {
        if (this.visible) this.bindPreview(replacement.video);
        closeSource(old);
      } else this.preview(visible);
      return true;
    } catch (error) {
      if (request.signal.aborted) return false;
      throw error;
    } finally {
      if (candidate && candidate !== this.source) closeSource(candidate);
      if (this.opening === request) this.opening = undefined;
    }
  }
  start(offsetMs: number, cameraMp4 = false) {
    const source = this.source;
    if (!source || !this.ready || this.opening || this.end) throw Error();
    if (cameraMp4 && MediaRecorder.isTypeSupported(avc)) {
      try {
        return this.record(source, offsetMs, avc);
      } catch {
        // A supported encoder can still reject this device's negotiated
        // dimensions. Only retry before recording has started.
      }
    }
    this.record(source, offsetMs, "video/webm");
  }
  private record(source: CameraSource, offsetMs: number, mimeType: typeof avc | "video/webm") {
    const pixels = source.video.videoWidth * source.video.videoHeight;
    const videoBitsPerSecond = pixels > 1920 * 1080 ? 8_000_000 : 2_000_000;
    const recorder = new MediaRecorder(source.stream, { mimeType, videoBitsPerSecond });
    const chunks: Blob[] = [];
    let size = 0;
    let stopped = false;
    // Leave space for the final chunk within the Host's 256 MiB limit.
    recorder.ondataavailable = ({ data }) => {
      if (!data.size) return;
      chunks.push(data);
      size += data.size;
      if (size >= 248 * 1024 * 1024 && recorder.state !== "inactive") {
        recorder.stop();
        this.interrupted(source);
      }
    };
    const file = new Promise<CameraFile>((resolve) => {
      const type = mimeType === avc ? "video/mp4" : "video/webm";
      recorder.onstop = () => resolve({ blob: new Blob(chunks, { type }), offsetMs });
    });
    recorder.onerror = () => this.interrupted(source);
    recorder.start(1000);
    this.end = () => {
      if (!stopped && recorder.state !== "inactive") recorder.stop();
      stopped = true;
      return file;
    };
  }
  release() {
    this.opening?.abort();
    this.opening = undefined;
    this.preview(false);
    if (this.source) closeSource(this.source);
    this.source = undefined;
  }
  finish() {
    const end = this.end;
    this.end = undefined;
    const file = end?.();
    this.release();
    return file;
  }
}
