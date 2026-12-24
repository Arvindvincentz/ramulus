// @vitest-environment happy-dom
import {
  type StudioClip,
  type StudioPointingHand,
  type StudioProject,
  type StudioRequest,
  StudioTimeline,
  studioDuration,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { StudioEditor } from "./StudioEditor.tsx";
import { dragTrim, dragZoom, locate, segments, timecode } from "./timeline.ts";

const first: StudioClip = {
  id: "c1",
  take: "t",
  startMs: 1000,
  endMs: 8000,
  rate: 2,
  caption: "Review",
  zoom: { startMs: 200, endMs: 1800, x: 0.61, y: 0.23, scale: 1.75 },
};
const second: StudioClip = { id: "c2", take: "t", startMs: 8100, endMs: 11100, rate: 1 };
const project: StudioProject = {
  id: "p",
  title: "Project",
  workspaceId: "w",
  updatedAt: 1,
  version: 4,
  status: "ready",
  speech: [],
  markers: [],
  warnings: [],
  timeline: { fps: 30, aspect: "16:9", clips: [first, second] },
  takes: [
    {
      id: "t",
      width: 1440,
      height: 900,
      screen: "demo.mp4",
      camera: "camera.webm",
      mic: "input.wav",
      durationMs: 11200,
      hasAudio: false,
      markers: [2500],
      waveform: [0.1, 0.4, 0.2, 0.6, 0.3],
    },
  ],
};
function mount(
  wallpaper?: (ws: string, id: string, file: Blob, signal: AbortSignal) => Promise<{ path: string }>,
  fixture = project,
  suspended = false,
  readFilePreview = vi.fn(async () => new Blob(['{"kind":"down","ms":1000,"x":0.5,"y":0.5}'])),
  pointerEditing = false,
  pointingHand?: StudioPointingHand,
) {
  const request = vi.fn(async (_req: StudioRequest) => {});
  const client = {
    studioWallpaper: wallpaper,
    readFilePreview,
    createFileStreamTicket: vi.fn(async (_ws: string, path: string) => ({ url: `blob:${path}` })),
  };
  const api = { host: { client } } as unknown as ShellApi;
  const editor = (paused: boolean) => (
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={api}>
        <div className="vs-studio">
          <StudioEditor
            pointerEditing={pointerEditing}
            pointingHand={pointingHand}
            suspended={paused}
            workspace="w"
            project={fixture}
            onRequest={request}
            busy={false}
            picker={null}
            agentId={undefined}
          />
        </div>
      </ShellContext.Provider>
    </I18nProvider>
  );
  const view = render(editor(suspended));
  return { request, client, view, suspend: (value: boolean) => view.rerender(editor(value)) };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it("keeps output time separate from source time at trims, seams and the final frame", () => {
  const { spans, total } = segments(project.timeline.clips);
  expect(locate(spans, -1)).toEqual({ index: 0, ms: 1000 });
  expect(locate(spans, 1600)).toEqual({ index: 0, ms: 4200 });
  expect(locate(spans, 3500)).toEqual({ index: 1, ms: 8100 });
  expect(locate(spans, total + 100)).toEqual({ index: 1, ms: 11100 });
  expect(timecode(59899, "en")).toBe("00:59.90");
  expect(timecode(3600100, "en")).toBe("01:00:00.10");
  const cut = dragTrim(first, 11200, "left", 500, 30);
  expect(cut).toMatchObject({ startMs: 2000, zoom: { startMs: 0, endMs: 1300 } });
  expect(studioDuration({ ...project.timeline, clips: [cut, second] })).toBe(total - 500);
  const right = dragTrim(first, 11200, "right", -10000, 30);
  expect(right.endMs - right.startMs).toBeGreaterThanOrEqual((1000 / 30) * 2);
});
it("clamps and shifts zoom strips independently, including both boundaries and locked regions", () => {
  expect(dragZoom(first, "move", -1000).zoom).toMatchObject({ startMs: 0, endMs: 1600 });
  expect(dragZoom(first, "move", 10000).zoom).toMatchObject({ startMs: 1900, endMs: 3500 });
  const locked = { ...first, locked: true };
  expect(dragZoom(locked, "right", 200)).toBe(locked);
  expect(dragTrim(locked, 11200, "left", 44, 30)).toBe(locked);
  for (const edge of ["left", "right", "move"] as const) {
    for (const delta of [-8000, -40, 0, 65, 20000]) {
      const clip = dragZoom(first, edge, delta);
      expect(StudioTimeline.safeParse({ ...project.timeline, clips: [clip] }).success).toBe(true);
    }
  }
});
it("keeps focus on the same canvas while changing tool, creating a zoom, undoing and restoring it", async () => {
  const { client, view, request } = mount();
  const source = await waitFor(() => {
    const v = view.container.querySelector("video");
    expect(v?.src).toContain("demo.mp4");
    return v;
  });
  const strips = view.container.querySelectorAll(".vse-lane-zoom .vse-track");
  expect(strips).toHaveLength(2);
  fireEvent.click(strips[1]!);
  expect(screen.getByRole("slider", { name: "Scale" })).toBeTruthy();
  expect(view.container.querySelectorAll(".vse-lane-zoom [data-part=right]")).toHaveLength(1);
  expect(view.container.querySelector("video")).toBe(source);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  fireEvent.click(screen.getByRole("button", { name: "Redo" }));
  fireEvent.click(screen.getByRole("button", { name: "Render" }));
  expect(request.mock.calls[0]?.[0]).toMatchObject({
    action: "render",
    id: "p",
    timeline: { clips: [{ zoom: first.zoom }, { zoom: { scale: 1.5 } }] },
  });
  expect(client.createFileStreamTicket.mock.calls.map(([, p]) => p)).toHaveLength(3);
});
it("edits a single camera layout and independently styles the canvas without touching other segments", () => {
  const { view, request } = mount();
  fireEvent.click(view.container.querySelectorAll(".vse-lane-camera .vse-track")[1]!);
  fireEvent.click(screen.getByRole("button", { name: "Side by side" }));
  fireEvent.click(
    within(view.container.querySelector(".vse-rail") as HTMLElement).getByRole("button", { name: "Background" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Tide" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(request.mock.calls[0]?.[0]).toMatchObject({
    action: "save",
    timeline: { backdrop: "waves", clips: [first, { id: "c2", camera: { layout: "split" } }] },
  });
});
it("uses a scoped Host wallpaper upload, rejecting unsupported files and honoring the returned path", async () => {
  const upload = vi.fn(async () => ({ path: "Studio/p/backdrop.png" }));
  const { view, request } = mount(upload);
  const input = view.container.querySelector('input[type="file"]')!;
  fireEvent.change(input, { target: { files: [new File(["svg"], "bad.svg", { type: "image/svg+xml" })] } });
  expect(upload).not.toHaveBeenCalled();
  const file = new File(["fake image"], "sample.png", { type: "image/png" });
  fireEvent.change(input, { target: { files: [file] } });
  await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false));
  expect(upload).toHaveBeenCalledWith("w", "p", file, expect.any(AbortSignal));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(request.mock.calls[0]?.[0]).toMatchObject({ timeline: { wallpaper: "Studio/p/backdrop.png" } });
});

const primary = { pointerId: 7, button: 0, isPrimary: true };
function mountRuler() {
  const result = mount();
  const { container } = result.view;
  const surface = container.querySelector<HTMLElement>(".vse-surface")!;
  vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 650, 100));
  Object.defineProperty(surface, "setPointerCapture", { value: vi.fn() });
  const ruler = container.querySelector<HTMLInputElement>(".vse-scrubber")!;
  const outputTime = () => container.querySelector(".vse-transport time")?.textContent;
  const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  return { ...result, surface, ruler, outputTime, save };
}

