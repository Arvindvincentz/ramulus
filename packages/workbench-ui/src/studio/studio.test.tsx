// @vitest-environment happy-dom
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
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { CameraSettings, useCameras } from "./CameraSettings.tsx";
import { CaptureSetup } from "./CaptureSetup.tsx";
import { CameraTrack, cameraAllowed } from "./camera.ts";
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
    getSettings: () => ({ deviceId: id }),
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
  it("forwards the first preview frame immediately and stops sending pixels when hidden", async () => {
    vi.useFakeTimers();
    const { camera, first, issue } = mockCameras();
    const previewFrame = vi.fn();
    vi.stubGlobal("ramulusStudio", { previewFrame });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,frame");
    await camera.open();
    expect(previewFrame).toHaveBeenCalledExactlyOnceWith("data:image/jpeg;base64,frame");
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), -80, 0, 640, 360);
    camera.preview(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(previewFrame).toHaveBeenCalledOnce();
    expect(first.track.stop).not.toHaveBeenCalled();
    camera.preview(true);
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
