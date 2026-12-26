import { EventEmitter } from "node:events";
import type { NativeImage, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { BrowserScreencast, type BrowserSurface } from "./browser-screencast.ts";

const options = { quality: 78, maxWidth: 1440, maxHeight: 900 };
const image = () => ({
  getSize: () => ({ width: 1280, height: 800 }),
  toJPEG: vi.fn(() => Buffer.from("frame")),
});

it("shares one offscreen paint and one JPEG encode, then restores the remaining viewer's rate", () => {
  const wc = Object.assign(new EventEmitter(), {
    isOffscreen: () => true,
    isDestroyed: () => false,
    setFrameRate: vi.fn(),
    invalidate: vi.fn(),
    startPainting: vi.fn(),
    stopPainting: vi.fn(),
  });
  const source = new BrowserScreencast(wc as unknown as WebContents);
  const encoded: Buffer[] = [];
  const limits: (number | null)[] = [];
  const add = () =>
    source.subscribe(
      (surface, limit) => {
        limits.push(limit);
        encoded.push(surface.jpeg({ ...options }));
      },
      options,
      () => false,
      vi.fn(),
    );
  const a = add();
  const b = add();
  a.setRate(90);
  b.setRate(120);
  const jpeg = image();
  wc.emit("paint", {}, {}, jpeg);
  expect(encoded).toHaveLength(2);
  expect(encoded[0]).toBe(encoded[1]);
  expect(jpeg.toJPEG).toHaveBeenCalledOnce();
  expect(wc.startPainting).toHaveBeenCalledOnce();
  expect(limits).toEqual([90, null]);
  b.close();
  wc.emit("paint", {}, {}, image());
  expect(limits).toEqual([90, null, null]);
  b.setRate(120);
  expect(wc.stopPainting).not.toHaveBeenCalled();
  a.close();
  expect(wc.setFrameRate.mock.calls.flat()).toEqual([60, 90, 120, 90, 60]);
  expect(wc.stopPainting).toHaveBeenCalledOnce();
  expect(wc.listenerCount("paint")).toBe(0);
});

it("restores the current offscreen rate once after a burst, even if input preceded negotiation", () => {
  vi.useFakeTimers();
  try {
    const wc = Object.assign(new EventEmitter(), {
      isOffscreen: () => true,
      isDestroyed: () => false,
      setFrameRate: vi.fn(),
      invalidate: vi.fn(),
      startPainting: vi.fn(),
      stopPainting: vi.fn(),
    });
    const source = new BrowserScreencast(wc as unknown as WebContents);
    const add = () => source.subscribe(vi.fn(), options, () => false, vi.fn());
    const first = add();
    source.afterInput("pointer_move");
    expect(vi.getTimerCount()).toBe(0);
    first.setRate(90);
    vi.advanceTimersByTime(200);
    expect(wc.setFrameRate.mock.calls.flat()).toEqual([60, 90, 90]);

    const fast = add();
    fast.setRate(120);
    wc.setFrameRate.mockClear();
    for (let i = 0; i < 10; i++) {
      source.afterInput("pointer_move");
      vi.advanceTimersByTime(50);
    }
    expect(wc.setFrameRate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    fast.close();
    vi.advanceTimersByTime(500);
    expect(wc.setFrameRate.mock.calls.flat()).toEqual([90, 90]);

    source.afterInput("wheel");
    vi.advanceTimersByTime(100);
    source.afterInput("wheel");
    expect(vi.getTimerCount()).toBe(2);
    wc.setFrameRate.mockClear();
    vi.advanceTimersByTime(800);
    expect(wc.setFrameRate.mock.calls.flat()).toEqual([90]);
    vi.advanceTimersByTime(100);
    expect(wc.setFrameRate.mock.calls.flat()).toEqual([90, 90]);

    source.afterInput("wheel");
    first.setRate(60);
    vi.advanceTimersByTime(1000);
    expect(wc.setFrameRate).toHaveBeenLastCalledWith(60);
    first.setRate(120);
    source.afterInput("wheel");
    first.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(500);
    expect(wc.setFrameRate).toHaveBeenLastCalledWith(60);
  } finally {
    vi.useRealTimers();
  }
});

function guest() {
  let attached = false;
  const debug = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach: vi.fn(() => {
      attached = true;
    }),
    detach: vi.fn(() => {
      attached = false;
      debug.emit("detach");
    }),
    sendCommand: vi.fn(async (_method: string, _data?: unknown) => ({})),
  });
  const wc = {
    debugger: debug,
    isOffscreen: () => false,
    isDestroyed: () => false,
    getURL: () => "https://example.test",
    beginFrameSubscription: vi.fn<(dirty: boolean, paint: (img: NativeImage) => void) => void>(),
    endFrameSubscription: vi.fn(),
  };
  return { debug, wc, source: new BrowserScreencast(wc as unknown as WebContents) };
}

