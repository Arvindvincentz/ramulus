// Reproducible end-to-end media pipeline benchmark harness (#T1).
// Measures baseline & post-Rustification stage latencies, burst packetization,
// rate adaptation under stable high RTT vs congestion, Browser framing overhead,
// and RelayMux mixed-traffic interactive contention.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { DirectViewerRate } from "../apps/host/src/computer/viewer-rate.ts";
import {
  BrowserFrameReader,
  COMPUTER_FRAME_FLAG_KEYFRAME,
  encodeBrowserFrame,
  encodeComputerFrameHeader,
} from "../packages/core/src/index.ts";

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(3));
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(3));
}

// Synthetic Annex-B IDR frame: SPS + PPS + IDR slice payload of target size.
function makeSyntheticAnnexBIdr(sizeBytes: number): Buffer {
  const sps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f, 0x8c, 0x68, 0x05, 0x00, 0x5b, 0xa1]);
  const pps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80]);
  const idrHeader = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]);
  const bodyLen = Math.max(16, sizeBytes - sps.length - pps.length - idrHeader.length);
  const body = Buffer.alloc(bodyLen, 0x5a);
  return Buffer.concat([sps, pps, idrHeader, body]);
}

async function benchWeriftPacketizer(): Promise<Record<string, unknown>> {
  let weriftMod: {
    H264Packetizer?: new (
      opts: Record<string, unknown>,
    ) => { packetize(buf: Buffer, ts: number, opts?: { isKeyframe?: boolean }): unknown[] };
  } | null = null;
  try {
    const req = createRequire(resolve(import.meta.dirname, "../apps/host/package.json"));
    weriftMod = req("werift") as typeof weriftMod;
  } catch {
    return { available: false, reason: "werift_removed_or_unavailable" };
  }
  if (!weriftMod?.H264Packetizer) {
    return { available: false, reason: "werift_H264Packetizer_unavailable" };
  }

  const sizesKiB = [16, 96, 256];
  const results: Record<string, unknown> = {};
  for (const kib of sizesKiB) {
    const packetizer = new weriftMod.H264Packetizer({
      inputFormat: "annexb",
      payloadType: 96,
      ssrc: 0x12345678,
    });
    const frame = makeSyntheticAnnexBIdr(kib * 1024);
    const timesUs: number[] = [];
    let packetCount = 0;
    for (let i = 0; i < 60; i++) {
      const t0 = performance.now();
      const pkts = packetizer.packetize(frame, i * 1500, { isKeyframe: true });
      const elapsedUs = (performance.now() - t0) * 1000;
      packetCount = pkts.length;
      if (i >= 5) timesUs.push(elapsedUs);
    }
    const serializationMsAt8Mbps = Number((((kib * 1024 * 8) / 8_000_000) * 1000).toFixed(2));
    results[`${kib}KiB`] = {
      packetsPerIdr: packetCount,
      packetizeP50Us: percentile(timesUs, 50),
      packetizeP95Us: percentile(timesUs, 95),
      unpacedBurstMsAt8Mbps: serializationMsAt8Mbps,
      pacingBitrateBps: 0,
    };
  }
  return { available: true, results };
}

function benchDirectViewerRate(): Record<string, unknown> {
  const base = { maxFps: 60, maxBitrateBps: 20_000_000 };
  const runSteadyRtt = (rttMs: number) => {
    const rate = new DirectViewerRate({
      stepDownCooldownMs: 500,
      stepUpWindowMs: 5_000,
      minBitrateBps: 500_000,
    });
    let downgrades = 0;
    for (let s = 1; s <= 30; s++) {
      rate.noteVideo();
      const prev = JSON.stringify(rate.limit());
      rate.observe(
        {
          type: "stream.telemetry",
          probeSeq: Math.ceil(s / 3),
          rttMs,
          decodeMs: 4,
          renderFps: 60,
          droppedFrames: 0,
          bufferFrames: 0,
        },
        base,
        s * 1_000,
      );
      if (JSON.stringify(rate.limit()) !== prev) downgrades++;
    }
    return { finalLimit: rate.limit(), downgrades };
  };

  const runCongestionAndRecovery = () => {
    const rate = new DirectViewerRate({
      stepDownCooldownMs: 500,
      stepUpWindowMs: 5_000,
      minBitrateBps: 500_000,
    });
    // Establish 40ms baseline
    for (let s = 1; s <= 5; s++) {
      rate.noteVideo();
      rate.observe(
        {
          type: "stream.telemetry",
          probeSeq: s,
          rttMs: 40,
          decodeMs: 4,
          renderFps: 60,
          droppedFrames: 0,
          bufferFrames: 0,
        },
        base,
        s * 1_000,
      );
    }
    // Inject queueing delay + backlog
    for (let s = 6; s <= 9; s++) {
      rate.noteVideo();
      rate.observe(
        {
          type: "stream.telemetry",
          probeSeq: s,
          rttMs: 130,
          decodeMs: 6,
          renderFps: 45,
          droppedFrames: 4,
          bufferFrames: 7,
        },
        base,
        s * 1_000,
      );
    }
    const afterCongestion = rate.limit();
    // Recover for 25s
    for (let s = 10; s <= 35; s++) {
      rate.noteVideo();
      rate.observe(
        {
          type: "stream.telemetry",
          probeSeq: s,
          rttMs: 42,
          decodeMs: 4,
          renderFps: 60,
          droppedFrames: 0,
          bufferFrames: 0,
        },
        base,
        s * 1_000,
      );
    }
    return { afterCongestion, afterRecovery: rate.limit() };
  };

  return {
    steady80ms: runSteadyRtt(80),
    steady220ms: runSteadyRtt(220),
    congestionRecovery: runCongestionAndRecovery(),
  };
}

