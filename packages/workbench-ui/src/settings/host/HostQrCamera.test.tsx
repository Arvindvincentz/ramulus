import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import * as qr from "../../ui/qr-decode.ts";
import { HostQrCameraViewfinder, useHostQrCamera } from "./HostQrCamera.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const i18n = createI18n("en");

function Scanner(options: Parameters<typeof useHostQrCamera>[0]) {
  const camera = useHostQrCamera(options);
  return (
    <I18nProvider i18n={i18n}>
      {camera.state ? (
        <HostQrCameraViewfinder camera={camera} />
      ) : (
        <button type="button" disabled={camera.scanning} onClick={() => void camera.start()}>
          Scan
        </button>
      )}
    </I18nProvider>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function source() {
  const track = Object.assign(new EventTarget(), { readyState: "live", muted: false, stop: vi.fn() });
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  return { track, stream };
}

function setup(nativeScan?: () => Promise<string | null>) {
  vi.useFakeTimers();
  const { track, stream } = source();
  const getUserMedia = vi.fn().mockResolvedValue(stream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.spyOn(HTMLMediaElement.prototype, "srcObject", "set").mockImplementation(function (this: HTMLMediaElement, value) {
    Object.defineProperty(this, "srcObject", { value, writable: true });
  });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const decode = vi.spyOn(qr, "decodeQrFromVideoFrame").mockResolvedValue(null);
  const onScan = vi.fn();
  const view = render(<Scanner enabled onScan={onScan} nativeScan={nativeScan} />);
  return { track, stream, getUserMedia, play, decode, onScan, ...view };
}

const tap = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const video = () => document.querySelector("video")!;

function firstFrame() {
  Object.defineProperties(video(), {
    readyState: { value: 2 },
    videoWidth: { value: 640 },
    videoHeight: { value: 480 },
    paused: { value: false },
  });
  fireEvent.playing(video());
}

it("mounts a cancellable preview during permission, binds on grant without an animation frame and scans the first frame", async () => {
  const { stream, track, getUserMedia, play, decode, onScan } = setup();
  const grant = deferred<typeof stream>();
  getUserMedia.mockReturnValueOnce(grant.promise);
  tap("Scan");
  expect(getUserMedia).toHaveBeenCalledWith({ video: { facingMode: { ideal: "environment" } }, audio: false });
  expect(screen.getByRole("status").textContent).toContain("Opening camera");
  const preview = video();
  await tick(15000);
  await act(async () => grant.resolve(stream));
  expect(video()).toBe(preview);
  expect(preview.srcObject).toBe(stream);
  expect(preview.muted && preview.playsInline).toBe(true);
  expect(play).toHaveBeenCalledOnce();
  expect(decode).not.toHaveBeenCalled();
  expect(document.querySelector(".host-cam-reticle")).toBeNull();
  decode.mockResolvedValueOnce("invite");
  firstFrame();
  expect(document.querySelector(".host-cam-reticle")).toBeTruthy();
  await tick(0);
  expect(onScan).toHaveBeenCalledExactlyOnceWith("invite");
  expect(track.stop).toHaveBeenCalledOnce();
  expect(preview.srcObject).toBeNull();
});

it("discards a late grant after cancel and stops the replacement stream when leaving the step", async () => {
  const { stream, track, getUserMedia, play, onScan, rerender } = setup();
  const stale = source();
  const first = deferred<typeof stream>();
  getUserMedia.mockReturnValueOnce(first.promise);
  tap("Scan");
  tap("Cancel");
  await act(async () => {
    tap("Scan");
  });
  await act(async () => first.resolve(stale.stream));
  expect(stale.track.stop).toHaveBeenCalledOnce();
  expect(play).toHaveBeenCalledOnce();
  expect(video().srcObject).toBe(stream);
  rerender(<Scanner enabled={false} onScan={onScan} />);
  expect(track.stop).toHaveBeenCalledOnce();
  expect(video()).toBeNull();
});

it("distinguishes permission denial from autoplay blocking and resumes the same stream on tap", async () => {
  const { stream, getUserMedia, play } = setup();
  const denied = new DOMException("Denied", "NotAllowedError");
  getUserMedia.mockRejectedValueOnce(denied);
  play.mockRejectedValueOnce(denied);
  await act(async () => {
    tap("Scan");
  });
  expect(screen.getByRole("alert").textContent).toContain("Allow camera access");
  await act(async () => {
    tap("Retry");
  });
  expect(video().srcObject).toBe(stream);
  await act(async () => {
    tap("Resume preview");
  });
  firstFrame();
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  expect(play).toHaveBeenCalledTimes(2);
  expect(document.querySelector(".host-cam-reticle")).toBeTruthy();
});

it("waits for visibility after a mobile prompt and resumes on unmute without reopening the camera", async () => {
  const { track, getUserMedia, play, decode } = setup();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await act(async () => {
    tap("Scan");
  });
  await tick(12000);
  expect(play).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  firstFrame();
  await tick(0);
  expect(decode).toHaveBeenCalledOnce();
  track.muted = true;
  act(() => {
    track.dispatchEvent(new Event("mute"));
  });
  await tick(1000);
  expect(decode).toHaveBeenCalledOnce();
  track.muted = false;
  await act(async () => {
    track.dispatchEvent(new Event("unmute"));
  });
  await tick(0);
  expect(decode).toHaveBeenCalledTimes(2);
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(play).toHaveBeenCalledTimes(2);
});

it("allows a retry for a missing first frame or an interrupted stream", async () => {
  const { track, getUserMedia } = setup();
  await act(async () => {
    tap("Scan");
  });
  await tick(8100);
  expect(track.stop).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert")).toBeTruthy();
  const replacement = source();
  getUserMedia.mockResolvedValueOnce(replacement.stream);
  await act(async () => {
    tap("Retry");
  });
  firstFrame();
  act(() => {
    replacement.track.dispatchEvent(new Event("ended"));
  });
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(replacement.track.stop).toHaveBeenCalledOnce();
  const pending = deferred<typeof replacement.stream>();
  getUserMedia.mockReturnValueOnce(pending.promise);
  tap("Retry");
  expect(document.querySelector(".host-cam-reticle")).toBeNull();
  expect(screen.getByRole("status")).toBeTruthy();
});

it("recovers playback when a system sheet returns focus without a visibility change", async () => {
  const { play, getUserMedia } = setup();
  await act(async () => {
    tap("Scan");
  });
  fireEvent.pause(video());
  expect(screen.getByRole("button", { name: "Resume preview" })).toBeTruthy();
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  firstFrame();
  expect(play).toHaveBeenCalledTimes(2);
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(document.querySelector(".host-cam-reticle")).toBeTruthy();
});

it("never overlaps slow decodes or delivers a QR result after the page closes", async () => {
  const { track, decode, onScan } = setup();
  const result = deferred<string>();
  decode.mockReturnValueOnce(result.promise);
  await act(async () => {
    tap("Scan");
  });
  firstFrame();
  await tick(1500);
  expect(decode).toHaveBeenCalledOnce();
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  await act(async () => result.resolve("stale"));
  expect(onScan).not.toHaveBeenCalled();
  expect(track.stop).toHaveBeenCalledOnce();
});

it("keeps a denied native scan on the native retry path without a second browser prompt", async () => {
  const nativeScan = vi
    .fn()
    .mockRejectedValueOnce(new DOMException("", "NotAllowedError"))
    .mockResolvedValueOnce("invite");
  const { getUserMedia, onScan } = setup(nativeScan);
  tap("Scan");
  await tick(0);
  expect(screen.getByRole("alert").textContent).toContain("app settings");
  tap("Retry");
  await tick(0);
  expect(onScan).toHaveBeenCalledExactlyOnceWith("invite");
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("ignores a pending native scan after leaving the pairing step", async () => {
  const result = deferred<string>();
  const nativeScan = vi.fn(() => result.promise);
  const { rerender, onScan, getUserMedia } = setup(nativeScan);
  tap("Scan");
  tap("Scan");
  expect(nativeScan).toHaveBeenCalledOnce();
  rerender(<Scanner enabled={false} onScan={onScan} nativeScan={nativeScan} />);
  await act(async () => result.resolve("invite"));
  expect(onScan).not.toHaveBeenCalled();
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("uses the browser camera when the native scanner is unavailable", async () => {
  const { getUserMedia, stream } = setup(async () => null);
  tap("Scan");
  await tick(0);
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(video().srcObject).toBe(stream);
});