it("acknowledges one guest stream, reports CSS coordinates and ignores child targets", () => {
  const { debug, source } = guest();
  const receive = vi.fn<(surface: BrowserSurface) => void>();
  const sub = source.subscribe(receive, options, () => false, vi.fn());
  sub.setRate(120);
  source.afterInput("pointer_move");
  const frame = {
    data: Buffer.from("jpeg").toString("base64"),
    metadata: { deviceWidth: 1280, deviceHeight: 800 },
    sessionId: 4,
  };
  debug.emit("message", {}, "Page.screencastFrame", frame, "child");
  debug.emit("message", {}, "Page.screencastFrame", frame);
  expect(receive).toHaveBeenCalledOnce();
  const surface = receive.mock.calls[0]?.[0];
  expect(surface).toMatchObject({ width: 1280, height: 800 });
  expect(surface?.jpeg(options).toString()).toBe("jpeg");
  expect(debug.sendCommand).toHaveBeenLastCalledWith("Page.screencastFrameAck", { sessionId: 4 });
  sub.close();
  expect(debug.sendCommand).toHaveBeenLastCalledWith("Page.stopScreencast");
  expect(debug.detach).toHaveBeenCalledOnce();
  expect(debug.listenerCount("message")).toBe(0);
});

it("falls back to whole frames if DevTools disconnects and leaves an external attachment in place", () => {
  const { debug, wc, source } = guest();
  const receive = vi.fn();
  const sub = source.subscribe(receive, options, () => false, vi.fn());
  debug.detach();
  expect(wc.beginFrameSubscription).toHaveBeenCalledWith(false, expect.any(Function));
  wc.beginFrameSubscription.mock.calls[0]?.[1](image() as unknown as NativeImage);
  expect(receive).toHaveBeenCalledOnce();
  sub.close();
  expect(wc.endFrameSubscription).toHaveBeenCalledOnce();
  debug.attach();
  const other = source.subscribe(receive, options, () => false, vi.fn());
  other.close();
  expect(debug.isAttached()).toBe(true);
  expect(wc.endFrameSubscription).toHaveBeenCalledTimes(2);
});

it.each(["rate", "dimensions", "detach"])(
  "moves one offscreen screencast to native paints after %s changes",
  async (cause) => {
    vi.useFakeTimers();
    try {
      const { debug, wc } = guest();
      const page = Object.assign(new EventEmitter(), wc, {
        isOffscreen: () => true,
        setFrameRate: vi.fn(),
        invalidate: vi.fn(),
        startPainting: vi.fn(),
        stopPainting: vi.fn(),
      });
      const source = new BrowserScreencast(page as unknown as WebContents);
      const receive = vi.fn();
      const first = source.subscribe(receive, options, () => false, vi.fn());
      expect(source.usingDebugger).toBe(true);
      expect(page.startPainting).not.toHaveBeenCalled();
      const next = source.subscribe(
        vi.fn(),
        cause === "dimensions" ? { ...options, maxWidth: 640 } : options,
        () => false,
        vi.fn(),
      );
      if (cause === "rate") first.setRate(120);
      if (cause === "detach") debug.detach();
      expect(page.startPainting).toHaveBeenCalledOnce();
      expect(debug.listenerCount("message")).toBe(0);
      expect(source.usingDebugger).toBe(false);
      first.setRate(60);
      await vi.advanceTimersByTimeAsync(500);
      first.setRate(120);
      await vi.advanceTimersByTimeAsync(2000);
      expect(source.usingDebugger).toBe(false);
      expect(page.startPainting).toHaveBeenCalledOnce();
      expect(page.setFrameRate).toHaveBeenLastCalledWith(120);
      page.emit("paint", {}, {}, image());
      expect(receive).toHaveBeenCalledOnce();
      first.close();
      expect(page.stopPainting).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(source.usingDebugger).toBe(cause !== "detach");
      if (cause !== "detach") {
        expect(page.stopPainting).toHaveBeenCalledOnce();
        expect(debug.sendCommand).toHaveBeenLastCalledWith(
          "Page.startScreencast",
          expect.objectContaining({ maxWidth: cause === "dimensions" ? 640 : 1440 }),
        );
        next.setRate(120);
        next.setRate(60);
      }
      next.close();
      await vi.advanceTimersByTimeAsync(2000);
      expect(page.stopPainting).toHaveBeenCalledTimes(cause === "detach" ? 1 : 2);
      expect(page.listenerCount("paint")).toBe(0);
      expect(debug.listenerCount("message")).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);