function benchBrowserFraming(): Record<string, unknown> {
  const frames = 200;
  const rawJpeg = Buffer.alloc(96 * 1024, 0xd8);
  rawJpeg[0] = 0xff;
  rawJpeg[1] = 0xd8;
  const b64Sample = rawJpeg.toString("base64");

  const b64TimesUs: number[] = [];
  let b64WireBytes = 0;
  for (let i = 0; i < frames; i++) {
    const t0 = performance.now();
    const json = JSON.stringify({
      type: "frame",
      dataBase64: b64Sample,
      mime: "image/jpeg",
      width: 1440,
      height: 900,
      timestamp: 1700000000000 + i * 16,
    });
    b64WireBytes = Buffer.byteLength(json, "utf8");
    const parsed = JSON.parse(json) as { dataBase64: string };
    const decoded = Buffer.from(parsed.dataBase64, "base64");
    const elapsedUs = (performance.now() - t0) * 1000;
    if (decoded.byteLength !== rawJpeg.byteLength) throw new Error("unexpected decode len");
    if (i >= 10) b64TimesUs.push(elapsedUs);
  }

  const binTimesUs: number[] = [];
  let binWireBytes = 0;
  const reader = new BrowserFrameReader();
  for (let i = 0; i < frames; i++) {
    const t0 = performance.now();
    const pkt = encodeBrowserFrame(rawJpeg, 1440, 900);
    binWireBytes = pkt.byteLength;
    let decodedLen = 0;
    reader.push(pkt, (jpeg) => {
      decodedLen = jpeg.byteLength;
    });
    const elapsedUs = (performance.now() - t0) * 1000;
    if (decodedLen !== rawJpeg.byteLength) throw new Error("unexpected binary len");
    if (i >= 10) binTimesUs.push(elapsedUs);
  }

  return {
    frameRawBytes: rawJpeg.byteLength,
    base64JsonWireBytes: b64WireBytes,
    binaryWireBytes: binWireBytes,
    bandwidthSavingsPct: Number((((b64WireBytes - binWireBytes) / b64WireBytes) * 100).toFixed(2)),
    base64JsonP50Us: percentile(b64TimesUs, 50),
    base64JsonP95Us: percentile(b64TimesUs, 95),
    binaryP50Us: percentile(binTimesUs, 50),
    binaryP95Us: percentile(binTimesUs, 95),
  };
}

function benchRmc2Header(): Record<string, unknown> {
  const timesUs: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const t0 = performance.now();
    const hdr = encodeComputerFrameHeader({
      codec: "h264_annexb",
      flags: COMPUTER_FRAME_FLAG_KEYFRAME,
      frameSeq: i,
      geometryEpoch: 1,
      width: 1920,
      height: 1080,
      payloadLen: 65536,
      captureTsUs: 1_700_000_000_000 + i * 8333,
    });
    const elapsedUs = (performance.now() - t0) * 1000;
    if (hdr.byteLength !== 32) throw new Error("unexpected header len");
    if (i >= 100) timesUs.push(elapsedUs);
  }
  return {
    iterations: timesUs.length,
    encodeMeanUs: mean(timesUs),
    encodeP95Us: percentile(timesUs, 95),
  };
}

async function benchEventLoopUnderMediaLoad(): Promise<Record<string, unknown>> {
  // Simulate 120 FPS 96 KiB frame copies on Node event loop for 250ms
  const lagsMs: number[] = [];
  const frame = Buffer.alloc(96 * 1024, 0x33);
  let last = performance.now();
  const intervalMs = 8;
  await new Promise<void>((resolveDone) => {
    let ticks = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      lagsMs.push(Math.max(0, now - last - intervalMs));
      last = now;
      // Simulate UDS read copy + packet prefix copy + Buffer alloc
      const copy1 = Uint8Array.from(frame);
      const copy2 = Buffer.allocUnsafe(copy1.byteLength + 37);
      copy2.set(copy1, 37);
      ticks++;
      if (ticks >= 30) {
        clearInterval(timer);
        resolveDone();
      }
    }, intervalMs);
  });
  return {
    samples: lagsMs.length,
    eventLoopLagP50Ms: percentile(lagsMs, 50),
    eventLoopLagP95Ms: percentile(lagsMs, 95),
  };
}

async function main() {
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;

  const report = {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    benchmarks: {
      weriftPacketizer: await benchWeriftPacketizer(),
      directViewerRate: benchDirectViewerRate(),
      browserFraming: benchBrowserFraming(),
      rmc2Header: benchRmc2Header(),
      nodeEventLoop120FpsCopy: await benchEventLoopUnderMediaLoad(),
    },
  };

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath) {
    const abs = resolve(outPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, json, "utf8");
    console.log(`[bench-media-pipeline] wrote ${abs}`);
  } else {
    process.stdout.write(json);
  }
}

await main();