it("keeps the grabbed trim edge on its own clip, previews in source time, and commits one undo step", async () => {
  const { surface, outputTime, save, request, view } = mountRuler();
  const screenVideo = view.container.querySelector<HTMLVideoElement>(".vse-source video")!;
  await waitFor(() => expect(screenVideo.src).toContain("demo.mp4"));
  const edge = surface.querySelector(".vse-lane-clip [data-part=right]")!;
  fireEvent.pointerDown(edge, { ...primary, clientX: 350 });
  expect(outputTime()).toBe("00:03.50");
  expect(screenVideo.currentTime).toBeCloseTo(7.999, 3);
  fireEvent.pointerMove(surface, { ...primary, clientX: 330 });
  fireEvent.pointerMove(surface, { ...primary, clientX: 300 });
  expect(surface.dataset.drag).toBe("clip");
  expect(screenVideo.currentTime).toBeCloseTo(6.999, 3);
  expect(outputTime()).toBe("00:03.00");
  expect(save.disabled).toBe(true);
  fireEvent.pointerUp(surface, primary);
  expect(outputTime()).toBe("00:03.00");
  expect(surface.dataset.drag).toBeUndefined();
  fireEvent.click(save);
  expect(request.mock.calls[0]?.[0]).toMatchObject({ timeline: { clips: [{ id: "c1", endMs: 7000 }, second] } });
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(save.disabled).toBe(true);
});

