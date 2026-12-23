import { expect, it, vi } from "vitest";
import { attachMediaParts } from "./media-playback.ts";

it("ends playback again if trimming the history reopens a fully buffered tail", () => {
  const media = Object.assign(new EventTarget(), { paused: false, currentTime: 6.5 });
  let start = 0;
  const buffer = Object.assign(new EventTarget(), {
    buffered: { length: 1, start: () => start, end: () => 15 },
    remove: vi.fn((_from: number, to: number) => {
      start = to;
      source.readyState = "open";
      buffer.dispatchEvent(new Event("updateend"));
    }),
  });
  const source = Object.assign(new EventTarget(), {
    readyState: "open",
    addSourceBuffer: () => buffer,
    endOfStream: vi.fn(() => {
      source.readyState = "ended";
    }),
  });
  const fail = vi.fn();
  const readPart = vi.fn(async () => new ArrayBuffer(1));
  const stop = attachMediaParts(
    media as unknown as HTMLMediaElement,
    source as unknown as MediaSource,
    "video/mp4",
    { size: 50000000, etag: "v1", duration: 15, partSeconds: 3.2, hasAudio: false, readPart },
    fail,
  );
  expect(source.readyState).toBe("ended");
  media.currentTime = 9.7;
  media.dispatchEvent(new Event("timeupdate"));
  expect(buffer.remove).toHaveBeenCalledExactlyOnceWith(0, 3.2);
  expect(source.readyState).toBe("ended");
  media.dispatchEvent(new Event("timeupdate"));
  expect(source.endOfStream).toHaveBeenCalledTimes(2);
  expect(fail).not.toHaveBeenCalled();
  expect(readPart).not.toHaveBeenCalled();
  stop();
});

it("prefetches two parts, aborts stale seeks, and stops every in-flight read on unmount", async () => {
  const media = Object.assign(new EventTarget(), { paused: true, currentTime: 0 });
  const ranges: [number, number][] = [];
  const buffer = Object.assign(new EventTarget(), {
    timestampOffset: 0,
    buffered: {
      get length() {
        return ranges.length;
      },
      start: (index: number) => ranges[index]![0],
      end: (index: number) => ranges[index]![1],
    },
    appendBuffer: vi.fn(() => {
      ranges.push([buffer.timestampOffset, buffer.timestampOffset + 3.2]);
      buffer.dispatchEvent(new Event("updateend"));
    }),
    remove: vi.fn(() => {
      ranges.length = 0;
      buffer.dispatchEvent(new Event("updateend"));
    }),
  });
  const source = Object.assign(new EventTarget(), { readyState: "open", addSourceBuffer: () => buffer });
  const fail = vi.fn();
  const readPart = vi.fn((index: number, _signal: AbortSignal) =>
    index < 3 ? Promise.resolve(new ArrayBuffer(12)) : new Promise<ArrayBuffer>(() => {}),
  );
  const stop = attachMediaParts(
    media as unknown as HTMLMediaElement,
    source as unknown as MediaSource,
    "video/mp4",
    { size: 210000000, etag: "v1", duration: 300, partSeconds: 3.2, hasAudio: true, readPart },
    fail,
  );
  await Promise.resolve();
  expect(readPart).toHaveBeenCalledTimes(1);
  media.paused = false;
  media.dispatchEvent(new Event("play"));
  await vi.waitFor(() => expect(buffer.appendBuffer).toHaveBeenCalledTimes(3));
  expect(readPart).toHaveBeenCalledTimes(3);
  media.currentTime = 121;
  media.dispatchEvent(new Event("seeking"));
  expect(buffer.remove).toHaveBeenCalledTimes(1);
  media.currentTime = 209;
  media.dispatchEvent(new Event("seeking"));
  expect(readPart.mock.calls.map(([index]) => index)).toEqual([0, 1, 2, 37, 38, 65, 66]);
  expect(readPart.mock.calls[3]?.[1].aborted).toBe(true);
  expect(readPart.mock.calls[4]?.[1].aborted).toBe(true);
  stop();
  expect(readPart.mock.calls[5]?.[1].aborted).toBe(true);
  expect(readPart.mock.calls[6]?.[1].aborted).toBe(true);
  media.dispatchEvent(new Event("timeupdate"));
  expect(readPart).toHaveBeenCalledTimes(7);
  expect(fail).not.toHaveBeenCalled();
});

it("moves the append window in either direction without crossing its previous limits", async () => {
  const media = Object.assign(new EventTarget(), { paused: true, currentTime: 0 });
  let start = 0;
  let end = Infinity;
  let appended = false;
  const buffer = Object.assign(new EventTarget(), {
    buffered: {
      get length() {
        return appended ? 1 : 0;
      },
      start: () => start,
      end: () => end,
    },
    appendBuffer: vi.fn(() => {
      appended = true;
      buffer.dispatchEvent(new Event("updateend"));
    }),
    remove: () => {
      appended = false;
      buffer.dispatchEvent(new Event("updateend"));
    },
  });
  Object.defineProperties(buffer, {
    appendWindowStart: {
      set(value: number) {
        if (value >= end) throw new TypeError();
        start = value;
      },
    },
    appendWindowEnd: {
      set(value: number) {
        if (value <= start) throw new TypeError();
        end = value;
      },
    },
  });
  const source = Object.assign(new EventTarget(), { readyState: "open", addSourceBuffer: () => buffer });
  const fail = vi.fn();
  const stop = attachMediaParts(
    media as unknown as HTMLMediaElement,
    source as unknown as MediaSource,
    "video/mp4",
    {
      size: 50000000,
      etag: "v1",
      duration: 60,
      partSeconds: 3.2,
      hasAudio: false,
      readPart: async () => new ArrayBuffer(4),
    },
    fail,
  );
  await vi.waitFor(() => expect(buffer.appendBuffer).toHaveBeenCalledOnce());
  for (const time of [38.4, 6.4]) {
    media.currentTime = time + 0.1;
    media.dispatchEvent(new Event("seeking"));
    await vi.waitFor(() => expect(start).toBeCloseTo(time - 0.001));
    expect(fail).not.toHaveBeenCalled();
    expect(end).toBeCloseTo(time + 3.201);
  }
  expect(buffer.appendBuffer).toHaveBeenCalledTimes(3);
  stop();
});

