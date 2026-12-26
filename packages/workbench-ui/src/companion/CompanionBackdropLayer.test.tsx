import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CompanionBackdropLayer } from "./CompanionBackdropLayer.tsx";
import { useCompanionBackdrop } from "./companion-backdrop.ts";

const companionId = "backdrop-test";

afterEach(() => {
  cleanup();
  localStorage.removeItem(`ramulus.companion.backdrop.style.v1:${companionId}`);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("updates photo styles across views without reloading the image, and releases replaced wallpapers", async () => {
  vi.stubGlobal("indexedDB", undefined);
  vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
  const create = vi.spyOn(URL, "createObjectURL");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const controls = renderHook(() => useCompanionBackdrop(companionId, "custom"));
  const chat = render(<CompanionBackdropLayer companionId={companionId} preset="custom" />);
  const photo = chat.container.querySelector<HTMLElement>(".companion-backdrop-layer")!;
  const upload = (name: string) =>
    act(() => controls.result.current.setCustomImage(new Blob([name], { type: "image/jpeg" })));

  await upload("first");
  await waitFor(() => expect(photo.style.backgroundImage).toContain("blob:"));
  const original = photo.style.backgroundImage;
  const thumbnail = controls.result.current.customUrl;
  create.mockClear();
  revoke.mockClear();
  await act(async () => {
    controls.result.current.setStyle({ opacity: 0.45 });
    controls.result.current.setStyle({ blur: 0 });
  });
  expect(controls.result.current.customUrl).toBe(thumbnail);
  expect(photo.style.backgroundImage).toBe(original);
  expect(photo.style.getPropertyValue("--companion-bg-opacity")).toBe("0.45");
  expect(photo.style.getPropertyValue("--companion-bg-blur")).toBe("0px");
  expect(create).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();

  await upload("second");
  await waitFor(() => expect(photo.style.backgroundImage).not.toBe(original));
  expect(photo.style.backgroundImage).toContain("blob:");
  expect(revoke).toHaveBeenCalledWith(thumbnail);
  expect(photo.style.getPropertyValue("--companion-bg-opacity")).toBe("0.45");
  await act(() => controls.result.current.clearCustomImage());
  expect(photo.style.backgroundImage).toBe("");
  expect(controls.result.current.customUrl).toBeNull();
});