it("supports cancelling a zoom move by pointer or keyboard, and commits the next gesture at its grab point", () => {
  const { surface, outputTime, save, request } = mountRuler();
  const move = surface.querySelector(".vse-lane-zoom [data-part=move]")!;
  for (const mode of ["pointer", "keyboard", "apply"]) {
    fireEvent.pointerDown(move, { ...primary, clientX: 100 });
    fireEvent.pointerMove(surface, { ...primary, clientX: 135 });
    expect(surface.dataset.drag).toBe("zoom");
    expect(outputTime()).toBe("00:01.35");
    expect(surface.querySelector(".vse-guide time")?.textContent).toBe("00:01.60");
    if (mode === "pointer") fireEvent.pointerCancel(surface, primary);
    if (mode === "keyboard") fireEvent.keyDown(surface, { key: "Escape" });
    fireEvent.pointerUp(surface, primary);
    expect(surface.dataset.drag).toBeUndefined();
    expect(save.disabled).toBe(mode !== "apply");
  }
  expect(outputTime()).toBe("00:01.35");
  fireEvent.click(save);
  expect(request.mock.calls[0]?.[0]).toMatchObject({
    timeline: { clips: [{ zoom: { startMs: 550, endMs: 2150 } }, second] },
  });
});

it("scrubs across seams, navigates by frame and second, and inserts an effect at the clicked time", () => {
  const { surface, ruler, outputTime, save, request } = mountRuler();
  const empty = surface.querySelector(".vse-lane-zoom [data-empty=true]")!;
  fireEvent.pointerDown(empty, { ...primary, clientX: 520 });
  fireEvent.pointerMove(surface, { ...primary, clientX: 250 });
  fireEvent.pointerUp(surface, primary);
  expect(save.disabled).toBe(true);
  expect(outputTime()).toBe("00:02.50");
  fireEvent.keyDown(ruler, { key: "ArrowRight", shiftKey: true });
  expect(outputTime()).toBe("00:03.50");
  fireEvent.keyDown(ruler, { key: "ArrowLeft" });
  expect(outputTime()).toBe("00:03.47");
  fireEvent.keyDown(ruler, { key: "End" });
  expect(outputTime()).toBe("00:06.50");
  fireEvent.keyDown(ruler, { key: "Home" });
  expect(outputTime()).toBe("00:00.00");
  fireEvent.pointerDown(empty, { ...primary, clientX: 490 });
  fireEvent.pointerUp(surface, primary);
  fireEvent.click(save);
  expect(request.mock.calls[0]?.[0]).toMatchObject({
    timeline: { clips: [first, { zoom: { startMs: 950, endMs: 3000 } }] },
  });
});

it("removes only the selected effect, protects the source clip on key repeat and restores it with undo", () => {
  const { surface, request, save } = mountRuler();
  const move = surface.querySelector(".vse-lane-zoom [data-part=move]")!;
  fireEvent.pointerDown(move, { ...primary, clientX: 90 });
  fireEvent.pointerUp(surface, primary);
  fireEvent.keyDown(surface, { key: "Backspace" });
  fireEvent.keyDown(surface, { key: "Backspace", repeat: true });
  expect(surface.querySelectorAll(".vse-lane-zoom [data-empty=true]")).toHaveLength(2);
  fireEvent.click(save);
  expect(request.mock.calls[0]?.[0]).toMatchObject({ timeline: { clips: [{ id: "c1", caption: "Review" }, second] } });
  fireEvent.keyDown(surface, { key: "z", metaKey: true });
  expect(save.disabled).toBe(true);
  expect(surface.querySelectorAll(".vse-lane-zoom [data-empty=true]")).toHaveLength(1);
});

