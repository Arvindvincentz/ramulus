import type { BrowserRawInputAction } from "@ramulus/core";
import type { ViewerRefreshRate } from "@ramulus/core/viewer-timing";
import type { NativeImage, WebContents } from "electron";

// On Electron 45, offscreen input can leave paints at 60 Hz even though
// getFrameRate() still reports 90/120. Reapplying during the input burst
// (or in its first ~100 ms of idle time) does not reliably restore it.
const INPUT_SETTLE_MS = 160;
// The end of a wheel gesture can reset the compositor again ~600 ms later.
const WHEEL_SETTLE_MS = 850;

interface CaptureOptions {
  maxWidth: number;
  maxHeight: number;
  quality: number;
}

function sameOptions(a: CaptureOptions, b: CaptureOptions) {
  return a.maxWidth === b.maxWidth && a.maxHeight === b.maxHeight && a.quality === b.quality;
}

export interface BrowserSurface {
  width: number;
  height: number;
  jpeg(options: CaptureOptions): Buffer;
}

// Encode on demand. Slow sockets can drop a surface before doing any work.
// Viewers with the same capture options share the encoded bytes.
export function nativeSurface(image: NativeImage): BrowserSurface {
  const { width, height } = image.getSize();
  let cached: { options: CaptureOptions; bytes: Buffer } | undefined;
  return {
    width,
    height,
    jpeg(options) {
      const { maxWidth, maxHeight, quality } = options;
      if (cached && sameOptions(cached.options, options)) return cached.bytes;
      const scale = Math.min(maxWidth / width, maxHeight / height);
      const frame =
        scale < 1
          ? image.resize({
              width: Math.max(1, Math.round(width * scale)),
              height: Math.max(1, Math.round(height * scale)),
              quality: "good",
            })
          : image;
      const bytes = frame.toJPEG(quality);
      cached = { options, bytes };
      return bytes;
    },
  };
}

type Receive = (surface: BrowserSurface, limit: ViewerRefreshRate | null) => void;

/** Electron owns one compositor per page. A slow viewer must never hold its
 * frame acknowledgements or shut it down while another viewer is watching. */
export class BrowserScreencast {
  private readonly viewers = new Map<
    Receive,
    {
      rate: ViewerRefreshRate;
      options: CaptureOptions;
      appearanceAttached: () => boolean;
      failed: () => void;
    }
  >();
  private readonly wc: WebContents;
  private stop: (() => void) | undefined;
  private rate: ViewerRefreshRate = 60;
  private readonly offscreen: boolean;
  private restoreTimer: ReturnType<typeof setTimeout> | undefined;
  private inputTimer: ReturnType<typeof setTimeout> | undefined;
  private wheelTimer: ReturnType<typeof setTimeout> | undefined;
  private lastInputAt = -Infinity;
  private lastWheelAt = -Infinity;
  private encodedFailed = false;
  usingDebugger = false;

  constructor(wc: WebContents) {
    this.wc = wc;
    this.offscreen = wc.isOffscreen?.() ?? false;
  }

  subscribe(receive: Receive, options: CaptureOptions, appearanceAttached: () => boolean, failed: () => void) {
    if (!this.viewers.size && this.offscreen) this.wc.setFrameRate(this.rate);
    const viewer = { rate: 60 as ViewerRefreshRate, options, appearanceAttached, failed };
    this.viewers.set(receive, viewer);
    if (this.viewers.size === 1) {
      // Keep full-sized NativeImage allocations out of the main process at
      // standard refresh. Chromium's screencast can cap faster displays.
      this.encodedFailed = false;
      this.startEncoded(options, appearanceAttached);
    } else {
      this.updateRate();
    }
    return {
      setRate: (hz: ViewerRefreshRate) => {
        if (this.viewers.has(receive)) {
          viewer.rate = hz;
          this.updateRate();
        }
      },
      close: () => {
        if (!this.viewers.delete(receive)) return;
        if (this.viewers.size > 0) return this.updateRate();
        this.rate = 60;
        this.cancelInputTimers();
        this.cancelRestore();
        this.stop?.();
        this.stop = undefined;
      },
    };
  }

  afterInput(kind: BrowserRawInputAction["kind"]) {
    if (!this.offscreen || !this.viewers.size) return;
    this.lastInputAt = performance.now();
    if (kind === "wheel") this.lastWheelAt = this.lastInputAt;
    if (this.rate > 60) {
      this.scheduleInputRestore("inputTimer", INPUT_SETTLE_MS);
      if (kind === "wheel") this.scheduleInputRestore("wheelTimer", WHEEL_SETTLE_MS);
    }
  }

  private scheduleInputRestore(timer: "inputTimer" | "wheelTimer", delay: number) {
    const pending = this[timer];
    if (pending) {
      pending.refresh();
      return;
    }
    this[timer] = setTimeout(() => {
      this[timer] = undefined;
      if (!this.wc.isDestroyed() && this.viewers.size && this.rate > 60) this.wc.setFrameRate(this.rate);
    }, delay);
    this[timer].unref();
  }

  private cancelInputTimers() {
    if (this.inputTimer) clearTimeout(this.inputTimer);
    if (this.wheelTimer) clearTimeout(this.wheelTimer);
    this.inputTimer = this.wheelTimer = undefined;
  }

