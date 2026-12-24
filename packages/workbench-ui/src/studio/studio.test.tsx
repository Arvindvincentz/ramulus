// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type ComputerTarget,
  type StudioProject,
  type StudioRequest,
  StudioTimeline,
  studioDuration,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { CameraSettings, useCameras } from "./CameraSettings.tsx";
import { CaptureSetup } from "./CaptureSetup.tsx";
import { CameraTrack, cameraAllowed } from "./camera.ts";
import { useStudioOutlet } from "./float.ts";
import { ProjectShelf } from "./ProjectShelf.tsx";
import { openStudioDialog } from "./StudioDialog.tsx";
import { StudioEditor } from "./StudioEditor.tsx";
import { cutSpeech, edit, historyOf, segments, splitClip, trim } from "./timeline.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const clip = {
  id: "demo",
  take: "take1",
  startMs: 1000,
  endMs: 9000,
  rate: 2,
  zoom: { x: 0.5, y: 0.25, scale: 2, startMs: 500, endMs: 3000 },
  caption: "Keep the click",
};
const timeline: StudioTimeline = { fps: 30, aspect: "16:9", clips: [clip] };
const project: StudioProject = {
  id: "p",
  workspaceId: "w",
  title: "Recording",
  updatedAt: 1,
  status: "ready",
  version: 4,
  timeline,
  markers: [],
  warnings: [],
  speech: [{ take: "take1", startMs: 1500, endMs: 4000, text: "One step" }],
  takes: [
    { id: "take1", screen: "screen.mp4", width: 1280, height: 720, durationMs: 9000, hasAudio: true, markers: [2600] },
  ],
};
const target = {
  kind: "window",
  appName: "Notes",
  label: "Notes",
  id: "window:7",
  pid: 8,
  windowId: 7,
  bounds: { x: 0, y: 0, width: 100, height: 100 },
  geometryEpoch: 1,
} as ComputerTarget;
const i18n = createI18n("en");
const studioCss = readFileSync(resolve(import.meta.dirname, "studio.css"), "utf8");

describe("Studio dialog layout", () => {
  it("allows the content area to shrink and scroll inside a short dialog", () => {
    expect(studioCss).toMatch(/\.studio-dialog\s*>\s*\.dlg-b\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?min-height:\s*0;/);
  });
});

describe("Studio edit mapping", () => {
  it("carries the zoom interval into the right-hand clip and drops fully cut effects", () => {
    const clips = splitClip([clip], 0, 4000, "next");
    expect(clips[0]?.zoom).toMatchObject({ startMs: 500, endMs: 1500 });
    expect(clips[1]?.zoom).toMatchObject({ startMs: 0, endMs: 1500 });
    expect(segments(clips)).toMatchObject({
      total: 4000,
      spans: [
        { start: 0, end: 1500 },
        { start: 1500, end: 4000 },
      ],
    });
    expect(trim(clip, 7100, 8000).zoom).toBeUndefined();
    expect(StudioTimeline.safeParse({ ...timeline, clips: [trim(clip, 1020, 6644, 3.5)] }).success).toBe(true);
  });
  it("only cuts speech inside the active take, respecting user locks", () => {
    const line = project.speech[0]!;
    expect(cutSpeech([{ ...clip, locked: true }], 0, line, "b")).toHaveLength(1);
    expect(cutSpeech([clip], 0, { ...line, take: "other" }, "b")).toEqual([clip]);
    const clips = cutSpeech([clip], 0, line, "b");
    expect(clips).toMatchObject([
      { id: "demo", endMs: 1500 },
      { id: "b", startMs: 4000 },
    ]);
    expect(studioDuration({ ...timeline, clips })).toBe(2750);
  });
  it("keeps undo non-destructive and clears redo on branching", () => {
    const next = { ...timeline, clips: splitClip([clip], 0, 2500, "b") };
    const undo = edit(edit(historyOf(timeline), next), "undo");
    expect(undo.present).toBe(timeline);
    expect(edit(undo, "redo").present).toBe(next);
    expect(edit(undo, { ...timeline, normalize: true }).future).toEqual([]);
  });
});

