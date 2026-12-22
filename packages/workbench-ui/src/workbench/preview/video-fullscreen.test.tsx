// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import MediaPreview from "./MediaPreview.tsx";
import { createVideoFullscreenRequest, exitFullscreen, fullscreenElement } from "./video-fullscreen.ts";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function player() {
  const doc = document.implementation.createHTMLDocument();
  // Detached happy-dom documents default to hidden.
  Object.defineProperty(doc, "hidden", { value: false });
  const stage = doc.createElement("section");
  const video = doc.createElement("video");
  doc.body.append(stage);
  stage.append(video);
  const lifetime = new AbortController();
  const fallback = vi.fn();
  const enter = createVideoFullscreenRequest(stage, video, lifetime.signal, fallback);
  return { doc, stage, video, lifetime, fallback, enter };
}

it("deduplicates a stalled request, falls back once and ignores its late rejection", async () => {
  vi.useFakeTimers();
  const { stage, enter, fallback, lifetime } = player();
  let reject!: (error: Error) => void;
  stage.requestFullscreen = vi.fn(
    () =>
      new Promise<void>((_, rejectRequest) => {
        reject = rejectRequest;
      }),
  );
  enter();
  enter();
  expect(stage.requestFullscreen).toHaveBeenCalledOnce();
  expect(fallback).not.toHaveBeenCalled();
  vi.runOnlyPendingTimers();
  expect(fallback).toHaveBeenCalledOnce();
  reject(new Error("denied"));
  await Promise.resolve();
  expect(fallback).toHaveBeenCalledOnce();
  stage.requestFullscreen = vi.fn(() => new Promise<void>(() => {}));
  enter();
  lifetime.abort();
  vi.runOnlyPendingTimers();
  expect(fallback).toHaveBeenCalledOnce();
});

it("does not reopen a preview after quickly exiting fullscreen or changing players", () => {
  vi.useFakeTimers();
  const { doc, stage, enter, fallback } = player();
  stage.requestFullscreen = vi.fn(() => new Promise<void>(() => {}));
  enter();
  expect(stage.requestFullscreen).toHaveBeenCalledOnce();
  Object.defineProperty(doc, "fullscreenElement", { configurable: true, value: stage });
  doc.dispatchEvent(new Event("fullscreenchange"));
  Reflect.deleteProperty(doc, "fullscreenElement");
  doc.dispatchEvent(new Event("fullscreenchange"));
  vi.runOnlyPendingTimers();
  expect(fallback).not.toHaveBeenCalled();
  enter();
  stage.remove();
  vi.runOnlyPendingTimers();
  expect(fallback).not.toHaveBeenCalled();
});

it("uses WebKit entry and exit when standard fullscreen is disabled", async () => {
  const { doc, stage, enter, fallback } = player();
  const exit = vi.fn();
  Object.defineProperties(doc, {
    fullscreenEnabled: { value: false },
    webkitFullscreenEnabled: { value: true },
    webkitExitFullscreen: { value: exit },
  });
  stage.requestFullscreen = vi.fn();
  Object.defineProperty(stage, "webkitRequestFullscreen", {
    value: () => {
      Object.defineProperty(doc, "webkitFullscreenElement", { value: stage });
      doc.dispatchEvent(new Event("webkitfullscreenchange"));
    },
  });
  enter();
  expect(stage.requestFullscreen).not.toHaveBeenCalled();
  expect(fullscreenElement(doc)).toBe(stage);
  await exitFullscreen(doc);
  expect(exit).toHaveBeenCalledOnce();
  expect(fallback).not.toHaveBeenCalled();
});

function renderPlayer() {
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <MediaPreview name="Demo" kind="video" streamUrl="data:video/mp4;base64,AAAA" hasAudioHint={false} />
    </I18nProvider>,
  );
  const stage = view.container.querySelector<HTMLElement>(".preview-video-shell")!;
  const video = stage.querySelector("video")!;
  return { stage, video };
}

it("uses the same video in the window after denial, including double-click, F and Escape", async () => {
  const { stage, video } = renderPlayer();
  video.currentTime = 5;
  stage.requestFullscreen = vi.fn().mockRejectedValue(new Error("denied"));
  stage.showPopover = vi.fn();
  fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
  await waitFor(() => expect(stage.showPopover).toHaveBeenCalledOnce());
  expect(screen.getByRole("button", { name: "Exit fullscreen" })).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(stage.hasAttribute("popover")).toBe(false);
  fireEvent.doubleClick(video);
  await waitFor(() => expect(stage.showPopover).toHaveBeenCalledTimes(2));
  fireEvent.keyDown(stage, { key: "f", repeat: true });
  expect(stage.classList.contains("is-fullscreen")).toBe(true);
  fireEvent.keyDown(stage, { key: "f" });
  expect(stage.classList.contains("is-fullscreen")).toBe(false);
  expect(stage.querySelector("video")).toBe(video);
  expect(video.currentTime).toBe(5);
});

it("reports picture-in-picture failure, and ignores shortcuts until metadata is ready", async () => {
  const request = vi.fn().mockRejectedValue(new Error("denied"));
  Object.defineProperties(document, {
    pictureInPictureEnabled: { configurable: true, value: true },
    exitPictureInPicture: { configurable: true, value: vi.fn() },
  });
  Object.defineProperty(HTMLVideoElement.prototype, "requestPictureInPicture", { configurable: true, value: request });
  try {
    const { stage, video } = renderPlayer();
    const button = screen.getByRole("button", { name: "Picture in Picture" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.keyDown(stage, { key: "p" });
    expect(request).not.toHaveBeenCalled();
    Object.defineProperty(video, "readyState", { value: 4, configurable: true });
    fireEvent.loadedMetadata(video);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Picture in Picture"));
    expect(request).toHaveBeenCalledOnce();
    expect(button.getAttribute("aria-pressed")).toBe("false");
  } finally {
    Reflect.deleteProperty(document, "pictureInPictureEnabled");
    Reflect.deleteProperty(document, "exitPictureInPicture");
    Reflect.deleteProperty(HTMLVideoElement.prototype, "requestPictureInPicture");
  }
});
