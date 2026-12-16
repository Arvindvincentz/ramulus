import { createHostStore } from "@ramulus/client";
import {
  COMPUTER_FRAME_FLAG_KEYFRAME,
  COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
  COMPUTER_FRAME_FLAG_ROI_REFRESH,
  DEFAULT_COMPUTER_SETTINGS,
  encodeComputerRoiPayload,
  type ItemOf,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef, useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import {
  type ComputerLiveCapsuleAction,
  type ComputerLiveEmergencyStopPayload,
  type PlatformKind,
  type SystemPrivacyPane,
  type WorkbenchComputerLiveAdapter,
  type WorkbenchPlatform,
  webPlatform,
} from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext, setActiveCssZoom, TabVisibilityContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { BuiltinSkillsPopover } from "../workbench/BuiltinSkillsPicker.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { useVoiceDictation } from "../workbench/use-voice-dictation.ts";
import { invalidateCachedVoiceStatus } from "../workbench/voice-stt-router.ts";
import { ComputerCanvas, type ComputerCanvasHandle } from "./ComputerCanvas.tsx";
import { ComputerLiveCard } from "./ComputerLiveCard.tsx";
import { ComputerSettingsSection } from "./ComputerSettingsSection.tsx";
import { ComputerTabView } from "./ComputerTabView.tsx";
import { ComputerTelemetryDrawer, summarizeLoopTelemetry } from "./ComputerTelemetryDrawer.tsx";
import { ComputerWizard } from "./ComputerWizard.tsx";
import { DEFAULT_STICKY_MODIFIERS, FloatingGestureDock } from "./FloatingGestureDock.tsx";
import { GestureCursorEngine, type GestureCursorHandle } from "./GestureCursorEngine.tsx";
import { getSessionThumbnail, recordSessionThumbnail } from "./host-helpers.ts";

afterEach(() => {
  cleanup();
  setActiveCssZoom(1);
  useComputerDestStore.setState({
    route: { view: "deck" },
    warmSessionIds: [],
    knownSessionIds: [],
    openingHostKey: null,
    hostSnapshots: {},
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const testI18n = createI18n("en");

const liveFixtureFrame = (frameSeq: number) => ({
  meta: {
    codec: "png_lossless" as const,
    flags: 0,
    geometryEpoch: 1,
    frameSeq,
    captureTsUs: frameSeq,
    width: 1440,
    height: 900,
    payloadLen: 1,
  },
  payload: new Uint8Array([1]),
});

function TestHarness({
  children,
  onReady,
  platformOverrides,
  customizeClient,
}: {
  children: React.ReactNode;
  onReady?: (api: ShellApi) => void;
  platformOverrides?: Partial<WorkbenchPlatform>;
  customizeClient?: (client: ReturnType<typeof createFixtureClient>) => void;
}) {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  customizeClient?.(client);
  const store = createHostStore(client, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);
  const platform: WorkbenchPlatform = {
    ...webPlatform(),
    haptics: { impact: vi.fn(), notify: vi.fn() },
    ...platformOverrides,
  };

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
    };
  }, [store]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform,
      dests: {
        workbench: workbenchDest(),
      } as ShellApi["dests"],
      t: (k, values) => translate(testI18n, k, values),
      actions: createWorkbenchActions,
    });
    onReady?.(api);
    return (
      <ShellContext.Provider value={api}>
        {children}
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={testI18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
}

describe("Computer V2 Workbench UI & Gesture-Cursor", () => {
  it("ComputerCanvas coalesces decoded frames, preserves snapshot detail, and recovers at a keyframe", async () => {
    const closeSpy = vi.fn();
    const configureSpy = vi.fn();
    const decoderClosed = vi.fn();
    let decodeQueueSize = 0;
    let delayDecodeOutput = false;
    let viewportWidth = 640;
    let viewportHeight = 360;
    let rafId = 0;
    const pendingRafs = new Map<number, FrameRequestCallback>();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      pendingRafs.set(++rafId, callback);
      return rafId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => pendingRafs.delete(id));
    vi.stubGlobal("devicePixelRatio", 1);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 0, viewportWidth, viewportHeight),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) =>
      callback(new Blob(["snapshot"], { type: "image/png" })),
    );
    const present = (timestamp = 0) =>
      act(() => {
        const callbacks = [...pendingRafs.values()];
        pendingRafs.clear();
        for (const callback of callbacks) callback(timestamp);
      });
    let capturedOutput: ((frame: VideoFrame) => void) | null = null;
    class MockVideoDecoder {
      state = "configured";
      get decodeQueueSize() {
        return decodeQueueSize;
      }
      constructor(init: { output: (f: VideoFrame) => void }) {
        capturedOutput = init.output;
      }
      static async isConfigSupported() {
        return { supported: true };
      }
      configure(config: VideoDecoderConfig) {
        configureSpy(config);
      }
      decode(chunk: { init: EncodedVideoChunkInit }) {
        if (delayDecodeOutput) return;
        capturedOutput?.({
          timestamp: chunk.init.timestamp,
          displayWidth: 640,
          displayHeight: 360,
          codedWidth: 640,
          codedHeight: 360,
          close: closeSpy,
        } as unknown as VideoFrame);
      }
      close() {
        decoderClosed();
        this.state = "closed";
      }
    }
    vi.stubGlobal("VideoDecoder", MockVideoDecoder);
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        init: unknown;
        constructor(init: unknown) {
          this.init = init;
        }
      },
    );
    const drawImage = vi.fn();
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);

    const ref = createRef<ComputerCanvasHandle>();
    const onStats = vi.fn();
    const requestIdr = vi.fn();
    const { container, rerender } = render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} onStats={onStats} onRequestIdr={requestIdr} />
      </I18nProvider>,
    );

    const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x34]);
    const push = (frameSeq: number, flags: number) =>
      ref.current?.pushFrame(
        {
          codec: "h264_annexb",
          flags,
          frameSeq,
          geometryEpoch: 1,
          width: 640,
          height: 360,
          payloadLen: sps.length,
          captureTsUs: 1000 * frameSeq,
        },
        sps,
      );
    act(() => push(1, COMPUTER_FRAME_FLAG_KEYFRAME));

    await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(1));
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(getContext).toHaveBeenCalledWith("2d", { alpha: false });
    expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ fps: 1, width: 640, height: 360 }));
    expect(configureSpy).toHaveBeenCalledWith(expect.objectContaining({ codec: "avc1.640034" }));
    act(() => {
      push(3, 0);
      push(4, 0);
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(requestIdr).toHaveBeenCalledExactlyOnceWith("loss");
    act(() => {
      push(5, COMPUTER_FRAME_FLAG_KEYFRAME);
      push(6, 0);
      push(7, 0);
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(3);
    present();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(drawImage.mock.lastCall?.[0]).toMatchObject({ timestamp: 7000 });
    expect(closeSpy).toHaveBeenCalledTimes(4);
    decodeQueueSize = 12;
    act(() => {
      push(8, 0);
      push(9, COMPUTER_FRAME_FLAG_KEYFRAME);
    });
    expect(requestIdr).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(decoderClosed).not.toHaveBeenCalled();
    decodeQueueSize = 0;
    act(() => push(10, COMPUTER_FRAME_FLAG_KEYFRAME));
    act(() => ref.current?.setMediaTrack(null));
    expect(decoderClosed).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(5);
    expect(pendingRafs.size).toBe(0);

    viewportWidth = 320;
    viewportHeight = 180;
    act(() => window.dispatchEvent(new Event("resize")));
    act(() => push(11, COMPUTER_FRAME_FLAG_KEYFRAME));
    await waitFor(() => expect(drawImage.mock.lastCall?.[0]).toMatchObject({ timestamp: 11000 }));
    expect(pendingRafs.size).toBe(0);
    expect(drawImage.mock.lastCall?.slice(1)).toEqual([0, 0, 320, 180]);
    expect(closeSpy).toHaveBeenCalledTimes(5);
    expect(await ref.current?.captureSnapshot()).toEqual({
      dataUrl: "data:image/png;base64,c25hcHNob3Q=",
      width: 640,
      height: 360,
    });

    viewportWidth = 640;
    viewportHeight = 360;
    act(() => window.dispatchEvent(new Event("resize")));
    expect(drawImage.mock.lastCall?.slice(1)).toEqual([0, 0, 640, 360]);
    expect(closeSpy).toHaveBeenCalledTimes(6);

    expect(ref.current?.getPlaybackFpsLimit()).toBeUndefined();
    for (let i = 0; i < 13; i++) present((i * 1000) / 60);
    expect(ref.current?.getPlaybackFpsLimit()).toBe(60);

    act(() => setActiveCssZoom(1.25));
    rerender(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} scaleMode="actual" onStats={onStats} onRequestIdr={requestIdr} />
      </I18nProvider>,
    );
    expect(container.querySelector("canvas")?.style.width).toBe("512px");
    expect(container.querySelector("canvas")?.style.height).toBe("288px");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    now.mockReturnValue(500);
    const drawsBeforeStall = drawImage.mock.calls.length;
    delayDecodeOutput = true;
    act(() => push(12, 0));
    now.mockReturnValue(625);
    await act(async () => vi.advanceTimersByTimeAsync(125));
    expect(decoderClosed).toHaveBeenCalledTimes(2);
    expect(requestIdr).toHaveBeenCalledTimes(2);
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall);

    delayDecodeOutput = false;
    await act(async () => push(13, COMPUTER_FRAME_FLAG_KEYFRAME));
    expect(configureSpy).toHaveBeenLastCalledWith(expect.objectContaining({ hardwareAcceleration: "prefer-software" }));
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 1);

    // Decode completion can arrive a few milliseconds early in a 60 Hz
    // interval. Present that frame immediately, then coalesce a true burst.
    now.mockReturnValue(639);
    act(() => push(14, 0));
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 2);
    now.mockReturnValue(640);
    act(() => {
      push(15, 0);
      push(16, 0);
    });
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 2);
    now.mockReturnValue(653);
    present(653);
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 3);
    expect(drawImage.mock.lastCall?.[0]).toMatchObject({ timestamp: 16000 });

    // The following frame is due by decoder cadence, even though the last
    // queued frame just drew in a refresh callback.
    now.mockReturnValue(656);
    act(() => push(17, 0));
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 4);
    expect(drawImage.mock.lastCall?.[0]).toMatchObject({ timestamp: 17000 });
  });

  it("ComputerCanvas discards an older lossless refresh that finishes after a newer image", async () => {
    let finishOlder: ((bitmap: ImageBitmap) => void) | undefined;
    const older = new Promise<ImageBitmap>((resolve) => {
      finishOlder = resolve;
    });
    const oldBitmap = { width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap;
    const newBitmap = { width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap;
    vi.stubGlobal("createImageBitmap", vi.fn().mockReturnValueOnce(older).mockResolvedValueOnce(newBitmap));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);

    const ref = createRef<ComputerCanvasHandle>();
    render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} />
      </I18nProvider>,
    );
    const push = (frameSeq: number) => {
      ref.current?.pushFrame(
        {
          codec: "png_lossless",
          flags: COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
          frameSeq,
          geometryEpoch: 1,
          width: 800,
          height: 600,
          payloadLen: 8,
          captureTsUs: 2000,
        },
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      );
    };
    act(() => {
      push(2);
      push(3);
    });
    await waitFor(() => expect(drawImage).toHaveBeenCalledExactlyOnceWith(newBitmap, 0, 0, 800, 600));
    await act(async () => finishOlder?.(oldBitmap));
    expect(oldBitmap.close).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(1);
  });

  it("ComputerCanvas composites a lossless region only onto its current geometry", async () => {
    const full = { width: 800, height: 600, close: vi.fn() };
    const region = { width: 80, height: 60, close: vi.fn() };
    const decode = vi.fn().mockResolvedValueOnce(full).mockResolvedValue(region);
    vi.stubGlobal("createImageBitmap", decode);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    const ref = createRef<ComputerCanvasHandle>();
    render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} />
      </I18nProvider>,
    );
    const png = new Uint8Array([137, 80, 78, 71]);
    const send = (frameSeq: number, geometryEpoch: number, roi = false, x = 100) => {
      const payload = roi ? encodeComputerRoiPayload({ x, y: 90, fullWidth: 800, fullHeight: 600 }, png) : png;
      act(() =>
        ref.current?.pushFrame(
          {
            codec: "png_lossless",
            flags: COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH | (roi ? COMPUTER_FRAME_FLAG_ROI_REFRESH : 0),
            frameSeq,
            geometryEpoch,
            width: roi ? 80 : 800,
            height: roi ? 60 : 600,
            payloadLen: payload.length,
            captureTsUs: frameSeq * 100,
          },
          payload,
        ),
      );
    };
    send(1, 1);
    await waitFor(() => expect(drawImage).toHaveBeenCalledExactlyOnceWith(full, 0, 0, 800, 600));
    send(2, 1, true);
    await waitFor(() => expect(drawImage).toHaveBeenLastCalledWith(region, 100, 90, 80, 60));
    expect(decode.mock.lastCall?.[0].size).toBe(png.length);
    send(3, 1, true, 750);
    expect(decode).toHaveBeenCalledTimes(2);
    await act(async () => send(4, 2, true));
    expect(drawImage).toHaveBeenCalledTimes(2);
  });

  it("ComputerCanvas keeps the viewport surface stable and exports a full-size composite", async () => {
    const full = { width: 800, height: 600, close: vi.fn() };
    const patch = { width: 80, height: 60, close: vi.fn() };
    vi.stubGlobal("devicePixelRatio", 1);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 300));
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValueOnce(full).mockResolvedValue(patch));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) =>
      done(new Blob(["png"], { type: "image/png" })),
    );
    const ref = createRef<ComputerCanvasHandle>();
    const { container, rerender } = render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} />
      </I18nProvider>,
    );
    const canvas = container.querySelector("canvas");
    const push = (frameSeq: number, fullWidth?: number) => {
      const data = new Uint8Array([1]);
      const payload = fullWidth ? encodeComputerRoiPayload({ x: 100, y: 90, fullWidth, fullHeight: 600 }, data) : data;
      ref.current?.pushFrame(
        {
          codec: "png_lossless",
          flags: COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH | (fullWidth ? COMPUTER_FRAME_FLAG_ROI_REFRESH : 0),
          width: fullWidth ? 80 : 800,
          height: fullWidth ? 60 : 600,
          geometryEpoch: 1,
          frameSeq,
          payloadLen: payload.length,
          captureTsUs: frameSeq,
        },
        payload,
      );
    };
    await act(async () => push(1));
    expect(canvas).toMatchObject({ width: 400, height: 300 });
    expect(full.close).not.toHaveBeenCalled();
    await act(async () => push(2, 960));
    expect(drawImage).toHaveBeenCalledTimes(1);
    await act(async () => push(3, 800));
    expect(full.close).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledWith(patch, 100, 90, 80, 60);
    expect(drawImage).toHaveBeenLastCalledWith(patch, 50, 45, 40, 30);
    expect(canvas).toMatchObject({ width: 400, height: 300 });
    expect(await ref.current?.captureSnapshot()).toMatchObject({ width: 800, height: 600 });
    rerender(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} scaleMode="actual" />
      </I18nProvider>,
    );
    expect(drawImage).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), 0, 0, 800, 600);
    expect(canvas).toMatchObject({ width: 800, height: 600 });
  });

  it("ComputerCanvas drops late full and regional decodes when newer motion arrives, including across sequence wrap", async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    const resolutions: ((image: object) => void)[] = [];
    const decode = vi.fn(() => new Promise((resolve) => resolutions.push(resolve)));
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal("VideoDecoder", undefined);
    const ref = createRef<ComputerCanvasHandle>();
    const unavailable = vi.fn();
    render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} onDecoderUnavailable={unavailable} />
      </I18nProvider>,
    );
    const push = (frameSeq: number, kind: "video" | "full" | "roi", geometryEpoch = 4) => {
      const data = new Uint8Array([1]);
      const roi = kind === "roi";
      const payload = roi ? encodeComputerRoiPayload({ x: 20, y: 20, fullWidth: 800, fullHeight: 600 }, data) : data;
      ref.current?.pushFrame(
        {
          codec: kind === "video" ? "h264_annexb" : "png_lossless",
          flags: roi ? COMPUTER_FRAME_FLAG_ROI_REFRESH : 0,
          geometryEpoch,
          frameSeq,
          width: roi ? 80 : 800,
          height: roi ? 60 : 600,
          captureTsUs: 1,
          payloadLen: payload.length,
        },
        payload,
      );
    };
    const base = { width: 800, height: 600, close: vi.fn() };
    await act(async () => {
      push(0xfffffffd, "full");
      resolutions.shift()?.(base);
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    const patch = { width: 80, height: 60, close: vi.fn() };
    await act(async () => {
      push(0xfffffffe, "roi");
      push(0xffffffff, "video");
      resolutions.shift()?.(patch);
    });
    const stale = { ...base, close: vi.fn() };
    await act(async () => {
      push(0, "full");
      push(1, "video");
      resolutions.shift()?.(stale);
    });
    expect(unavailable).toHaveBeenCalledTimes(2);
    expect(patch.close).toHaveBeenCalledTimes(1);
    expect(stale.close).toHaveBeenCalledTimes(1);
    await act(async () => {
      push(0, "full");
      push(2, "full", 3);
      push(3, "roi");
    });
    expect(decode).toHaveBeenCalledTimes(3);
    await act(async () => {
      push(4, "full");
      resolutions.shift()?.({ ...base, width: 799 });
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    await act(async () => {
      ref.current?.setMediaTrack(null);
      push(0, "full", 1);
      resolutions.shift()?.(base);
    });
    expect(drawImage).toHaveBeenCalledTimes(2);
  });

  it("ComputerCanvas clears retained surfaces and invalidates outstanding exports and old RTC callbacks on revocation", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 75));
    const full = { width: 800, height: 600, close: vi.fn() };
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(full));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const exports: BlobCallback[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => {
      exports.push(done);
    });
    const ref = createRef<ComputerCanvasHandle>();
    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} />
      </I18nProvider>,
    );
    await act(async () =>
      ref.current?.pushFrame(
        {
          codec: "png_lossless",
          flags: 0,
          geometryEpoch: 3,
          frameSeq: 1,
          width: 800,
          height: 600,
          payloadLen: 1,
          captureTsUs: 1,
        },
        new Uint8Array([1]),
      ),
    );
    const snapshot = ref.current?.captureSnapshot();
    const thumb = ref.current?.captureThumbnail();
    expect(exports).toHaveLength(2);
    act(() => ref.current?.clearFrame?.());
    expect(full.close).toHaveBeenCalledOnce();
    expect(container.querySelector("canvas")).toMatchObject({ width: 0, height: 0 });
    for (const done of exports) done(new Blob(["retired"]));
    expect(await snapshot).toBeNull();
    expect(await thumb).toBeNull();
    const video = container.querySelector("video")!;
    const callbacks: VideoFrameRequestCallback[] = [];
    Object.defineProperties(video, {
      srcObject: { value: null, writable: true },
      play: { value: () => Promise.resolve() },
      requestVideoFrameCallback: { value: (cb: VideoFrameRequestCallback) => callbacks.push(cb) },
      cancelVideoFrameCallback: { value: vi.fn() },
      readyState: { value: 4 },
      videoWidth: { value: 800 },
      videoHeight: { value: 600 },
    });
    const track = {} as MediaStreamTrack;
    act(() => ref.current?.setMediaTrack(track, {} as MediaStream));
    act(() => callbacks[0]?.(0, {} as VideoFrameCallbackMetadata));
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-video-active")).toBe("true");
    act(() => {
      ref.current?.clearFrame?.();
      ref.current?.setMediaTrack(track, {} as MediaStream);
      callbacks[1]?.(0, {} as VideoFrameCallbackMetadata);
    });
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-has-frame")).toBe("false");
    act(() => ref.current?.clearFrame?.());
    expect(video.srcObject).toBeNull();
    expect(await ref.current?.captureSnapshot()).toBeNull();
  });

  it("GestureCursorEngine forwards CJK IME compositionend, desktop mouse, and Emergency Stop shortcuts", () => {
    const onSendAction = vi.fn();
    const onEmergencyStop = vi.fn();
    const onHitTest = vi.fn();

    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          interactive
          geometryEpoch={3}
          touchMode="touchpad"
          mobileSettings={DEFAULT_COMPUTER_SETTINGS.mobile}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={1}
          panX={0}
          panY={0}
          frameWidth={1280}
          frameHeight={720}
          onZoomPanChange={() => {}}
          onSendAction={onSendAction}
          onHitTest={onHitTest}
          onEmergencyStop={onEmergencyStop}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </I18nProvider>,
    );

    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    expect(surface.dataset.computerSwipeLock).toBe("true");

    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({
        x: 100,
        y: 80,
        width: 800,
        height: 600,
      }),
    );
    const tap = (x: number, y: number) => {
      const event = { pointerType: "mouse", pointerId: 1, button: 0, clientX: x, clientY: y };
      fireEvent.pointerDown(surface, event);
      fireEvent.pointerUp(surface, event);
    };
    tap(300, 120);
    expect(onSendAction).not.toHaveBeenCalled();
    expect(surface.hasAttribute("data-desktop-cursor")).toBe(false);
    // Desktop mouse mode uses native OS hardware cursor (never cursor: none) so the pointer never disappears.
    expect(surface.style.cursor).toBe("default");
    tap(300, 380);
    expect(surface.hasAttribute("data-desktop-cursor")).toBe(true);
    expect(surface.style.cursor).not.toBe("none");
    expect(container.querySelector(".comp-local-cursor")).toBeNull();
    expect(onSendAction).toHaveBeenCalledExactlyOnceWith({
      kind: "click",
      nx: 0.25,
      ny: 0.5,
      geometryEpoch: 3,
      button: "left",
      clickCount: 1,
    });
    expect(container.querySelector(".comp-ripple")?.getAttribute("style")).toContain("left: 25%");
    const start = { pointerType: "mouse", pointerId: 1, button: 0, clientX: 300, clientY: 380 };
    fireEvent.pointerDown(surface, start);
    expect(surface.hasAttribute("data-desktop-pressed")).toBe(true);
    fireEvent.pointerCancel(surface, start);
    fireEvent.pointerUp(surface, start);
    expect(surface.hasAttribute("data-desktop-pressed")).toBe(false);
    expect(onSendAction).toHaveBeenCalledTimes(1);

    const ime = container.querySelector(".comp-ime-bridge") as HTMLInputElement;
    expect(document.activeElement).toBe(ime);
    fireEvent.compositionStart(ime);
    ime.value = "你好世界";
    fireEvent.compositionEnd(ime);
    expect(onSendAction).toHaveBeenCalledWith({ kind: "text", text: "你好世界" });

    // ⌘⇧. triggers Emergency Stop immediately
    fireEvent.keyDown(surface, { key: ".", metaKey: true, shiftKey: true });
    expect(onEmergencyStop).toHaveBeenCalledTimes(1);

    // 3x Escape triggers Emergency Stop
    fireEvent.keyDown(surface, { key: "Escape" });
    fireEvent.keyDown(surface, { key: "Escape" });
    fireEvent.keyDown(surface, { key: "Escape" });
    expect(onEmergencyStop).toHaveBeenCalledTimes(2);
  });

  it("GestureCursorEngine caches cursor.hit_test by elementRect and handles touch taps + haptics", () => {
    const onSendAction = vi.fn();
    const onHitTest = vi.fn();
    const haptics = { impact: vi.fn(), notify: vi.fn() };
    const ref = createRef<GestureCursorHandle>();

    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          ref={ref}
          interactive
          geometryEpoch={1}
          touchMode="touchpad"
          mobileSettings={DEFAULT_COMPUTER_SETTINGS.mobile}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint
          zoom={1}
          panX={0}
          panY={0}
          haptics={haptics}
          frameWidth={1000}
          frameHeight={1000}
          onZoomPanChange={() => {}}
          onSendAction={onSendAction}
          onHitTest={onHitTest}
          onEmergencyStop={() => {}}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </I18nProvider>,
    );

    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 1000,
      right: 1000,
      bottom: 1000,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    act(() => setActiveCssZoom(1.25));
    expect(container.querySelector<HTMLElement>(".comp-video-overlay")?.style.width).toBe("800px");

    // Push cached elementRect around cursor (0.5, 0.5) -> desktop hover inside same rect should skip hit_test
    act(() => {
      ref.current?.pushHitResult({
        shape: "pointer",
        role: "AXButton",
        elementRect: { nx: 0.4, ny: 0.4, nw: 0.2, nh: 0.2 },
        interactive: true,
      });
    });

    fireEvent.pointerMove(surface, { pointerId: 1, pointerType: "mouse", clientX: 480, clientY: 480 });
    expect(onHitTest).not.toHaveBeenCalled();

    // Touch tap triggers left click + light haptic
    fireEvent.pointerDown(surface, { pointerId: 2, pointerType: "touch", clientX: 500, clientY: 500 });
    fireEvent.pointerUp(surface, { pointerId: 2, pointerType: "touch", clientX: 500, clientY: 500 });
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "click", button: "left", clickCount: 1 }),
    );
    expect(haptics.impact).toHaveBeenCalledWith("light");
  });

  it("commits direct touch drag on release and keeps two-finger gestures on their chosen path", () => {
    const send = vi.fn();
    const zoom = vi.fn();
    const ref = createRef<GestureCursorHandle>();
    let bounds = new DOMRect(0, 0, 1000, 1000);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => bounds);
    let frame: FrameRequestCallback | null = null;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    const present = () => act(() => frame?.(performance.now()));
    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          ref={ref}
          interactive
          geometryEpoch={1}
          touchMode="direct"
          mobileSettings={{ ...DEFAULT_COMPUTER_SETTINGS.mobile, inertialScroll: false }}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={1}
          panX={0}
          panY={0}
          frameWidth={1000}
          frameHeight={1000}
          onZoomPanChange={zoom}
          onSendAction={send}
          onHitTest={() => {}}
          onEmergencyStop={() => {}}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </I18nProvider>,
    );
    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    const contact = (pointerId: number, clientX: number, clientY: number) => ({
      pointerType: "touch",
      pointerId,
      clientX,
      clientY,
    });

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerMove(surface, contact(1, 400, 450));
    expect(send).not.toHaveBeenCalled();
    fireEvent.pointerUp(surface, contact(1, 600, 700));
    expect(send).toHaveBeenCalledWith({
      kind: "drag",
      button: "left",
      fromNx: 0.2,
      fromNy: 0.3,
      toNx: 0.6,
      toNy: 0.7,
      geometryEpoch: 1,
    });
    send.mockClear();
    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerMove(surface, contact(1, 400, 450));
    fireEvent.pointerCancel(surface, contact(1, 400, 450));
    fireEvent.pointerUp(surface, contact(1, 600, 700));
    expect(send).not.toHaveBeenCalled();

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerUp(surface, contact(1, 1020, 450));
    expect(send).not.toHaveBeenCalled();

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    bounds = new DOMRect(0, 0, 900, 1000);
    fireEvent.pointerUp(surface, contact(1, 600, 450));
    expect(send).not.toHaveBeenCalled();
    bounds = new DOMRect(0, 0, 1000, 1000);

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerUp(surface, contact(1, 600, 450));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "drag", toNx: 0.6, toNy: 0.45 }));
    send.mockClear();

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerDown(surface, contact(2, 400, 300));
    fireEvent.pointerMove(surface, contact(1, 200, 333));
    fireEvent.pointerMove(surface, contact(2, 400, 333));
    present();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "wheel", dx: 0, dy: 160 }));
    expect(zoom).not.toHaveBeenCalled();
    fireEvent.pointerUp(surface, contact(2, 400, 333));
    fireEvent.pointerMove(surface, contact(1, 350, 490));
    expect(ref.current?.getCursorContext()).toMatchObject({ nx: 0.2, ny: 0.3 });
    fireEvent.pointerUp(surface, contact(1, 350, 490));
    send.mockClear();

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerDown(surface, contact(2, 400, 300));
    fireEvent.pointerMove(surface, contact(1, 150, 300));
    fireEvent.pointerMove(surface, contact(2, 450, 300));
    present();
    expect(zoom).toHaveBeenLastCalledWith(1.5, expect.any(Number), expect.any(Number));
    fireEvent.pointerMove(surface, contact(1, 150, 350));
    fireEvent.pointerMove(surface, contact(2, 450, 350));
    present();
    expect(zoom).toHaveBeenLastCalledWith(1.5, expect.any(Number), expect.any(Number));
    fireEvent.pointerUp(surface, contact(1, 150, 350));
    fireEvent.pointerUp(surface, contact(2, 450, 350));
    present();
    expect(send).not.toHaveBeenCalled();
  });

  it("FloatingGestureDock supports Sticky Modifiers (1-tap latch, 2-tap lock) and key dispatch", () => {
    const onStickyChange = vi.fn();
    const onSendKey = vi.fn();
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);

    const { rerender } = render(
      <I18nProvider i18n={testI18n}>
        <FloatingGestureDock
          expanded
          side="right"
          sessionState="human_control"
          touchMode="touchpad"
          stickyModifiers={DEFAULT_STICKY_MODIFIERS}
          onToggleExpand={() => {}}
          onOpenActions={() => {}}
          onToggleKeyboard={() => {}}
          onResetZoom={() => {}}
          onEmergencyStop={() => {}}
          onStickyModifiersChange={onStickyChange}
          onSendKey={onSendKey}
        />
      </I18nProvider>,
    );

    expect(screen.queryByRole("button", { name: /Command/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keyboard shortcuts" }));
    const cmdBtn = screen.getByRole("button", { name: /Command/i });
    fireEvent.click(cmdBtn);
    expect(onStickyChange).toHaveBeenCalledWith(expect.objectContaining({ meta: "latched" }));

    rerender(
      <I18nProvider i18n={testI18n}>
        <FloatingGestureDock
          expanded
          side="right"
          sessionState="human_control"
          touchMode="touchpad"
          stickyModifiers={{ ...DEFAULT_STICKY_MODIFIERS, meta: "latched" }}
          onToggleExpand={() => {}}
          onOpenActions={() => {}}
          onToggleKeyboard={() => {}}
          onResetZoom={() => {}}
          onEmergencyStop={() => {}}
          onStickyModifiersChange={onStickyChange}
          onSendKey={onSendKey}
        />
      </I18nProvider>,
    );
    now.mockReturnValue(1100);
    fireEvent.click(screen.getByRole("button", { name: /Command/i }));
    expect(onStickyChange).toHaveBeenCalledWith(expect.objectContaining({ meta: "locked" }));

    fireEvent.click(screen.getByRole("button", { name: "Esc" }));
    expect(onSendKey).toHaveBeenCalledWith("Escape", undefined, undefined);
  });

  it("FloatingGestureDock preserves persistent sheet for exit transitions, supports swipe-down collapse and edge drag snap", () => {
    const onToggleExpand = vi.fn();
    const onReposition = vi.fn();

    const { container, rerender } = render(
      <I18nProvider i18n={testI18n}>
        <div className="comp-stage-frame">
          <FloatingGestureDock
            expanded
            side="right"
            offsetY={0}
            sessionState="human_control"
            touchMode="touchpad"
            stickyModifiers={DEFAULT_STICKY_MODIFIERS}
            onToggleExpand={onToggleExpand}
            onReposition={onReposition}
            onOpenActions={() => {}}
            onToggleKeyboard={() => {}}
            onResetZoom={() => {}}
            onEmergencyStop={() => {}}
            onStickyModifiersChange={() => {}}
            onSendKey={() => {}}
          />
        </div>
      </I18nProvider>,
    );

    const sheetWrap = container.querySelector<HTMLElement>(".comp-fdock-sheet-wrap");
    expect(sheetWrap?.dataset.open).toBe("true");

    // Swipe down on the grab handle collapses smoothly
    const grab = screen.getByRole("button", { name: /Drag down to collapse/i });
    fireEvent.pointerDown(grab, { pointerId: 1, clientY: 500 });
    fireEvent.pointerMove(grab, { pointerId: 1, clientY: 552 });
    fireEvent.pointerUp(grab, { pointerId: 1, clientY: 552 });
    expect(onToggleExpand).toHaveBeenCalledTimes(1);

    // Collapsed state keeps sheet mounted with data-open="false" for exit transition
    rerender(
      <I18nProvider i18n={testI18n}>
        <div className="comp-stage-frame">
          <FloatingGestureDock
            expanded={false}
            side="right"
            offsetY={0}
            sessionState="human_control"
            touchMode="touchpad"
            stickyModifiers={DEFAULT_STICKY_MODIFIERS}
            onToggleExpand={onToggleExpand}
            onReposition={onReposition}
            onOpenActions={() => {}}
            onToggleKeyboard={() => {}}
            onResetZoom={() => {}}
            onEmergencyStop={() => {}}
            onStickyModifiersChange={() => {}}
            onSendKey={() => {}}
          />
        </div>
      </I18nProvider>,
    );
    expect(container.querySelector<HTMLElement>(".comp-fdock-sheet-wrap")?.dataset.open).toBe("false");

    // Drag resting pill to left half snaps to side="left" with clamped vertical offset
    const stage = container.querySelector<HTMLElement>(".comp-stage-frame");
    expect(stage).toBeTruthy();
    if (stage) {
      vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        width: 390,
        height: 844,
        right: 390,
        bottom: 844,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    }
    const pill = container.querySelector<HTMLElement>(".comp-fdock-pill");
    expect(pill).toBeTruthy();
    if (pill) {
      fireEvent.pointerDown(pill, { pointerId: 2, clientX: 350, clientY: 760 });
      fireEvent.pointerMove(pill, { pointerId: 2, clientX: 80, clientY: 680 });
      fireEvent.pointerUp(pill, { pointerId: 2, clientX: 80, clientY: 680 });
    }
    expect(onReposition).toHaveBeenCalledWith("left", -80);
  });

  it("cycles through Direct, Touchpad, and Pan & Zoom from the floating gesture dock", async () => {
    vi.stubGlobal("innerWidth", 390);
    const { container } = render(
      <TestHarness>
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Expand gesture dock" }));
    const dock = screen.getByRole("toolbar", { name: "Expand gesture dock" });
    const modeToggle = within(dock).getByRole("button", { name: "Touch mode" });

    for (const [mode, label] of [
      ["direct", "Direct"],
      ["touchpad", "Touchpad"],
      ["pan_zoom", "Pan & Zoom"],
    ]) {
      expect(modeToggle.textContent).toBe(label);
      expect(container.querySelector("[data-touch-mode]")?.getAttribute("data-touch-mode")).toBe(mode);
      fireEvent.click(modeToggle);
    }
    expect(modeToggle.textContent).toBe("Direct");
  });

  it("opens only the selected live window and clears a stale selection after refresh", async () => {
    const opened = vi.fn();
    let hasWindow = true;
    const { container } = render(
      <TestHarness
        customizeClient={(client) => {
          const list = client.computer.listTargets;
          vi.spyOn(client.computer, "listTargets").mockImplementation(async () =>
            (await list()).filter((target) => hasWindow || target.kind !== "window"),
          );
        }}
      >
        <ComputerWizard close={vi.fn()} onOpened={opened} initialStep="target" />
      </TestHarness>,
    );
    const target = await screen.findByRole("radio", { name: /Ramulus Preview/i });
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.getByRole("radio", { name: /Studio Display.*Entire display/i })).toBeTruthy();
    const start = screen.getByRole("button", { name: /Open Session/i }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(target);
    expect(start.disabled).toBe(false);
    hasWindow = false;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.queryByRole("radio", { name: /Ramulus Preview/i })).toBeNull());
    expect(start.disabled).toBe(true);
    expect(opened).not.toHaveBeenCalled();
    hasWindow = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/i }));
    fireEvent.click(start);
    await waitFor(() => expect(opened).toHaveBeenCalledWith(expect.objectContaining({ targetId: "win:101" })));
  });

  it("ComputerWizard opens macOS privacy settings through the platform bridge, tracks per-permission grants, and advances on Recheck", async () => {
    const close = vi.fn();
    const openSystemPrivacySettings = vi.fn<(pane: SystemPrivacyPane) => Promise<boolean>>(async () => true);
    let currentStatus = {
      ready: false,
      status: "permissions-required" as "ready" | "permissions-required",
      version: "0.2.0",
      message: "Ramulus needs macOS Accessibility and Screen Recording access." as string | null,
      connected: true,
      platform: "darwin",
      arch: "arm64",
      encoders: ["videotoolbox"],
      capabilities: { pointerShape: true, backgroundInput: true },
      permissions: { accessibility: true, screenRecording: false },
      activeSessions: 0,
    };

    const { container } = render(
      <TestHarness
        platformOverrides={{ kind: "desktop" as PlatformKind, openSystemPrivacySettings }}
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => currentStatus),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    const [axCard, srCard] = await waitFor(() => {
      const found = Array.from(container.querySelectorAll<HTMLElement>(".comp-perm-card"));
      expect(found).toHaveLength(2);
      expect(found[0]?.dataset.ok).toBe("true");
      expect(found[1]?.dataset.ok).toBe("false");
      return found as [HTMLElement, HTMLElement];
    });

    // Accessibility is already granted (no button), Screen Recording still needs action.
    expect(within(axCard).queryByRole("button", { name: /Open System Settings/i })).toBeNull();
    const srBtn = within(srCard).getByRole("button", { name: /Open System Settings/i });
    fireEvent.click(srBtn);
    await waitFor(() => expect(openSystemPrivacySettings).toHaveBeenCalledExactlyOnceWith("screen_recording"));

    // Surfaces an actionable alert instead of silent failure when the bridge returns false.
    openSystemPrivacySettings.mockResolvedValueOnce(false);
    fireEvent.click(srBtn);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/Could not open System Settings automatically/i),
    );

    // Once both permissions are granted, clicking Recheck advances to Step 2 immediately.
    currentStatus = {
      ...currentStatus,
      ready: true,
      status: "ready",
      message: null,
      permissions: { accessibility: true, screenRecording: true },
    };
    fireEvent.click(screen.getByRole("button", { name: /Recheck/i }));
    await waitFor(() => expect(screen.getByText(/Ramulus Preview/i)).toBeTruthy());
  });

  it("ComputerWizard shows manual privacy instructions instead of dead buttons when openSystemPrivacySettings is unavailable", async () => {
    const close = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "permissions-required" as const,
                version: "0.2.0",
                message: "Ramulus needs macOS Accessibility and Screen Recording access.",
                connected: true,
                platform: "darwin",
                arch: "arm64",
                encoders: ["videotoolbox"],
                capabilities: { pointerShape: true, backgroundInput: true },
                permissions: { accessibility: false, screenRecording: false },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() =>
      expect(screen.getByText(/Open System Settings › Privacy & Security on the Host Mac/i)).toBeTruthy(),
    );
    expect(screen.queryByRole("button", { name: /Open System Settings/i })).toBeNull();
  });

  it("ComputerWizard shows restartNeededHint even without Desktop bridge when both grants are on but restartRequired is true", async () => {
    const close = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "permissions-required" as const,
                version: "0.2.0",
                message: "Restart Ramulus Computer to apply newly granted macOS permissions.",
                connected: true,
                platform: "darwin",
                arch: "arm64",
                encoders: ["videotoolbox"],
                capabilities: { pointerShape: true, backgroundInput: true },
                permissions: { accessibility: true, screenRecording: true, restartRequired: true },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/Restart Ramulus Computer or quit and reopen Ramulus/i)).toBeTruthy());
  });

  it("ComputerWizard surfaces stale-Accessibility guidance, syncs hostSnapshots on readiness, and auto-refreshes daemon when restartRequired", async () => {
    const close = vi.fn();
    const openSystemPrivacySettings = vi.fn<(pane: SystemPrivacyPane) => Promise<boolean>>(async () => true);
    let currentStatus = {
      ready: false,
      status: "permissions-required" as "ready" | "permissions-required",
      version: "0.2.0",
      message: "Ramulus needs macOS Accessibility and Screen Recording access." as string | null,
      connected: true,
      platform: "darwin",
      arch: "arm64",
      encoders: ["videotoolbox"],
      capabilities: { pointerShape: true, backgroundInput: true },
      permissions: { accessibility: false, screenRecording: true } as {
        accessibility: boolean;
        screenRecording: boolean;
        restartRequired?: boolean;
      },
      activeSessions: 0,
    };
    const refreshComputerRuntime = vi.fn(async () => {
      currentStatus = {
        ...currentStatus,
        ready: true,
        status: "ready",
        message: null,
        permissions: { accessibility: true, screenRecording: true },
      };
      return true;
    });

    render(
      <TestHarness
        platformOverrides={{
          kind: "desktop" as PlatformKind,
          openSystemPrivacySettings,
          refreshComputerRuntime,
        }}
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => currentStatus),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" hostKey="local" />
      </TestHarness>,
    );

    // When Accessibility is missing and Screen Recording is already granted, show the stale-signature Accessibility guidance.
    await waitFor(() => expect(screen.getByText(/remove it with − and add it again/i)).toBeTruthy());

    // Simulate macOS granting Accessibility while the daemon's own process still has a stale negative TCC cache.
    currentStatus = {
      ...currentStatus,
      permissions: { accessibility: true, screenRecording: true, restartRequired: true },
    };
    fireEvent.click(screen.getByRole("button", { name: /Recheck/i }));

    await waitFor(() => expect(refreshComputerRuntime).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText(/Ramulus Preview/i)).toBeTruthy());
    // Device Deck cache must immediately reflect ready=true without waiting for a manual refresh.
    expect(useComputerDestStore.getState().hostSnapshots.local?.status?.ready).toBe(true);

    // Stepping back to Step 1 while ready should show Continue instead of Recheck.
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/i })).toBeTruthy());
  });

  it("ComputerWizard avoids marking permissions missing when daemon is unavailable", async () => {
    const close = vi.fn();
    const { container } = render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "unavailable" as const,
                version: null,
                message: "Ramulus Computer daemon is not connected.",
                connected: false,
                platform: "darwin",
                arch: "arm64",
                encoders: [],
                capabilities: { pointerShape: false, backgroundInput: false },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/Ramulus Computer daemon is not connected/i)).toBeTruthy());
    const cards = Array.from(container.querySelectorAll<HTMLElement>(".comp-perm-card"));
    expect(cards).toHaveLength(2);
    expect(cards.every((c) => c.dataset.state === "unknown")).toBe(true);
    expect(cards.every((c) => c.querySelector(".tag")?.textContent === "—")).toBe(true);
    expect(screen.queryByText(/^Required$/)).toBeNull();
  });

  it("ComputerWizard renders Windows UIA & Graphics Capture guidance on win32 without macOS references", async () => {
    const close = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "permissions-required" as const,
                version: "0.2.0",
                message: null,
                connected: true,
                platform: "win32",
                arch: "x64",
                encoders: ["mf"],
                capabilities: { pointerShape: true, backgroundInput: true },
                permissions: { accessibility: false, screenRecording: false },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/Configure Windows UI Automation & capture access/i)).toBeTruthy());
    expect(screen.getByText(/UI Automation \(UIA\) & Input/i)).toBeTruthy();
    expect(screen.getAllByText(/Windows Graphics Capture/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/Windows Settings › Privacy & security/i)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/macOS|Host Mac/i);
  });

  it("ComputerWizard renders Linux Wayland Portal / X11 & AT-SPI guidance on linux without macOS references", async () => {
    const close = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "permissions-required" as const,
                version: "0.2.0",
                message: null,
                connected: true,
                platform: "linux",
                arch: "x64",
                encoders: ["vaapi"],
                capabilities: { pointerShape: true, backgroundInput: true },
                permissions: { accessibility: false, screenRecording: false },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/Grant Linux screen capture & accessibility access/i)).toBeTruthy());
    expect(screen.getByText(/AT-SPI & Input Access/i)).toBeTruthy();
    expect(screen.getByText(/Wayland Portal \/ X11 Capture/i)).toBeTruthy();
    expect(screen.getAllByText(/XDG Desktop Portal/i).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/macOS|Host Mac/i);
  });

  it("ComputerSettingsSection renders L2/L3 controls without naked <select> and updates settings", async () => {
    const { container } = render(
      <TestHarness>
        <ComputerSettingsSection connected />
      </TestHarness>,
    );

    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(screen.getByText(/Interactive cursor preview/i)).toBeTruthy();
    const advSummary = screen.getByText(/Advanced & Performance Tuning/i).closest("summary");
    expect(advSummary).toBeTruthy();
    fireEvent.click(advSummary!);
    await waitFor(() => expect(screen.getByText(/Reset to Defaults/i)).toBeTruthy());
  });

  it("keeps takeover and emergency stop visible while display settings live in the controls menu", async () => {
    const { container } = render(
      <TestHarness>
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );

    await screen.findByRole("button", { name: "Take Over & Resolve" });
    const toolbar = within(container.querySelector<HTMLElement>(".comp-l1-bar")!);
    expect(toolbar.queryByRole("button", { name: /^(Take Over|Observe)$/ })).toBeNull();
    expect(toolbar.queryByRole("button", { name: "Keyboard & shortcuts" })).toBeNull();
    fireEvent.click(toolbar.getByRole("button", { name: "Controls" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Display scaling" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "1:1 Pixels" }));
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-scale-mode")).toBe("actual");

    // Collapse & expand desktop floating HUD capsule cleanly
    const collapseBtn = screen.getByRole("button", { name: /Collapse toolbar/i });
    fireEvent.click(collapseBtn);
    expect(container.querySelector<HTMLElement>(".comp-hud-top")?.dataset.collapsed).toBe("true");
    const expandBtn = screen.getByRole("button", { name: /Expand toolbar/i });
    fireEvent.click(expandBtn);
    expect(container.querySelector<HTMLElement>(".comp-hud-top")?.dataset.collapsed).toBe("false");

    const stopBtn = screen.getByRole("button", { name: /Emergency Stop/i });
    fireEvent.click(stopBtn);
    await waitFor(() => expect(container.querySelector(".comp-banner.is-stopped")).toBeTruthy());
  });

  it.each([
    { device: "phone", width: 390, height: 844, expanded: '.comp-mob-pill[data-handoff="true"]' },
    { device: "desktop", width: 1440, height: 900, expanded: ".comp-l1-bar" },
  ])(
    "keeps a $device handoff in one toolbar through expand, collapse, and handback",
    async ({ width, height, expanded }) => {
      vi.stubGlobal("innerWidth", width);
      vi.stubGlobal("innerHeight", height);
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
        drawImage: vi.fn(),
      } as unknown as CanvasRenderingContext2D);
      vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 1440, height: 900, close: vi.fn() }));
      const subscriptions: Parameters<ReturnType<typeof createFixtureClient>["computer"]["connectStream"]>[1][] = [];
      const { container } = render(
        <TestHarness
          customizeClient={(client) => {
            vi.spyOn(client.computer, "connectStream").mockImplementation((_id, callbacks) => {
              subscriptions.push(callbacks);
              return {
                transport: "local_ws",
                sendControl: vi.fn(async () => {}),
                sendPose: vi.fn(),
                reconfigure: vi.fn(async () => {}),
                requestIdr: vi.fn(async () => {}),
                close: vi.fn(),
              };
            });
          }}
        >
          <ComputerTabView sessionId="cs-fx-1" />
        </TestHarness>,
      );

      const takeover = await screen.findByRole("button", { name: "Take Over & Resolve" });
      expect(takeover.hasAttribute("disabled")).toBe(true);
      await act(async () => {
        subscriptions[0]?.onTransportChange?.("local_ws");
        subscriptions[0]?.onFrame(liveFixtureFrame(1));
      });
      expect(takeover.hasAttribute("disabled")).toBe(false);
      fireEvent.click(takeover);
      const handoff = await screen.findByRole("toolbar", { name: "You have control" }, { timeout: 5_000 });
      expect(within(handoff).getByRole("button", { name: "Hand Back to Agent" })).toBeTruthy();
      expect(container.querySelector(".comp-stage-banners")).toBeNull();

      fireEvent.click(within(handoff).getByRole("button", { name: "Collapse toolbar" }));
      expect(screen.queryByRole("button", { name: "Hand Back to Agent" })).toBeNull();
      expect(container.querySelector('.comp-stage-frame[data-state="human_control"]')).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Expand toolbar" }));
      expect(screen.getByRole("toolbar", { name: "You have control" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Expand toolbar" }));
      expect(screen.getByRole("button", { name: "Hand Back to Agent" }).closest(expanded)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Collapse toolbar" }));
      fireEvent.click(screen.getByRole("button", { name: "Expand toolbar" }));
      fireEvent.click(screen.getByRole("button", { name: "Hand Back to Agent" }));
      await waitFor(() => expect(container.querySelector('.comp-stage-frame[data-state="agent_acting"]')).toBeTruthy());
      expect(screen.queryByRole("button", { name: "Hand Back to Agent" })).toBeNull();
      expect(screen.getByRole("button", { name: "Collapse toolbar" })).toBeTruthy();
    },
  );

  it("ComputerLiveCard renders computer_activity item in Thread with Handoff CTA and Split Watch", async () => {
    let capturedApi: ShellApi | null = null;
    const item: ItemOf<"computer_activity"> = {
      id: "ca-1",
      agentId: "a-scroll",
      turnId: "t-1",
      order: 0,
      createdAt: Date.now(),
      kind: "computer_activity",
      sessionId: "cs-fx-1",
      targetLabel: "Ramulus Preview",
      appName: "Safari",
      actionCount: 5,
      lastAction: "Waiting on login verification",
      status: "handoff_waiting",
      handoff: {
        handoffId: "h-1",
        agentId: "a-scroll",
        reason: "Verify 2FA login prompt",
        kind: "login",
        status: "waiting",
        requestedAt: Date.now(),
        resolvedAt: null,
        resolutionNote: null,
      },
      previewAttachmentId: null,
      recordingAttachmentId: null,
    };

    render(
      <TestHarness
        onReady={(api) => {
          capturedApi = api;
        }}
      >
        <ComputerLiveCard
          item={item}
          fresh={false}
          actions={{
            agent: {
              id: "a-scroll",
              workspaceId: "w-renderer",
              title: "Scroll Check",
              executor: "codex",
            },
            openFile: () => {},
            openDiff: () => {},
            answerPermission: () => {},
            focusQuestion: () => {},
            stop: () => {},
            canStop: false,
            inspectTurn: () => {},
            checkTurn: () => {},
            restoreInput: () => {},
            copy: () => {},
            onLink: () => {},
          }}
        />
      </TestHarness>,
    );

    expect(screen.getByText(/Verify 2FA login prompt/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Take Over & Resolve" })).toBeTruthy();
    expect(document.querySelector('[data-tip="PiP"]')).toBeNull();
    const splitBtn = screen.getByRole("button", { name: /Split Watch/i });
    fireEvent.click(splitBtn);
    await waitFor(() => expect(capturedApi?.activeKey()).toBe("computer:cs-fx-1"));
  });

  it("omits the global PiP overlay when a computer session is waiting for handoff", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    try {
      await store.start();
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await within(container).findByText("验证虚拟列表滚动修复");
      expect(store.getState().computerSessions).toContainEqual(
        expect.objectContaining({ id: "cs-fx-1", state: "handoff_waiting" }),
      );
      expect(container.querySelector(".comp-pip")).toBeNull();
    } finally {
      store.stop();
      client.dispose();
    }
  }, 20_000);

  it("ComputerTabView shows frosted .comp-reconnect-veil on stream error/close with Retry and renders human-readable telemetry", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    let capturedCallbacks: Parameters<NonNullable<typeof client.computer>["connectStream"]>[1] | null = null;
    let connectCount = 0;
    const origComputer = client.computer!;
    Object.defineProperty(client, "computer", {
      value: {
        ...origComputer,
        connectStream: vi.fn((_sessionId, cbs) => {
          connectCount += 1;
          capturedCallbacks = cbs;
          return {
            transport: "relay_abr" as const,
            rttMs: 92,
            sendControl: vi.fn(async () => {}),
            sendPose: vi.fn(),
            reconfigure: vi.fn(async () => {}),
            requestIdr: vi.fn(async () => {}),
            close: vi.fn(),
          };
        }),
      },
      configurable: true,
    });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    const ui = createUiStore(null);
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    function TabHarness() {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, values) => translate(testI18n, k, values),
        actions: createWorkbenchActions,
      });
      return (
        <ShellContext.Provider value={api}>
          <ComputerTabView sessionId="cs-fx-1" />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <TabHarness />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );

    await waitFor(() => expect(connectCount).toBe(1));

    // Control probes supply latency. The footer only shows FPS after the viewer renders frames.
    await act(async () => {
      capturedCallbacks?.onRttChange?.(92);
      capturedCallbacks?.onStats?.({
        fps: 30,
        encodeUs: 4000,
        bitrateBps: 1_500_000,
        geometryEpoch: 0,
        droppedFrames: 0,
        idlePaused: false,
        rttMs: 92,
        transport: "relay_abr",
      });
    });

    const telemetry = container.querySelector(".comp-stage-telemetry");
    expect(telemetry?.textContent).toContain("92ms");
    expect(telemetry?.textContent).not.toContain("30 fps");
    expect(telemetry?.textContent).not.toContain("relay_abr");
    expect(telemetry?.textContent).not.toContain("epoch:");

    // A stream error shows a recovery notice with a working Retry button.
    await act(async () => {
      capturedCallbacks?.onError?.(new Error("Relay socket closed"));
    });
    const veil = container.querySelector(".comp-reconnect-veil");
    expect(veil).toBeTruthy();
    expect(veil?.textContent).toContain("Relay socket closed");

    const retryBtn = within(veil as HTMLElement).getByRole("button", { name: /Retry/i });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(connectCount).toBe(2));
    expect(container.querySelector(".comp-stage-telemetry")?.textContent).not.toContain("92ms");

    store.stop();
    client.dispose();
  });

  it("ComputerTabView clears pixels and deck thumbnails on terminal denial, ignores late packets and permits explicit retry", async () => {
    const subscriptions: Parameters<ReturnType<typeof createFixtureClient>["computer"]["connectStream"]>[1][] = [];
    const close = vi.fn();
    const drawImage = vi.fn();
    const inspect = vi.fn(async () => ({
      sessionId: "cs-fx-1",
      targetId: "display:901",
      geometryEpoch: 1,
      revision: 1,
      appName: null,
      screenshotMime: "image/jpeg",
      screenshotBase64: "AA==",
    }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 1440, height: 900, close: vi.fn() }));
    const { container } = render(
      <TestHarness
        customizeClient={(client) => {
          vi.spyOn(client.computer, "inspect").mockImplementation(inspect);
          vi.spyOn(client.computer, "connectStream").mockImplementation((_id, callbacks) => {
            subscriptions.push(callbacks);
            return {
              transport: "relay_abr",
              sendControl: vi.fn(async () => {}),
              sendPose: vi.fn(),
              reconfigure: vi.fn(async () => {}),
              requestIdr: vi.fn(async () => {}),
              close,
            };
          });
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );
    await waitFor(() => expect(subscriptions).toHaveLength(1));
    const push = (subscription: number, frameSeq: number) =>
      subscriptions[subscription]?.onFrame(liveFixtureFrame(frameSeq));
    await act(async () => push(0, 47));
    expect(drawImage).toHaveBeenCalledOnce();
    const takeover = screen.getByRole("button", { name: "Take Over & Resolve" });
    expect(takeover.hasAttribute("disabled")).toBe(false);
    act(() => subscriptions[0]?.onTransportChange?.("local_ws"));
    expect(takeover.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Last frame")).toBeTruthy();
    await act(async () => push(0, 1));
    expect(takeover.hasAttribute("disabled")).toBe(false);
    expect(drawImage).toHaveBeenCalledTimes(2);
    recordSessionThumbnail("cs-fx-1", "retired");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal(
      "Image",
      class {
        naturalWidth = 800;
        naturalHeight = 600;
        onload?: () => void;
        set src(_value: string) {
          this.onload?.();
        }
      },
    );
    act(() => subscriptions[0]?.onClose?.("reconnecting"));
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-has-frame")).toBe("true");
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(inspect).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "Take Over & Resolve" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: /Emergency Stop/i }).hasAttribute("disabled")).toBe(false);
    await act(async () => {
      subscriptions[0]?.onTerminalError?.(Object.assign(new Error("Access revoked"), { status: 403 }));
      push(0, 2);
      subscriptions[0]?.onClose?.("reconnecting");
    });
    expect(close).toHaveBeenCalledOnce();
    expect(getSessionThumbnail("cs-fx-1")).toBeNull();
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-has-frame")).toBe("false");
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(inspect).toHaveBeenCalledOnce();
    vi.useRealTimers();
    expect(drawImage).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(subscriptions).toHaveLength(2));
    await act(async () => push(1, 1));
    expect(drawImage).toHaveBeenCalledTimes(4);
  });

  it("ComputerLiveCard opens computer tab without split pane on mobile tier", async () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
    window.dispatchEvent(new Event("resize"));

    try {
      const openSpy = vi.fn();
      const item: ItemOf<"computer_activity"> = {
        id: "ca-mobile",
        agentId: "a-scroll",
        turnId: "t-1",
        order: 0,
        createdAt: Date.now(),
        kind: "computer_activity",
        sessionId: "cs-fx-1",
        targetLabel: "Ramulus Preview",
        appName: "Safari",
        actionCount: 3,
        lastAction: "Clicking button",
        status: "handoff_waiting",
        handoff: null,
        previewAttachmentId: null,
        recordingAttachmentId: null,
      };

      render(
        <TestHarness
          onReady={(api) => {
            api.openTab = openSpy;
          }}
        >
          <ComputerLiveCard
            item={item}
            fresh={false}
            actions={{
              agent: {
                id: "a-scroll",
                workspaceId: "w-renderer",
                title: "Scroll Check",
                executor: "codex",
              },
              openFile: () => {},
              openDiff: () => {},
              answerPermission: () => {},
              focusQuestion: () => {},
              stop: () => {},
              canStop: false,
              inspectTurn: () => {},
              checkTurn: () => {},
              restoreInput: () => {},
              copy: () => {},
              onLink: () => {},
            }}
          />
        </TestHarness>,
      );

      fireEvent.click(screen.getByRole("button", { name: /Split Watch/i }));
      expect(openSpy).toHaveBeenCalledWith("computer:cs-fx-1", { dest: "workbench" });
    } finally {
      Object.defineProperty(window, "innerWidth", { value: origWidth, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: origHeight, configurable: true });
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("renders pixel-accurate macOS control cursor and multi-agent macOS-silhouette Agent cursors with real names while ignoring human poses", async () => {
    const { createRef } = await import("react");
    const { ComputerSettings } = await import("@ramulus/core");
    const { GestureCursorEngine, cursorHotspotOffset } = await import("./GestureCursorEngine.tsx");
    type GestureCursorHandle = import("./GestureCursorEngine.tsx").GestureCursorHandle;

    const defaults = ComputerSettings.parse({});
    expect(defaults.cursor.rotate).toBe(false);
    const ref = createRef<GestureCursorHandle>();
    const sendAction = vi.fn();
    const zoomPan = vi.fn();
    const { container } = render(
      <TestHarness>
        <GestureCursorEngine
          ref={ref}
          interactive={true}
          geometryEpoch={1}
          touchMode="touchpad"
          touchInput
          mobileSettings={{ ...defaults.mobile, haptics: "off" }}
          cursorSettings={{ ...defaults.cursor, colorMode: "multi_agent", badge: "compact" }}
          shortcutsToRemote={false}
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={1}
          panX={0}
          panY={0}
          frameWidth={1280}
          frameHeight={800}
          onZoomPanChange={zoomPan}
          onSendAction={sendAction}
          onHitTest={() => {}}
          onEmergencyStop={() => {}}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </TestHarness>,
    );

    // Human local cursor uses authentic macOS black fill + white outer rim + pinpoint hotspot.
    const localCursor = container.querySelector<HTMLElement>(".comp-local-cursor");
    expect(localCursor).toBeTruthy();
    expect(localCursor?.style.left).toBe("50%");
    expect(localCursor?.style.top).toBe("50%");
    act(() => ref.current?.locateCursor());
    expect(localCursor?.querySelector(".comp-cursor-locate")).toBeTruthy();
    expect(zoomPan).toHaveBeenCalledWith(1, 0, 0);
    expect(sendAction).not.toHaveBeenCalled();
    const localPath = localCursor!.querySelector("svg.comp-cursor-svg.is-macos path");
    expect(localPath?.getAttribute("fill")).toBe("#000000");
    expect(localPath?.getAttribute("stroke")).toBe("#ffffff");
    expect(localPath?.getAttribute("paint-order")).toBe("stroke fill");
    expect(cursorHotspotOffset("default")).toEqual({ x: 3.7, y: 1.8 });

    // Human poses (actorKind: "human" or binary actorIndex: 0) must NEVER spawn Agent cursors.
    act(() => {
      ref.current?.pushPose({
        type: "cursor.pose",
        actorId: "human-op",
        actorKind: "human",
        nx: 0.2,
        ny: 0.2,
        rotationRad: 0,
        action: "move",
        seq: 1,
      });
      ref.current?.pushPose({
        actorIndex: 0,
        nx: 0.3,
        ny: 0.3,
        rotationRad: 0,
        action: "move",
        seq: 2,
      });
    });
    expect(container.querySelectorAll(".comp-agent-cursor")).toHaveLength(0);

    // Metadata announcement + subsequent 20B binary update resolves real Agent name and click squish.
    act(() => {
      ref.current?.pushPose({
        type: "cursor.pose",
        actorIndex: 1,
        actorId: "agent-codex",
        actorKind: "agent",
        label: "Codex",
        nx: 0.4,
        ny: 0.5,
        rotationRad: 0.1,
        action: "move",
        seq: 3,
      });
      ref.current?.pushPose({
        actorIndex: 1,
        nx: 0.42,
        ny: 0.52,
        rotationRad: 0,
        action: "click",
        seq: 4,
      });
      ref.current?.pushPose({
        type: "cursor.pose",
        actorIndex: 2,
        actorId: "agent-companion",
        actorKind: "agent",
        label: "Companion",
        nx: 0.7,
        ny: 0.6,
        rotationRad: -0.05,
        action: "type",
        seq: 5,
      });
    });

    const agentEls = container.querySelectorAll<HTMLElement>(".comp-agent-cursor");
    expect(agentEls).toHaveLength(2);
    expect(container.textContent).toContain("Codex");
    expect(container.textContent).toContain("Companion");
    const codexEl = container.querySelector<HTMLElement>('.comp-agent-cursor[data-actor-id="agent-codex"]');
    expect(codexEl?.classList.contains("is-clicking")).toBe(true);
    // Default Agent cursor keeps the exact macOS arrow angle (0° — no rotation transform).
    expect(codexEl?.querySelector<HTMLElement>(".comp-agent-arrow")?.style.transform ?? "").toBe("");
    const codexPath = codexEl?.querySelector("svg.comp-cursor-svg.is-macos path");
    expect(codexPath?.getAttribute("d")).toBe(localPath?.getAttribute("d"));
    expect(codexPath?.getAttribute("fill")).not.toBe("#000000");

    // Emergency stop clears all Agent cursors cleanly.
    act(() => {
      ref.current?.clearAgentCursors();
    });
    expect(container.querySelectorAll(".comp-agent-cursor")).toHaveLength(0);
  });

  it("GestureCursorEngine supports live pointer drag and replays first click after auto-takeover", () => {
    const onSendAction = vi.fn();
    const onAutoTakeOver = vi.fn();
    const baseProps = {
      geometryEpoch: 2,
      touchMode: "touchpad" as const,
      mobileSettings: DEFAULT_COMPUTER_SETTINGS.mobile,
      cursorSettings: DEFAULT_COMPUTER_SETTINGS.cursor,
      shortcutsToRemote: true,
      stickyModifiers: [],
      dragLocked: false,
      showMicroHint: false,
      zoom: 1,
      panX: 0,
      panY: 0,
      frameWidth: 1000,
      frameHeight: 1000,
      onZoomPanChange: () => {},
      onSendAction,
      onHitTest: () => {},
      onEmergencyStop: () => {},
      onDismissHint: () => {},
      onCycleTouchMode: () => {},
      onToggleDock: () => {},
      onConsumeLatchedModifiers: () => {},
      onAutoTakeOver,
      livePointerDrag: true,
    };

    const { container, rerender } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine {...baseProps} interactive={false} />
      </I18nProvider>,
    );
    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 1000, height: 1000 }),
    );

    // Clicking while observing triggers auto-takeover and replays the click once interactive turns true.
    fireEvent.pointerDown(surface, { pointerType: "mouse", pointerId: 1, button: 0, clientX: 250, clientY: 500 });
    expect(onAutoTakeOver).toHaveBeenCalledTimes(1);
    expect(onSendAction).not.toHaveBeenCalled();

    rerender(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine {...baseProps} interactive={true} />
      </I18nProvider>,
    );
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "click", nx: 0.25, ny: 0.5, button: "left", clickCount: 1 }),
    );
    onSendAction.mockClear();

    // With livePointerDrag enabled, pointerDown and pointerUp stream live press/release directly.
    fireEvent.pointerDown(surface, { pointerType: "mouse", pointerId: 2, button: 0, clientX: 200, clientY: 200 });
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "pointer_down", nx: 0.2, ny: 0.2, button: "left" }),
    );
    fireEvent.pointerUp(surface, { pointerType: "mouse", pointerId: 2, button: 0, clientX: 400, clientY: 300 });
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "pointer_up", nx: 0.4, ny: 0.3, button: "left" }),
    );
    onSendAction.mockClear();
    const point = { pointerType: "mouse", pointerId: 2, button: 0, clientX: 400, clientY: 300 };
    for (let clickCount = 1; clickCount <= 3; clickCount++) {
      fireEvent.pointerDown(surface, point);
      expect(onSendAction).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "pointer_down", clickCount }));
      fireEvent.pointerUp(surface, point);
      expect(onSendAction).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "pointer_up", clickCount }));
    }
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 2, deltaY: 3 });
    Object.defineProperties(wheel, {
      clientX: { value: 400 },
      clientY: { value: 300 },
      ctrlKey: { value: true },
    });
    fireEvent(surface, wheel);
    expect(onSendAction).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "wheel",
        dx: 2,
        dy: 3,
        smooth: true,
        modifiers: ["ctrl"],
      }),
    );
  });

  it("offers only background and foreground input choices without display configuration", async () => {
    const { container } = render(
      <TestHarness>
        <ComputerSettingsSection connected />
      </TestHarness>,
    );

    const advSummary = screen.getByText(/Advanced & Performance Tuning/i).closest("summary")!;
    fireEvent.click(advSummary);

    const section = container.querySelector<HTMLElement>('[data-setting="computer.settings.isolation"]')!;
    expect(section.querySelectorAll('[role="radio"]')).toHaveLength(2);
    expect(section.querySelector('[aria-checked="true"]')?.textContent).toMatch(/background only/i);
    expect(container.querySelectorAll("select")).toHaveLength(0);
    const foreground = screen.getByRole("radio", { name: /allow foreground/i });
    fireEvent.click(foreground);
    await waitFor(() => expect(foreground.getAttribute("aria-checked")).toBe("true"));
  });

  it("ComputerTabView pauses its media stream when TabVisibilityContext becomes hidden and resumes on reveal", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    let connectCount = 0;
    const closeSpy = vi.fn();
    const origComputer = client.computer!;
    Object.defineProperty(client, "computer", {
      value: {
        ...origComputer,
        connectStream: vi.fn(() => {
          connectCount += 1;
          return {
            transport: "local_ws" as const,
            rttMs: 4,
            sendControl: vi.fn(async () => {}),
            sendPose: vi.fn(),
            reconfigure: vi.fn(async () => {}),
            requestIdr: vi.fn(async () => {}),
            close: closeSpy,
          };
        }),
      },
      configurable: true,
    });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    const ui = createUiStore(null);
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    function TabHarness({ tabHidden }: { tabHidden: boolean }) {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, values) => translate(testI18n, k, values),
        actions: createWorkbenchActions,
      });
      return (
        <ShellContext.Provider value={api}>
          <TabVisibilityContext.Provider value={tabHidden}>
            <ComputerTabView sessionId="cs-fx-1" />
          </TabVisibilityContext.Provider>
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { rerender } = render(
      <I18nProvider i18n={testI18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <TabHarness tabHidden={false} />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );

    await waitFor(() => expect(connectCount).toBe(1));
    expect(closeSpy).toHaveBeenCalledTimes(0);

    // Switching destination sets TabVisibilityContext=true -> stream must close cleanly.
    rerender(
      <I18nProvider i18n={testI18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <TabHarness tabHidden={true} />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1));

    // Returning to destination sets TabVisibilityContext=false -> stream reconnects automatically.
    rerender(
      <I18nProvider i18n={testI18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <TabHarness tabHidden={false} />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await waitFor(() => expect(connectCount).toBe(2));

    store.stop();
    client.dispose();
  });

  it("GestureCursorEngine releases held keys on blur and emits desktop double-click clickCount=2", () => {
    const onSendAction = vi.fn();
    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          interactive
          geometryEpoch={4}
          touchMode="touchpad"
          mobileSettings={DEFAULT_COMPUTER_SETTINGS.mobile}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote={false}
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={1}
          panX={0}
          panY={0}
          frameWidth={1000}
          frameHeight={1000}
          onZoomPanChange={() => {}}
          onSendAction={onSendAction}
          onHitTest={() => {}}
          onEmergencyStop={() => {}}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </I18nProvider>,
    );
    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 1000, height: 1000 }),
    );

    // Press Shift + 'a' then blur without keyup -> both keys must emit key_up so nothing sticks on remote OS.
    fireEvent.keyDown(surface, { key: "Shift", code: "ShiftLeft", shiftKey: true });
    fireEvent.keyDown(surface, { key: "a", code: "KeyA", shiftKey: true });
    fireEvent.blur(surface);
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "key_up", key: "Shift", code: "ShiftLeft" }),
    );
    expect(onSendAction).toHaveBeenCalledWith(expect.objectContaining({ kind: "key_up", key: "a", code: "KeyA" }));

    onSendAction.mockClear();

    // Two rapid clicks at the same spot emit clickCount=1 then clickCount=2 for native desktop double-click.
    const ev = { pointerType: "mouse", pointerId: 1, button: 0, clientX: 500, clientY: 500 };
    fireEvent.pointerDown(surface, ev);
    fireEvent.pointerUp(surface, ev);
    fireEvent.pointerDown(surface, ev);
    fireEvent.pointerUp(surface, ev);
    expect(onSendAction).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ kind: "click", nx: 0.5, ny: 0.5, button: "left", clickCount: 1 }),
    );
    expect(onSendAction).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ kind: "click", nx: 0.5, ny: 0.5, button: "left", clickCount: 2 }),
    );
  });

  it("ComputerStageView releases navigator.keyboard lock when tab hides or component unmounts", async () => {
    const unlockSpy = vi.fn();
    const lockSpy = vi.fn(async () => {});
    const prevKeyboard = (navigator as Navigator & { keyboard?: unknown }).keyboard;
    Object.defineProperty(navigator, "keyboard", {
      value: { lock: lockSpy, unlock: unlockSpy },
      configurable: true,
    });

    try {
      const client = createFixtureClient({ latencyMs: 0, script: false });
      const store = createHostStore(client, { reconnectDelayMs: 10 });
      const ui = createUiStore(null);
      ui.getState().set((s) => ({
        computerPrefs: { ...s.computerPrefs, immersive: true, shortcutsToRemote: true },
      }));
      store.start();
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      function StageHarness({ tabHidden }: { tabHidden: boolean }) {
        const overlays = useOverlays();
        const api = createShellApi({
          ui,
          host: store,
          overlays,
          platform: webPlatform(),
          dests: { workbench: workbenchDest() } as ShellApi["dests"],
          t: (k, values) => translate(testI18n, k, values),
          actions: createWorkbenchActions,
        });
        return (
          <ShellContext.Provider value={api}>
            <TabVisibilityContext.Provider value={tabHidden}>
              <ComputerTabView sessionId="cs-fx-1" />
            </TabVisibilityContext.Provider>
            <OverlayLayer />
          </ShellContext.Provider>
        );
      }

      const { rerender, unmount } = render(
        <I18nProvider i18n={testI18n}>
          <HostProvider store={store}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <StageHarness tabHidden={false} />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      unlockSpy.mockClear();
      rerender(
        <I18nProvider i18n={testI18n}>
          <HostProvider store={store}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <StageHarness tabHidden={true} />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );
      await waitFor(() => expect(unlockSpy).toHaveBeenCalled());

      unlockSpy.mockClear();
      unmount();
      expect(unlockSpy).toHaveBeenCalled();
      store.stop();
    } finally {
      Object.defineProperty(navigator, "keyboard", {
        value: prevKeyboard,
        configurable: true,
      });
    }
  });
});

