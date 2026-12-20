import { describe, expect, it } from "vitest";
import {
  COMPUTER_CURSOR_POSE_BYTES,
  COMPUTER_CURSOR_POSE_MAGIC,
  COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL,
  COMPUTER_FRAME_FLAG_CONFIG_CHANGE,
  COMPUTER_FRAME_FLAG_KEYFRAME,
  COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
  COMPUTER_FRAME_FLAG_ROI_REFRESH,
  COMPUTER_FRAME_HEADER_BYTES,
  COMPUTER_FRAME_HEADER_BYTES_V2,
  COMPUTER_FRAME_MAGIC,
  COMPUTER_FRAME_MAX_BYTES,
  COMPUTER_FRAME_MAX_DIMENSION,
  COMPUTER_STREAM_PACKET_CONTROL,
  COMPUTER_STREAM_PACKET_CURSOR_POSE,
  COMPUTER_STREAM_PACKET_MEDIA,
  ComputerActionObserveResult,
  ComputerAuditEvent,
  ComputerBlackoutMode,
  ComputerCapabilities,
  ComputerClickPacing,
  ComputerControlBatchRequest,
  ComputerControlEnvelope,
  ComputerFrameAnchor,
  ComputerInputAction,
  ComputerInputResult,
  ComputerLiveAnnotation,
  ComputerLiveAnnotationKind,
  ComputerLiveModeTransferRequest,
  ComputerLiveOverlayUpsertRequest,
  ComputerLiveRunnerStatus,
  ComputerLiveSettings,
  ComputerLiveSubMode,
  ComputerLoopTelemetryEntry,
  ComputerObserveAfterMode,
  ComputerObserveAfterOptions,
  ComputerOpenSession,
  ComputerRecordingOptions,
  ComputerRecordingStats,
  ComputerRedactedRect,
  ComputerRoutes,
  ComputerScope,
  ComputerSession,
  ComputerSessionMode,
  ComputerSettings,
  ComputerSubscriberTelemetry,
  ComputerTarget,
  ComputerViewerTicket,
  DEFAULT_COMPUTER_SETTINGS,
  decodeComputerFrameHeader,
  decodeComputerFrameHeaderAny,
  decodeComputerStreamPacket,
  decodeCursorPoseBinary,
  encodeComputerFrameHeader,
  encodeComputerFrameHeaderV2,
  encodeComputerStreamPacket,
  encodeCursorPoseBinary,
} from "./computer.ts";

describe("Computer recording", () => {
  it("keeps the default request optional and accepts only supported encoder settings", () => {
    expect(ComputerRecordingOptions.parse({})).toEqual({});
    for (const fps of [30, 60, 120]) {
      const request = { fps, codec: "hevc", quality: "high" };
      expect(ComputerRecordingOptions.parse(request)).toEqual(request);
    }
    for (const invalid of [
      { fps: 59.94 },
      { fps: 90 },
      { fps: "120" },
      { codec: "automatic" },
      { quality: "smooth" },
      { outputPath: "" },
    ]) {
      expect(ComputerRecordingOptions.safeParse(invalid).success).toBe(false);
    }
  });

  it("accepts sparse measured cadence independently of the requested FPS", () => {
    const video = {
      width: 2560,
      height: 1440,
      targetFps: 120,
      codec: "hevc",
      quality: "high",
      targetBitrate: 61_931_520,
      sourceFrames: 1,
      averageFps: 0.25,
      frames: 1,
      droppedFrames: 0,
    };
    expect(ComputerRecordingStats.parse(video)).toEqual(video);
    expect(ComputerRecordingStats.safeParse({ ...video, frames: 0 }).success).toBe(false);
  });
});

describe("Computer capability contract", () => {
  it("preserves native recording, vision, and media capabilities", () => {
    const capabilities = ComputerCapabilities.parse({
      pointerShape: true,
      backgroundInput: true,
      protectedRecording: true,
      studioApplicationAudio: true,
      scopedVisionFrames: true,
      media: {
        rustWebrtc: true,
        hevcWebrtc: false,
        opusAudio: true,
        directWs: true,
        browserMedia: true,
        inputFastPath: false,
        relayMux: true,
      },
    });
    expect(capabilities.media?.directWs).toBe(true);
    expect(capabilities.protectedRecording).toBe(true);
  });
});