describe("Studio controls", () => {
  it("keeps source entry explicit and rejects a changed window owner before start", async () => {
    const start = vi.fn();
    const listTargets = vi
      .fn()
      .mockResolvedValueOnce([target])
      .mockResolvedValueOnce([{ ...target, pid: 42 }]);
    const api = { host: { client: { computer: { listTargets } } } } as unknown as ShellApi;
    render(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={api}>
          <CaptureSetup
            caps={{ recording: true, microphone: true, camera: false, systemAudio: true, region: true }}
            previous={undefined}
            fps={30}
            setFps={vi.fn()}
            busy={false}
            hasCamera={false}
            onCamera={vi.fn()}
            onStart={start}
          />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    expect((screen.getByRole("button", { name: "Start recording" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(await screen.findByRole("radio", { name: /Notes/ }));
    fireEvent.change(screen.getByRole("combobox", { name: /Countdown/ }), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Start recording" }));
    await screen.findByText(/target changed/);
    expect(start).not.toHaveBeenCalled();
  });
  it("allows the separate camera for displays and app windows", () => {
    expect(cameraAllowed(target)).toBe(true);
    expect(cameraAllowed({ ...target, kind: "display" })).toBe(true);
    expect(cameraAllowed({ ...target, appName: "Ramulus Desktop" })).toBe(true);
  });
  it("rejects invalid JSON, applies a validated edit, and renders a new version under Host authority", async () => {
    const onRequest = vi.fn(async (_input: StudioRequest) => {});
    const api = {
      host: { client: { createFileStreamTicket: vi.fn(async () => ({ url: "blob:asset" })) } },
    } as unknown as ShellApi;
    const { container } = render(
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={api}>
          <StudioEditor
            workspace="w"
            project={project}
            busy={false}
            picker={null}
            agentId={undefined}
            onRequest={onRequest}
          />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelector("video")?.getAttribute("src")).toBe("blob:asset"));
    const input = screen.getByLabelText("Timeline JSON");
    fireEvent.change(input, {
      target: { value: JSON.stringify({ ...timeline, clips: [{ ...clip, take: "untrusted" }] }) },
    });
    fireEvent.click(screen.getByText("Confirm"));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(onRequest).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: JSON.stringify({ ...timeline, aspect: "9:16" }) } });
    fireEvent.click(screen.getByText("Confirm"));
    fireEvent.click(screen.getByText("Render"));
    expect(onRequest).toHaveBeenCalledWith({
      action: "render",
      id: "p",
      version: 4,
      timeline: { ...timeline, aspect: "9:16" },
    });
  });
});

function cameraSource(id: string) {
  const track = Object.assign(new EventTarget(), {
    readyState: "live",
    stop: vi.fn(),
    label: id,
    getSettings: () => ({ deviceId: id, frameRate: 29.97 }),
    getConstraints: () => ({ height: { ideal: 720 } }),
    applyConstraints: vi.fn(async () => {}),
  });
  return { track, stream: { getTracks: () => [track], getVideoTracks: () => [track] } };
}

function deliverFrame(video: HTMLVideoElement) {
  Object.defineProperties(video, {
    readyState: { value: 2 },
    videoWidth: { value: 1280 },
    videoHeight: { value: 720 },
  });
  video.dispatchEvent(new Event("loadeddata"));
}

function mockCameras() {
  const first = cameraSource("Laptop");
  const second = cameraSource("USB");
  const getUserMedia = vi.fn().mockResolvedValueOnce(first.stream).mockResolvedValue(second.stream);
  const enumerateDevices = vi.fn().mockResolvedValue([
    { kind: "videoinput", deviceId: "Laptop", label: "Laptop camera" },
    { kind: "audioinput", deviceId: "mic", label: "Microphone" },
    { kind: "videoinput", deviceId: "USB", label: "USB camera" },
  ]);
  const mediaDevices = Object.assign(new EventTarget(), { getUserMedia, enumerateDevices });
  vi.stubGlobal("navigator", { mediaDevices });
  vi.stubGlobal("MediaRecorder", { isTypeSupported: () => true });
  vi.spyOn(HTMLMediaElement.prototype, "srcObject", "set").mockImplementation(function (this: HTMLMediaElement, value) {
    Object.defineProperty(this, "srcObject", { value, writable: true });
  });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLVideoElement) {
    deliverFrame(this);
  });
  const issue = vi.fn();
  const camera = new CameraTrack(issue);
  return { first, second, camera, mediaDevices, play, issue };
}

