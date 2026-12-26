import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { finalizeFileInputSelection, isHeicImageFile, triggerPwaFilePicker } from "./pwa-file-picker.ts";

const stylesDir = resolve(import.meta.dirname, "../../styles");
const workbenchDir = resolve(import.meta.dirname, "..");
const companionDir = resolve(import.meta.dirname, "../../companion");

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("PWA & iPadOS file/image picker hardening", () => {
  it("positions visually-hidden file input near the anchor and blurs focused editors on iPadOS", () => {
    vi.stubGlobal("innerWidth", 1180);
    vi.stubGlobal("innerHeight", 820);

    const editor = document.createElement("textarea");
    const anchor = document.createElement("button");
    Object.defineProperty(anchor, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(360, 740, 34, 34),
    });
    const input = document.createElement("input");
    input.type = "file";
    input.className = "rm-file-input";
    document.body.append(editor, anchor, input);
    editor.focus();
    expect(document.activeElement).toBe(editor);

    const clickSpy = vi.spyOn(input, "click").mockImplementation(() => {});
    triggerPwaFilePicker(input, {
      anchor,
      os: "ipados",
      runtime: "pwa-standalone",
      mode: "photos",
      onFiles: vi.fn(),
    });

    expect(document.activeElement).not.toBe(editor);
    expect(input.style.left).toBe("377px");
    expect(input.style.top).toBe("757px");
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it("spawns and cleans up a fresh ephemeral camera input on iPadOS standalone PWA", () => {
    vi.useFakeTimers();
    const staleInput = document.createElement("input");
    staleInput.type = "file";
    staleInput.setAttribute("capture", "environment");
    document.body.appendChild(staleInput);
    const staleClick = vi.spyOn(staleInput, "click").mockImplementation(() => {});

    const onFiles = vi.fn();
    let spawnedInput: HTMLInputElement | null = null;
    const origClick = HTMLInputElement.prototype.click;
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      if (this !== staleInput) spawnedInput = this;
      else origClick.call(this);
    });

    triggerPwaFilePicker(staleInput, {
      os: "ipados",
      runtime: "pwa-standalone",
      mode: "camera",
      onFiles,
    });

    expect(staleClick).not.toHaveBeenCalled();
    expect(spawnedInput).not.toBeNull();
    expect(spawnedInput!.getAttribute("capture")).toBe("environment");
    expect(spawnedInput!.className).toBe("rm-file-input");
    expect(document.body.contains(spawnedInput!)).toBe(true);

    // The permission sheet can return focus well before the shutter is pressed.
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(5000);
    expect(spawnedInput!.isConnected).toBe(true);

    const photo = new File([new Uint8Array([1, 2, 3])], "ipad-shot.jpg", { type: "image/jpeg" });
    Object.defineProperty(spawnedInput!, "files", { configurable: true, value: [photo] });
    spawnedInput!.dispatchEvent(new Event("change"));

    expect(onFiles).toHaveBeenCalledWith([photo]);
    expect(document.body.contains(spawnedInput!)).toBe(false);
  });

  it("retires an unanswered iPhone camera picker on the next attempt, cancel or navigation", () => {
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const onFiles = vi.fn();
    const open = () => {
      triggerPwaFilePicker(null, { os: "ios", runtime: "pwa-standalone", mode: "camera", onFiles });
      return document.querySelector<HTMLInputElement>("input[capture]")!;
    };
    const first = open();
    const second = open();
    expect(first.isConnected).toBe(false);
    Object.defineProperty(first, "files", { value: [new File(["x"], "old.jpg")] });
    first.dispatchEvent(new Event("change"));
    second.dispatchEvent(new Event("cancel"));
    expect(second.isConnected).toBe(false);
    const third = open();
    window.dispatchEvent(new Event("pagehide"));
    expect(third.isConnected).toBe(false);
    expect(onFiles).not.toHaveBeenCalled();
  });

  it("clears input value and blurs the file input on selection", () => {
    const input = document.createElement("input");
    input.type = "file";
    document.body.appendChild(input);
    const blurSpy = vi.spyOn(input, "blur");
    const sample = new File([new Uint8Array([1])], "pic.png", { type: "image/png" });
    Object.defineProperty(input, "files", { configurable: true, value: [sample] });

    const picked = finalizeFileInputSelection(input);
    expect(picked).toEqual([sample]);
    expect(blurSpy).toHaveBeenCalledTimes(1);
  });

  it("recognizes HEIC/HEIF image files by MIME or extension", () => {
    expect(isHeicImageFile(new File(["x"], "IMG_001.HEIC", { type: "" }))).toBe(true);
    expect(isHeicImageFile(new File(["x"], "IMG_001.heif", { type: "image/heif" }))).toBe(true);
    expect(isHeicImageFile(new File(["x"], "photo.png", { type: "image/png" }))).toBe(false);
  });

  it("ships eager .spin and .rm-file-input styles, clips .draft-img-veil inside .draft-image-open, and puts Photo Library first on touch", () => {
    const baseCss = readFileSync(resolve(stylesDir, "base.css"), "utf8");
    const threadCss = readFileSync(resolve(stylesDir, "thread.css"), "utf8");
    const richCss = readFileSync(resolve(stylesDir, "rich.css"), "utf8");
    const composerTsx = readFileSync(resolve(workbenchDir, "Composer.tsx"), "utf8");
    const companionComposerTsx = readFileSync(resolve(companionDir, "CompanionComposer.tsx"), "utf8");

    expect(baseCss).toMatch(/^\.spin\s*\{/m);
    expect(baseCss).toMatch(/^\.rm-file-input\s*\{/m);
    expect(threadCss).toMatch(/\.draft-image-open\s*\{[^}]*position:\s*relative;/);
    expect(richCss).toMatch(/\.draft-img-veil\s*\{[^}]*border-radius:\s*inherit;/);

    // Photo library comes before Camera in both Workbench and Companion touch attach menus (especially important on iPad landscape).
    expect(composerTsx.indexOf('t("comp.attachPhotos")')).toBeGreaterThan(-1);
    expect(composerTsx.indexOf('t("comp.attachPhotos")')).toBeLessThan(composerTsx.indexOf('t("comp.attachCamera")'));
    expect(companionComposerTsx.indexOf('t("comp.attachPhotos")')).toBeGreaterThan(-1);
    expect(companionComposerTsx.indexOf('t("comp.attachPhotos")')).toBeLessThan(
      companionComposerTsx.indexOf('t("comp.attachCamera")'),
    );
  });
});
