// Dedicated Web Worker for off-main-thread WebCodecs VideoDecoder + OffscreenCanvas presentation.
// Keeps 60–120 FPS H.264 / HEVC decoding and 2D blit completely off the React UI thread,
// posting back exact post-paint `presented` receipts for dual-ack BWE & latency telemetry.
import type { ComputerFrameCodec } from "@ramulus/core";
import { streamCodecString } from "./stream-codec.ts";

export type DecodeWorkerInbound =
  | { type: "init"; canvas: OffscreenCanvas }
  | {
      type: "frame";
      codec: ComputerFrameCodec;
      width: number;
      height: number;
      frameSeq: number;
      geometryEpoch: number;
      captureTsUs: number;
      isKey: boolean;
      isConfigChange: boolean;
      payload: ArrayBuffer;
    }
  | { type: "reset" }
  | { type: "dispose" };

export type DecodeWorkerOutbound =
  | {
      type: "presented";
      frameSeq: number;
      geometryEpoch: number;
      width: number;
      height: number;
      decodeMs: number;
      codec: string;
      decoderMode: "hardware" | "software";
      queueSize: number;
    }
  | { type: "requestIdr"; reason: "loss" | "reconnect" }
  | { type: "unavailable" }
  | { type: "dropped"; count: number };

const MAX_WORKER_QUEUE = 8;
const WORKER_RECOVERY_QUEUE = 2;

function codecCandidates(codec: ComputerFrameCodec, codecString?: string): string[] {
  if (codecString?.startsWith("hev1.")) return [codecString, codecString.replace("hev1.", "hvc1.")];
  if (codecString) return [codecString];
  if (codec === "hevc_annexb") return ["hvc1.1.6.L120.90", "hev1.1.6.L120.90", "hvc1.1.6.L93.B0"];
  return ["avc1.64002a", "avc1.4D4028", "avc1.42E01E"];
}

