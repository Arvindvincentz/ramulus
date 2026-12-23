import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { beginShellResize } from "../shell/resize-phase.ts";
import { BackdropPhoto, photoRaster } from "./BackdropPhoto.tsx";

const prefs = vi.hoisted(() => ({ backdropOpacity: 90, backdropBlur: 32 }));
const load = vi.hoisted(() => vi.fn(async () => new Blob(["photo"], { type: "image/jpeg" })));
vi.mock("../state/ui-store.ts", () => ({
  useUi: (selector: (state: { prefs: typeof prefs }) => unknown) => selector({ prefs }),
}));
vi.mock("../state/ambient-backdrop.ts", () => ({
  MAX_BACKDROP_BLUR: 40,
  loadWorkbenchCustomBackdrop: load,
  useWorkbenchCustomBackdropUrl: () => "blob:local",
}));

afterEach(() => {
  cleanup();
  prefs.backdropOpacity = 90;
  prefs.backdropBlur = 32;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  load.mockClear();
});

it("keeps blur proportional and rounds up both edges", () => {
  expect(photoRaster(1340, 980, 32)).toEqual({ width: 335, height: 245, blur: 8 });
  expect(photoRaster(501, 401, 8)).toEqual({ width: 251, height: 201, blur: 4 });
});

it("reuses the image while adjusting blur and redraws once when a resize settles", async () => {
  let width = 1340;
  const ctx = { filter: "none", clearRect: vi.fn(), drawImage: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(980);
  vi.stubGlobal(
    "Image",
    class {
      naturalWidth = 2400;
      naturalHeight = 1200;
      onload?: () => void;
      set src(_src: string) {
        this.onload?.();
      }
    },
  );
  let resize!: () => void;
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const view = render(<BackdropPhoto native={false} cacheBlur />);
  await waitFor(() => expect(ctx.drawImage).toHaveBeenCalledOnce());
  expect(ctx.filter).toBe("blur(8px)");
  const end = beginShellResize();
  try {
    width = 1010;
    resize();
    width = 940;
    resize();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
  } finally {
    act(end);
  }
  resize();
  expect(ctx.drawImage).toHaveBeenCalledTimes(2);
  expect(view.container.querySelector("canvas")?.width).toBe(235);
  prefs.backdropBlur = 20;
  view.rerender(<BackdropPhoto native={false} cacheBlur />);
  expect(load).toHaveBeenCalledOnce();
  expect(ctx.filter).toBe("blur(5px)");
  prefs.backdropOpacity = 0;
  view.rerender(<BackdropPhoto native={false} cacheBlur />);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(view.container.firstChild).toBeNull();
});

it("retains a native CSS fallback without canvas filters", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const { container } = render(<BackdropPhoto native={false} cacheBlur />);
  await waitFor(() => expect(container.querySelector("canvas")).toBeNull());
  expect(container.querySelector<HTMLElement>(".rm-backdrop-img")?.style.backgroundImage).toContain("blob:local");
});