it("reuses a recent part cache when a seek returns to a discarded buffer range", async () => {
  const media = Object.assign(new EventTarget(), { paused: true, currentTime: 0 });
  const ranges: [number, number][] = [];
  const buffer = Object.assign(new EventTarget(), {
    timestampOffset: 0,
    buffered: {
      get length() {
        return ranges.length;
      },
      start: (index: number) => ranges[index]![0],
      end: (index: number) => ranges[index]![1],
    },
    appendBuffer: vi.fn(() => {
      ranges.push([buffer.timestampOffset, buffer.timestampOffset + 3.2]);
      buffer.dispatchEvent(new Event("updateend"));
    }),
    remove: vi.fn(() => {
      ranges.length = 0;
      buffer.dispatchEvent(new Event("updateend"));
    }),
  });
  const source = Object.assign(new EventTarget(), { readyState: "open", addSourceBuffer: () => buffer });
  const readPart = vi.fn((index: number) => Promise.resolve(new ArrayBuffer(index + 1)));
  const stop = attachMediaParts(
    media as unknown as HTMLMediaElement,
    source as unknown as MediaSource,
    "video/mp4",
    { size: 210000000, etag: "v1", duration: 32, partSeconds: 3.2, hasAudio: true, readPart },
    vi.fn(),
  );
  await vi.waitFor(() => expect(buffer.appendBuffer).toHaveBeenCalledTimes(1));
  media.paused = false;
  media.currentTime = 10;
  media.dispatchEvent(new Event("seeking"));
  expect(readPart.mock.calls.map(([index]) => index)).toEqual([0, 3, 4]);
  media.currentTime = 0;
  media.dispatchEvent(new Event("seeking"));
  await vi.waitFor(() => expect(buffer.appendBuffer).toHaveBeenCalledTimes(2));
  expect(readPart.mock.calls.map(([index]) => index)).toEqual([0, 3, 4, 1, 2]);
  expect(readPart.mock.calls.filter(([index]) => index === 0)).toHaveLength(1);
  stop();
});

it("drains the last frames again when trimming an ended source reopens it", () => {
  const media = Object.assign(new EventTarget(), { paused: false, currentTime: 6.5 });
  let start = 0;
  const buffer = Object.assign(new EventTarget(), {
    buffered: { length: 1, start: () => start, end: () => 12.8 },
    remove: (_from: number, until: number) => {
      start = until;
      source.readyState = "open";
      buffer.dispatchEvent(new Event("updateend"));
    },
  });
  const source = Object.assign(new EventTarget(), {
    readyState: "open",
    addSourceBuffer: () => buffer,
    endOfStream: vi.fn(() => {
      source.readyState = "ended";
    }),
  });
  const stop = attachMediaParts(
    media as unknown as HTMLMediaElement,
    source as unknown as MediaSource,
    "video/mp4",
    { size: 123, etag: "v1", duration: 12.8, partSeconds: 3.2, hasAudio: true, readPart: vi.fn() },
    vi.fn(),
  );
  expect(source.readyState).toBe("ended");
  media.currentTime = 10;
  media.dispatchEvent(new Event("timeupdate"));
  expect(source.readyState).toBe("ended");
  expect(source.endOfStream).toHaveBeenCalledTimes(2);
  stop();
});

it("reuses cached preview parts and gives both read slots back to playback on a distant seek", async () => {
  const media = Object.assign(new EventTarget(), { paused: true, currentTime: 0 }) as unknown as HTMLMediaElement & {
    previewParts?: import("./media-playback.ts").VideoPreviewParts;
  };
  const buffer = Object.assign(new EventTarget(), {
    buffered: { length: 0 },
    appendBuffer: vi.fn(),
  });
  const source = Object.assign(new EventTarget(), { readyState: "open", addSourceBuffer: () => buffer });
  const fail = vi.fn();
  const first = new ArrayBuffer(10);
  const readPart = vi.fn((index: number, _signal: AbortSignal) =>
    index === 0 ? Promise.resolve(first) : new Promise<ArrayBuffer>(() => {}),
  );
  const stop = attachMediaParts(
    media,
    source as unknown as MediaSource,
    "video/mp4",
    { size: 123, etag: "v1", duration: 120, partSeconds: 3.2, hasAudio: false, readPart },
    fail,
  );
  const signal = new AbortController().signal;
  await vi.waitFor(() => expect(buffer.appendBuffer).toHaveBeenCalledOnce());
  expect(await media.previewParts?.read(0, signal)).toBe(first);
  expect(readPart).toHaveBeenCalledOnce();
  void media.previewParts?.read(8, signal);
  media.currentTime = 64;
  Object.defineProperty(media, "paused", { value: false });
  media.dispatchEvent(new Event("seeking"));
  expect(readPart.mock.calls[1]?.[1].aborted).toBe(true);
  expect(await media.previewParts?.read(20, signal)).toBeUndefined();
  expect(readPart.mock.calls.map(([index]) => index)).toEqual([0, 8, 20, 21]);
  stop();
  expect(media.previewParts).toBeUndefined();
  expect(fail).not.toHaveBeenCalled();
});