/** Runs inside the Dedicated Worker global scope when loaded via `new Worker(new URL(..., import.meta.url), { type: "module" })`. */
function bootstrapWorkerScope(): void {
  const scope = globalThis as unknown as {
    postMessage?: (msg: DecodeWorkerOutbound) => void;
    onmessage?: ((ev: MessageEvent<DecodeWorkerInbound>) => void) | null;
    location?: { origin?: string };
    document?: unknown;
  };
  // Guard so importing types/helpers on the main thread never attaches worker handlers.
  if (typeof scope.document !== "undefined" || typeof scope.postMessage !== "function") {
    return;
  }

  let canvas: OffscreenCanvas | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | null = null;
  let decoder: VideoDecoder | null = null;
  let decoderKey: string | null = null;
  let decoderProfile: string | undefined;
  let decoderMode: "hardware" | "software" = "hardware";
  let waitKey = true;
  let lastTsUs = -1;
  let lastIdrAt = -Infinity;
  let activeCodec: ComputerFrameCodec = "h264_annexb";
  let pendingPaint: {
    frame: VideoFrame;
    frameSeq: number;
    geometryEpoch: number;
    decodeMs: number;
  } | null = null;
  let paintScheduled = false;

  const samples = new Map<number, { startedAt: number; frameSeq: number; geometryEpoch: number }>();

  const post = (msg: DecodeWorkerOutbound) => {
    scope.postMessage?.(msg);
  };

  const requestKey = (reason: "loss" | "reconnect" = "loss") => {
    waitKey = true;
    const now = performance.now();
    if (now - lastIdrAt >= 350) {
      lastIdrAt = now;
      post({ type: "requestIdr", reason });
    }
  };

  const closeDecoder = () => {
    if (pendingPaint) {
      pendingPaint.frame.close();
      pendingPaint = null;
    }
    samples.clear();
    if (decoder) {
      try {
        if (decoder.state !== "closed") decoder.close();
      } catch {
        // ignore
      }
      decoder = null;
    }
    decoderKey = null;
    decoderProfile = undefined;
    waitKey = true;
  };

  const flushPaint = () => {
    paintScheduled = false;
    const item = pendingPaint;
    pendingPaint = null;
    if (!item) return;
    const { frame, frameSeq, geometryEpoch, decodeMs } = item;
    try {
      const w = frame.displayWidth || frame.codedWidth;
      const h = frame.displayHeight || frame.codedHeight;
      if (canvas && w > 0 && h > 0) {
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
          ctx = canvas.getContext("2d", { alpha: false });
        }
        ctx?.drawImage(frame, 0, 0, w, h);
        post({
          type: "presented",
          frameSeq,
          geometryEpoch,
          width: w,
          height: h,
          decodeMs,
          codec: activeCodec,
          decoderMode,
          queueSize: decoder?.decodeQueueSize ?? 0,
        });
      }
    } finally {
      frame.close();
    }
  };

  const schedulePaint = () => {
    if (paintScheduled) return;
    paintScheduled = true;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(flushPaint);
    } else {
      queueMicrotask(flushPaint);
    }
  };

  const ensureDecoder = async (
    codec: ComputerFrameCodec,
    width: number,
    height: number,
    codecString?: string,
  ): Promise<VideoDecoder | null> => {
    if (typeof VideoDecoder === "undefined") {
      post({ type: "unavailable" });
      return null;
    }
    const key = `${codec}:${width}x${height}`;
    if (
      decoder &&
      decoder.state === "configured" &&
      decoderKey === key &&
      (codecString === undefined || decoderProfile === codecString)
    ) {
      return decoder;
    }
    closeDecoder();
    activeCodec = codec;
    const candidates = codecCandidates(codec, codecString);
    const prefs: Array<"prefer-hardware" | "prefer-software"> = ["prefer-hardware", "prefer-software"];
    let chosenConfig: VideoDecoderConfig | null = null;
    let chosenMode: "hardware" | "software" = "hardware";
    for (const hw of prefs) {
      for (const candidate of candidates) {
        const cfg: VideoDecoderConfig = {
          codec: candidate,
          codedWidth: width,
          codedHeight: height,
          optimizeForLatency: true,
          hardwareAcceleration: hw,
        };
        try {
          const support = await VideoDecoder.isConfigSupported(cfg);
          if (support.supported) {
            chosenConfig = cfg;
            chosenMode = hw === "prefer-hardware" ? "hardware" : "software";
            break;
          }
        } catch {
          // try next
        }
      }
      if (chosenConfig) break;
    }
    if (!chosenConfig) {
      post({ type: "unavailable" });
      return null;
    }

    const next = new VideoDecoder({
      output: (frame) => {
        const info = samples.get(frame.timestamp);
        if (info) samples.delete(frame.timestamp);
        const decodeMs = info ? Math.max(0, performance.now() - info.startedAt) : 0;
        if (pendingPaint) {
          pendingPaint.frame.close();
          post({ type: "dropped", count: 1 });
        }
        pendingPaint = {
          frame,
          frameSeq: info?.frameSeq ?? 0,
          geometryEpoch: info?.geometryEpoch ?? 0,
          decodeMs,
        };
        schedulePaint();
      },
      error: () => {
        closeDecoder();
        requestKey("loss");
      },
    });
    next.configure(chosenConfig);
    decoder = next;
    decoderKey = key;
    decoderProfile = codecString;
    decoderMode = chosenMode;
    waitKey = true;
    return next;
  };

  let initPromise: Promise<VideoDecoder | null> | null = null;

  scope.onmessage = (ev: MessageEvent<DecodeWorkerInbound>) => {
    if (ev.origin && ev.origin !== scope.location?.origin) return;
    const msg = ev.data;
    if (msg.type === "init") {
      canvas = msg.canvas;
      ctx = canvas.getContext("2d", { alpha: false });
      return;
    }
    if (msg.type === "reset") {
      closeDecoder();
      if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    if (msg.type === "dispose") {
      closeDecoder();
      canvas = null;
      ctx = null;
      return;
    }
    if (msg.type === "frame") {
      const payload = new Uint8Array(msg.payload);
      const codecString = msg.isKey ? streamCodecString(msg.codec, payload) : undefined;
      const submit = (dec: VideoDecoder | null) => {
        if (!dec || dec !== decoder || dec.state !== "configured") return;
        if (msg.isConfigChange) waitKey = true;
        if (dec.decodeQueueSize >= MAX_WORKER_QUEUE) {
          post({ type: "dropped", count: 1 });
          waitKey = true;
          return;
        }
        if (waitKey) {
          if (!msg.isKey) {
            post({ type: "dropped", count: 1 });
            if (dec.decodeQueueSize <= WORKER_RECOVERY_QUEUE) requestKey("loss");
            return;
          }
          waitKey = false;
        }
        const tsUs = Math.max(msg.captureTsUs || msg.frameSeq * 16_667, lastTsUs + 1);
        lastTsUs = tsUs;
        samples.set(tsUs, {
          startedAt: performance.now(),
          frameSeq: msg.frameSeq,
          geometryEpoch: msg.geometryEpoch,
        });
        if (samples.size > 64) {
          const oldest = samples.keys().next().value;
          if (oldest !== undefined) samples.delete(oldest);
        }
        try {
          dec.decode(
            new EncodedVideoChunk({
              type: msg.isKey ? "key" : "delta",
              timestamp: tsUs,
              data: payload,
            }),
          );
        } catch {
          samples.delete(tsUs);
          post({ type: "dropped", count: 1 });
          requestKey("loss");
        }
      };

      const key = `${msg.codec}:${msg.width}x${msg.height}`;
      if (
        decoder?.state === "configured" &&
        decoderKey === key &&
        (codecString === undefined || decoderProfile === codecString)
      ) {
        submit(decoder);
      } else if (msg.isKey || initPromise) {
        if (!initPromise || msg.isKey) {
          initPromise = ensureDecoder(msg.codec, msg.width, msg.height, codecString).finally(() => {
            initPromise = null;
          });
        }
        void initPromise.then(submit);
      } else {
        post({ type: "dropped", count: 1 });
        requestKey("loss");
      }
    }
  };
}