describe("Studio camera", () => {
  it("requests the project cadence, reports negotiated fps and changes constraints on the same track", async () => {
    const { camera, first, mediaDevices } = mockCameras();
    await camera.open("Laptop", 720, false, 60);
    expect(mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: false,
      video: expect.objectContaining({ frameRate: { ideal: 60 } }),
    });
    expect(camera.device?.frameRate).toBe(29.97);
    await camera.setFrameRate(30);
    await camera.setFrameRate(30);
    expect(first.track.applyConstraints).toHaveBeenCalledExactlyOnceWith({
      height: { ideal: 720 },
      frameRate: { ideal: 30, max: 30 },
    });
    first.track.applyConstraints.mockRejectedValueOnce(new Error("unsupported"));
    await camera.setFrameRate(60);
    expect(camera.ready).toBe(true);
    expect(first.track.stop).not.toHaveBeenCalled();
    expect(mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    camera.release();
  });

  it("paces the popup on decoded frames, bounds backpressure and cancels the old source on switch", async () => {
    const { camera, play } = mockCameras();
    const cancel = vi.fn();
    let tick!: (now: number) => void;
    play.mockImplementation(async function (this: HTMLVideoElement) {
      Object.assign(this, {
        requestVideoFrameCallback: (callback: typeof tick) => {
          tick = callback;
          return 17;
        },
        cancelVideoFrameCallback: cancel,
      });
      deliverFrame(this);
    });
    const jpeg = vi.fn();
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      canvas: { width: 256, height: 256 },
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob(["sample"])));
    vi.stubGlobal("ramulusStudio", { previewFrame: jpeg, directPreview: true });
    const bitmap = { close: vi.fn() };
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        width = 360;
        height = 360;
        getContext() {
          return { drawImage, canvas: this };
        }
        transferToImageBitmap() {
          return bitmap;
        }
      },
    );
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: vi.fn() };
    const connect = (e: Event) => {
      const session = (e as CustomEvent).detail.session;
      if (!session) return;
      const incoming = new MessageEvent("message", { data: { studioPreview: session } });
      Object.defineProperties(incoming, { source: { value: window }, ports: { value: [port] } });
      window.dispatchEvent(incoming);
    };
    window.addEventListener("ramulus:studio-camera", connect, { once: true });
    await camera.open("Laptop", 720, true, 60);
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith(bitmap, [bitmap]);
    const start = performance.now();
    tick(start + 8);
    tick(start + 16);
    expect(port.postMessage).toHaveBeenCalledTimes(2);
    port.onmessage({ data: "painted" });
    for (let i = 2; i <= 60; i++) {
      port.onmessage({ data: "painted" });
      tick(start + (i * 1000) / 60);
    }
    expect(port.postMessage).toHaveBeenCalledTimes(61);
    expect(jpeg).not.toHaveBeenCalled();
    camera.portrait = true;
    for (const ms of [1017, 1034, 1051, 1066]) {
      port.onmessage({ data: "painted" });
      tick(start + ms);
      await Promise.resolve();
    }
    expect(jpeg).toHaveBeenCalledExactlyOnceWith(expect.any(ArrayBuffer), true);
    port.onmessage({ data: "painted" });
    tick(start + 1067);
    await Promise.resolve();
    expect(jpeg).toHaveBeenCalledTimes(2);
    expect(port.postMessage).toHaveBeenCalledTimes(66);
    const stale = tick;
    await camera.open("USB", 720, true, 60);
    expect(cancel).toHaveBeenCalledWith(17);
    expect(port.close).toHaveBeenCalledOnce();
    stale(start + 1200);
    expect(port.postMessage).toHaveBeenCalledTimes(66);
    camera.preview(false);
    expect(cancel).toHaveBeenCalledTimes(2);
    camera.release();
  });
  it("forwards the first preview frame immediately and stops sending pixels when hidden", async () => {
    vi.useFakeTimers();
    const { camera, first, issue } = mockCameras();
    const previewFrame = vi.fn();
    vi.stubGlobal("ramulusStudio", { previewFrame });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      canvas: { width: 360, height: 360 },
    } as unknown as CanvasRenderingContext2D);
    const frame = new ArrayBuffer(8);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) =>
      done({ arrayBuffer: async () => frame } as Blob),
    );
    let time = 0;
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockImplementation(() => ++time);
    await camera.open();
    expect(previewFrame).toHaveBeenCalledExactlyOnceWith(frame);
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), -140, 0, 640, 360);
    camera.preview(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(previewFrame).toHaveBeenCalledOnce();
    expect(first.track.stop).not.toHaveBeenCalled();
    camera.preview(true);
    await Promise.resolve();
    expect(previewFrame).toHaveBeenCalledTimes(2);
    previewFrame.mockImplementationOnce(() => {
      throw new Error("Preview closed");
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(previewFrame).toHaveBeenCalledTimes(3);
    expect(camera.previewVisible).toBe(false);
    expect(issue).not.toHaveBeenCalled();
    expect(camera.ready).toBe(true);
    camera.release();
    expect(first.track.stop).toHaveBeenCalledOnce();
  });

  it("discards a slow earlier request without replacing or closing the selected device", async () => {
    const { first, second, mediaDevices, camera, issue } = mockCameras();
    let resolveLate!: (stream: typeof first.stream) => void;
    const late = new Promise<typeof first.stream>((resolve) => {
      resolveLate = resolve;
    });
    mediaDevices.getUserMedia.mockReset().mockReturnValueOnce(late).mockResolvedValueOnce(second.stream);
    const pending = camera.open("Laptop");
    expect(await camera.open("USB", 720)).toBe(true);
    resolveLate(first.stream);
    expect(await pending).toBe(false);
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(camera.device?.id).toBe("USB");
    expect(second.track.stop).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    camera.release();
  });

  it("discards late permissions and cancels a pending first frame on release", async () => {
    const { first, second, mediaDevices, camera, play } = mockCameras();
    expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
    const opened = camera.open();
    camera.release();
    expect(await opened).toBe(false);
    expect(first.track.stop).toHaveBeenCalledOnce();
    play.mockResolvedValueOnce(undefined);
    const waiting = camera.open();
    await Promise.resolve();
    expect(play).toHaveBeenCalledOnce();
    expect(camera.ready).toBe(false);
    camera.release();
    expect(await waiting).toBe(false);
    expect(second.track.stop).toHaveBeenCalledOnce();
  });

  it("switches only after seeing the requested camera's first frame and retains preview visibility", async () => {
    const { camera, mediaDevices, play, first, second, issue } = mockCameras();
    const preview = vi.fn();
    window.addEventListener("ramulus:studio-camera", preview);
    try {
      expect(await camera.open()).toBe(true);
      camera.preview(false);
      expect(camera.ready).toBe(true);
      expect(preview).toHaveBeenCalledTimes(2);
      play.mockResolvedValueOnce(undefined);
      const switching = camera.open("USB", 2160);
      await Promise.resolve();
      expect(mediaDevices.getUserMedia).toHaveBeenLastCalledWith({
        video: expect.objectContaining({
          deviceId: { exact: "USB" },
          height: { ideal: 2160, max: 2160 },
          width: { ideal: 3840, max: 3840 },
        }),
        audio: false,
      });
      expect(first.track.stop).not.toHaveBeenCalled();
      expect(camera.device?.id).toBe("Laptop");
      deliverFrame(play.mock.contexts.at(-1) as HTMLVideoElement);
      expect(await switching).toBe(true);
      expect(first.track.stop).toHaveBeenCalledOnce();
      expect(camera.device).toMatchObject({ id: "USB", resolution: 2160, actual: "1280 × 720" });
      expect(preview).toHaveBeenCalledTimes(2);
      first.track.dispatchEvent(new Event("ended"));
      expect(issue).not.toHaveBeenCalled();
      camera.preview(true);
      expect(preview).toHaveBeenCalledTimes(3);
      second.track.dispatchEvent(new Event("ended"));
      expect(issue).toHaveBeenCalledOnce();
      expect(camera.ready).toBe(false);
      expect(second.track.stop).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("ramulus:studio-camera", preview);
      camera.release();
    }
  });

  it("retains the original device and closes a replacement without a first frame", async () => {
    vi.useFakeTimers();
    const { camera, first, second, play, issue } = mockCameras();
    await camera.open();
    play.mockResolvedValueOnce(undefined);
    const failure = expect(camera.open("USB", 720)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(8500);
    await failure;
    expect(camera.device).toMatchObject({ id: "Laptop", resolution: 1080 });
    expect(first.track.stop).not.toHaveBeenCalled();
    expect(second.track.stop).toHaveBeenCalledOnce();
    expect(issue).not.toHaveBeenCalled();
    await camera.finish();
    expect(first.track.stop).toHaveBeenCalledOnce();
  });

  it.each([
    { host: false, encoder: "available", attempts: ["video/webm"] },
    { host: true, encoder: "unsupported", attempts: ["video/webm"] },
    { host: true, encoder: "busy", attempts: ["video/mp4;codecs=avc1", "video/webm"] },
    { host: true, encoder: "available", attempts: ["video/mp4;codecs=avc1"] },
  ])(
    "negotiates the camera format with Host MP4 support $host and a $encoder encoder",
    async ({ host, encoder, attempts }) => {
      const { camera, issue, first } = mockCameras();
      const started: string[] = [];
      vi.stubGlobal(
        "MediaRecorder",
        class {
          static isTypeSupported = (type: string) => type === "video/webm" || encoder !== "unsupported";
          onstop = () => {};
          constructor(stream: MediaStream, { mimeType }: MediaRecorderOptions) {
            expect(stream).toBe(first.stream);
            started.push(mimeType!);
          }
          start() {
            if (encoder === "busy" && started.at(-1)?.startsWith("video/mp4")) throw Error("busy");
          }
          stop() {
            this.onstop();
          }
        },
      );
      await camera.open("Laptop", 1080, false);
      camera.start(90, host);
      const file = await camera.finish();
      expect(started).toEqual(attempts);
      expect(file?.blob.type).toBe(host && encoder === "available" ? "video/mp4" : "video/webm");
      expect(file?.offsetMs).toBe(90);
      expect(issue).not.toHaveBeenCalled();
    },
  );

  it("keeps existing footage and ignores stale recorder failures after stopping the camera", async () => {
    const { camera, first, second, issue, mediaDevices } = mockCameras();
    let staleError = () => {};
    vi.stubGlobal(
      "MediaRecorder",
      class {
        static isTypeSupported = () => true;
        state = "inactive";
        onerror = () => {};
        onstop = () => {};
        ondataavailable = (_event: { data: Blob }) => {};
        start() {
          this.state = "recording";
          staleError = this.onerror;
        }
        stop() {
          this.state = "inactive";
          this.ondataavailable({ data: new Blob(["test"]) });
          this.onstop();
        }
      },
    );
    await camera.open();
    camera.start(250);
    await expect(camera.open("USB")).rejects.toThrow();
    expect(mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    camera.preview(false);
    expect(first.track.stop).not.toHaveBeenCalled();
    const file = await camera.finish();
    expect(file?.offsetMs).toBe(250);
    expect(file?.blob.size).toBe(4);
    expect(first.track.stop).toHaveBeenCalledOnce();
    await camera.open("USB");
    staleError();
    expect(camera.ready).toBe(true);
    expect(issue).not.toHaveBeenCalled();
    camera.release();
    expect(second.track.stop).toHaveBeenCalledOnce();
  });

  it("enumerates video devices only after camera opt-in and handles a hot unplug", async () => {
    const { camera, mediaDevices } = mockCameras();
    const configureCamera = vi.fn();
    const togglePreview = vi.fn();
    function Settings() {
      const cameras = useCameras(camera.device);
      return (
        <CameraSettings
          cameras={cameras}
          cameraId="Laptop"
          resolution={1080}
          cameraActual="1280 × 720"
          configureCamera={configureCamera}
          previewHidden={false}
          togglePreview={togglePreview}
        />
      );
    }
    const view = () => (
      <I18nProvider i18n={i18n}>
        <Settings />
      </I18nProvider>
    );
    const { rerender, unmount } = render(view());
    expect(mediaDevices.enumerateDevices).not.toHaveBeenCalled();
    await camera.open();
    rerender(view());
    await screen.findByRole("option", { name: "USB camera" });
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "USB" } });
    expect(configureCamera).toHaveBeenCalledWith("USB", 1080);
    fireEvent.click(screen.getByRole("button", { name: "4K" }));
    expect(configureCamera).toHaveBeenCalledWith("Laptop", 2160);
    fireEvent.click(screen.getByRole("button", { name: "Hide preview" }));
    expect(togglePreview).toHaveBeenCalledOnce();
    mediaDevices.enumerateDevices.mockResolvedValue([]);
    await act(async () => {
      mediaDevices.dispatchEvent(new Event("devicechange"));
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect((screen.getByRole("combobox") as HTMLSelectElement).disabled).toBe(true);
    unmount();
    mediaDevices.dispatchEvent(new Event("devicechange"));
    expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(2);
    camera.release();
  });
});

