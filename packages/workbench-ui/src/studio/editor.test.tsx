// @vitest-environment happy-dom
import { type StudioClip, type StudioProject, type StudioRequest, StudioTimeline, studioDuration } from "@ramulus/core";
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
function mount(wallpaper?: (ws: string, id: string, file: Blob, signal: AbortSignal) => Promise<{ path: string }>) {
  const request = vi.fn(async (_req: StudioRequest) => {});
  const client = {
    studioWallpaper: wallpaper,
    createFileStreamTicket: vi.fn(async (_ws: string, path: string) => ({ url: `blob:${path}` })),
  };
  const api = { host: { client } } as unknown as ShellApi;
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={api}>
        <div className="vs-studio">
          <StudioEditor
            workspace="w"
            project={project}
            onRequest={request}
            busy={false}
            picker={null}
            agentId={undefined}
          />
        </div>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  return { request, client, view };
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
it("styles independent cursor tracks and never duplicates an embedded pointer", () => {
  const take = project.takes[0];
  if (!take) throw new Error("missing take");
  const initial = project.takes;
  try {
    project.takes = [{ ...take, events: "cursor.jsonl", cursorEmbedded: false }];
    const { request, view } = mount();
    const pointer = () => fireEvent.click(screen.getByRole("button", { name: "Pointer" }));
    pointer();
    expect(view.container.querySelectorAll(".vse-pointer-styles button")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "Yellow arrow" }));
    fireEvent.click(screen.getByRole("switch", { name: "Smooth cursor movement" }));
    fireEvent.click(screen.getByRole("switch", { name: "Hide after one second of inactivity" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      timeline: { cursorStyle: "sunny", cursorSmooth: false, cursorHideIdle: true },
    });
    view.unmount();
    project.takes = [{ ...take, events: "cursor.jsonl", cursorEmbedded: true }];
    const embedded = mount();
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