describe("computer binary protocols", () => {
  it("encodes and decodes exact 32-byte RMC2 frame headers in little-endian", () => {
    const meta = {
      codec: "h264_annexb" as const,
      flags:
        COMPUTER_FRAME_FLAG_KEYFRAME |
        COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH |
        COMPUTER_FRAME_FLAG_ROI_REFRESH |
        COMPUTER_FRAME_FLAG_CONFIG_CHANGE,
      frameSeq: 42_949_672,
      geometryEpoch: 17,
      width: 2560,
      height: 1440,
      payloadLen: 131_072,
      captureTsUs: 1_760_000_000_123_456,
    };

    const encoded = encodeComputerFrameHeader(meta);
    expect(encoded.byteLength).toBe(COMPUTER_FRAME_HEADER_BYTES);
    // 0x524d4332 ("RMC2") stored little-endian: 0x32, 0x43, 0x4d, 0x52
    expect(Array.from(encoded.subarray(0, 4))).toEqual([0x32, 0x43, 0x4d, 0x52]);
    expect(encoded[4]).toBe(1);
    expect(encoded[5]).toBe(0);
    expect(encoded[6]).toBe(0x0f);
    expect(encoded[7]).toBe(0);

    const decoded = decodeComputerFrameHeader(encoded);
    expect(decoded).toEqual({ version: 1, ...meta });

    // Supports all 5 codecs and 4K / 8 MiB bounds
    for (const codec of ["h264_annexb", "hevc_annexb", "webp_lossless", "png_lossless", "jpeg"] as const) {
      const round = decodeComputerFrameHeader(
        encodeComputerFrameHeader({
          codec,
          flags: 0,
          frameSeq: 1,
          geometryEpoch: 0,
          width: COMPUTER_FRAME_MAX_DIMENSION,
          height: COMPUTER_FRAME_MAX_DIMENSION,
          payloadLen: COMPUTER_FRAME_MAX_BYTES,
          captureTsUs: 0,
        }),
      );
      expect(round?.codec).toBe(codec);
      expect(round?.width).toBe(4096);
      expect(round?.payloadLen).toBe(COMPUTER_FRAME_MAX_BYTES);
    }
  });

  it("rejects malformed or out-of-range 32-byte frame headers", () => {
    const valid = encodeComputerFrameHeader({
      codec: "webp_lossless",
      flags: COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
      frameSeq: 1,
      geometryEpoch: 1,
      width: 1440,
      height: 900,
      payloadLen: 4096,
      captureTsUs: 1000,
    });

    expect(decodeComputerFrameHeader(valid.subarray(0, 31))).toBeNull();

    const badMagic = valid.slice();
    badMagic[0] = 0x00;
    expect(decodeComputerFrameHeader(badMagic)).toBeNull();
    expect(COMPUTER_FRAME_MAGIC).toBe(0x524d4332);

    const badVersion = valid.slice();
    badVersion[4] = 2;
    expect(decodeComputerFrameHeader(badVersion)).toBeNull();

    const badCodec = valid.slice();
    badCodec[5] = 99;
    expect(decodeComputerFrameHeader(badCodec)).toBeNull();

    const oversizedPayload = valid.slice();
    new DataView(oversizedPayload.buffer).setUint32(20, COMPUTER_FRAME_MAX_BYTES + 1, true);
    expect(decodeComputerFrameHeader(oversizedPayload)).toBeNull();

    const oversizedWidth = valid.slice();
    new DataView(oversizedWidth.buffer).setUint16(16, COMPUTER_FRAME_MAX_DIMENSION + 1, true);
    expect(decodeComputerFrameHeader(oversizedWidth)).toBeNull();
  });

  it("rejects out-of-range uint32 and unsafe captureTsUs values when encoding frame headers", () => {
    const baseMeta = {
      codec: "h264_annexb" as const,
      flags: COMPUTER_FRAME_FLAG_KEYFRAME,
      frameSeq: 1,
      geometryEpoch: 1,
      width: 1440,
      height: 900,
      payloadLen: 1024,
      captureTsUs: 1000,
    };

    expect(() => encodeComputerFrameHeader({ ...baseMeta, captureTsUs: 2 ** 53 })).toThrow(RangeError);
    expect(() => encodeComputerFrameHeader({ ...baseMeta, captureTsUs: -1 })).toThrow(RangeError);
    expect(() => encodeComputerFrameHeader({ ...baseMeta, frameSeq: -1 })).toThrow(RangeError);
    expect(() => encodeComputerFrameHeader({ ...baseMeta, frameSeq: 0x1_0000_0000 })).toThrow(RangeError);
    expect(() => encodeComputerFrameHeader({ ...baseMeta, geometryEpoch: -1 })).toThrow(RangeError);
    expect(() => encodeComputerFrameHeader({ ...baseMeta, geometryEpoch: 0x1_0000_0000 })).toThrow(RangeError);

    const maxSafe = decodeComputerFrameHeader(
      encodeComputerFrameHeader({
        ...baseMeta,
        frameSeq: 0xffffffff,
        geometryEpoch: 0xffffffff,
        captureTsUs: Number.MAX_SAFE_INTEGER,
      }),
    );
    expect(maxSafe?.frameSeq).toBe(0xffffffff);
    expect(maxSafe?.geometryEpoch).toBe(0xffffffff);
    expect(maxSafe?.captureTsUs).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("encodes and decodes compact 20-byte cursor.pose binary frames", () => {
    const pose = {
      actorIndex: 3,
      nx: 0.25,
      ny: 0.75,
      rotationRad: -0.5,
      action: "drag" as const,
      seq: 9001,
    };

    const buf = encodeCursorPoseBinary(pose);
    expect(buf.byteLength).toBe(COMPUTER_CURSOR_POSE_BYTES);
    expect(buf[0]).toBe(COMPUTER_CURSOR_POSE_MAGIC);
    expect(buf[1]).toBe(1);
    expect(buf[3]).toBe(3);

    const decoded = decodeCursorPoseBinary(buf);
    expect(decoded).not.toBeNull();
    expect(decoded?.actorIndex).toBe(3);
    expect(decoded?.action).toBe("drag");
    expect(decoded?.seq).toBe(9001);
    expect(decoded?.nx).toBeCloseTo(0.25, 5);
    expect(decoded?.ny).toBeCloseTo(0.75, 5);
    expect(decoded?.rotationRad).toBeCloseTo(-0.5, 5);

    for (const action of ["idle", "move", "click", "drag", "type", "observe"] as const) {
      const round = decodeCursorPoseBinary(encodeCursorPoseBinary({ ...pose, action }));
      expect(round?.action).toBe(action);
    }

    expect(decodeCursorPoseBinary(buf.subarray(0, 19))).toBeNull();
    const badMagic = buf.slice();
    badMagic[0] = 0x51;
    expect(decodeCursorPoseBinary(badMagic)).toBeNull();

    const nanPose = encodeCursorPoseBinary({ ...pose, nx: Number.NaN });
    expect(decodeCursorPoseBinary(nanPose)).toBeNull();
  });

  it("frames and decodes shared stream packets for media, control JSON, and cursor pose", () => {
    const mediaPayload = new Uint8Array([1, 2, 3, 4]);
    const mediaPkt = encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_MEDIA, mediaPayload);
    const decodedMedia = decodeComputerStreamPacket(mediaPkt);
    expect(decodedMedia?.packetType).toBe(COMPUTER_STREAM_PACKET_MEDIA);
    expect(Array.from(decodedMedia?.payload ?? [])).toEqual([1, 2, 3, 4]);
    expect(decodedMedia?.byteLength).toBe(9);

    const ctrlBytes = new TextEncoder().encode(JSON.stringify({ type: "stream.request_idr", reason: "loss" }));
    const ctrlPkt = encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_CONTROL, ctrlBytes);
    expect(decodeComputerStreamPacket(ctrlPkt)?.packetType).toBe(COMPUTER_STREAM_PACKET_CONTROL);

    const poseBytes = encodeCursorPoseBinary({
      actorIndex: 0,
      nx: 0.5,
      ny: 0.5,
      rotationRad: 0,
      action: "move",
      seq: 1,
    });
    const posePkt = encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_CURSOR_POSE, poseBytes);
    expect(decodeComputerStreamPacket(posePkt)?.packetType).toBe(COMPUTER_STREAM_PACKET_CURSOR_POSE);

    // Partial buffer returns null
    expect(decodeComputerStreamPacket(mediaPkt.subarray(0, 7))).toBeNull();
    // Invalid packet type returns null
    const badType = mediaPkt.slice();
    badType[0] = 0x7f;
    expect(decodeComputerStreamPacket(badType)).toBeNull();
  });

  it("encodes and decodes exact 64-byte RMC2 v2 frame headers matching ramulus-media-core", () => {
    const v2 = encodeComputerFrameHeaderV2({
      codec: "png_lossless",
      flags: COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH | COMPUTER_FRAME_FLAG_ROI_REFRESH,
      frameSeq: 42,
      geometryEpoch: 7,
      width: 512,
      height: 256,
      payloadLen: 1024,
      captureTsUs: 1_700_000_000_123,
      generation: 3,
      baseFrameSeq: 41,
      regionRev: 9,
      renditionId: "primary",
      sourceKind: "browser_cdp",
      encodeUs: 2_450,
      sendQueueUs: 180,
      viewportW: 1440,
      viewportH: 900,
      scrollX: 0,
      scrollY: 320,
      zoomX1000: 1250,
      extFlags: COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL,
    });
    expect(v2.byteLength).toBe(COMPUTER_FRAME_HEADER_BYTES_V2);
    expect(Array.from(v2.subarray(0, 6))).toEqual([0x32, 0x43, 0x4d, 0x52, 2, 3]);
    expect(decodeComputerFrameHeader(v2)).toBeNull();
    expect(decodeComputerFrameHeaderAny(v2)).toEqual({
      version: 2,
      codec: "png_lossless",
      flags: COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH | COMPUTER_FRAME_FLAG_ROI_REFRESH,
      frameSeq: 42,
      geometryEpoch: 7,
      width: 512,
      height: 256,
      payloadLen: 1024,
      captureTsUs: 1_700_000_000_123,
      generation: 3,
      baseFrameSeq: 41,
      regionRev: 9,
      renditionId: "primary",
      sourceKind: "browser_cdp",
      encodeUs: 2_450,
      sendQueueUs: 180,
      viewportW: 1440,
      viewportH: 900,
      scrollX: 0,
      scrollY: 320,
      zoomX1000: 1250,
      extFlags: COMPUTER_FRAME_EXT_FLAG_CLEAR_DETAIL,
    });

    // Opus audio v2 header with 0x0 dimensions
    const opus = encodeComputerFrameHeaderV2({
      codec: "audio_opus",
      flags: 0,
      frameSeq: 1,
      geometryEpoch: 1,
      width: 0,
      height: 0,
      payloadLen: 160,
      captureTsUs: 123_456,
      generation: 1,
      baseFrameSeq: 0,
      regionRev: 0,
      renditionId: "primary",
      sourceKind: "computer",
      encodeUs: 120,
      sendQueueUs: 20,
      viewportW: 0,
      viewportH: 0,
      scrollX: 0,
      scrollY: 0,
      zoomX1000: 1000,
      extFlags: 0,
    });
    expect(decodeComputerFrameHeaderAny(opus)?.codec).toBe("audio_opus");

    // Control batch & subscriber telemetry schemas
    expect(
      ComputerControlBatchRequest.parse({
        items: [
          { seq: 1, leaseId: "l-1", action: { kind: "key_press", key: "a" } },
          { seq: 2, leaseId: "l-1", action: { kind: "key_press", key: "b" } },
        ],
      }).items,
    ).toHaveLength(2);
    expect(
      ComputerSubscriberTelemetry.parse({
        subscriberId: "sub-1",
        transport: "webrtc",
        renditionId: "primary",
        fps: 59.8,
        bweBps: 8_600_000,
        actualBitrateBps: 7_200_000,
        rttUs: 42_000,
        baselineRttUs: 38_000,
        lossPct: 0.2,
        nackCount: 1,
        pliCount: 0,
        droppedFrames: 0,
        freezeCount: 0,
        queueAgeMs: 4,
        limiterReason: "none",
        stages: {
          captureWaitUs: 7500,
          encodeUs: 3000,
          sendQueueUs: 1200,
          pacingDelayUs: 900,
          networkRttUs: 42000,
          jitterBufferUs: 8000,
          decodeUs: 3500,
          presentWaitUs: 5000,
        },
      }).limiterReason,
    ).toBe("none");
  });
});