it("uses a thumbnail for unrendered projects and prefers a finished cover without fetching the original wallpaper", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const readFileThumbnail = vi.fn(async () => new Blob(["thumb"]));
  const createFileStreamTicket = vi.fn(async () => ({ url: "blob:cover" }));
  const readFilePreview = vi.fn();
  const api = {
    host: { client: { readFileThumbnail, createFileStreamTicket, readFilePreview } },
  } as unknown as ShellApi;
  const draft = { ...project, timeline: { ...timeline, wallpaper: "Studio/wallpaper.jpeg" } };
  const cards = (item: StudioProject) => (
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={api}>
        <ProjectShelf projects={[item]} workspace="w" busy={false} open={vi.fn()} />
      </ShellContext.Provider>
    </I18nProvider>
  );
  const view = render(cards(draft));
  await waitFor(() => expect(view.container.querySelector(".vs-poster img")).toBeTruthy());
  expect(readFileThumbnail).toHaveBeenCalledWith(
    "w",
    "Studio/wallpaper.jpeg",
    expect.objectContaining({ maxEdge: 512 }),
  );
  expect(createFileStreamTicket).not.toHaveBeenCalled();
  view.rerender(cards({ ...draft, outputs: { master: "finished.mp4", cover: "cover.png" } }));
  await waitFor(() => expect(view.container.querySelector(".vs-poster img")?.getAttribute("src")).toBe("blob:cover"));
  expect(readFileThumbnail).toHaveBeenCalledTimes(1);
  expect(readFilePreview).not.toHaveBeenCalled();
});

