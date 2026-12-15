import { describe, expect, it, vi } from "vitest";
import {
  CURSOR_PREDICTION_FADE_MS,
  CURSOR_PREDICTION_IDLE_MS,
  CURSOR_PREDICTION_RIPPLE_MS,
  CURSOR_PREDICTION_RTT_THRESHOLD_MS,
  CursorPredictor,
  shouldEnableCursorPrediction,
} from "./cursor-prediction.ts";
import {
  probeHevcHighChromaDecodeSupport,
  resetHevcHighChromaProbeForTest,
  streamCodecString,
} from "./stream-codec.ts";

describe("CursorPredictor", () => {
  it("stays disabled on local loopback low-RTT sessions and activates on remote or >=35ms RTT", () => {
    expect(shouldEnableCursorPrediction({ interactive: true, isRemoteHost: false, rttMs: 4 })).toBe(false);
    expect(
      shouldEnableCursorPrediction({
        interactive: true,
        isRemoteHost: false,
        rttMs: CURSOR_PREDICTION_RTT_THRESHOLD_MS - 1,
      }),
    ).toBe(false);
    expect(
      shouldEnableCursorPrediction({
        interactive: true,
        isRemoteHost: false,
        rttMs: CURSOR_PREDICTION_RTT_THRESHOLD_MS,
      }),
    ).toBe(true);
    expect(shouldEnableCursorPrediction({ interactive: true, isRemoteHost: true, rttMs: 12 })).toBe(true);
    expect(shouldEnableCursorPrediction({ interactive: false, isRemoteHost: true, rttMs: 120 })).toBe(false);
    expect(
      shouldEnableCursorPrediction({
        interactive: true,
        isRemoteHost: true,
        rttMs: 120,
        suppressForLocalVectorCursor: true,
      }),
    ).toBe(false);
  });

  it("predicts immediately at 0ms on remote move and fades out cleanly once remote pose converges", () => {
    const predictor = new CursorPredictor();
    predictor.updateLocalPointer(0.4, 0.6, 100);

    const immediate = predictor.sample({ nowMs: 100, interactive: true, isRemoteHost: true, rttMs: 90 });
    expect(immediate.visible).toBe(true);
    expect(immediate.nx).toBeCloseTo(0.4, 4);
    expect(immediate.ny).toBeCloseTo(0.6, 4);
    expect(immediate.opacity).toBeGreaterThan(0.7);

    // Remote pose still lagging far behind -> reticle stays visible
    predictor.recordRemotePose(0.32, 0.55, 130);
    const lagging = predictor.sample({ nowMs: 130, interactive: true, isRemoteHost: true, rttMs: 90 });
    expect(lagging.visible).toBe(true);
    expect(lagging.driftNorm).toBeGreaterThan(0.05);

    // Remote pose catches up within convergence epsilon -> smoothly fades to invisible
    predictor.recordRemotePose(0.401, 0.599, 180);
    const midFade = predictor.sample({
      nowMs: 180 + CURSOR_PREDICTION_FADE_MS / 2,
      interactive: true,
      isRemoteHost: true,
      rttMs: 90,
    });
    expect(midFade.visible).toBe(true);
    expect(midFade.opacity).toBeLessThan(0.6);

    const settled = predictor.sample({
      nowMs: 180 + CURSOR_PREDICTION_FADE_MS + 10,
      interactive: true,
      isRemoteHost: true,
      rttMs: 90,
    });
    expect(settled.visible).toBe(false);
    expect(settled.opacity).toBe(0);
  });

  it("fades out automatically after idle duration when remote host omits human cursor poses", () => {
    const predictor = new CursorPredictor();
    predictor.updateLocalPointer(0.25, 0.75, 1000);

    const stillActive = predictor.sample({
      nowMs: 1000 + CURSOR_PREDICTION_IDLE_MS - 20,
      interactive: true,
      isRemoteHost: true,
      rttMs: 80,
    });
    expect(stillActive.visible).toBe(true);

    const hiddenAfterIdle = predictor.sample({
      nowMs: 1000 + CURSOR_PREDICTION_IDLE_MS + CURSOR_PREDICTION_FADE_MS + 5,
      interactive: true,
      isRemoteHost: true,
      rttMs: 80,
    });
    expect(hiddenAfterIdle.visible).toBe(false);
  });

  it("stays visible while pressed and tracks bounded click ripples with 280ms lifetime", () => {
    const predictor = new CursorPredictor();
    predictor.setPressed(true, 500);
    const r1 = predictor.recordClick(0.5, 0.5, "left", 1, 500);
    const r2 = predictor.recordClick(0.52, 0.52, "right", 1, 520);
    const r3 = predictor.recordClick(0.55, 0.55, "left", 2, 540);
    expect(r1.kind).toBe("left");
    expect(r2.kind).toBe("right");
    expect(r3.kind).toBe("double");
    expect(predictor.activeRipples(550)).toHaveLength(3);
    expect(predictor.activeRipples(540 + CURSOR_PREDICTION_RIPPLE_MS + 1)).toHaveLength(0);

    const whileHeld = predictor.sample({
      nowMs: 2500,
      interactive: true,
      isRemoteHost: true,
      rttMs: 110,
    });
    expect(whileHeld.visible).toBe(true);
    expect(whileHeld.pressed).toBe(true);
    expect(whileHeld.opacity).toBe(1);
  });
});

describe("HEVC Range Extensions (4:4:4 / 4:2:2) codec parsing & WebCodecs probing", () => {
  it("extracts hev1.4.* codec string from HEVC Format Range Extensions SPS and probes hardware decode support", async () => {
    // Annex-B HEVC SPS NAL (type 33 => header byte 0x42, 0x01), vps/max_sub_layers byte 0x01,
    // profile_tier_level: profile_idc = 4 (Range Extensions), compat = 0x10000000, constraint = 0x90, level = 120 (L4.0)
    const sps = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x04, 0x08, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 120,
    ]);
    const parsed = streamCodecString("hevc_annexb", sps);
    expect(parsed).toMatch(/^hev1\.4\.[0-9a-f]+\.L120\.90$/);

    const origVD = globalThis.VideoDecoder;
    resetHevcHighChromaProbeForTest();
    try {
      vi.stubGlobal("VideoDecoder", {
        isConfigSupported: vi.fn(async (cfg: { codec: string }) => ({
          supported: cfg.codec.startsWith("hvc1.4."),
        })),
      });
      await expect(probeHevcHighChromaDecodeSupport()).resolves.toBe(true);
      resetHevcHighChromaProbeForTest();
      vi.stubGlobal("VideoDecoder", {
        isConfigSupported: vi.fn(async () => ({ supported: false })),
      });
      await expect(probeHevcHighChromaDecodeSupport()).resolves.toBe(false);
    } finally {
      resetHevcHighChromaProbeForTest();
      vi.stubGlobal("VideoDecoder", origVD);
    }
  });
});