describe("computer input, CJK/IME, schemas, and 3-tier settings", () => {
  it("validates full Unicode CJK/IME text and rejects unsafe control characters", () => {
    expect(ComputerInputAction.parse({ kind: "text", text: "你好，Ramulus！\nTab\t测试 🚀 𠮷" })).toEqual({
      kind: "text",
      text: "你好，Ramulus！\nTab\t测试 🚀 𠮷",
    });

    expect(() => ComputerInputAction.parse({ kind: "text", text: "" })).toThrow();
    expect(() => ComputerInputAction.parse({ kind: "text", text: "a".repeat(1025) })).toThrow();
    expect(() => ComputerInputAction.parse({ kind: "text", text: "hello\x00world" })).toThrow();
    expect(() => ComputerInputAction.parse({ kind: "text", text: "hello\x1b[31m" })).toThrow();
    expect(() => ComputerInputAction.parse({ kind: "text", text: "line\r\n" })).toThrow();
    expect(() => ComputerInputAction.parse({ kind: "text", text: "del\x7f" })).toThrow();
  });

  it("validates pointer/keyboard actions, control envelopes, targets, sessions, routes, and audit events", () => {
    expect(
      ComputerControlEnvelope.parse({
        type: "input",
        seq: 12,
        leaseId: "lease-1",
        action: { kind: "click", nx: 0.5, ny: 0.25, button: "left", clickCount: 2, geometryEpoch: 3 },
      }),
    ).toMatchObject({ type: "input", seq: 12 });

    expect(
      ComputerControlEnvelope.parse({
        type: "cursor.hit_result",
        reqId: 4,
        shape: "pointer",
        role: "AXButton",
        elementRect: { nx: 0.1, ny: 0.2, nw: 0.3, nh: 0.05 },
        interactive: true,
      }),
    ).toMatchObject({ shape: "pointer", interactive: true });

    expect(() => ComputerInputAction.parse({ kind: "pointer_move", nx: 1.2, ny: 0.5, geometryEpoch: 1 })).toThrow();

    const target = ComputerTarget.parse({
      id: "win:101:202",
      kind: "window",
      label: "Xcode",
      detail: "MyApp",
      appName: "Xcode",
      pid: 101,
      windowId: 202,
      displayId: null,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      spaceId: 1,
      onCurrentSpace: true,
      backgroundCapable: true,
      geometryEpoch: 1,
    });

    expect(ComputerTarget.safeParse({ ...target, kind: "virtual_display" }).success).toBe(false);

    const session = ComputerSession.parse({
      id: "cs_1",
      targetId: target.id,
      target,
      workspaceId: "w_1",
      agentId: "a_1",
      state: "agent_acting",
      controller: { kind: "agent", actorId: "a_1", leaseId: "l_1", expiresAt: 1_760_000_060_000 },
      transport: "local_ws",
      qualityPreset: "auto",
      recordingPath: null,
      handoff: {
        handoffId: "hf_1",
        agentId: "a_1",
        reason: "2FA prompt",
        kind: "verification",
        status: "waiting",
        requestedAt: 1_760_000_000_000,
        resolvedAt: null,
        resolutionNote: null,
      },
      createdAt: 1_760_000_000_000,
      updatedAt: 1_760_000_000_000,
    });
    expect(session.handoff?.status).toBe("waiting");

    const ticket = ComputerViewerTicket.parse({
      id: "vt_1",
      sessionId: "cs_1",
      extensionId: "computer",
      target,
      expiresAt: 1_760_000_030_000,
      wsPath: ComputerRoutes.stream("cs_1"),
      webrtcOfferPath: ComputerRoutes.webrtcOffer("cs_1"),
    });
    expect(ticket.wsPath).toBe("/api/computer/sessions/cs_1/stream");
    expect(ComputerRoutes.streamTicket("cs_1")).toBe("/api/computer/sessions/cs_1/stream-ticket");
    expect(ComputerRoutes.streamHttp("cs_1")).toBe("/api/computer/sessions/cs_1/stream-http");
    expect(ComputerRoutes.control("cs_1")).toBe("/api/computer/sessions/cs_1/control");
    expect(ComputerRoutes.webrtcIce("cs_1")).toBe("/api/computer/sessions/cs_1/webrtc/ice");

    const audit = ComputerAuditEvent.parse({
      id: "ca_1",
      sessionId: "cs_1",
      actorKind: "agent",
      actorId: "a_1",
      eventType: "input.click",
      targetId: target.id,
      detail: { blocked: false },
      outcome: "ok",
      createdAt: 1_760_000_000_000,
    });
    expect(audit.outcome).toBe("ok");
  });

  it("defaults to background input and preserves partial overrides", () => {
    const defaults = ComputerSettings.parse({});
    expect(defaults).toEqual(DEFAULT_COMPUTER_SETTINGS);
    expect(defaults.isolation).toEqual({ mode: "background_only" });
    expect(defaults.streaming.qualityPreset).toBe("auto");
    expect(defaults.streaming.maxFps).toBe(60);
    expect(defaults.streaming.losslessDelayMs).toBe(650);
    expect(defaults.mobile.defaultMode).toBe("direct");
    expect(defaults.mobile.haptics).toBe("medium");
    expect(defaults.safety.scopeMode).toBe("smart");
    expect(defaults.safety.sensitiveAppBlocklist).toContain("Keychain Access");
    expect(defaults.safety.maxActionsPerMinute).toBe(120);
    expect(defaults.cursor.colorMode).toBe("theme_adaptive");
    expect(defaults.cursor.motionStyle).toBe("signature_arc");
    expect(defaults.cursor.captureExclusion).toBe(true);
    expect(defaults.live).toEqual({
      enabled: false,
      defaultSubMode: "act",
      clickPacing: "instant",
      globalEmergencyShortcut: "CommandOrControl+Shift+.",
      doubleEscEmergencyStop: true,
      physicalPreemptThresholdPx: 16,
      blackoutMode: "exclude_and_mask",
      customRedactedRects: [],
      allowRealtimeModelDirect: true,
      voiceBargeIn: true,
      aiVisionMaxFps: 5,
      aiVisionMaxEdge: 1024,
    });
    expect(defaults.advanced.transportLock).toBe("auto");
    expect(defaults.advanced.queueDepth).toBe(2);
    expect(defaults.advanced.idleEncoderReleaseS).toBe(30);

    const partial = ComputerSettings.parse({
      streaming: { maxFps: 120, encoderPreference: "hevc" },
      advanced: { fastPath: "on" },
    });
    expect(partial.streaming.maxFps).toBe(120);
    expect(partial.streaming.encoderPreference).toBe("hevc");
    expect(partial.streaming.losslessDelayMs).toBe(650);
    expect(partial.advanced.fastPath).toBe("on");
    expect(partial.advanced.queueDepth).toBe(2);
    expect(partial.isolation.mode).toBe("background_only");
  });

  it("accepts previous background defaults without turning retired isolation into permission", () => {
    expect(ComputerSettings.parse({ isolation: { mode: "smart", cursorGuard: true } }).isolation).toEqual({
      mode: "background_only",
    });
    expect(ComputerSettings.safeParse({ isolation: { mode: "virtual_display" } }).success).toBe(false);
    expect(ComputerSettings.safeParse({ safety: { scopeMode: "virtual_display_only" } }).success).toBe(false);
    expect(ComputerScope.safeParse({ virtualDisplayOnly: true }).success).toBe(false);
    expect(ComputerScope.parse({ virtualDisplayOnly: false })).not.toHaveProperty("virtualDisplayOnly");
  });
});

