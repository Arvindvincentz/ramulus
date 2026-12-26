// Dedicated Web Worker for off-main-thread WebCodecs VideoDecoder + OffscreenCanvas presentation.
// Keeps 60–120 FPS H.264 / HEVC decoding and 2D blit completely off the React UI thread,
// posting back exact post-paint `presented` receipts for dual-ack BWE & latency telemetry.
import type { ComputerFrameCodec } from "@ramulus/core";
import { ViewerFramePacer } from "@ramulus/core/viewer-timing";
import { ViewerBacklog } from "../viewer-backlog.ts";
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
      displayIntervalMs?: number;
      isKey: boolean;
      isConfigChange: boolean;
      payload: Uint8Array<ArrayBuffer>;
    }
  | { type: "reset"; generation: number }
  | { type: "dispose" };

export type DecodeWorkerOutbound =
  | {
      type: "presented";
      frameSeq: number;
      geometryEpoch: number;
      width: number;
      height: number;
      decodeMs: number;
      presentWaitMs: number;
      coalesced: number;
      codec: string;
      decoderMode: "hardware" | "software";
      queueSize: number;
    }
  | { type: "requestIdr"; reason: "loss" | "reconnect" }
  | { type: "unavailable" }
  | { type: "dropped"; count: number };

const MAX_WORKER_QUEUE = 8;
const WORKER_RECOVERY_QUEUE = 2;
const IDR_RETRY_MS = 350;

function codecCandidates(codec: ComputerFrameCodec, codecString?: string): string[] {
  if (codecString?.startsWith("hev1.")) return [codecString, codecString.replace("hev1.", "hvc1.")];
  if (codecString) return [codecString];
  if (codec === "hevc_annexb") return ["hvc1.1.6.L120.90", "hev1.1.6.L120.90", "hvc1.1.6.L93.B0"];
  return ["avc1.64002a", "avc1.4D4028", "avc1.42E01E"];
}