it("keeps camera clicks out of the undo history and snaps the dragged camera to the canvas center", async () => {
  const { view, save, request } = mountRuler();
  const surface = view.container.querySelector(".vse-output")!;
  const camera = await waitFor(() => {
    const el = surface.querySelector<HTMLVideoElement>("video[data-camera]");
    expect(el?.src).toContain("camera.webm");
    return el!;
  });
  vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 450));
  vi.spyOn(camera, "getBoundingClientRect").mockReturnValue(new DOMRect(600, 250, 168, 168));
  Object.defineProperty(camera, "setPointerCapture", { value: vi.fn() });
  const start = { ...primary, clientX: 684, clientY: 334 };
  const end = { ...primary, clientX: 404, clientY: 223 };
  fireEvent.pointerDown(camera, start);
  fireEvent.pointerUp(camera, start);
  expect(save.disabled).toBe(true);
  fireEvent.pointerDown(camera, start);
  fireEvent.pointerMove(camera, end);
  expect(surface.querySelector(".vse-center-x")).toBeTruthy();
  expect(surface.querySelector(".vse-center-y")).toBeTruthy();
  fireEvent.pointerUp(camera, end);
  expect(surface.querySelector(".vse-center-x")).toBeNull();
  fireEvent.click(save);
  expect(request.mock.calls[0]?.[0]).toMatchObject({
    timeline: { clips: [{ camera: { x: 0.5, y: 0.5, layout: "overlay" } }, second] },
  });
});
it("filters wallpapers, excludes the active random pick, and restores local favorites", () => {
  const storageKey = "ramulus.studio.favoriteWallpapers.v1";
  localStorage.setItem(storageKey, JSON.stringify(["obsolete"]));
  try {
    const { view } = mount();
    const button = (name: string) => screen.getByRole("button", { name });
    const swatches = () => view.container.querySelectorAll(".vse-swatches button");
    expect(swatches()).toHaveLength(36);
    fireEvent.click(button("Spring"));
    expect(swatches()).toHaveLength(6);
    fireEvent.click(button("Azalea"));
    fireEvent.click(button("Add to favorites"));
    fireEvent.click(button("Pick random wallpaper"));
    expect(button("Azalea").getAttribute("aria-pressed")).toBe("false");
    expect(view.container.querySelectorAll('.vse-swatches button[aria-pressed="true"]')).toHaveLength(1);
    view.unmount();
    const { request } = mount();
    fireEvent.click(button("Favorites"));
    fireEvent.click(button("Azalea"));
    expect(button("Pick random wallpaper").hasAttribute("disabled")).toBe(true);
    fireEvent.click(button("Remove from favorites"));
    expect(screen.queryByRole("button", { name: "Azalea" })).toBeNull();
    fireEvent.click(button("Save"));
    expect(request.mock.calls[0]?.[0]).toMatchObject({ timeline: { backdrop: "azalea" } });
  } finally {
    localStorage.removeItem(storageKey);
  }
});
it("styles independent cursor tracks and never duplicates an embedded pointer", async () => {
  const take = project.takes[0];
  if (!take) throw new Error("missing take");
  const initial = project.takes;
  try {
    project.takes = [{ ...take, events: "cursor.jsonl", cursorEmbedded: false }];
    const { request, view, client } = mount();
    await waitFor(() => expect(view.container.querySelector('[data-cursor="classic"]')).toBeTruthy());
    expect(client.readFilePreview).toHaveBeenCalledWith("w", "cursor.jsonl", expect.any(AbortSignal), undefined, {
      download: true,
    });
    const pointer = () => fireEvent.click(screen.getByRole("button", { name: "Pointer" }));
    pointer();
    expect(view.container.querySelectorAll(".vse-pointer-styles button")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "Yellow arrow" }));
    expect(view.container.querySelector('[data-cursor="sunny"]')?.getAttribute("transform")).toContain(
      "translate(720 450)",
    );
    expect(client.readFilePreview).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("switch", { name: "Smooth cursor movement" }));
    fireEvent.click(screen.getByRole("switch", { name: "Hide after one second of inactivity" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      timeline: { cursorStyle: "sunny", cursorSmooth: false, cursorHideIdle: true },
    });
    view.unmount();
    project.takes = [{ ...take, events: "cursor.jsonl", cursorEmbedded: true }];
    const embedded = mount();
    await waitFor(() => expect(embedded.view.container.querySelector(".vse-pointer-track")).toBeTruthy());
    expect(embedded.view.container.querySelector("[data-cursor]")).toBeNull();
    pointer();
    expect(embedded.view.container.querySelector(".vse-pointer-styles")).toBeNull();
    expect(screen.getByText(/The cursor is part of this video/)).toBeTruthy();
  } finally {
    project.takes = initial;
  }
});