describe("computer dual-mode live contracts", () => {
  it("validates ComputerLiveSettings defaults, partial overrides, and strict bounds", () => {
    expect(ComputerSessionMode.options).toEqual(["background", "live"]);
    expect(ComputerLiveSubMode.options).toEqual(["guide", "act"]);
    expect(ComputerClickPacing.options).toEqual(["instant", "confirm"]);
    expect(ComputerBlackoutMode.options).toEqual(["exclude_and_mask", "mask_only", "off"]);

    const rect = ComputerRedactedRect.parse({
      id: "mask-1",
      displayId: 1,
      nx: 0.1,
      ny: 0.2,
      nw: 0.3,
      nh: 0.15,
      label: "Password manager",
    });
    expect(rect.displayId).toBe(1);
    expect(
      ComputerRedactedRect.parse({ id: "mask-all", displayId: null, nx: 0, ny: 0, nw: 1, nh: 1 }).label,
    ).toBeUndefined();
    expect(ComputerRedactedRect.safeParse({ id: "", displayId: null, nx: 0, ny: 0, nw: 0.5, nh: 0.5 }).success).toBe(
      false,
    );
    expect(ComputerRedactedRect.safeParse({ id: "bad", displayId: 1, nx: 1.1, ny: 0, nw: 0.2, nh: 0.2 }).success).toBe(
      false,
    );

    const parsed = ComputerSettings.parse({
      live: {
        enabled: true,
        defaultSubMode: "act",
        clickPacing: "confirm",
        aiVisionMaxFps: 10,
        aiVisionMaxEdge: 1280,
        customRedactedRects: [rect],
      },
    });
    expect(parsed.live.enabled).toBe(true);
    expect(parsed.live.defaultSubMode).toBe("act");
    expect(parsed.live.clickPacing).toBe("confirm");
    expect(parsed.live.globalEmergencyShortcut).toBe("CommandOrControl+Shift+.");
    expect(parsed.live.doubleEscEmergencyStop).toBe(true);
    expect(parsed.live.physicalPreemptThresholdPx).toBe(16);
    expect(parsed.live.blackoutMode).toBe("exclude_and_mask");
    expect(parsed.live.customRedactedRects).toEqual([rect]);
    expect(parsed.live.aiVisionMaxFps).toBe(10);
    expect(parsed.live.aiVisionMaxEdge).toBe(1280);

    // Out-of-bounds live settings fail cleanly
    expect(ComputerLiveSettings.safeParse({ physicalPreemptThresholdPx: 3 }).success).toBe(false);
    expect(ComputerLiveSettings.safeParse({ physicalPreemptThresholdPx: 129 }).success).toBe(false);
    expect(ComputerLiveSettings.safeParse({ aiVisionMaxFps: 0 }).success).toBe(false);
    expect(ComputerLiveSettings.safeParse({ aiVisionMaxFps: 16 }).success).toBe(false);
    expect(ComputerLiveSettings.safeParse({ aiVisionMaxEdge: 512 }).success).toBe(false);
    expect(ComputerLiveSettings.safeParse({ globalEmergencyShortcut: "" }).success).toBe(false);
    expect(
      ComputerLiveSettings.safeParse({
        customRedactedRects: Array.from({ length: 17 }, (_, i) => ({
          id: `r-${i}`,
          displayId: 1,
          nx: 0,
          ny: 0,
          nw: 0.1,
          nh: 0.1,
        })),
      }).success,
    ).toBe(false);
  });

  it("extends ComputerOpenSession and ComputerSession with backward-compatible live mode and preemption fields", () => {
    expect(ComputerOpenSession.parse({ targetId: "win:10:20" })).toEqual({ targetId: "win:10:20" });
    expect(
      ComputerOpenSession.parse({
        targetId: "display:1",
        mode: "live",
        liveSubMode: "guide",
        lifecycle: "task",
      }),
    ).toEqual({
      targetId: "display:1",
      mode: "live",
      liveSubMode: "guide",
      lifecycle: "task",
    });
    expect(ComputerOpenSession.safeParse({ targetId: "display:1", mode: "foreground" }).success).toBe(false);
    expect(ComputerOpenSession.safeParse({ targetId: "display:1", extraField: true }).success).toBe(false);

    const target = ComputerTarget.parse({
      id: "display:1",
      kind: "display",
      label: "Built-in Retina Display",
      detail: null,
      appName: null,
      pid: null,
      windowId: null,
      displayId: 1,
      bounds: { x: 0, y: 0, width: 1728, height: 1117 },
      spaceId: 1,
      onCurrentSpace: true,
      backgroundCapable: false,
      geometryEpoch: 2,
    });

    const liveSession = ComputerSession.parse({
      id: "cs_live_1",
      targetId: target.id,
      target,
      workspaceId: "w_1",
      agentId: "a_1",
      state: "human_control",
      controller: { kind: "human", actorId: "human", leaseId: null, expiresAt: null },
      transport: "local_ws",
      qualityPreset: "sharp",
      mode: "live",
      liveSubMode: "act",
      preempted: true,
      preemptReason: "physical_pointer_move",
      recordingPath: null,
      handoff: null,
      createdAt: 1_760_000_000_000,
      updatedAt: 1_760_000_005_000,
    });
    expect(liveSession.mode).toBe("live");
    expect(liveSession.liveSubMode).toBe("act");
    expect(liveSession.preempted).toBe(true);
    expect(liveSession.preemptReason).toBe("physical_pointer_move");
  });

  it("validates live annotations, overlay upsert requests, and mode transfer requests", () => {
    expect(ComputerLiveAnnotationKind.options).toEqual([
      "circle",
      "rect",
      "arrow",
      "label",
      "highlight",
      "confirm_ring",
    ]);

    const arrow = ComputerLiveAnnotation.parse({
      id: "ann-1",
      kind: "arrow",
      nx: 0.2,
      ny: 0.3,
      toNx: 0.5,
      toNy: 0.6,
      label: "Click Save",
      color: "#ff7a59",
      ttlMs: 4000,
      geometryEpoch: 5,
    });
    const confirm = ComputerLiveAnnotation.parse({
      id: "ann-2",
      kind: "confirm_ring",
      nx: 0.5,
      ny: 0.6,
      nw: 0.08,
      nh: 0.08,
      confirmTimeoutMs: 2500,
    });
    expect(arrow.toNx).toBe(0.5);
    expect(confirm.confirmTimeoutMs).toBe(2500);
    expect(ComputerLiveAnnotation.safeParse({ id: "bad", kind: "circle", nx: -0.1, ny: 0.5 }).success).toBe(false);

    const upsert = ComputerLiveOverlayUpsertRequest.parse({
      annotations: [arrow, confirm],
      replace: true,
      observedFrameSeq: 120,
      expectedGeometryEpoch: 5,
    });
    expect(upsert.annotations).toHaveLength(2);
    expect(upsert.observedFrameSeq).toBe(120);

    const transfer = ComputerLiveModeTransferRequest.parse({
      mode: "background",
      targetId: "win:101:202",
      reason: "handoff-bg for long verification",
    });
    expect(transfer.mode).toBe("background");
    expect(ComputerLiveModeTransferRequest.parse({ mode: "live", liveSubMode: "guide" }).liveSubMode).toBe("guide");
  });

  it("validates observe-after options/results, frame anchors, and loop telemetry entries", () => {
    expect(ComputerObserveAfterMode.options).toEqual(["none", "ax_diff", "frame", "both"]);
    expect(ComputerObserveAfterOptions.parse({})).toEqual({ mode: "none" });
    expect(ComputerObserveAfterOptions.parse({ mode: "both", settleMs: 120, maxEdge: 1024 })).toEqual({
      mode: "both",
      settleMs: 120,
      maxEdge: 1024,
    });
    expect(ComputerObserveAfterOptions.safeParse({ mode: "frame", settleMs: -1 }).success).toBe(false);

    const observe = ComputerActionObserveResult.parse({
      frameSeq: 88,
      captureTsUs: 1_760_000_000_123_456,
      geometryEpoch: 4,
      width: 1024,
      height: 640,
      mimeType: "image/jpeg",
      frameBase64: "AQID",
      axDiff: { added: 2, removed: 0 },
      timingsUs: { captureUs: 4100, blackoutUs: 600, encodeUs: 3200 },
    });
    expect(observe.timingsUs?.captureUs).toBe(4100);
    expect(ComputerInputResult.parse({ status: "confirmed", observe }).observe?.frameSeq).toBe(88);
    expect(ComputerInputResult.parse({ status: "sent" })).toEqual({ status: "sent" });

    const anchor = ComputerFrameAnchor.parse({
      frameSeq: 88,
      captureTsUs: 1_760_000_000_123_456,
      geometryEpoch: 4,
      displayId: 1,
      cursorNx: 0.45,
      cursorNy: 0.52,
    });
    expect(anchor.cursorNx).toBe(0.45);
    expect(ComputerFrameAnchor.safeParse({ ...anchor, frameSeq: -1 }).success).toBe(false);

    const telemetry = ComputerLoopTelemetryEntry.parse({
      ts: 1_760_000_000_500,
      sessionId: "cs_live_1",
      agentId: "a_1",
      mode: "live",
      actionKind: "click",
      outcome: "ok",
      captureUs: 4000,
      blackoutUs: 500,
      encodeUs: 2500,
      llmTtftMs: 210,
      llmDecodeMs: 95,
      safetyWaitMs: 0,
      ipcDispatchMs: 4,
      osInjectMs: 6,
      damageSettledMs: 42,
      totalStepMs: 364,
    });
    expect(telemetry.totalStepMs).toBe(364);
    expect(ComputerLoopTelemetryEntry.safeParse({ ...telemetry, totalStepMs: -5 }).success).toBe(false);
  });

  it("supports stale-frame guards on input actions/batches and live control envelope variants", () => {
    expect(
      ComputerInputAction.parse({
        kind: "click",
        nx: 0.4,
        ny: 0.6,
        geometryEpoch: 3,
        observedFrameSeq: 55,
        expectedGeometryEpoch: 3,
      }),
    ).toMatchObject({ kind: "click", observedFrameSeq: 55, expectedGeometryEpoch: 3 });

    expect(
      ComputerInputAction.parse({
        kind: "text",
        text: "hello",
        observedFrameSeq: 56,
        expectedGeometryEpoch: 3,
      }),
    ).toMatchObject({ kind: "text", observedFrameSeq: 56 });

    expect(
      ComputerControlBatchRequest.parse({
        items: [
          {
            seq: 1,
            leaseId: "l-1",
            observedFrameSeq: 56,
            expectedGeometryEpoch: 3,
            observeAfter: { mode: "frame", settleMs: 80, maxEdge: 1024 },
            action: { kind: "key_press", key: "Return" },
          },
        ],
      }).items[0]?.observeAfter?.mode,
    ).toBe("frame");

    expect(
      ComputerControlEnvelope.parse({
        type: "input",
        seq: 15,
        leaseId: "lease-1",
        observedFrameSeq: 70,
        expectedGeometryEpoch: 4,
        observeAfter: { mode: "ax_diff" },
        action: { kind: "click", nx: 0.5, ny: 0.5, geometryEpoch: 4 },
      }),
    ).toMatchObject({ type: "input", observedFrameSeq: 70 });

    expect(
      ComputerControlEnvelope.parse({
        type: "input.result",
        seq: 15,
        outcome: { ok: true },
        observe: { frameSeq: 71, geometryEpoch: 4 },
      }),
    ).toMatchObject({ type: "input.result", observe: { frameSeq: 71 } });

    expect(
      ComputerControlEnvelope.parse({
        type: "overlay.annotations.upsert",
        replace: true,
        annotations: [{ id: "g-1", kind: "highlight", nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.1, ttlMs: 3000 }],
      }),
    ).toMatchObject({ type: "overlay.annotations.upsert", replace: true });

    expect(
      ComputerControlEnvelope.parse({
        type: "overlay.annotations.clear",
        ids: ["g-1"],
        reason: "step_complete",
      }),
    ).toMatchObject({ type: "overlay.annotations.clear", ids: ["g-1"] });

    expect(ComputerControlEnvelope.parse({ type: "overlay.annotations.clear" })).toEqual({
      type: "overlay.annotations.clear",
    });

    expect(
      ComputerControlEnvelope.parse({
        type: "voice.barge_in",
        ts: 1_760_000_000_999,
        source: "user_speech",
        reason: "user interrupted instruction",
      }),
    ).toMatchObject({ type: "voice.barge_in", source: "user_speech" });

    expect(
      ComputerControlEnvelope.parse({
        type: "session.mode_changed",
        mode: "live",
        liveSubMode: "guide",
        preempted: true,
        reason: "physical_preempt",
      }),
    ).toMatchObject({ type: "session.mode_changed", mode: "live", liveSubMode: "guide", preempted: true });
  });
});