it("keeps a rendering project accessible without blocking other work or cancelling on close", async () => {
  const outside = vi.fn();
  const state = { agents: [], workspaces: [{ id: "w", name: "Demo" }] };
  const studio = vi.fn(async () => ({
    projects: [{ ...project, status: "processing", progress: "render" }],
    capabilities: {},
  }));
  const api = {
    host: {
      client: { studio, studioAssets: vi.fn(async () => []) },
      subscribe: () => () => {},
      getState: () => state,
    },
    overlays: { toast: vi.fn() },
    go: vi.fn(),
  } as unknown as ShellApi;
  function Outlet() {
    return useStudioOutlet(api);
  }
  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={api.host}>
        <ShellContext.Provider value={api}>
          <button type="button" onClick={outside}>
            Other work
          </button>
          <Outlet />
        </ShellContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  act(() => openStudioDialog(api, "w", null));
  fireEvent.click(await screen.findByRole("button", { name: /Recording/ }));
  await screen.findByRole("button", { name: "Cancel" });
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(document.querySelector(".vs-layer.veil")).toBeNull();
  fireEvent.click(screen.getByText("Other work"));
  expect(outside).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Rendering video/ }));
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(studio).toHaveBeenCalledTimes(2);
});

it.each([true, false])("ends a live take exactly once and only edits on Stop (edit=%s)", async (edit) => {
  const state = { agents: [], workspaces: [{ id: "w", name: "Demo" }] };
  const studio = vi.fn(async (_workspace: string, input: StudioRequest) => ({
    projects: [{ ...project, status: input.action === "list" ? "recording" : edit ? "processing" : "ready" }],
    capabilities: {},
  }));
  const api = {
    host: {
      client: { studio, studioAssets: vi.fn(async () => []) },
      subscribe: () => () => {},
      getState: () => state,
    },
    overlays: { toast: vi.fn() },
    go: vi.fn(),
  } as unknown as ShellApi;
  function Outlet() {
    return useStudioOutlet(api);
  }
  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={api.host}>
        <ShellContext.Provider value={api}>
          <Outlet />
        </ShellContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  act(() => openStudioDialog(api, "w", null));
  const stop = await screen.findByRole("button", { name: "Stop and edit" });
  fireEvent.click(edit ? stop : screen.getByTitle("Closing ends recording and saves the original."));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(studio).toHaveBeenCalledTimes(2);
  expect(studio).toHaveBeenLastCalledWith("w", { action: "stop", id: "p", autoEdit: edit });
  if (edit) {
    expect(screen.getByRole("button", { name: /Analyzing the recording/ })).toBeTruthy();
    act(() => openStudioDialog(api, "w", null));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(studio).toHaveBeenCalledTimes(2);
  } else {
    expect(screen.queryByText("Recording")).toBeNull();
    expect(api.overlays.toast).toHaveBeenCalledWith("Saved Recording", { kind: "ok" });
  }
});