bootstrapWorkerScope();

export function canUseOffscreenDecodeWorker(): boolean {
  return (
    typeof globalThis.Worker === "function" &&
    typeof globalThis.OffscreenCanvas === "function" &&
    typeof globalThis.VideoDecoder === "function" &&
    typeof globalThis.HTMLCanvasElement === "function" &&
    "transferControlToOffscreen" in globalThis.HTMLCanvasElement.prototype
  );
}

export interface OffscreenDecodeBridge {
  pushVideoFrame(input: {
    codec: ComputerFrameCodec;
    width: number;
    height: number;
    frameSeq: number;
    geometryEpoch: number;
    captureTsUs: number;
    isKey: boolean;
    isConfigChange: boolean;
    payload: Uint8Array;
  }): void;
  reset(): void;
  dispose(): void;
}

export function createOffscreenDecodeBridge(
  canvas: HTMLCanvasElement,
  handlers: {
    onPresented(ev: Extract<DecodeWorkerOutbound, { type: "presented" }>): void;
    onRequestIdr(reason: "loss" | "reconnect"): void;
    onUnavailable(): void;
    onDropped(count: number): void;
  },
): OffscreenDecodeBridge | null {
  if (!canUseOffscreenDecodeWorker()) return null;
  try {
    const offscreen = canvas.transferControlToOffscreen();
    const worker = new Worker(new URL("./computer-decode-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (ev: MessageEvent<DecodeWorkerOutbound>) => {
      const msg = ev.data;
      if (msg.type === "presented") handlers.onPresented(msg);
      else if (msg.type === "requestIdr") handlers.onRequestIdr(msg.reason);
      else if (msg.type === "unavailable") handlers.onUnavailable();
      else if (msg.type === "dropped") handlers.onDropped(msg.count);
    };
    worker.onerror = () => {
      handlers.onUnavailable();
    };
    worker.postMessage({ type: "init", canvas: offscreen } satisfies DecodeWorkerInbound, [offscreen]);
    return {
      pushVideoFrame(input) {
        const copy = input.payload.slice().buffer;
        worker.postMessage(
          {
            type: "frame",
            codec: input.codec,
            width: input.width,
            height: input.height,
            frameSeq: input.frameSeq,
            geometryEpoch: input.geometryEpoch,
            captureTsUs: input.captureTsUs,
            isKey: input.isKey,
            isConfigChange: input.isConfigChange,
            payload: copy,
          } satisfies DecodeWorkerInbound,
          [copy],
        );
      },
      reset() {
        worker.postMessage({ type: "reset" } satisfies DecodeWorkerInbound);
      },
      dispose() {
        try {
          worker.postMessage({ type: "dispose" } satisfies DecodeWorkerInbound);
        } catch {
          // ignore
        }
        worker.terminate();
      },
    };
  } catch {
    return null;
  }
}