/** Runs inside the Dedicated Worker global scope when loaded via `new Worker(new URL(..., import.meta.url), { type: "module" })`. */
function bootstrapWorkerScope(): void {
  const scope = globalThis as unknown as {
    postMessage?: (msg: DecodeWorkerOutbound & { generation: number }) => void;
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
  let decoderGeneration = 0;
  let playbackGeneration = 0;
  let initPromise: Promise<VideoDecoder | null> | null = null;
  let decoderKey: string | null = null;
  let decoderProfile: string | undefined;
  let decoderMode: "hardware" | "software" = "hardware";
  let waitKey = true;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastTsUs = -1;
  let lastIdrAt = -Infinity;
  let activeCodec: ComputerFrameCodec = "h264_annexb";
  let displayInterval = 1000 / 120;
  const paintPacer = new ViewerFramePacer();
  let coalesced = 0;
  type Paint = {
    frame: VideoFrame;
    frameSeq: number;
    geometryEpoch: number;
    decodeMs: number;
    readyAt: number;
  };
  const backlog = new ViewerBacklog();
  let pendingPaint: Paint | null = null;
  let followingPaint: Paint | null = null;
  let lastReady = -Infinity;
  let paintRaf: number | null = null;

  const samples = new Map<number, { startedAt: number; frameSeq: number; geometryEpoch: number }>();

  const post = (msg: DecodeWorkerOutbound) => {
    scope.postMessage?.({ ...msg, generation: playbackGeneration });
  };

  const requestKey = (reason: "loss" | "reconnect" = "loss") => {
    waitKey = true;
    const now = performance.now();
    if (now - lastIdrAt >= IDR_RETRY_MS) {
      lastIdrAt = now;
      post({ type: "requestIdr", reason });
    }
  };

  const clearRecovery = () => {
    if (decoder) decoder.ondequeue = null;
    if (recoveryTimer !== undefined) clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
  };

  // The last update before a static scene may overflow the queue. Recover as
  // soon as it drains, even if the sender does not produce another delta.
  const recoverWhenDrained = (dec: VideoDecoder) => {
    if (dec.ondequeue || recoveryTimer !== undefined) return;
    const recover = () => {
      if (decoder !== dec || !waitKey) return;
      recoveryTimer = undefined;
      if (dec.decodeQueueSize > WORKER_RECOVERY_QUEUE) {
        dec.ondequeue = recover;
        return;
      }
      dec.ondequeue = null;
      const remaining = IDR_RETRY_MS - (performance.now() - lastIdrAt);
      if (remaining > 0) recoveryTimer = setTimeout(recover, Math.ceil(remaining));
      else requestKey();
    };
    recover();
  };

  const closeDecoder = () => {
    decoderGeneration++;
    clearRecovery();
    initPromise = null;
    if (paintRaf !== null) cancelAnimationFrame(paintRaf);
    paintRaf = null;
    paintPacer.reset();
    backlog.reset();
    lastReady = -Infinity;
    followingPaint?.frame.close();
    followingPaint = null;
    coalesced = 0;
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
    paintRaf = null;
    let item = pendingPaint;
    if (!item) return;
    pendingPaint = null;
    const following = followingPaint;
    followingPaint = null;
    const catchUp = backlog.catchUp(performance.now(), item.readyAt, following?.readyAt, displayInterval);
    if (following && catchUp) {
      item.frame.close();
      coalesced++;
      item = following;
    } else if (following) {
      pendingPaint = following;
      paintRaf = requestAnimationFrame(flushPaint);
    }
    const { frame, frameSeq, geometryEpoch, decodeMs, readyAt } = item;
    try {
      const w = frame.displayWidth || frame.codedWidth;
      const h = frame.displayHeight || frame.codedHeight;
      if (canvas && w > 0 && h > 0) {
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
          ctx = canvas.getContext("2d", { alpha: false });
        }
        if (!ctx) {
          post({ type: "unavailable" });
          return;
        }
        ctx.drawImage(frame, 0, 0, w, h);
        // Keep the decoder's cadence even when the previous frame waited for vsync.
        paintPacer.advance(readyAt, displayInterval);
        post({
          type: "presented",
          frameSeq,
          geometryEpoch,
          width: w,
          height: h,
          decodeMs,
          presentWaitMs: performance.now() - readyAt,
          coalesced,
          codec: activeCodec,
          decoderMode,
          queueSize: decoder?.decodeQueueSize ?? 0,
        });
        coalesced = 0;
      }
    } finally {
      frame.close();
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
    const generation = decoderGeneration;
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
          if (generation !== decoderGeneration) return null;
          if (support.supported) {
            chosenConfig = cfg;
            chosenMode = hw === "prefer-hardware" ? "hardware" : "software";
            break;
          }
        } catch {
          if (generation !== decoderGeneration) return null;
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
        if (decoder !== next || !info) {
          frame.close();
          return;
        }
        samples.delete(frame.timestamp);
        const readyAt = performance.now();
        const delta = readyAt - lastReady;
        lastReady = readyAt;
        const item = {
          frame,
          frameSeq: info.frameSeq,
          geometryEpoch: info.geometryEpoch,
          decodeMs: Math.max(0, readyAt - info.startedAt),
          readyAt,
        };
        // Consecutive decoded frames can straddle a display tick. Keep at most
        // one adjacent surface, never a backlog of stale or mixed-size frames.
        const adjacent = delta >= displayInterval / 4 && delta < displayInterval * 1.5;
        if (pendingPaint) {
          const previous = followingPaint ?? pendingPaint;
          if (followingPaint) {
            pendingPaint.frame.close();
            pendingPaint = followingPaint;
            followingPaint = null;
            coalesced++;
          }
          if (
            adjacent &&
            item.geometryEpoch === previous.geometryEpoch &&
            item.frame.displayWidth === previous.frame.displayWidth &&
            item.frame.displayHeight === previous.frame.displayHeight
          ) {
            followingPaint = item;
            return;
          }
          pendingPaint.frame.close();
          coalesced++;
        }
        pendingPaint = item;
        if (paintRaf !== null) return;
        if (
          typeof requestAnimationFrame !== "function" ||
          (!adjacent && !paintPacer.remainingMs(readyAt, displayInterval))
        ) {
          flushPaint();
        } else {
          paintRaf = requestAnimationFrame(flushPaint);
        }
      },
      error: () => {
        if (decoder !== next) return;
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

  scope.onmessage = (ev: MessageEvent<DecodeWorkerInbound>) => {
    if (ev.origin && ev.origin !== scope.location?.origin) return;
    const msg = ev.data;
    if (msg.type === "init") {
      canvas = msg.canvas;
      ctx = canvas.getContext("2d", { alpha: false });
      return;
    }
    if (msg.type === "reset") {
      playbackGeneration = msg.generation;
      closeDecoder();
      lastTsUs = -1;
      lastIdrAt = -Infinity;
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
      displayInterval = msg.displayIntervalMs ?? 1000 / 120;
      const payload = msg.payload;
      const codecString = msg.isKey ? streamCodecString(msg.codec, payload) : undefined;
      const submit = (dec: VideoDecoder | null) => {
        if (!dec || dec !== decoder || dec.state !== "configured") return;
        if (msg.isConfigChange) waitKey = true;
        if (dec.decodeQueueSize >= MAX_WORKER_QUEUE) {
          post({ type: "dropped", count: 1 });
          waitKey = true;
          recoverWhenDrained(dec);
          return;
        }
        if (waitKey) {
          if (!msg.isKey) {
            post({ type: "dropped", count: 1 });
            if (!dec.ondequeue && recoveryTimer === undefined && dec.decodeQueueSize <= WORKER_RECOVERY_QUEUE)
              requestKey();
            return;
          }
          waitKey = false;
          clearRecovery();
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
          const pending = ensureDecoder(msg.codec, msg.width, msg.height, codecString).finally(() => {
            if (initPromise === pending) initPromise = null;
          });
          initPromise = pending;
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
    displayIntervalMs?: number;
    isKey: boolean;
    isConfigChange: boolean;
    payload: Uint8Array;
    transferable?: boolean;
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
    let generation = 0;
    worker.onmessage = (ev: MessageEvent<DecodeWorkerOutbound & { generation: number }>) => {
      const msg = ev.data;
      if (msg.generation !== generation) return;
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
        const { payload } = input;
        // A transferred view keeps its byte offset past the RMC2 header. Never detach a
        // pooled receive buffer, including a subarray returned by a fragmented relay read.
        const bytes =
          input.transferable && payload.buffer instanceof ArrayBuffer
            ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
            : new Uint8Array(payload);
        worker.postMessage(
          {
            type: "frame",
            codec: input.codec,
            width: input.width,
            height: input.height,
            frameSeq: input.frameSeq,
            geometryEpoch: input.geometryEpoch,
            captureTsUs: input.captureTsUs,
            ...(input.displayIntervalMs !== undefined && { displayIntervalMs: input.displayIntervalMs }),
            isKey: input.isKey,
            isConfigChange: input.isConfigChange,
            payload: bytes,
          } satisfies DecodeWorkerInbound,
          [bytes.buffer],
        );
      },
      reset() {
        generation++;
        worker.postMessage({ type: "reset", generation } satisfies DecodeWorkerInbound);
      },
      dispose() {
        worker.onmessage = null;
        worker.onerror = null;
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
