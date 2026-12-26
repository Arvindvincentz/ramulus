import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useMediaPicker } from "./use-media-picker.ts";

afterEach(cleanup);

function setup(nativePick: (mode: "camera" | "photos") => Promise<File[]>) {
  const onFiles = vi.fn();
  const onError = vi.fn();
  const view = renderHook(
    (target: string) =>
      useMediaPicker({
        target,
        nativePick,
        onFiles,
        onError,
        env: { os: "ios", runtime: "capacitor-ios" },
      }),
    { initialProps: "first" },
  );
  return { ...view, onFiles, onError };
}

it("separates denial, failure, cancellation and successful delivery in the original draft", async () => {
  const file = new File(["test"], "photo.jpg");
  const denied = new DOMException("", "NotAllowedError");
  const nativePick = vi
    .fn()
    .mockRejectedValueOnce(denied)
    .mockRejectedValueOnce(denied)
    .mockRejectedValueOnce(new Error("private plugin detail"))
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([file]);
  const { result, onFiles, onError } = setup(nativePick);
  await result.current("camera", null);
  await result.current("photos", null);
  await result.current("camera", null);
  await result.current("photos", null);
  await result.current("camera", null);
  expect(onError.mock.calls).toEqual([["media.cameraDenied"], ["media.photosDenied"], ["media.pickFailed"]]);
  expect(onFiles).toHaveBeenCalledExactlyOnceWith([file]);
});

it("drops late photos and errors on a conversation switch or unmount", async () => {
  const { result, rerender, unmount, onFiles, onError } = setup(
    vi
      .fn()
      .mockResolvedValueOnce([new File(["test"], "photo.jpg")])
      .mockRejectedValueOnce(new Error()),
  );
  const capture = result.current("camera", null);
  rerender("second");
  await capture;
  const selection = result.current("photos", null);
  unmount();
  await selection;
  expect(onFiles).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});