describe("Live first-feedback coverage", () => {
  it("keeps queue delay separate from tool service and accepts older snapshots", () => {
    const schema = ComputerLiveRunnerStatus.pick({ timings: true });
    const tool = { samples: 1, p50Ms: 3, p95Ms: 3 };
    const readyToStart = { samples: 1, p50Ms: 600, p95Ms: 600 };
    expect(schema.parse({ timings: { tool } })).toEqual({ timings: { tool } });
    expect(schema.parse({ timings: { tool, readyToStart } })).toEqual({ timings: { tool, readyToStart } });
    expect(schema.safeParse({ timings: { readyToStart: { ...readyToStart, p95Ms: -1 } } }).success).toBe(false);
  });

  it("keeps legacy status valid and excludes correlation IDs from the public aggregate", () => {
    const schema = ComputerLiveRunnerStatus.pick({ feedbackCoverage: true });
    expect(schema.parse({})).toEqual({});
    const coverage = { matched: 2, estimated: 1, missing: 4, cancelled: 1, pending: 3 };
    expect(schema.parse({ feedbackCoverage: { ...coverage, requestId: "private", responseId: "private" } })).toEqual({
      feedbackCoverage: coverage,
    });
    expect(schema.safeParse({ feedbackCoverage: { ...coverage, pending: -1 } }).success).toBe(false);
  });
});
