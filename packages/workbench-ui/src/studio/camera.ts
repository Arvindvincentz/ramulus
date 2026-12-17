import type { ComputerTarget } from "@ramulus/core";

export const isStudioDesktop = () =>
  (window as Window & { ramulusStudio?: { local?: boolean } }).ramulusStudio?.local === true;
export const cameraAllowed = (target: ComputerTarget | null) => target?.kind === "window" || target?.kind === "display";

export const cameraHeights = [720, 1080, 2160] as const;
type CameraSource = {
  stream: MediaStream;
  track: MediaStreamTrack;
  video: HTMLVideoElement;
  resolution: number;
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

function showPreview(active: boolean) {
  window.dispatchEvent(new CustomEvent("ramulus:studio-camera", { detail: { active } }));
}

// A take never includes the microphone here. Host records it on the screen clock.
export type CameraFile = { blob: Blob; offsetMs: number };
export class CameraTrack {
  private source: CameraSource | undefined;
  private opening: AbortController | undefined;
  private timer: number | undefined;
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
    return { id, label: track.label, resolution, actual: `${video.videoWidth} × ${video.videoHeight}` };
  }
  preview(active: boolean) {
    if (!this.source || active === this.visible) return;
    this.visible = active;
    showPreview(active);
    window.clearInterval(this.timer);
    if (!active) return;
    const bridge = (window as Window & { ramulusStudio?: { previewFrame?(url: string): void } }).ramulusStudio;
    if (!bridge?.previewFrame) return;
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 360;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const draw = () => {
      const video = this.source?.video;
      if (!this.visible || !video || !hasFrame(video)) return;
      const factor = Math.max(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
      const w = video.videoWidth * factor,
        h = video.videoHeight * factor;
      try {
        ctx.drawImage(video, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
        bridge.previewFrame?.(canvas.toDataURL("image/jpeg", 0.8));
      } catch {
        // A closed preview window must never interrupt a recording.
        this.preview(false);
        window.dispatchEvent(new Event("ramulus:studio-preview-hide"));
      }
    };
    this.timer = window.setInterval(draw, 1000 / 15);
    draw();
  }
  private interrupted(source: CameraSource) {
    if (this.source !== source) return;
    this.release();
    this.onIssue();
  }
  async open(id = "", resolution = 1080, visible = true) {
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
          frameRate: { ideal: 30 },
        },
      });
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState !== "live" || request.signal.aborted) {
        for (const item of stream.getTracks()) item.stop();
        throw Error();
      }
      candidate = { stream, track, video: document.createElement("video"), resolution, id };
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
      if (old) closeSource(old);
      else this.preview(visible);
      return true;
    } catch (error) {
      if (request.signal.aborted) return false;
      throw error;
    } finally {
      if (candidate && candidate !== this.source) closeSource(candidate);
      if (this.opening === request) this.opening = undefined;
    }
  }
  start(offsetMs: number) {
    const source = this.source;
    if (!source || !this.ready || this.opening || this.end) throw Error();
    const pixels = source.video.videoWidth * source.video.videoHeight;
    const videoBitsPerSecond = pixels > 1920 * 1080 ? 8_000_000 : 2_000_000;
    const recorder = new MediaRecorder(source.stream, { mimeType: "video/webm", videoBitsPerSecond });
    const chunks: Blob[] = [];
    let size = 0;
    let stopped = false;
    // Finish early enough for a final WebM cluster to fit in the Host's 256 MiB limit.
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
      recorder.onstop = () => resolve({ blob: new Blob(chunks, { type: "video/webm" }), offsetMs });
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
