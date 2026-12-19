import { expect, it, vi } from "vitest";
import { attachMediaParts } from "./media-playback.ts";

it("loads one paused part, limits prefetch, aborts stale seeks and stops on unmount", async () => {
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
  expect(readPart.mock.calls.map(([index]) => index)).toEqual([0, 1, 2, 37, 65]);
  expect(readPart.mock.calls[3]?.[1].aborted).toBe(true);
  stop();
  expect(readPart.mock.calls[4]?.[1].aborted).toBe(true);
  media.dispatchEvent(new Event("timeupdate"));
  expect(readPart).toHaveBeenCalledTimes(5);
  expect(fail).not.toHaveBeenCalled();
});