it("previews a local collection and sends only the wallpaper selected for the project", async () => {
  const upload = vi.fn(async () => ({ path: "Studio/p/sky.jpg" }));
  const { view, request } = mount(upload);
  const files = ["sky", "valley"].map((name) => new File(["jpeg"], `${name}.jpg`, { type: "image/jpeg" }));
  fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files } });
  expect(upload).not.toHaveBeenCalled();
  const sky = screen.getByRole("button", { name: "sky.jpg" });
  fireEvent.click(sky);
  await waitFor(() => expect(sky.getAttribute("aria-pressed")).toBe("true"));
  expect(upload).toHaveBeenCalledWith("w", "p", files[0], expect.any(AbortSignal));
  fireEvent.click(sky);
  expect(upload).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Clear previews" }));
  expect(screen.queryByRole("button", { name: "sky.jpg" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(request.mock.calls[0]?.[0]).toMatchObject({ timeline: { wallpaper: "Studio/p/sky.jpg" } });
});

it("renews only the failed track without resetting the playhead or the draft", async () => {
  const { client, view } = mount();
  await waitFor(() => expect(view.container.querySelector("video[data-camera]")).toBeTruthy());
  const screenTrack = view.container.querySelector(".vse-source video") as HTMLVideoElement;
  fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
  expect(screenTrack.currentTime).toBeCloseTo(3);
  client.createFileStreamTicket.mockRejectedValueOnce(new Error("Offline"));
  fireEvent.error(view.container.querySelector("video[data-camera]")!);
  expect(screen.getByRole("alert").textContent).toContain("Camera");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(view.container.querySelector("video[data-camera]")).toBeTruthy());
  expect(view.container.querySelector(".vse-source video")).toBe(screenTrack);
  expect(screenTrack.currentTime).toBeCloseTo(3);
  fireEvent.error(screenTrack);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screenTrack.src).toContain("demo.mp4"));
  expect(screenTrack.currentTime).toBeCloseTo(3);
  expect(client.createFileStreamTicket.mock.calls.slice(3).map(([, path]) => path)).toEqual([
    "camera.webm",
    "camera.webm",
    "demo.mp4",
  ]);
});

it("pauses auxiliary tracks while the screen buffers and resyncs them on playback", async () => {
  const { view } = mount();
  await waitFor(() => expect(view.container.querySelector("audio")).toBeTruthy());
  const source = view.container.querySelector(".vse-source video") as HTMLVideoElement;
  const mic = view.container.querySelector("audio") as HTMLAudioElement;
  const camera = view.container.querySelector("[data-camera]") as HTMLVideoElement;
  const pauseMic = vi.spyOn(mic, "pause");
  const pauseCamera = vi.spyOn(camera, "pause");
  Object.defineProperty(source, "paused", { value: false });
  source.currentTime = 4;
  fireEvent.waiting(source);
  expect(pauseMic).toHaveBeenCalledOnce();
  expect(pauseCamera).toHaveBeenCalledOnce();
  const play = vi.spyOn(mic, "play").mockResolvedValue();
  source.currentTime = 4.5;
  fireEvent.playing(source);
  expect(play).toHaveBeenCalledOnce();
  expect(mic.currentTime).toBeCloseTo(4.5);
  expect(camera.currentTime).toBeCloseTo(4.5);
});

it("opens only the finished preview on first reveal and preserves the editor on subsequent minimizes", async () => {
  const { client, view, suspend } = mount(
    undefined,
    {
      ...project,
      status: "complete",
      outputs: { master: "finished.mp4", preview: "light.mp4" },
    },
    true,
  );
  expect(client.createFileStreamTicket).not.toHaveBeenCalled();
  suspend(false);
  await waitFor(() => expect(view.container.querySelector(".vs-master")).toBeTruthy());
  expect(client.createFileStreamTicket.mock.calls.map(([, path]) => path)).toEqual(["light.mp4"]);
  fireEvent.click(screen.getByRole("button", { name: "Fine-tune" }));
  const source = view.container.querySelector(".vse-source video");
  expect(source).toBeTruthy();
  suspend(true);
  suspend(false);
  expect(view.container.querySelector(".vse-source video")).toBe(source);
});