describe("Dual-Mode Computer Live UI (#T4, #T9, #T12, #T13, #T14)", () => {
  it("summarizeLoopTelemetry computes P50/P95/Avg and converts microsecond capture/blackout/encode timings to ms", () => {
    const empty = summarizeLoopTelemetry([]);
    expect(empty.count).toBe(0);
    expect(empty.p50Ms).toBe(0);

    const summary = summarizeLoopTelemetry([
      {
        ts: 1,
        sessionId: "cs-1",
        agentId: "a-1",
        mode: "live",
        actionKind: "click",
        outcome: "confirmed",
        captureUs: 2000,
        blackoutUs: 1000,
        encodeUs: 4000,
        llmTtftMs: 100,
        safetyWaitMs: 20,
        ipcDispatchMs: 4,
        osInjectMs: 2,
        damageSettledMs: 10,
        totalStepMs: 200,
      },
      {
        ts: 2,
        sessionId: "cs-1",
        agentId: "a-1",
        mode: "live",
        actionKind: "click",
        outcome: "confirmed",
        captureUs: 4000,
        blackoutUs: 1000,
        encodeUs: 6000,
        llmTtftMs: 200,
        safetyWaitMs: 40,
        ipcDispatchMs: 6,
        osInjectMs: 4,
        damageSettledMs: 20,
        totalStepMs: 400,
      },
      {
        ts: 3,
        sessionId: "cs-1",
        agentId: "a-1",
        mode: "background",
        actionKind: "inspect",
        outcome: "ok",
        captureUs: 3000,
        blackoutUs: 1000,
        encodeUs: 5000,
        llmTtftMs: 300,
        safetyWaitMs: 0,
        ipcDispatchMs: 5,
        osInjectMs: 3,
        damageSettledMs: 30,
        totalStepMs: 600,
      },
    ]);

    expect(summary.count).toBe(3);
    expect(summary.p50Ms).toBe(400);
    expect(summary.p95Ms).toBe(600);
    expect(summary.avgMs).toBe(400);
    expect(summary.stages.capture).toBeCloseTo(3, 5);
    expect(summary.stages.blackout).toBeCloseTo(1, 5);
    expect(summary.stages.encode).toBeCloseTo(5, 5);
    expect(summary.stages.llm_ttft).toBeCloseTo(200, 5);
    expect(summary.stages.safety_wait).toBeCloseTo(20, 5);
    expect(summary.stages.ipc).toBeCloseTo(5, 5);
    expect(summary.stages.inject).toBeCloseTo(3, 5);
    expect(summary.stages.settle).toBeCloseTo(20, 5);
    expect(summary.stages.total).toBeCloseTo(400, 5);
  });

  it("ComputerSettingsSection renders streamlined Dual-Mode cards, 1-click Live toggle, on-demand 4-step wizard, simplified Live Engine keys, and collapsed Advanced overrides", async () => {
    const updateSpy = vi.fn();
    const setEmergencyShortcutSpy = vi.fn(async (accelerator: string) => ({
      registered: true,
      accelerator,
      error: null,
    }));
    const mockComputerLive: WorkbenchComputerLiveAdapter = {
      showCapsule: vi.fn(async (state) => ({
        sessionId: state?.sessionId ?? null,
        status: state?.status ?? "guide",
        subMode: state?.subMode ?? "guide",
        voiceLevel: state?.voiceLevel ?? 0,
        voiceActive: state?.voiceActive ?? false,
        label: state?.label ?? null,
        locale: state?.locale ?? "en",
        displayId: state?.displayId ?? null,
        transcript: state?.transcript ?? null,
        providerLabel: state?.providerLabel ?? null,
      })),
      hideCapsule: vi.fn(async () => {}),
      updateCapsuleState: vi.fn(async (patch) => ({
        sessionId: patch.sessionId ?? null,
        status: patch.status ?? "guide",
        subMode: patch.subMode ?? "guide",
        voiceLevel: patch.voiceLevel ?? 0,
        voiceActive: patch.voiceActive ?? false,
        label: patch.label ?? null,
        locale: patch.locale ?? "en",
        displayId: patch.displayId ?? null,
        transcript: patch.transcript ?? null,
        providerLabel: patch.providerLabel ?? null,
      })),
      setEmergencyShortcut: setEmergencyShortcutSpy,
      onCapsuleAction: vi.fn(() => () => {}),
      onEmergencyStop: vi.fn(() => () => {}),
    };

    const { container } = render(
      <TestHarness
        platformOverrides={{ computerLive: mockComputerLive }}
        customizeClient={(client) => {
          const origUpdate = client.computer.updateSettings.bind(client.computer);
          client.computer.updateSettings = async (next) => {
            updateSpy(next);
            return origUpdate(next);
          };
        }}
      >
        <ComputerSettingsSection connected />
      </TestHarness>,
    );

    // Syncs globalEmergencyShortcut to Desktop bridge on load
    await waitFor(() => expect(setEmergencyShortcutSpy).toHaveBeenCalledWith("CommandOrControl+Shift+."));

    // Dual-Mode cards + sleek 1-row quick-launch bar + built-in safety reassurance strip render without raw <select>
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(screen.getByText("Background Mode")).toBeTruthy();
    expect(screen.getByText("Live Co-Presence")).toBeTruthy();

    const playbook = screen.getByTestId("computer-workflow-playbook");
    expect(within(playbook).getByRole("button", { name: "Set up & try Guide" })).toBeTruthy();
    expect(within(playbook).getByRole("button", { name: "Set up & try Act" })).toBeTruthy();
    expect(within(playbook).getByRole("button", { name: "Pick background window" })).toBeTruthy();
    expect(screen.getByTestId("computer-safety-defaults-strip")).toBeTruthy();

    // Live Engine card shows friendly Standard-ready status with zero keys required
    const engineCard = screen.getByTestId("computer-live-engine-card");
    expect(within(engineCard).getByTestId("computer-live-standard-ready")).toBeTruthy();
    expect(within(engineCard).getByText(/No extra API key needed/i)).toBeTruthy();

    // Expanding optional Realtime upgrade disclosure exposes clean API key fields up top (URLs & provider tucked in nested Disclosure)
    const upgradeSummary = within(engineCard)
      .getByText(/Configure \/ upgrade native Realtime audio-video API key/i)
      .closest("summary")!;
    fireEvent.click(upgradeSummary);

    const engineForm = within(engineCard).getByTestId("computer-live-engine-form");
    const primaryKeyInput = within(engineForm).getByLabelText("OpenAI primary API key");
    const fallbackKeyInput = within(engineForm).getByLabelText("OpenAI fallback API key (optional)");
    expect(within(engineForm).getByLabelText("Gemini API key")).toBeTruthy();
    expect(engineForm.querySelector("details.comp-live-custom-disc")).toBeTruthy();
    fireEvent.change(primaryKeyInput, { target: { value: "sk-live-secret-primary-9876" } });
    fireEvent.change(fallbackKeyInput, { target: { value: "sk-live-secret-fallback-4321" } });
    fireEvent.click(within(engineForm).getByRole("button", { name: "Save engine settings" }));

    await waitFor(() => expect(within(engineCard).getByTestId("computer-live-realtime-ready")).toBeTruthy());
    const maskedKeys = within(engineCard).getByTestId("computer-live-masked-keys");
    expect(maskedKeys.textContent).toContain("sk-…9876");
    expect(maskedKeys.textContent).toContain("sk-…4321");
    expect(maskedKeys.textContent).not.toContain("secret-primary");
    expect(maskedKeys.textContent).not.toContain("secret-fallback");

    fireEvent.click(within(engineForm).getByRole("button", { name: "Clear saved keys" }));
    await waitFor(() => expect(within(engineCard).getByTestId("computer-live-standard-ready")).toBeTruthy());

    // 1-click Live switch enables Live immediately with safe defaults (NO mandatory blocking wizard)
    const liveSwitch = screen.getByRole("switch", { name: "Enable Live Co-Presence" });
    expect(liveSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(liveSwitch);

    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          live: expect.objectContaining({
            enabled: true,
            defaultSubMode: "guide",
            blackoutMode: "exclude_and_mask",
            doubleEscEmergencyStop: true,
            voiceBargeIn: true,
          }),
        }),
      ),
    );
    await waitFor(() => expect(liveSwitch.getAttribute("aria-checked")).toBe("true"));
    expect(screen.queryByTestId("computer-live-wizard")).toBeNull();
    expect(within(playbook).getByRole("button", { name: "Try Guide" })).toBeTruthy();
    expect(within(playbook).getByRole("button", { name: "Start Live Act" })).toBeTruthy();

    // On-demand Setup button still launches and completes the 4-step ComputerLiveWizard
    fireEvent.click(screen.getByRole("button", { name: /Guided setup/i }));
    const wizard = await screen.findByTestId("computer-live-wizard");
    expect(within(wizard).getByText("Pick how Live fits your day")).toBeTruthy();

    // Step 1 -> Step 2 (Privacy Shield)
    fireEvent.click(within(wizard).getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(within(wizard).getByText("1Password")).toBeTruthy());

    // Step 2 -> Step 3 (Live Engine — Ready without keys)
    fireEvent.click(within(wizard).getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(within(wizard).getByTestId("live-wizard-engine-ready")).toBeTruthy());
    expect(within(wizard).getByText(/No extra API key needed/i)).toBeTruthy();

    // Step 3 -> Step 4 (Kill-Switch rehearsal)
    fireEvent.click(within(wizard).getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(within(wizard).getByText("Rehearse your instant kill-switches")).toBeTruthy());

    // Press Esc twice to complete double-Esc rehearsal
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await waitFor(() => expect(within(wizard).getByText(/Kill-switch verified/i)).toBeTruthy());

    fireEvent.click(within(wizard).getByRole("button", { name: "Enable Live Co-Presence" }));
    await waitFor(() => expect(screen.queryByTestId("computer-live-wizard")).toBeNull());

    // Opening collapsed L3 Advanced disclosure reveals blackoutMode override, isolation, and closed-loop telemetry
    const advSummary = screen.getByText(/Advanced & Performance Tuning/i).closest("summary")!;
    fireEvent.click(advSummary);

    const liveSection = container.querySelector<HTMLElement>('[data-setting="computer.settings.live"]')!;
    const blackoutGroup = within(liveSection).getByRole("group", { name: "Privacy blackout" });
    fireEvent.click(within(blackoutGroup).getByRole("button", { name: "Off" }));
    await waitFor(() => expect(screen.getByTestId("computer-blackout-off-warning")).toBeTruthy());

    const loopCard = await screen.findByTestId("computer-loop-telemetry");
    await waitFor(() => expect(within(loopCard).getByText("Average stage breakdown")).toBeTruthy());
    expect(within(loopCard).getByText("Capture")).toBeTruthy();
    expect(within(loopCard).getByText("Blackout")).toBeTruthy();
    expect(within(loopCard).getByText("LLM TTFT")).toBeTruthy();
    expect(within(loopCard).getByText("Recent steps")).toBeTruthy();
  });

  it("ComputerTelemetryDrawer renders graceful empty state when no closed-loop steps exist", async () => {
    render(
      <TestHarness
        customizeClient={(client) => {
          client.computer.getLoopTelemetry = async () => ({
            entries: [],
            summary: { count: 0, p50StepMs: 0, p95StepMs: 0, avgStepMs: 0 },
          });
        }}
      >
        <ComputerTelemetryDrawer connected />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/No closed-loop steps recorded yet/i)).toBeTruthy());
  });

  it("ComputerStageView renders Live Mode pill bar with Start/Stop Live loop, Test Guide circle, Desktop capsule auto-bridge, Guide/Act switcher, Preempted badge, and Background handoff", async () => {
    const transferSpy = vi.fn();
    const startLoopSpy = vi.fn();
    const stopLoopSpy = vi.fn();
    const upsertAnnotationsSpy = vi.fn();
    const emergencyStopSpy = vi.fn();
    let activeApi: ShellApi | null = null;

    const capsuleActionListeners = new Set<(action: ComputerLiveCapsuleAction) => void>();
    const emergencyListeners = new Set<(ev: ComputerLiveEmergencyStopPayload) => void>();
    const showCapsuleSpy = vi.fn(async (state?: { sessionId?: string | null }) => ({
      sessionId: state?.sessionId ?? "cs-fx-1",
      status: "guide" as const,
      subMode: "guide" as const,
      voiceLevel: 0,
      voiceActive: false,
      label: null,
      locale: "en" as const,
      displayId: null,
    }));
    const updateCapsuleSpy = vi.fn(async () => ({
      sessionId: "cs-fx-1",
      status: "act" as const,
      subMode: "act" as const,
      voiceLevel: 0,
      voiceActive: false,
      label: null,
      locale: "en" as const,
      displayId: null,
    }));
    const hideCapsuleSpy = vi.fn(async () => {});
    const mockComputerLive: WorkbenchComputerLiveAdapter = {
      showCapsule: showCapsuleSpy,
      hideCapsule: hideCapsuleSpy,
      updateCapsuleState: updateCapsuleSpy,
      setEmergencyShortcut: vi.fn(async (accelerator: string) => ({ registered: true, accelerator, error: null })),
      onCapsuleAction: vi.fn((listener: (action: ComputerLiveCapsuleAction) => void) => {
        capsuleActionListeners.add(listener);
        return () => capsuleActionListeners.delete(listener);
      }),
      onEmergencyStop: vi.fn((listener: (ev: ComputerLiveEmergencyStopPayload) => void) => {
        emergencyListeners.add(listener);
        return () => emergencyListeners.delete(listener);
      }),
    };

    const { unmount } = render(
      <TestHarness
        platformOverrides={{ computerLive: mockComputerLive }}
        onReady={(api) => {
          activeApi = api;
        }}
        customizeClient={(client) => {
          const origTransfer = client.computer.transferMode.bind(client.computer);
          client.computer.transferMode = async (id, req) => {
            transferSpy(id, req);
            return origTransfer(id, req);
          };
          const origUpsert = client.computer.upsertAnnotations.bind(client.computer);
          client.computer.upsertAnnotations = async (id, body) => {
            upsertAnnotationsSpy(id, body);
            return origUpsert(id, body);
          };
          const origStop = client.computer.emergencyStop.bind(client.computer);
          client.computer.emergencyStop = async (id, reason) => {
            emergencyStopSpy(id, reason);
            return origStop(id, reason);
          };
          const origStartLoop = client.computer.startLiveLoop?.bind(client.computer);
          if (origStartLoop) {
            client.computer.startLiveLoop = async (id, req, signal) => {
              startLoopSpy(id, req);
              return origStartLoop(id, req, signal);
            };
          }
          const origStopLoop = client.computer.stopLiveLoop?.bind(client.computer);
          if (origStopLoop) {
            client.computer.stopLiveLoop = async (id, signal) => {
              stopLoopSpy(id);
              return origStopLoop(id, signal);
            };
          }
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );

    // Enable Live mode in Host settings first so Go Live button appears on a background session
    await waitFor(() => expect(activeApi).not.toBeNull());
    await act(async () => {
      await activeApi!.host.client.computer.updateSettings({
        ...DEFAULT_COMPUTER_SETTINGS,
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true },
      });
    });

    const goLiveBtn = await screen.findByRole("button", { name: "Go Live" });
    fireEvent.click(goLiveBtn);
    await waitFor(() =>
      expect(transferSpy).toHaveBeenCalledWith(
        "cs-fx-1",
        expect.objectContaining({ mode: "live", liveSubMode: "guide", reason: "promote_to_live" }),
      ),
    );

    // Entering Live mode automatically opens the Desktop focusless floating capsule
    await waitFor(() =>
      expect(showCapsuleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "cs-fx-1",
          status: "guide",
          subMode: "guide",
          transcript: null,
          providerLabel: null,
        }),
      ),
    );

    // Live dock shows Living Orb, Start Live, Engine tier status (Standard Live), Guide/Act switcher, circular Test Guide button, and Move to Background
    const liveBar = await screen.findByTestId("computer-live-bar");
    await waitFor(() => expect(liveBar.getAttribute("data-live-mode")).toBe("live"));
    const liveOrb = liveBar.querySelector<HTMLElement>(".comp-live-orb");
    expect(liveOrb?.getAttribute("data-state")).toBe("idle");
    const engineStatus = within(liveBar).getByTestId("computer-live-engine-status");
    expect(engineStatus.getAttribute("data-tier")).toBe("standard");

    // Start Live loop -> flips button to Stop Live, animates orb to listening, and shows Listening state
    const loopToggleBtn = within(liveBar).getByTestId("computer-live-loop-toggle");
    fireEvent.click(loopToggleBtn);
    await waitFor(() => expect(startLoopSpy).toHaveBeenCalledWith("cs-fx-1", expect.any(Object)));
    await waitFor(() => expect(loopToggleBtn.getAttribute("data-running")).toBe("true"));
    expect(within(liveBar).getByText("Stop Live")).toBeTruthy();
    expect(engineStatus.getAttribute("data-runner-state")).toBe("listening");
    expect(liveOrb?.getAttribute("data-state")).toBe("listening");

    // Test Guide Circle icon button draws a 3-second click-through circle + label
    const testGuideBtn = within(liveBar).getByTestId("computer-live-test-guide");
    expect(testGuideBtn.getAttribute("aria-label")).toBe("Test Guide");
    fireEvent.click(testGuideBtn);
    await waitFor(() =>
      expect(upsertAnnotationsSpy).toHaveBeenCalledWith(
        "cs-fx-1",
        expect.objectContaining({
          annotations: expect.arrayContaining([
            expect.objectContaining({ kind: "circle", ttlMs: 3000 }),
            expect.objectContaining({ kind: "label", ttlMs: 3000 }),
          ]),
        }),
      ),
    );

    // Stop Live loop
    fireEvent.click(loopToggleBtn);
    await waitFor(() => expect(stopLoopSpy).toHaveBeenCalledWith("cs-fx-1"));
    await waitFor(() => expect(loopToggleBtn.getAttribute("data-running")).toBe("false"));

    // Switch Guide -> Act updates Desktop floating capsule state
    const guideBtn = within(liveBar).getByRole("button", { name: "Guide" });
    const actBtn = within(liveBar).getByRole("button", { name: "Act" });
    const moveBgBtn = within(liveBar).getByRole("button", { name: "Move to Background" }) as HTMLButtonElement;
    fireEvent.click(actBtn);
    await waitFor(() => expect(transferSpy).toHaveBeenCalledWith("cs-fx-1", { mode: "live", liveSubMode: "act" }));
    await waitFor(() => expect(actBtn.getAttribute("aria-pressed")).toBe("true"));
    await waitFor(() => expect(moveBgBtn.disabled).toBe(false));
    await waitFor(() =>
      expect(updateCapsuleSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "cs-fx-1", status: "act", subMode: "act" }),
      ),
    );

    // Capsule action `toggle-submode` switches back to Guide
    act(() => {
      for (const listener of capsuleActionListeners) {
        listener({ kind: "toggle-submode", targetSubMode: "guide", sessionId: "cs-fx-1" });
      }
    });
    await waitFor(() => expect(transferSpy).toHaveBeenCalledWith("cs-fx-1", { mode: "live", liveSubMode: "guide" }));
    await waitFor(() => expect(guideBtn.getAttribute("aria-pressed")).toBe("true"));
    await waitFor(() => expect(moveBgBtn.disabled).toBe(false));

    // Trigger barge-in to mark session preempted and verify Preempted badge shows up
    await act(async () => {
      await activeApi!.host.client.computer.triggerBargeIn("cs-fx-1", "voice_barge_in");
    });
    await waitFor(() => expect(screen.getByTestId("computer-live-preempted")).toBeTruthy());

    // Capsule action `handoff-bg` moves session to Background and hides Desktop floating capsule
    act(() => {
      for (const listener of capsuleActionListeners) {
        listener({ kind: "handoff-bg", sessionId: "cs-fx-1" });
      }
    });
    await waitFor(() =>
      expect(transferSpy).toHaveBeenCalledWith("cs-fx-1", {
        mode: "background",
        reason: "handoff_to_background",
      }),
    );
    await waitFor(() => expect(hideCapsuleSpy).toHaveBeenCalled());

    // Promote back to Live and verify Desktop global emergency-stop event stops session and unmount hides capsule
    const goLiveAgain = await screen.findByRole("button", { name: "Go Live" });
    fireEvent.click(goLiveAgain);
    await waitFor(() => expect(liveBar.getAttribute("data-live-mode")).toBe("live"));

    act(() => {
      for (const listener of capsuleActionListeners) {
        listener({ kind: "emergency-stop", sessionId: "cs-fx-1" });
      }
    });
    await waitFor(() => expect(emergencyStopSpy).toHaveBeenCalledWith("cs-fx-1", "operator_emergency_stop"));

    act(() => {
      for (const listener of emergencyListeners) {
        listener({
          sessionId: "all",
          reason: "desktop_global_shortcut",
          source: "global_shortcut",
          triggeredAt: Date.now(),
        });
      }
    });
    await waitFor(() => expect(screen.getByText("desktop_global_shortcut")).toBeTruthy());

    const hideCountBeforeUnmount = hideCapsuleSpy.mock.calls.length;
    unmount();
    expect(hideCapsuleSpy.mock.calls.length).toBeGreaterThan(hideCountBeforeUnmount);
  });

  it("BuiltinSkillsPopover displays localized ramulus-computer-live hint when Host Live mode is disabled", async () => {
    const onChange = vi.fn();
    render(
      <TestHarness>
        <BuiltinSkillsPopover
          initialPolicy={{ enabled: true, disabled: [] }}
          globalDefault={{ enabled: true, disabled: [] }}
          onChange={onChange}
          close={vi.fn()}
        />
      </TestHarness>,
    );

    const liveToggle = await screen.findByRole("switch", { name: /Live Computer/i });
    expect(liveToggle.getAttribute("data-builtin-toggle")).toBe("ramulus-computer-live");
    await waitFor(() => expect(screen.getByText("Live mode off")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Enable Live mode in Computer Settings" })).toBeTruthy();
  });

  it("streams interim text and voice barge-in, then flushes once when the microphone disconnects", async () => {
    const onCommit = vi.fn();
    const onBargeIn = vi.fn();
    const track = Object.assign(new EventTarget(), { stop: vi.fn() });

    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })),
      },
      configurable: true,
    });

    const createdSockets: Array<{
      url: string;
      readyState: number;
      sent: unknown[];
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      onerror: (() => void) | null;
      onclose: (() => void) | null;
      send: (d: unknown) => void;
      close: () => void;
    }> = [];

    class FakeVoiceWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      url: string;
      binaryType = "arraybuffer";
      readyState = 0;
      sent: unknown[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        createdSockets.push(this);
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(d: unknown) {
        this.sent.push(d);
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", FakeVoiceWs);

    function VoiceProbe() {
      const voice = useVoiceDictation({
        streaming: true,
        computerSessionId: "cs-live-42",
        onBargeIn,
        onCommitText: onCommit,
      });
      return (
        <div>
          <button type="button" onClick={voice.toggle}>
            Toggle Voice
          </button>
          <span data-testid="voice-phase">{voice.phase}</span>
          <span data-testid="voice-mode">{voice.mode ?? "none"}</span>
          <span data-testid="voice-interim">{voice.interimText}</span>
          <span data-testid="voice-barge">{String(voice.bargeInActive)}</span>
        </div>
      );
    }

    render(
      <TestHarness
        customizeClient={(client) => {
          Object.defineProperty(client, "baseUrl", { value: "http://127.0.0.1:4317", configurable: true });
          invalidateCachedVoiceStatus(client);
          client.getVoiceStatus = async () => ({
            config: {
              sttProvider: "auto",
              activeModelId: "sensevoice-small-int8",
              language: "en",
              mirror: "official",
              ttsEnabled: true,
              ttsProvider: "edge_neural",
              ttsRate: 1,
              ttsEdgeVoice: "auto",
              ttsLocalModelId: "kokoro-int8-multi-lang-v1_1",
              ttsLocalSpeakerId: 3,
              ttsVoice: null,
            },
            models: [
              {
                id: "sensevoice-small-int8",
                engine: "sherpa_onnx",
                modelKind: "sense_voice",
                tier: "zh_en",
                fileName: "sensevoice.tar.bz2",
                dirName: "sensevoice",
                sizeMb: 158,
                languages: ["en", "zh"],
                officialUrl: "https://example.com/model",
                cnMirrorUrl: "https://example.com/model",
                sha256: null,
                recommended: true,
                installed: true,
                active: true,
                downloading: false,
                progressPercent: 100,
                downloadedBytes: 100,
                totalBytes: 100,
                localPath: "/models/sensevoice",
                error: null,
              },
            ],
            ttsModels: [],
            sherpaRuntime: {
              installed: true,
              installing: false,
              managed: true,
              version: "2.0.3",
              asrPath: "/bin/asr",
              ttsPath: "/bin/tts",
              progressPercent: 100,
              error: null,
            },
            whisperCliAvailable: false,
            whisperCliPath: null,
            sherpaAvailable: true,
            sherpaTtsAvailable: true,
            modelsDir: "/models",
          });
        }}
      >
        <VoiceProbe />
      </TestHarness>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Toggle Voice" }));
    await waitFor(() => expect(screen.getByTestId("voice-phase").textContent).toBe("listening"));
    expect(screen.getByTestId("voice-mode").textContent).toBe("host_stream");
    expect(createdSockets[0]?.url).toContain("/api/voice/stream");
    expect(createdSockets[0]?.url).toContain("computerSessionId=cs-live-42");

    // Emit streaming barge-in + interim + final messages
    act(() => {
      createdSockets[0]?.onmessage?.({
        data: JSON.stringify({
          type: "barge_in",
          tsMs: 1234,
          reason: "vad_speech_onset",
          computerSessionId: "cs-live-42",
        }),
      });
      createdSockets[0]?.onmessage?.({
        data: JSON.stringify({ type: "interim", text: "stop clicking" }),
      });
    });

    await waitFor(() => expect(screen.getByTestId("voice-barge").textContent).toBe("true"));
    expect(screen.getByTestId("voice-interim").textContent).toBe("stop clicking");
    expect(onBargeIn).toHaveBeenCalledWith(
      expect.objectContaining({ computerSessionId: "cs-live-42", reason: "vad_speech_onset" }),
    );

    act(() => {
      track.dispatchEvent(new Event("ended"));
      track.dispatchEvent(new Event("ended"));
    });
    expect(screen.getByTestId("voice-phase").textContent).toBe("transcribing");
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(createdSockets[0]?.sent).toEqual([JSON.stringify({ type: "flush" })]);

    act(() => {
      createdSockets[0]?.onmessage?.({
        data: JSON.stringify({ type: "final", text: "stop clicking that button", language: "en", durationMs: 320 }),
      });
    });
    await waitFor(() =>
      expect(onCommit).toHaveBeenCalledWith(
        "stop clicking that button",
        expect.objectContaining({ engine: "sherpa_onnx" }),
      ),
    );
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("voice-phase").textContent).toBe("idle");
    expect(createdSockets[0]?.readyState).toBe(FakeVoiceWs.CLOSED);
  });

  it("useVoiceDictation automatically falls back to offline recorder when streaming WebSocket fails to connect", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      },
      configurable: true,
    });

    class FailingVoiceWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        queueMicrotask(() => {
          this.readyState = 3;
          this.onerror?.();
        });
      }
      send() {}
      close() {}
    }
    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
      }
    }
    vi.stubGlobal("WebSocket", FailingVoiceWs);
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    function FallbackProbe() {
      const voice = useVoiceDictation({
        streaming: true,
        computerSessionId: "cs-live-fallback",
        onCommitText: vi.fn(),
      });
      return (
        <div>
          <button type="button" onClick={voice.toggle}>
            Start Fallback Voice
          </button>
          <span data-testid="fb-phase">{voice.phase}</span>
          <span data-testid="fb-mode">{voice.mode ?? "none"}</span>
        </div>
      );
    }

    render(
      <TestHarness
        customizeClient={(client) => {
          Object.defineProperty(client, "baseUrl", { value: "http://127.0.0.1:4317", configurable: true });
          invalidateCachedVoiceStatus(client);
          client.getVoiceStatus = async () => ({
            config: {
              sttProvider: "auto",
              activeModelId: "sensevoice-small-int8",
              language: "en",
              mirror: "official",
              ttsEnabled: true,
              ttsProvider: "edge_neural",
              ttsRate: 1,
              ttsEdgeVoice: "auto",
              ttsLocalModelId: "kokoro-int8-multi-lang-v1_1",
              ttsLocalSpeakerId: 3,
              ttsVoice: null,
            },
            models: [
              {
                id: "sensevoice-small-int8",
                engine: "sherpa_onnx",
                modelKind: "sense_voice",
                tier: "zh_en",
                fileName: "sensevoice.tar.bz2",
                dirName: "sensevoice",
                sizeMb: 158,
                languages: ["en"],
                officialUrl: "https://example.com/model",
                cnMirrorUrl: "https://example.com/model",
                sha256: null,
                recommended: true,
                installed: true,
                active: true,
                downloading: false,
                progressPercent: 100,
                downloadedBytes: 100,
                totalBytes: 100,
                localPath: "/models/sensevoice",
                error: null,
              },
            ],
            ttsModels: [],
            sherpaRuntime: {
              installed: true,
              installing: false,
              managed: true,
              version: "2.0.3",
              asrPath: "/bin/asr",
              ttsPath: "/bin/tts",
              progressPercent: 100,
              error: null,
            },
            whisperCliAvailable: false,
            whisperCliPath: null,
            sherpaAvailable: true,
            sherpaTtsAvailable: true,
            modelsDir: "/models",
          });
        }}
      >
        <FallbackProbe />
      </TestHarness>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Start Fallback Voice" }));
    await waitFor(() => expect(screen.getByTestId("fb-phase").textContent).toBe("listening"));
    expect(screen.getByTestId("fb-mode").textContent).toBe("host_model");
  });
});