  private cancelRestore() {
    if (this.restoreTimer !== undefined) clearTimeout(this.restoreTimer);
    this.restoreTimer = undefined;
  }

  private updateRate() {
    const first = this.viewers.values().next().value;
    if (!first || !this.offscreen || this.wc.isDestroyed()) return;
    let next: ViewerRefreshRate = 60;
    // Chromium can only encode one size and quality per page.
    let compatible = !this.encodedFailed;
    for (const { rate, options } of this.viewers.values()) {
      if (rate > next) next = rate;
      if (!sameOptions(first.options, options)) compatible = false;
    }
    if (next !== this.rate) {
      this.wc.setFrameRate(next);
      this.rate = next;
      if (next === 60) {
        this.cancelInputTimers();
      } else {
        // A viewer can negotiate high refresh just after its first input.
        const now = performance.now();
        if (!this.inputTimer && now - this.lastInputAt < INPUT_SETTLE_MS)
          this.scheduleInputRestore("inputTimer", INPUT_SETTLE_MS);
        if (!this.wheelTimer && now - this.lastWheelAt < WHEEL_SETTLE_MS)
          this.scheduleInputRestore("wheelTimer", WHEEL_SETTLE_MS);
      }
    }
    if (next > 60 || !compatible) {
      this.cancelRestore();
      if (this.usingDebugger) this.startNative();
    } else if (!this.usingDebugger && this.restoreTimer === undefined) {
      // Avoid reattaching during transient changes. Never retry after a
      // debugger failure or while an external tool owns the page.
      this.restoreTimer = setTimeout(() => {
        this.restoreTimer = undefined;
        const viewer = this.viewers.values().next().value;
        if (!viewer || this.wc.isDestroyed()) return;
        this.stop?.();
        this.startEncoded(viewer.options, viewer.appearanceAttached);
      }, 2_000);
      this.restoreTimer.unref?.();
    }
  }

  private emit(surface: BrowserSurface) {
    if (!surface.width || !surface.height) return;
    // The offscreen compositor already runs at the fastest subscriber's rate.
    // Pacing that subscriber again on JS arrival time drops jittered paints.
    for (const [receive, { rate }] of this.viewers) {
      receive(surface, this.offscreen && rate === this.rate ? null : rate);
    }
  }

  private startNative() {
    const wc = this.wc;
    this.stop?.();
    this.stop = undefined;
    if (wc.isDestroyed() || !this.viewers.size) return;
    try {
      if (this.offscreen) {
        const paint = (_event: unknown, _dirty: unknown, image: NativeImage) => this.emit(nativeSurface(image));
        wc.on("paint", paint);
        this.stop = () => {
          wc.removeListener("paint", paint);
          if (!wc.isDestroyed()) {
            wc.stopPainting();
            wc.setFrameRate(60);
          }
        };
        wc.startPainting();
        wc.invalidate();
      } else {
        wc.beginFrameSubscription(false, (image) => this.emit(nativeSurface(image)));
        this.stop = () => {
          if (!wc.isDestroyed()) wc.endFrameSubscription();
        };
      }
    } catch {
      for (const viewer of this.viewers.values()) viewer.failed();
    }
  }

  // Leave a debugger owned by another tool alone and recover if DevTools takes over.
  private startEncoded(options: CaptureOptions, appearanceAttached: () => boolean) {
    const wc = this.wc;
    const debug = wc.debugger;
    let active = true;
    const fallback = () => {
      if (!active) return;
      this.encodedFailed = true;
      this.startNative();
    };
    const frame = (_event: unknown, method: string, params: Record<string, unknown>, child?: string) => {
      if (!active || child || method !== "Page.screencastFrame") return;
      void debug.sendCommand("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(fallback);
      const { data, metadata } = params;
      if (typeof data !== "string" || !data || !metadata || typeof metadata !== "object") return;
      const { deviceWidth, deviceHeight } = metadata as { deviceWidth: number; deviceHeight: number };
      let jpeg: Buffer | undefined;
      this.emit({ width: deviceWidth, height: deviceHeight, jpeg: () => (jpeg ??= Buffer.from(data, "base64")) });
    };
    const release = () => {
      if (!active) return;
      active = false;
      this.usingDebugger = false;
      clearTimeout(timeout);
      if (!started) return;
      debug.removeListener("message", frame);
      debug.removeListener("detach", fallback);
      if (wc.isDestroyed() || !debug.isAttached()) return;
      void debug.sendCommand("Page.stopScreencast").catch(() => {});
      if (!appearanceAttached()) debug.detach();
    };
    let started = false;
    const timeout = setTimeout(fallback, 1500);
    this.stop = release;
    try {
      if (!debug || !wc.getURL() || (debug.isAttached() && !appearanceAttached())) return fallback();
      if (!debug.isAttached()) {
        debug.attach("1.3");
      }
      started = true;
      this.usingDebugger = true;
      debug.on("message", frame);
      debug.once("detach", fallback);
      void debug
        .sendCommand("Page.startScreencast", { format: "jpeg", everyNthFrame: 1, ...options })
        .then(() => clearTimeout(timeout), fallback);
    } catch {
      fallback();
    }
  }
}