it("retries rendered preview decoding without re-rendering the project", async () => {
  const { request, client, view } = mount(undefined, {
    ...project,
    status: "complete",
    outputs: { master: "finished.mp4", preview: "light.mp4" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  await waitFor(() => expect(view.container.querySelector(".vs-master")).toBeTruthy());
  fireEvent.error(view.container.querySelector(".vs-master")!);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(view.container.querySelector(".vs-master")).toBeTruthy());
  expect(client.createFileStreamTicket.mock.calls.filter(([, path]) => path === "light.mp4")).toHaveLength(2);
  expect(request).not.toHaveBeenCalled();
});

it("prefers installed wallpapers, preserves favorites and ignores a superseded full-size read", async () => {
  const id = "a".repeat(64);
  const album = [{ id, source: "Raycast", name: "Blue Distortion 1", preview: "data:image/jpeg;base64,AA==" }];
  const image = vi.fn(async () => new ArrayBuffer(4096));
  const upload = vi.fn(async () => ({ path: "Studio/p/blue.jpg" }));
  const storageKey = "ramulus.studio.favoriteWallpapers.v1";
  vi.stubGlobal("ramulusStudio", {
    wallpapers: async () => album,
    wallpaperPreviews: async () => ({ [id]: album[0]?.preview }),
    wallpaper: image,
  });
  try {
    const { request } = mount(upload);
    const button = (name: string) => screen.getByRole("button", { name });
    const blue = await screen.findByRole("button", { name: "Blue Distortion 1" });
    expect(button("Raycast").getAttribute("aria-pressed")).toBe("true");
    expect(image).not.toHaveBeenCalled();
    fireEvent.click(blue);
    fireEvent.click(button("Built-in"));
    fireEvent.click(button("Tide"));
    await Promise.resolve();
    expect(upload).not.toHaveBeenCalled();
    fireEvent.click(button("Wallpapers"));
    expect(button("Raycast").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button("Blue Distortion 1"));
    await waitFor(() => expect(button("Blue Distortion 1").getAttribute("aria-pressed")).toBe("true"));
    expect(upload).toHaveBeenCalledWith(
      "w",
      "p",
      expect.objectContaining({ size: 4096, type: "image/jpeg" }),
      expect.any(AbortSignal),
    );
    fireEvent.click(button("Add to favorites"));
    fireEvent.click(button("Favorites"));
    fireEvent.click(button("Blue Distortion 1"));
    expect(upload).toHaveBeenCalledTimes(1);
    fireEvent.click(button("Save"));
    expect(request.mock.calls[0]?.[0]).toMatchObject({ timeline: { wallpaper: "Studio/p/blue.jpg" } });
  } finally {
    vi.unstubAllGlobals();
    localStorage.removeItem(storageKey);
  }
});

it("restores the applied album after reload using opaque IDs and the project's current path", async () => {
  const id = "b".repeat(64);
  const path = "Video Studio/p/background-12345678-1234-1234-1234-123456789abc/wallpaper.jpeg";
  const upload = vi.fn(async () => ({ path }));
  const key = "ramulus.studio.wallpaperSelections.v1";
  vi.stubGlobal("ramulusStudio", {
    wallpapers: async () => [{ id, source: "macOS", name: "Tahoe Light" }],
    wallpaperPreviews: async () => ({ [id]: "data:image/jpeg;base64,AA==" }),
    wallpaper: async () => new ArrayBuffer(10),
  });
  try {
    const { view } = mount(upload);
    fireEvent.click(await screen.findByRole("button", { name: "Tahoe Light" }));
    await waitFor(() => expect(localStorage.getItem(key)).toContain(id));
    expect(localStorage.getItem(key)).not.toContain("Video Studio");
    view.unmount();
    mount(upload, { ...project, timeline: { ...project.timeline, wallpaper: path } });
    const selected = await screen.findByRole("button", { name: "Tahoe Light" });
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(selected);
    expect(upload).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    localStorage.removeItem(key);
  }
});

it("keeps the decoded frame and stream ticket when playback needs a user gesture", async () => {
  const { view, client } = mount();
  const video = view.container.querySelector<HTMLVideoElement>(".vse-source video")!;
  await waitFor(() => expect(video.src).toContain("demo.mp4"));
  const play = vi.spyOn(video, "play").mockRejectedValue(new DOMException("Gesture required", "NotAllowedError"));
  fireEvent.click(view.container.querySelector(".vse-hit")!);
  await waitFor(() => expect(play).toHaveBeenCalled());
  await waitFor(() => expect(view.container.querySelector(".vse-hit")?.getAttribute("aria-label")).toBe("Play"));
  expect(video.src).toContain("demo.mp4");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(client.createFileStreamTicket).toHaveBeenCalledTimes(3);
});

it("loads just the open album, retries missing thumbnails and discards late batches on a switch", async () => {
  const items = Array.from({ length: 13 }, (_, i) => ({ source: "Raycast", name: `Tile ${i}`, id: `r${i}` }));
  const folders = ["Spring", "Sunset", "Radiant", "macOS"].map((source) => ({
    source,
    name: `${source} 1`,
    id: source,
  }));
  let resolveBatch!: (v: Record<string, string>) => void;
  const batch = new Promise<Record<string, string>>((resolve) => {
    resolveBatch = resolve;
  });
  const preview = "data:image/jpeg;base64,AA==";
  const load = vi
    .fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, preview])))
    .mockReturnValueOnce(batch)
    .mockResolvedValueOnce({});
  const image = vi.fn();
  vi.stubGlobal("ramulusStudio", {
    wallpapers: async () => [...items, ...folders],
    wallpaperPreviews: load,
    wallpaper: image,
  });
  try {
    mount(vi.fn());
    const menu = await screen.findByRole("combobox", { name: "Local wallpapers" });
    await waitFor(() => expect(load).toHaveBeenCalledWith(items.slice(0, 12).map((i) => i.id)));
    fireEvent.change(menu, { target: { value: "album:Spring" } });
    const retry = await screen.findByRole("button", { name: "Retry" });
    resolveBatch({ r0: preview });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Spring 1" }).style.backgroundImage).toContain("data:image/jpeg"),
    );
    expect(load.mock.calls.map(([ids]) => ids.length)).toEqual([12, 1, 1]);
    expect(screen.queryByRole("button", { name: "Tile 0" })).toBeNull();
    expect(image).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("browses background sources without changing the project and applies just the chosen color", () => {
  const { request, view } = mount();
  const button = (name: string) => screen.getByRole("button", { name });
  fireEvent.click(button("Spring"));
  fireEvent.click(button("Image"));
  expect(button("Import wallpaper").hasAttribute("disabled")).toBe(true);
  fireEvent.click(button("Built-in"));
  expect(button("Spring").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Color"));
  expect(button("Save").hasAttribute("disabled")).toBe(true);
  const swatches = view.container.querySelectorAll<HTMLButtonElement>(".vse-solids button");
  expect(swatches).toHaveLength(18);
  const pick = swatches[7]!;
  fireEvent.click(pick);
  expect(pick.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Save"));
  expect(request.mock.calls[0]?.[0]).toMatchObject({ timeline: { backdrop: "solid", background: pick.title } });
});

it("shows half-percent padding steps and retains the selected value across inspector changes", () => {
  const { request } = mount();
  const padding = () => screen.getByRole("slider", { name: "Padding" });
  fireEvent.change(padding(), { target: { value: "0.055" } });
  expect(padding().getAttribute("aria-valuetext")).toBe("5.5%");
  fireEvent.click(screen.getByRole("button", { name: "Image" }));
  expect(padding().getAttribute("aria-valuetext")).toBe("5.5%");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(request.mock.calls[0]?.[0]).toMatchObject({ timeline: { padding: 0.055 } });
});

it("undoes a continuous slider gesture in one step and keeps subsequent keyboard adjustments separate", () => {
  mount();
  const input = screen.getByRole("slider", { name: "Padding" });
  const move = (value: string) => fireEvent.change(input, { target: { value } });
  const undo = () => fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  fireEvent.pointerDown(input);
  move("0.085");
  move("0.1");
  move("0.125");
  fireEvent.pointerUp(input);
  move("0.13");
  undo();
  expect(input.getAttribute("aria-valuetext")).toBe("12.5%");
  undo();
  expect(input.getAttribute("aria-valuetext")).toBe("5%");
  fireEvent.click(screen.getByRole("button", { name: "Redo" }));
  expect(input.getAttribute("aria-valuetext")).toBe("12.5%");
});

it("retries malformed pointer events without reloading the video or resetting the draft", async () => {
  const take = { ...project.takes[0]!, events: "cursor.jsonl", cursorEmbedded: false };
  const read = vi
    .fn(async () => new Blob(['{"kind":"down","ms":1000,"x":0.5,"y":0.5}']))
    .mockResolvedValueOnce(new Blob(["bad track"]));
  const { view, client } = mount(
    undefined,
    { ...project, takes: [take], timeline: { ...project.timeline, clickEffect: "ripple" } },
    false,
    read,
  );
  const button = await screen.findByRole("button", { name: "Retry" });
  const requests = client.createFileStreamTicket.mock.calls.length;
  fireEvent.click(button);
  await waitFor(() => expect(view.container.querySelector(".vse-pointer-track > circle")).toBeTruthy());
  expect(view.container.querySelector("[data-cursor]")).toBeTruthy();
  expect(client.createFileStreamTicket).toHaveBeenCalledTimes(requests);
  expect(read).toHaveBeenCalledTimes(2);
});

it("uses the same press frame in the magnifier and the screen after a backward seek", async () => {
  const take = { ...project.takes[0]!, events: "cursor.jsonl", cursorEmbedded: false };
  const clip: StudioClip = { ...first, zoom: { x: 0.97, y: 0.04, style: "loupe", scale: 2 } };
  const { view, client } = mount(undefined, {
    ...project,
    takes: [take],
    timeline: { ...project.timeline, clips: [clip], clickEffect: "ripple", cursorScale: 2 },
  });
  const input = screen.getByRole("slider", { name: "Seek in timeline" });
  const seek = (time: number) => fireEvent.change(input, { target: { value: String(time) } });
  const glyphs = () =>
    Array.from(view.container.querySelectorAll("[data-cursor]"), (node) => node.getAttribute("transform"));
  await waitFor(() => expect(glyphs()).toHaveLength(1));
  seek(300);
  const atRest = glyphs();
  expect(atRest).toHaveLength(2);
  expect(atRest[0]).toEqual(atRest[1]);
  expect(atRest[0]).toContain("scale(0.82)");
  const crop = view.container.querySelector(".vse-lens svg")!.getAttribute("viewBox")!.split(" ").map(Number);
  expect(crop[2]).toBe(193);
  expect(crop[0]).toBeCloseTo(1225.4);
  expect(crop[1]).toBeCloseTo(18);
  seek(100);
  expect(glyphs()[0]).toContain("scale(0.7)");
  expect(glyphs()[1]).toEqual(glyphs()[0]);
  seek(300);
  expect(glyphs()).toEqual(atRest);
  expect(client.readFilePreview).toHaveBeenCalledOnce();
});

it("edits independent timeline and clip cursor controls without resetting the source or sibling clip", async () => {
  const take = { ...project.takes[0]!, events: "cursor.jsonl", cursorEmbedded: false };
  const read = vi.fn(async () => new Blob(['{"kind":"down","ms":1000,"x":0.5,"y":0.5,"shape":"hand"}']));
  const { view, request } = mount(undefined, { ...project, takes: [take] }, false, read, true);
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const toggle = (name: string) => fireEvent.click(screen.getByRole("switch", { name }));
  click("Pointer");
  await waitFor(() => expect(view.container.querySelector('[data-cursor="hand"]')).toBeTruthy());
  toggle("Follow cursor shape");
  expect(view.container.querySelector('[data-cursor="classic"]')).toBeTruthy();
  click("Strong");
  toggle("Tilt on movement");
  fireEvent.change(screen.getByRole("slider", { name: "Motion blur" }), { target: { value: "0.6" } });
  click("Loop");
  click("Clip 1");
  toggle("Use original motion");
  toggle("Hide cursor and clicks");
  expect(view.container.querySelector(".vse-pointer-track")).toBeNull();
  click("Undo");
  await waitFor(() => expect(view.container.querySelector('[data-cursor="classic"]')).toBeTruthy());
  click("Save");
  const input = request.mock.calls[0]?.[0];
  expect(input).toMatchObject({
    action: "save",
    timeline: {
      cursorEffects: { followShape: false, rotate: true, smoothing: "strong", ending: "loop", blur: 0.6 },
      clips: [{ cursorRaw: true }, second],
    },
  });
  if (input?.action !== "save") throw Error("missing save");
  expect(read).toHaveBeenCalledOnce();
  expect(input.timeline.clips[0]?.cursorHidden).toBeUndefined();
  expect(input.timeline.clips[1]?.cursorRaw).toBeUndefined();
  expect(StudioTimeline.safeParse(input.timeline).success).toBe(true);
});

it("keeps older tracks editable without offering a shape switch that cannot change them", async () => {
  const take = { ...project.takes[0]!, events: "legacy.jsonl", cursorEmbedded: false };
  const { view } = mount(undefined, { ...project, takes: [take] }, false, undefined, true);
  fireEvent.click(screen.getByRole("button", { name: "Pointer" }));
  await waitFor(() => expect(view.container.querySelector('[data-cursor="classic"]')).toBeTruthy());
  expect(screen.queryByRole("switch", { name: "Follow cursor shape" })).toBeNull();
  expect(screen.getByRole("button", { name: "Strong" })).toBeTruthy();
});

it("anchors the Host hand on the recorded point and switches back to a fixed style", async () => {
  const take = { ...project.takes[0]!, events: "cursor.jsonl", cursorEmbedded: false };
  const read = vi.fn(async () => new Blob(['{"kind":"move","ms":1000,"x":0.5,"y":0.5,"shape":"hand"}']));
  const hand = { png: "iVBORw0KGgo=", x: 0.375, y: 0.25, width: 80, height: 80 };
  const { view } = mount(undefined, { ...project, takes: [take] }, false, read, true, hand);
  const glyph = await waitFor(() => {
    const el = view.container.querySelector('[data-cursor="hand"][data-native="true"]');
    expect(el).toBeTruthy();
    return el!;
  });
  expect(glyph.querySelector("image")?.getAttribute("href")).toBe(`data:image/png;base64,${hand.png}`);
  expect(glyph.getAttribute("transform")).toBe("translate(720 450) scale(1) translate(-19 -13)");
  fireEvent.click(screen.getByRole("button", { name: "Pointer" }));
  fireEvent.click(screen.getByRole("switch", { name: "Follow cursor shape" }));
  expect(view.container.querySelector(".vse-pointer-track image")).toBeNull();
  expect(view.container.querySelector('[data-cursor="classic"]')).toBeTruthy();
  expect(read).toHaveBeenCalledOnce();
});
