// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { followVideoProgress, type VideoPreviewParts } from "./media-playback.ts";
import { createVideoPreview } from "./video-preview.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it("holds the last decoded position across pause, waiting, seeks, looping and source changes", () => {
  const video = document.createElement("video");
  const rail = document.createElement("div");
  document.body.append(video, rail);
  Object.defineProperties(video, {
    currentTime: { value: 0, writable: true },
    duration: { value: 10, configurable: true },
    paused: { value: false, configurable: true },
  });
  const raf = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(42);
  const cancel = vi.spyOn(window, "cancelAnimationFrame");
  const position = () => rail.style.getPropertyValue("--playing-position");
  const stop = followVideoProgress(video, rail);
  video.currentTime = 2.5;
  raf.mock.calls.at(-1)?.[0](0);
  expect(position()).toBe("25%");
  video.currentTime = 3;
  video.dispatchEvent(new Event("waiting"));
  expect(cancel).toHaveBeenCalledWith(42);
  expect(position()).toBe("30%");
  video.currentTime = 9;
  video.dispatchEvent(new Event("seeking"));
  expect(position()).toBe("90%");
  video.dispatchEvent(new Event("seeked"));
  video.currentTime = 10.001;
  video.dispatchEvent(new Event("ended"));
  expect(position()).toBe("100%");
  video.currentTime = 0.01;
  video.dispatchEvent(new Event("pause"));
  expect(position()).toBe("0.1%");
  Object.defineProperty(video, "duration", { value: Infinity });
  video.dispatchEvent(new Event("emptied"));
  expect(position()).toBe("");
  stop();
  expect(rail.style.getPropertyValue("--playing-position")).toBe("");
});

function setup(parts?: VideoPreviewParts) {
  const video = document.createElement("video");
  video.src = "blob:test-video";
  Object.defineProperties(video, {
    videoWidth: { value: 1920 },
    currentTime: { value: 3, writable: true },
    previewParts: { value: parts },
  });
  const target = document.createElement("span");
  target.append("0:05");
  const draw = vi.fn();
  const decoders: HTMLVideoElement[] = [];
  const create = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation((tag) => {
    const element = create(tag);
    if (element instanceof HTMLVideoElement) {
      Object.defineProperties(element, {
        readyState: { value: 4 },
        seeking: { value: false, writable: true },
        currentTime: { value: 0, writable: true },
        duration: { value: 10 },
        videoWidth: { value: 1920 },
        videoHeight: { value: 1080 },
        load: { value: vi.fn() },
      });
      decoders.push(element);
    }
    if (element instanceof HTMLCanvasElement)
      Object.defineProperty(element, "getContext", { value: () => ({ drawImage: draw }) });
    return element;
  });
  return { video, target, decoders, draw, preview: createVideoPreview(video) };
}

it("coalesces seeks without moving the movie, ignores obsolete frames and releases the decoder", () => {
  vi.useFakeTimers();
  const { video, target, decoders, draw, preview } = setup();
  expect(decoders).toHaveLength(0);
  preview.show(target, 5);
  const decoder = decoders[0]!;
  decoder.dispatchEvent(new Event("loadedmetadata"));
  expect(decoder.muted).toBe(true);
  expect(decoder.currentTime).toBe(5);
  Object.assign(decoder, { seeking: true });
  preview.show(target, 8);
  preview.show(target, 1);
  expect(decoder.currentTime).toBe(5);
  Object.assign(decoder, { seeking: false });
  decoder.dispatchEvent(new Event("seeked"));
  expect(draw).not.toHaveBeenCalled();
  expect(decoder.currentTime).toBe(1);
  decoder.dispatchEvent(new Event("seeked"));
  expect(draw).toHaveBeenCalledWith(decoder, 0, 0, 384, 216);
  expect(target.querySelector("canvas")).toBeTruthy();
  expect(video.currentTime).toBe(3);
  Object.assign(decoder, { seeking: true });
  preview.show(target, 1.4);
  vi.advanceTimersByTime(60);
  expect(target.querySelector("canvas")).toBeTruthy();
  preview.show(target, 1.7);
  vi.advanceTimersByTime(65);
  expect(target.querySelector("canvas")).toBeNull();
  Object.assign(decoder, { seeking: false });
  preview.hide();
  decoder.dispatchEvent(new Event("seeked"));
  expect(target.querySelector("canvas")).toBeNull();
  vi.advanceTimersByTime(1500);
  expect(decoder.load).toHaveBeenCalledOnce();
  expect(decoder.hasAttribute("src")).toBe(false);
});

it("cancels superseded part reads and keeps the time label when decoding fails", async () => {
  vi.useFakeTimers();
  let finish!: (bytes: ArrayBuffer) => void;
  const delayed = new Promise<ArrayBuffer>((resolve) => {
    finish = resolve;
  });
  const read = vi.fn((index: number, _signal: AbortSignal) =>
    index === 0 ? delayed : Promise.resolve(new ArrayBuffer(16)),
  );
  const { target, decoders, preview } = setup({ duration: 12, partSeconds: 4, read });
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  preview.show(target, 0);
  await vi.advanceTimersByTimeAsync(180);
  preview.show(target, 6);
  preview.show(target, 12);
  expect(read.mock.calls[0]?.[1].aborted).toBe(true);
  finish(new ArrayBuffer(2));
  await vi.advanceTimersByTimeAsync(180);
  expect(read.mock.calls.map(([index]) => index)).toEqual([0, 2]);
  expect(decoders).toHaveLength(1);
  const decoder = decoders[0]!;
  expect(decoder.src).not.toBe("blob:test-video");
  decoder.dispatchEvent(new Event("loadedmetadata"));
  expect(decoder.currentTime).toBe(4);
  decoder.dispatchEvent(new Event("error"));
  expect(revoke).toHaveBeenCalledOnce();
  expect(target.textContent).toBe("0:05");
  expect(target.querySelector("canvas")).toBeNull();
  preview.reset();
});