function mountRecorder(studio: ReturnType<typeof vi.fn>, studioCamera = vi.fn()) {
  const state = { agents: [], workspaces: [{ id: "w", name: "Demo" }] };
  const confirm = vi.fn(async () => false);
  const listTargets = vi.fn(async () => [target]);
  const api = {
    host: {
      client: { studio, studioCamera, studioAssets: vi.fn(async () => []), computer: { listTargets } },
      subscribe: () => () => {},
      getState: () => state,
    },
    overlays: { toast: vi.fn(), confirm },
    go: vi.fn(),
  } as unknown as ShellApi;
  function Outlet() {
    return useStudioOutlet(api);
  }
  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={api.host}>
        <ShellContext.Provider value={api}>
          <Outlet />
        </ShellContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  act(() => openStudioDialog(api, "w", null));
  return { api, confirm, listTargets };
}

it("honors a stop pressed during a slow marker exactly once", async () => {
  let resolveMarker = () => {};
  const marker = new Promise<void>((resolve) => {
    resolveMarker = resolve;
  });
  const studio = vi.fn(async (_workspace: string, input: StudioRequest) => {
    if (input.action === "mark") await marker;
    return {
      projects: [{ ...project, status: input.action === "stop" ? "processing" : "recording" }],
      capabilities: {},
    };
  });
  mountRecorder(studio);
  await screen.findByRole("button", { name: "Stop and edit" });
  act(() => {
    for (const action of ["mark", "stop", "stop", "save"])
      window.dispatchEvent(new CustomEvent("ramulus:studio-control", { detail: { id: "p", action } }));
  });
  expect(studio).toHaveBeenCalledTimes(2);
  await act(async () => {
    resolveMarker();
    await marker;
  });
  await screen.findByRole("button", { name: /Analyzing the recording/ });
  expect(studio).toHaveBeenCalledTimes(3);
  expect(studio).toHaveBeenLastCalledWith("w", { action: "stop", id: "p", autoEdit: true });
});

