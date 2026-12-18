import { expect, it, vi } from "vitest";
import type { DecodeWorkerInbound, DecodeWorkerOutbound } from "./computer-decode-worker.ts";

it("discards pending codec probes and late decoder callbacks across viewer resets", async () => {
  const posted: DecodeWorkerOutbound[] = [];
  const decoders: VideoDecoderInit[] = [];
  const drawImage = vi.fn();
  const context = { drawImage, clearRect: vi.fn() };
  const canvas = { width: 4, height: 4, getContext: () => context } as unknown as OffscreenCanvas;
  let finishProbe!: (result: { supported: boolean }) => void;
  const firstProbe = new Promise<{ supported: boolean }>((resolve) => {
    finishProbe = resolve;
  });
  class Decoder {
    static isConfigSupported = vi.fn().mockReturnValueOnce(firstProbe).mockResolvedValue({ supported: true });
    state = "configured";
    decodeQueueSize = 0;
    constructor(init: VideoDecoderInit) {
      decoders.push(init);
    }
    configure() {}
    decode() {}
    close() {
      this.state = "closed";
    }
  }
  vi.stubGlobal("VideoDecoder", Decoder);
  vi.stubGlobal("EncodedVideoChunk", class {});
  vi.stubGlobal("document", undefined);
  vi.stubGlobal("postMessage", (message: DecodeWorkerOutbound) => posted.push(message));
  vi.stubGlobal("onmessage", null);
  vi.stubGlobal("requestAnimationFrame", undefined);
  const send = (data: DecodeWorkerInbound) => globalThis.onmessage?.call(window, new MessageEvent("message", { data }));
  const push = (frameSeq: number) =>
    send({
      type: "frame",
      codec: "h264_annexb",
      width: 4,
      height: 4,
      frameSeq,
      captureTsUs: frameSeq * 100,
      geometryEpoch: 1,
      isKey: true,
      isConfigChange: false,
      payload: new ArrayBuffer(4),
    });
  const frame = (timestamp: number) => ({ timestamp, displayWidth: 4, displayHeight: 4, close: vi.fn() });
  try {
    vi.resetModules();
    await import("./computer-decode-worker.ts");
    send({ type: "init", canvas });
    push(1);
    send({ type: "reset", generation: 1 });
    finishProbe({ supported: true });
    await firstProbe;
    expect(decoders).toHaveLength(0);
    push(2);
    await vi.waitFor(() => expect(decoders).toHaveLength(1));
    send({ type: "reset", generation: 2 });
    push(3);
    await vi.waitFor(() => expect(decoders).toHaveLength(2));
    const late = frame(200);
    decoders[0]!.output(late as unknown as VideoFrame);
    decoders[0]!.error(new DOMException("late"));
    const unmatched = frame(999);
    decoders[1]!.output(unmatched as unknown as VideoFrame);
    expect(late.close).toHaveBeenCalledOnce();
    expect(unmatched.close).toHaveBeenCalledOnce();
    const current = frame(300);
    decoders[1]!.output(current as unknown as VideoFrame);
    await Promise.resolve();
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(current, 0, 0, 4, 4);
    expect(posted).toEqual([expect.objectContaining({ type: "presented", frameSeq: 3, generation: 2 })]);
  } finally {
    vi.unstubAllGlobals();
  }
});
