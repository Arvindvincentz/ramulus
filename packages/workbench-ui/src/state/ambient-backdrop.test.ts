import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mobileTopBarFloats } from "../shell/MobileShell.tsx";
import {
  clearWorkbenchCustomBackdrop,
  isAmbientBackdropPreset,
  loadWorkbenchCustomBackdrop,
  MAX_WORKBENCH_BACKDROP_BYTES,
  resetWorkbenchBackdropMemoryForTest,
  saveWorkbenchCustomBackdrop,
  useWorkbenchCustomBackdropUrl,
} from "./ambient-backdrop.ts";

describe("ambient backdrop storage & mobile floating header routing", () => {
  const revisionKey = "ramulus.workbench.backdrop.revision";

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem(revisionKey);
    await clearWorkbenchCustomBackdrop();
    resetWorkbenchBackdropMemoryForTest();
  });

  it("validates preset names and persists/clears custom wallpaper blobs safely", async () => {
    expect(isAmbientBackdropPreset("palette")).toBe(true);
    expect(isAmbientBackdropPreset("aurora")).toBe(true);
    expect(isAmbientBackdropPreset("custom")).toBe(true);
    expect(isAmbientBackdropPreset("none")).toBe(true);
    expect(isAmbientBackdropPreset("neon")).toBe(false);
    expect(isAmbientBackdropPreset(null)).toBe(false);

    const blob = new Blob(["fake-image"], { type: "image/png" });
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    try {
      await saveWorkbenchCustomBackdrop(blob);
      decode.mockRejectedValueOnce(new Error("Corrupt image"));
      await expect(saveWorkbenchCustomBackdrop(new Blob(["broken"], { type: "image/jpeg" }))).rejects.toThrow(
        "Corrupt image",
      );
      await expect(saveWorkbenchCustomBackdrop(new Blob(["text"], { type: "text/plain" }))).rejects.toThrow();
    } finally {
      decode.mockRestore();
    }
    const loaded = await loadWorkbenchCustomBackdrop();
    expect(loaded).not.toBeNull();
    expect(loaded?.size).toBe(blob.size);

    await clearWorkbenchCustomBackdrop();
    expect(await loadWorkbenchCustomBackdrop()).toBeNull();

    const oversized = new Blob([new Uint8Array(MAX_WORKBENCH_BACKDROP_BYTES + 1)], { type: "image/png" });
    await expect(saveWorkbenchCustomBackdrop(oversized)).rejects.toThrow(/12 MiB/i);
  });

  it("discards stale photo URLs on remote changes, including changes while unsubscribed", async () => {
    // Simulate an empty backing store after another document removed the saved photo.
    vi.stubGlobal("indexedDB", undefined);
    vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const photo = new Blob(["image"], { type: "image/png" });
    const active = renderHook(useWorkbenchCustomBackdropUrl);
    await act(async () => {
      await saveWorkbenchCustomBackdrop(photo);
    });
    const url = active.result.current;
    expect(url).toBeTruthy();
    act(() => {
      localStorage.setItem(revisionKey, "remote-1");
      window.dispatchEvent(new StorageEvent("storage", { key: revisionKey, newValue: "remote-1" }));
    });
    await waitFor(() => expect(active.result.current).toBeNull());
    expect(revoke).toHaveBeenCalledWith(url);
    active.unmount();

    await saveWorkbenchCustomBackdrop(photo);
    localStorage.setItem(revisionKey, "remote-2");
    const resumed = renderHook(useWorkbenchCustomBackdropUrl);
    await waitFor(() => expect(resumed.result.current).toBeNull());
    expect(await loadWorkbenchCustomBackdrop()).toBeNull();
  });

  it("floats mobile Liquid Glass topbar over scrollable Hub, Conversation, New Agent & Companion views but stays in flow for toolbars/splits", () => {
    expect(mobileTopBarFloats("hub", "workbench", null, false)).toBe(true);
    expect(mobileTopBarFloats("hub", "create", null, false)).toBe(true);
    expect(mobileTopBarFloats("hub", "more", null, false)).toBe(true);
    expect(mobileTopBarFloats("hub", "companion", null, false)).toBe(true);
    expect(mobileTopBarFloats("hub", "companion", "companion-talk:p1", true)).toBe(false);
    expect(mobileTopBarFloats("hub", "computer", null, false)).toBe(true);

    expect(mobileTopBarFloats("detail", "workbench", "agent:a1", false)).toBe(true);
    expect(mobileTopBarFloats("detail", "workbench", "new:1", false)).toBe(true);
    expect(mobileTopBarFloats("detail", "companion", "companion-talk:p1", false)).toBe(true);
    expect(mobileTopBarFloats("detail", "companion", "companion-empty:p1", false)).toBe(true);

    expect(mobileTopBarFloats("detail", "workbench", "agent:a1", true)).toBe(false);
    expect(mobileTopBarFloats("detail", "workbench", "file:ws1:src/a.ts", false)).toBe(false);
    expect(mobileTopBarFloats("detail", "workbench", "term:t1", false)).toBe(false);
    expect(mobileTopBarFloats("detail", "computer", "computer:c1", false)).toBe(false);
    expect(mobileTopBarFloats("detail", "more", "plans:overview", false)).toBe(false);
  });
});