it("cancels the countdown when setup is minimized and preserves the source", async () => {
  const studio = vi.fn(async () => ({ projects: [], capabilities: { recording: true } }));
  const { listTargets } = mountRecorder(studio);
  fireEvent.click(await screen.findByRole("button", { name: "Record" }));
  fireEvent.click(await screen.findByRole("radio", { name: /Notes/ }));
  vi.useFakeTimers();
  fireEvent.click(screen.getByRole("button", { name: "Start recording" }));
  fireEvent.click(screen.getByRole("button", { name: "Back to Workbench" }));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(listTargets).toHaveBeenCalledOnce();
  expect(studio).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: /Demo/ }));
  expect((screen.getByRole("button", { name: "Start recording" }) as HTMLButtonElement).disabled).toBe(false);
});

it.each(["attached", "discard", "empty"])(
  "preserves the paused screen take through camera recovery (%s)",
  async (mode) => {
    mockCameras();
    vi.stubGlobal("ramulusStudio", { local: true, leave: async () => {} });
    vi.stubGlobal(
      "MediaRecorder",
      class {
        static isTypeSupported = () => true;
        state = "recording";
        onstop = () => {};
        ondataavailable = (_event: { data: Blob }) => {};
        start() {}
        stop() {
          this.state = "inactive";
          if (mode !== "empty") this.ondataavailable({ data: new Blob(["frame"]) });
          this.onstop();
        }
      },
    );
    const studioCamera = vi.fn().mockRejectedValue(new Error("Unavailable"));
    const studio = vi.fn(async (_workspace: string, input: StudioRequest) => ({
      projects:
        input.action === "list"
          ? []
          : [
              {
                ...project,
                status: input.action === "start" ? "recording" : input.action === "stop" ? "ready" : "paused",
                takes:
                  input.action === "start"
                    ? []
                    : input.action === "get"
                      ? [{ ...project.takes[0], camera: "recorded.webm" }]
                      : project.takes,
              },
            ],
      capabilities: { camera: true, recording: true, cameraMp4: mode === "discard" },
    }));
    const { confirm } = mountRecorder(studio, studioCamera);
    fireEvent.click(await screen.findByRole("button", { name: "Record" }));
    fireEvent.click(await screen.findByRole("radio", { name: /Notes/ }));
    fireEvent.click(screen.getByRole("switch", { name: "Camera" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Camera" }).getAttribute("aria-checked")).toBe("true"),
    );
    fireEvent.change(screen.getByRole("combobox", { name: /Countdown/ }), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Start recording" }));
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    await screen.findByRole("button", { name: "Keep screen recording" });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: /Camera footage has not been attached/ }));
    if (mode === "empty") {
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      expect(studioCamera).not.toHaveBeenCalled();
    } else {
      const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
      fireEvent.click(screen.getByRole("button", { name: "Download" }));
      expect((download.mock.instances[0] as HTMLAnchorElement).download).toBe(
        mode === "discard" ? "take1-camera.mp4" : "take1-camera.webm",
      );
      const retry = screen.getByRole("button", { name: "Retry" });
      if (mode === "attached") {
        fireEvent.click(retry);
        await screen.findByRole("button", { name: "Stop and edit" });
        expect(studioCamera).toHaveBeenCalledOnce();
        expect(studio).toHaveBeenLastCalledWith("w", { action: "get", id: "p" });
        return;
      }
      fireEvent.click(screen.getByRole("button", { name: "Keep screen recording" }));
      await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
      expect(studio).toHaveBeenLastCalledWith("w", { action: "pause", id: "p" });
      confirm.mockResolvedValue(true);
    }
    fireEvent.click(screen.getByRole("button", { name: "Keep screen recording" }));
    await waitFor(() => expect(studio).toHaveBeenLastCalledWith("w", { action: "stop", id: "p", autoEdit: false }));
  },
);

it("keeps one capture owner across the Studio panel, native toolbar and Add menu", async () => {
  const prepare = vi.fn(async (_state: unknown) => true);
  const conceal = vi.fn(async () => {});
  const leave = vi.fn(async () => {});
  vi.stubGlobal("ramulusStudio", { local: true, prepare, conceal, leave });
  const studio = vi.fn(async () => ({
    projects: [],
    capabilities: { recording: true, cursorEvents: true, applicationAudio: true },
  }));
  const { api, listTargets } = mountRecorder(studio);
  const pick = (action: string, data: Record<string, unknown> = {}) =>
    act(() => {
      window.dispatchEvent(new CustomEvent("ramulus:studio-pick", { detail: { action, ...data } }));
    });
  fireEvent.click(await screen.findByRole("button", { name: "Record" }));
  await waitFor(() => expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ targets: [target] })));
  expect(screen.queryByRole("dialog")).toBeNull();
  pick("select", { id: target.id });
  pick("cursor");
  pick("appAudio", { id: target.id });
  pick("delay", { value: 5 });
  pick("fps", { value: 60 });
  pick("details");
  expect(conceal).toHaveBeenCalledWith(true);
  expect(leave).not.toHaveBeenCalled();
  expect(screen.getByRole("switch", { name: "Separate cursor" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Recording toolbar" }));
  expect(prepare).toHaveBeenLastCalledWith(
    expect.objectContaining({ selected: target.id, separateCursor: true, system: true, delay: 5, fps: 60 }),
  );
  pick("cursor");
  act(() => openStudioDialog(api, "w", null));
  expect(screen.getByRole("switch", { name: "Separate cursor" }).getAttribute("aria-checked")).toBe("false");
  expect(listTargets).toHaveBeenCalledOnce();
  expect(studio).toHaveBeenCalledOnce();
  expect(api.host.client.studioAssets).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Recording toolbar" }));
  pick("import");
  expect(leave).toHaveBeenCalledWith(true);
  expect(screen.getByRole("textbox", { name: "Screen video" })).toBeTruthy();
  expect(api.host.client.studioAssets).toHaveBeenCalledOnce();
});

it("falls back to in-page setup when the picker cannot show and minimizes in place", async () => {
  vi.stubGlobal("ramulusStudio", {
    local: true,
    prepare: async () => false,
    conceal: vi.fn(async () => {}),
    leave: vi.fn(async () => {}),
  });
  const { api } = mountRecorder(vi.fn(async () => ({ projects: [], capabilities: { recording: true } })));
  fireEvent.click(await screen.findByRole("button", { name: "Record" }));
  await screen.findByRole("radio", { name: /Notes/ });
  fireEvent.pointerDown(screen.getByRole("dialog").parentElement!);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.go).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Demo · Record/ }));
  expect(screen.getByRole("button", { name: "Start recording" })).toBeTruthy();
});
