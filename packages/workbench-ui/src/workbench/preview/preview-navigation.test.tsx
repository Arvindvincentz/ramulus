// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../../shell/context.ts";
import { Stage } from "../../shell/Stage.tsx";
import type { DestDef } from "../../shell/types.ts";
import { createGroup, replaceKey } from "../../state/layout.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider } from "../../ui/overlays.tsx";
import { useHoldRepeat } from "../../ui/use-hold-repeat.ts";
import { createWheelSwipeController } from "../../ui/use-wheel-swipe.ts";
import { ImageLightboxProvider, type LightboxImageItem, useImageLightbox } from "../rich/ImageLightbox.tsx";
import { clearDecodedImageCacheForTest } from "../rich/image-decode-cache.ts";
import { mediaUrlPool } from "../rich/media-pool.ts";
import { PreviewPager } from "./Controls.tsx";
import MediaPreview, { type MediaSiblingImage } from "./MediaPreview.tsx";

function createTestShell(overrides?: Partial<ShellApi["overlays"]>): ShellApi {
  const overlays = {
    pop: vi.fn(() => () => {}),
    menu: vi.fn(() => () => {}),
    dialog: vi.fn(() => () => {}),
    confirm: vi.fn(async () => true),
    toast: vi.fn(),
    closeAll: vi.fn(),
    hasOverlay: vi.fn(() => false),
    ...overrides,
  };
  return {
    overlays,
    platform: {},
    ui: { getState: () => ({ prefs: {} }) },
  } as unknown as ShellApi;
}

describe("useHoldRepeat", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("fires once on short pointer tap without double-firing on click, and auto-repeats while held until release or disabled", () => {
    vi.useFakeTimers();
    function StepperHarness({ max }: { max: number }) {
      const [val, setVal] = useState(1);
      const next = useHoldRepeat({
        disabled: val >= max,
        onStep: () => setVal((n) => Math.min(max, n + 1)),
      });
      return (
        <div>
          <span data-testid="val">{val}</span>
          <button type="button" aria-label="Next" disabled={val >= max} {...next.bind}>
            Next
          </button>
        </div>
      );
    }

    render(<StepperHarness max={5} />);
    const btn = screen.getByRole("button", { name: "Next" });
    const val = () => Number(screen.getByTestId("val").textContent);

    // 1. Short pointerDown + pointerUp + trailing browser click -> exactly 1 step.
    fireEvent.pointerDown(btn, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 10, clientY: 10 });
    expect(val()).toBe(2);
    fireEvent.pointerUp(window, { pointerId: 1 });
    fireEvent.click(btn, { detail: 1 });
    expect(val()).toBe(2);

    // 2. Synthetic / keyboard click without prior pointerDown -> fires once.
    act(() => {
      vi.advanceTimersByTime(600);
    });
    fireEvent.click(btn, { detail: 0 });
    expect(val()).toBe(3);

    // 3. Sustained press-and-hold engages data-holding and repeats until disabled at max=5.
    fireEvent.pointerDown(btn, { pointerId: 2, pointerType: "touch", clientX: 10, clientY: 10 });
    expect(val()).toBe(4);
    expect(btn.getAttribute("data-holding")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(340);
    });
    expect(val()).toBe(5);
    // Reached max -> disabled cancels active hold cleanly.
    expect(btn.hasAttribute("disabled")).toBe(true);
    expect(btn.getAttribute("data-holding")).toBeNull();

    fireEvent.pointerUp(window, { pointerId: 2 });
  });
});

function makeWheel(init: {
  deltaX?: number;
  deltaY?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  bubbles?: boolean;
  cancelable?: boolean;
}): WheelEvent {
  return Object.assign(
    new WheelEvent("wheel", {
      deltaX: init.deltaX ?? 0,
      deltaY: init.deltaY ?? 0,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
    }),
    {
      ctrlKey: Boolean(init.ctrlKey),
      metaKey: Boolean(init.metaKey),
    },
  );
}

describe("createWheelSwipeController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("triggers once per horizontal trackpad swipe, absorbs inertia tail, ignores pinch/vertical scroll, and allows reverse swipe", () => {
    vi.useFakeTimers();
    const onSwipe = vi.fn();
    const onProgress = vi.fn();
    const ctrl = createWheelSwipeController({ onSwipe, onProgress });

    // Vertical scroll -> ignored.
    const vert = makeWheel({ deltaX: 4, deltaY: 30 });
    expect(ctrl.handleWheel(vert)).toBe(false);
    expect(vert.defaultPrevented).toBe(false);
    expect(onSwipe).not.toHaveBeenCalled();

    // Pinch zoom (ctrlKey) -> ignored.
    const pinch = makeWheel({ deltaX: 80, deltaY: 0, ctrlKey: true });
    expect(ctrl.handleWheel(pinch)).toBe(false);
    expect(onSwipe).not.toHaveBeenCalled();

    // Two-finger swipe left (deltaX > 0) crossing threshold -> fires onSwipe(1) once.
    for (const dx of [18, 22, 20]) {
      const ev = makeWheel({ deltaX: dx, deltaY: 1 });
      expect(ctrl.handleWheel(ev)).toBe(true);
      expect(ev.defaultPrevented).toBe(true);
    }
    expect(onSwipe).toHaveBeenCalledTimes(1);
    expect(onSwipe).toHaveBeenLastCalledWith(1);

    // Momentum inertia tail -> absorbed without triggering a 2nd flip.
    for (const dx of [18, 12, 8, 5, 3, 2, 1]) {
      act(() => {
        vi.advanceTimersByTime(16);
      });
      ctrl.handleWheel(makeWheel({ deltaX: dx, deltaY: 0 }));
    }
    expect(onSwipe).toHaveBeenCalledTimes(1);

    // After idle silence, swiping right (deltaX < 0) flips backwards (-1).
    act(() => {
      vi.advanceTimersByTime(180);
    });
    for (const dx of [-28, -28]) {
      ctrl.handleWheel(makeWheel({ deltaX: dx, deltaY: 0 }));
    }
    expect(onSwipe).toHaveBeenCalledTimes(2);
    expect(onSwipe).toHaveBeenLastCalledWith(-1);

    ctrl.dispose();
  });
});

describe("MediaPreview image paging: keyboard, touch/trackpad gestures, hold-repeat, and long-press", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const siblings: MediaSiblingImage[] = [
    { path: "shots/01.png", name: "01.png" },
    { path: "shots/02.png", name: "02.png" },
    { path: "shots/03.png", name: "03.png" },
    { path: "shots/04.png", name: "04.png" },
    { path: "shots/05.png", name: "05.png" },
  ];

  function ImageViewerHarness({
    shell,
    keyboardActive = true,
    loading = false,
  }: {
    shell: ShellApi;
    keyboardActive?: boolean;
    loading?: boolean;
  }) {
    const [idx, setIdx] = useState(0);
    const current = siblings[idx]!;
    const blob = new Blob([`img-${idx}`], { type: "image/png" });
    return (
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={shell}>
          <TabVisibilityContext.Provider value={false}>
            <MediaPreview
              blob={blob}
              mime="image/png"
              kind="image"
              name={current.name}
              loading={loading}
              siblingImages={siblings}
              currentPath={current.path}
              keyboardActive={keyboardActive}
              onSelectSibling={(nextPath) => {
                const found = siblings.findIndex((s) => s.path === nextPath);
                if (found >= 0) setIdx(found);
              }}
            />
          </TabVisibilityContext.Provider>
        </ShellContext.Provider>
      </I18nProvider>
    );
  }

  it("flips sibling images with window ArrowLeft/ArrowRight/Home/End without prior canvas click, touch swipe, trackpad swipe, button hold-repeat, and long-press menu", () => {
    vi.useFakeTimers();
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:mock-img");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const shell = createTestShell();

    render(<ImageViewerHarness shell={shell} />);
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("1 / 5");

    // 1. Window-level ArrowRight / ArrowLeft / End / Home work immediately without clicking canvas first.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("2 / 5");
    fireEvent.keyDown(window, { key: "End" });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("5 / 5");
    fireEvent.keyDown(window, { key: "Home" });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("1 / 5");

    // 2. Keyboard paging strictly yields when a modal dialog is open above the pane.
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("1 / 5");
    modal.remove();

    // 3. Touch horizontal swipe left -> next image (2 / 5); pointercancel does NOT flip.
    const stage = document.querySelector<HTMLElement>(".preview-image")!;
    fireEvent.pointerDown(stage, { pointerId: 1, pointerType: "touch", clientX: 240, clientY: 160 });
    fireEvent.pointerMove(stage, { pointerId: 1, pointerType: "touch", clientX: 140, clientY: 162 });
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "touch", clientX: 140, clientY: 162 });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("2 / 5");

    fireEvent.pointerDown(stage, { pointerId: 2, pointerType: "touch", clientX: 240, clientY: 160 });
    fireEvent.pointerMove(stage, { pointerId: 2, pointerType: "touch", clientX: 100, clientY: 162 });
    fireEvent.pointerCancel(stage, { pointerId: 2, pointerType: "touch", clientX: 100, clientY: 162 });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("2 / 5");

    // 4. Trackpad two-finger horizontal swipe (wheel deltaX) -> flips once to 3 / 5.
    act(() => {
      stage.dispatchEvent(makeWheel({ deltaX: 30, deltaY: 0 }));
      stage.dispatchEvent(makeWheel({ deltaX: 30, deltaY: 0 }));
    });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("3 / 5");

    // 5. Press-and-hold Next button continuously flips 3 -> 4 -> 5 -> 1.
    const nextBtn = screen.getByRole("button", { name: "Next image" });
    fireEvent.pointerDown(nextBtn, { pointerId: 3, pointerType: "mouse", button: 0, clientX: 5, clientY: 5 });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("4 / 5");
    act(() => {
      vi.advanceTimersByTime(340);
    });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("5 / 5");
    expect(nextBtn.getAttribute("data-holding")).toBe("true");
    act(() => {
      vi.advanceTimersByTime(140);
    });
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("1 / 5");
    fireEvent.pointerUp(window, { pointerId: 3 });
    expect(nextBtn.getAttribute("data-holding")).toBeNull();

    // 6. Touch long-press on image stage opens Ramulus action menu.
    fireEvent.pointerDown(stage, { pointerId: 4, pointerType: "touch", clientX: 180, clientY: 200 });
    act(() => {
      vi.advanceTimersByTime(430);
    });
    expect(shell.overlays.menu).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(stage, { pointerId: 4, pointerType: "touch", clientX: 180, clientY: 200 });
  });

  it("keeps toolbar and spinner mounted during loading instead of flashing a skeleton", () => {
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:mock-img");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const shell = createTestShell();
    render(<ImageViewerHarness shell={shell} loading />);
    expect(document.querySelector(".preview-sibling-count")?.textContent?.trim()).toBe("1 / 5");
    expect(document.querySelector(".preview-sibling-spin")).toBeTruthy();
    expect(document.querySelector(".preview-skel")).toBeNull();
  });

  it("retains previous image rotation while the next sibling is loading and resets only when the next image commits", () => {
    mediaUrlPool.purgeScope("file-preview");
    clearDecodedImageCacheForTest();
    let seq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:sib-${++seq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const shell = createTestShell();
    const blob1 = new Blob(["one"], { type: "image/png" });
    const blob2 = new Blob(["two"], { type: "image/png" });

    const { rerender } = render(
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={shell}>
          <TabVisibilityContext.Provider value={false}>
            <MediaPreview
              blob={blob1}
              mime="image/png"
              kind="image"
              name="01.png"
              cacheKey="ws1:shots/01.png"
              siblingImages={siblings}
              currentPath="shots/01.png"
              keyboardActive
              onSelectSibling={() => {}}
            />
          </TabVisibilityContext.Provider>
        </ShellContext.Provider>
      </I18nProvider>,
    );

    // Rotate 01.png by 90deg via the overflow menu.
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const menuItems = (vi.mocked(shell.overlays.menu).mock.calls.at(-1)?.[1] ?? []) as Array<{
      label?: string;
      run?: () => void;
    }>;
    const rotateItem = menuItems.find((item) => item.label === "Rotate right 90°");
    expect(rotateItem).toBeTruthy();
    act(() => rotateItem?.run?.());
    const mat = document.querySelector<HTMLElement>(".preview-image-mat")!;
    expect(mat.style.transform).toBe("rotate(90deg)");

    // Next sibling starts loading while blob1 is retained: rotation MUST stay intact on 01.png!
    rerender(
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={shell}>
          <TabVisibilityContext.Provider value={false}>
            <MediaPreview
              blob={blob1}
              mime="image/png"
              kind="image"
              name="02.png"
              loading
              cacheKey="ws1:shots/01.png"
              siblingImages={siblings}
              currentPath="shots/02.png"
              keyboardActive
              onSelectSibling={() => {}}
            />
          </TabVisibilityContext.Provider>
        </ShellContext.Provider>
      </I18nProvider>,
    );
    expect(document.querySelector<HTMLElement>(".preview-image-mat")?.style.transform).toBe("rotate(90deg)");

    // Once blob2 arrives (loading=false), rotation resets cleanly onto 02.png.
    rerender(
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={shell}>
          <TabVisibilityContext.Provider value={false}>
            <MediaPreview
              blob={blob2}
              mime="image/png"
              kind="image"
              name="02.png"
              cacheKey="ws1:shots/02.png"
              siblingImages={siblings}
              currentPath="shots/02.png"
              keyboardActive
              onSelectSibling={() => {}}
            />
          </TabVisibilityContext.Provider>
        </ShellContext.Provider>
      </I18nProvider>,
    );
    expect(document.querySelector<HTMLElement>(".preview-image-mat")?.style.transform).toBe("");
    mediaUrlPool.purgeScope("file-preview");
    clearDecodedImageCacheForTest();
  });
});

describe("PreviewPager & ImageLightbox hold-repeat and gesture integration", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("PreviewPager supports press-and-hold auto-repeat and stops cleanly at bounds", () => {
    vi.useFakeTimers();
    function PagerHarness() {
      const [page, setPage] = useState(1);
      return (
        <I18nProvider i18n={createI18n("en")}>
          <PreviewPager page={page} pages={4} onChange={setPage} />
        </I18nProvider>
      );
    }
    render(<PagerHarness />);
    const nextBtn = screen.getByRole("button", { name: "Next" });
    const pageInput = () => screen.getByRole("spinbutton", { name: "Page number" }) as HTMLInputElement;
    expect(pageInput().value).toBe("1");

    fireEvent.pointerDown(nextBtn, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 5, clientY: 5 });
    expect(pageInput().value).toBe("2");
    act(() => {
      vi.advanceTimersByTime(340);
    });
    expect(pageInput().value).toBe("3");
    act(() => {
      vi.advanceTimersByTime(140);
    });
    expect(pageInput().value).toBe("4");
    expect(nextBtn.hasAttribute("disabled")).toBe(true);
    fireEvent.pointerUp(window, { pointerId: 1 });
  });

  it("ImageLightbox supports Home/End, trackpad swipe, nav button hold-repeat, and long-press menu with LIFO Escape", async () => {
    const slides: LightboxImageItem[] = [
      { id: "s1", name: "one.png", previewUrl: "data:image/png;base64,a" },
      { id: "s2", name: "two.png", previewUrl: "data:image/png;base64,b" },
      { id: "s3", name: "three.png", previewUrl: "data:image/png;base64,c" },
      { id: "s4", name: "four.png", previewUrl: "data:image/png;base64,d" },
    ];
    function Launcher() {
      const lb = useImageLightbox();
      return (
        <button type="button" onClick={() => lb?.open(slides, 0)}>
          Open
        </button>
      );
    }

    render(
      <I18nProvider i18n={createI18n("en")}>
        <OverlayProvider>
          <ImageLightboxProvider>
            <Launcher />
          </ImageLightboxProvider>
          <OverlayLayer />
        </OverlayProvider>
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(document.querySelector(".img-lb-count")?.textContent?.trim()).toBe("1 / 4");

    // Wait for lazy ImageStage chunk to resolve before enabling fake timers.
    const stage = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".img-lb-body .preview-image");
      expect(el).not.toBeNull();
      return el!;
    });
    vi.useFakeTimers();

    // End / Home keyboard navigation
    fireEvent.keyDown(window, { key: "End" });
    expect(document.querySelector(".img-lb-count")?.textContent?.trim()).toBe("4 / 4");
    fireEvent.keyDown(window, { key: "Home" });
    expect(document.querySelector(".img-lb-count")?.textContent?.trim()).toBe("1 / 4");

    // Trackpad 2-finger horizontal swipe left -> 2 / 4
    act(() => {
      stage.dispatchEvent(makeWheel({ deltaX: 30, deltaY: 0 }));
      stage.dispatchEvent(makeWheel({ deltaX: 30, deltaY: 0 }));
    });
    expect(document.querySelector(".img-lb-count")?.textContent?.trim()).toBe("2 / 4");

    // Hold-repeat on floating next arrow -> 3 / 4 -> 4 / 4
    const nextArrow = document.querySelector<HTMLButtonElement>(".img-lb-nav.is-next")!;
    fireEvent.pointerDown(nextArrow, { pointerId: 10, pointerType: "mouse", button: 0, clientX: 5, clientY: 5 });
    expect(document.querySelector(".img-lb-count")?.textContent?.trim()).toBe("3 / 4");
    act(() => {
      vi.advanceTimersByTime(340);
    });
    expect(document.querySelector(".img-lb-count")?.textContent?.trim()).toBe("4 / 4");
    fireEvent.pointerUp(window, { pointerId: 10 });

    // Touch long-press opens overlay menu; pressing Escape closes menu first while keeping Lightbox open!
    fireEvent.pointerDown(stage, { pointerId: 11, pointerType: "touch", clientX: 120, clientY: 120 });
    act(() => {
      vi.advanceTimersByTime(430);
    });
    expect(document.querySelector('[role="menu"]')).toBeTruthy();
    fireEvent.pointerUp(stage, { pointerId: 11, pointerType: "touch", clientX: 120, clientY: 120 });

    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector(".img-lightbox")).toBeTruthy();
  });

  it("keeps backdrop taps inside the lightbox instead of forwarding them to the page below", async () => {
    const underlayClick = vi.fn();
    const item: LightboxImageItem = {
      id: "backdrop-hit-test",
      name: "backdrop-hit-test.png",
      previewUrl: "data:image/png;base64,a",
    };

    function Launcher() {
      const lightbox = useImageLightbox();
      return (
        <>
          <button type="button" data-testid="underlay-image" onClick={underlayClick}>
            underlay image
          </button>
          <button type="button" onClick={() => lightbox?.open([item], 0)}>
            Open backdrop test
          </button>
        </>
      );
    }

    render(
      <I18nProvider i18n={createI18n("en")}>
        <OverlayProvider>
          <ImageLightboxProvider>
            <Launcher />
          </ImageLightboxProvider>
        </OverlayProvider>
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open backdrop test" }));
    const backdrop = await waitFor(() => {
      const element = document.querySelector<HTMLButtonElement>(".img-lb-backdrop");
      expect(element).not.toBeNull();
      return element!;
    });

    fireEvent.click(backdrop);
    expect(underlayClick).not.toHaveBeenCalled();
    await waitFor(() => expect(document.querySelector(".img-lightbox")).toBeNull());
  });

  it("keeps the thumbnail and retries when the original fails to decode", async () => {
    const decode = vi
      .spyOn(HTMLImageElement.prototype, "decode")
      .mockRejectedValueOnce(new Error("Corrupt original"))
      .mockResolvedValue(undefined);
    const loadFull = vi.fn(async () => new Blob(["pixels"], { type: "image/png" }));
    function Launcher() {
      const lightbox = useImageLightbox();
      return (
        <button
          type="button"
          onClick={() =>
            lightbox?.open([{ id: "corrupt-full", name: "phone.png", previewUrl: "blob:thumb", loadFull }])
          }
        >
          Gallery
        </button>
      );
    }
    try {
      render(
        <I18nProvider i18n={createI18n("en")}>
          <OverlayProvider>
            <ImageLightboxProvider>
              <Launcher />
            </ImageLightboxProvider>
          </OverlayProvider>
        </I18nProvider>,
      );
      const now = vi.spyOn(performance, "now").mockReturnValue(1000);
      fireEvent.click(screen.getByText("Gallery"));
      const stage = document.querySelector<HTMLElement>(".img-lb-body .preview-image")!;
      const tap = () => {
        fireEvent.pointerDown(stage, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
        fireEvent.pointerUp(stage, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
      };
      tap();
      await waitFor(() => expect(document.querySelector(".img-lb-retry-btn")).toBeTruthy());
      const src = () => document.querySelector(".preview-image-mat img")?.getAttribute("src");
      expect(src()).toBe("blob:thumb");
      expect(document.querySelector(".img-lightbox.is-closing")).toBeNull();
      fireEvent.click(document.querySelector(".img-lb-retry-btn")!);
      await waitFor(() => expect(document.querySelector(".img-lb-retry-btn")).toBeNull());
      await waitFor(() => expect(src()).not.toBe("blob:thumb"));
      expect(loadFull).toHaveBeenCalledTimes(2);
      now.mockReturnValue(1500);
      fireEvent.pointerDown(stage, { pointerId: 2, button: 0, clientX: 80, clientY: 80 });
      fireEvent.pointerUp(stage, { pointerId: 2, button: 0, clientX: 80, clientY: 80 });
      await waitFor(() => expect(document.querySelector(".img-lightbox")).toBeNull());
      now.mockRestore();
    } finally {
      decode.mockRestore();
    }
  });

  it("ImageLightbox releases distant slides while keeping the current slide and neighbors available", async () => {
    mediaUrlPool.purgeScope("lightbox");
    let seq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:gallery-${++seq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    const slides = Array.from({ length: 8 }, (_, index) => ({
      id: `slide-${index}`,
      name: `${index}.png`,
      blob: new Blob([String(index)], { type: "image/png" }),
    }));
    function Launcher() {
      const lightbox = useImageLightbox();
      return (
        <button type="button" onClick={() => lightbox?.open(slides, 0)}>
          Gallery
        </button>
      );
    }
    const view = render(
      <I18nProvider i18n={createI18n("en")}>
        <OverlayProvider>
          <ImageLightboxProvider>
            <Launcher />
          </ImageLightboxProvider>
          <OverlayLayer />
        </OverlayProvider>
      </I18nProvider>,
    );
    try {
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Gallery" })));
      for (let step = 0; step < 5; step++) {
        await act(async () => fireEvent.keyDown(window, { key: "ArrowRight" }));
      }
      const retained = () => slides.filter((slide) => mediaUrlPool.peek("lightbox", slide.id)).map((slide) => slide.id);
      act(() => mediaUrlPool.trimUnused());
      expect(retained()).toEqual(["slide-4", "slide-5", "slide-6"]);
      view.unmount();
      mediaUrlPool.trimUnused();
      expect(retained()).toEqual([]);
    } finally {
      mediaUrlPool.purgeScope("lightbox");
      clearDecodedImageCacheForTest();
    }
  });

  it("ImageLightbox pre-warms Blob-returning prefetch neighbors into mediaUrlPool & filmstrip and passes directional transitions", async () => {
    mediaUrlPool.purgeScope("lightbox");
    clearDecodedImageCacheForTest();
    let seq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:lb-warm-${++seq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const decodeSpy = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);

    const blob1 = new Blob(["slide-1"], { type: "image/png" });
    const blob2 = new Blob(["slide-2"], { type: "image/png" });
    const loadFull2 = vi.fn(async () => blob2);
    const prefetch2 = vi.fn(async () => blob2);

    const slides: LightboxImageItem[] = [
      { id: "warm-1", name: "one.png", blob: blob1 },
      { id: "warm-2", name: "two.png", loadFull: loadFull2, prefetch: prefetch2 },
    ];

    function Launcher() {
      const lb = useImageLightbox();
      return (
        <button type="button" onClick={() => lb?.open(slides, 0)}>
          Open Warm Lightbox
        </button>
      );
    }

    try {
      render(
        <I18nProvider i18n={createI18n("en")}>
          <OverlayProvider>
            <ImageLightboxProvider>
              <Launcher />
            </ImageLightboxProvider>
            <OverlayLayer />
          </OverlayProvider>
        </I18nProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Open Warm Lightbox" }));

      // Wait for neighbor prefetch to resolve & warm filmstrip thumbnail for slide 2.
      await vi.waitFor(() => {
        expect(prefetch2).toHaveBeenCalledTimes(1);
        const thumbs = document.querySelectorAll<HTMLButtonElement>(".img-lb-thumb");
        expect(thumbs[1]?.querySelector("img")?.getAttribute("src")).toMatch(/^blob:lb-warm-/);
      });

      // Navigating right to slide 2 hits the pre-warmed Blob with ZERO extra loadFull2 call!
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(document.querySelector(".img-lb-count")?.textContent?.trim()).toBe("2 / 2");
      expect(document.querySelector<HTMLImageElement>(".preview-image-mat > img")?.getAttribute("src")).toMatch(
        /^blob:lb-warm-/,
      );
      expect(loadFull2).not.toHaveBeenCalled();
    } finally {
      decodeSpy.mockRestore();
      mediaUrlPool.purgeScope("lightbox");
      clearDecodedImageCacheForTest();
    }
  });

  it("releases distant full images while preserving neighboring slides and the only available thumbnail", async () => {
    mediaUrlPool.purgeScope("lightbox");
    let sequence = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:gallery-${++sequence}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    const slides = Array.from({ length: 7 }, (_, position) => {
      const blob = new Blob([String(position)], { type: "image/png" });
      return {
        id: `gallery-${position}`,
        name: `${position}.png`,
        previewUrl: position === 6 ? null : `data:image/png;base64,thumb${position}`,
        loadFull: vi.fn(async () => blob),
        prefetch: vi.fn(async () => blob),
      };
    });
    function Launcher() {
      const lightbox = useImageLightbox();
      return (
        <button type="button" onClick={() => lightbox?.open(slides)}>
          Open gallery
        </button>
      );
    }
    const pooled = (position: number) => mediaUrlPool.peek("lightbox", `gallery-${position}`);
    const select = (position: number) => {
      fireEvent.click(document.querySelectorAll<HTMLButtonElement>(".img-lb-thumb")[position]!);
    };
    try {
      render(
        <I18nProvider i18n={createI18n("en")}>
          <OverlayProvider>
            <ImageLightboxProvider>
              <Launcher />
            </ImageLightboxProvider>
          </OverlayProvider>
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open gallery" }));
      await waitFor(() => expect(pooled(1)).toBeTruthy());
      const firstNeighbor = pooled(1);
      const onlyThumbnail = pooled(6);
      expect(onlyThumbnail).toBeTruthy();
      select(3);
      await waitFor(() => expect(pooled(4)).toBeTruthy());
      expect(pooled(1)).toBe(firstNeighbor);
      select(1);
      expect(slides[1]!.loadFull).not.toHaveBeenCalled();
      expect(pooled(1)).toBe(firstNeighbor);
      select(3);
      act(() => mediaUrlPool.trimUnused());
      expect(pooled(1)).toBeNull();
      expect(pooled(6)).toBe(onlyThumbnail);
      for (const position of [2, 3, 4]) expect(pooled(position)).toBeTruthy();
      expect(document.querySelectorAll(".img-lb-thumb img")).toHaveLength(7);
      select(1);
      await waitFor(() => expect(slides[1]!.loadFull).toHaveBeenCalledTimes(1));
      expect(pooled(1)).not.toBe(firstNeighbor);
      expect(pooled(1)).toBeTruthy();
    } finally {
      mediaUrlPool.purgeScope("lightbox");
    }
  });

  it("Stage preserves TabPanelSlot and mounted hold-repeat button DOM identity across in-place replaceKey within a shared slotFamily", () => {
    vi.useFakeTimers();
    const ui = createUiStore(null);
    const scope = "workbench@w1";
    ui.getState().set(() => ({
      dest: "workbench",
      ws: "w1",
      groups: { [scope]: createGroup(["file:w1:shots/01.png"]) },
    }));

    const paths = ["shots/01.png", "shots/02.png", "shots/03.png", "shots/04.png"];
    let mountCount = 0;

    const api = {
      ui,
      host: { getState: () => ({ workspaces: [], agents: [], connection: "live" }), subscribe: () => () => {} },
      platform: {},
      t: (k: string) => k,
      scope: () => scope,
      group: () => ui.getState().groups[scope]!,
      updateGroup: (fn: (g: ReturnType<typeof createGroup>) => ReturnType<typeof createGroup>) => {
        ui.getState().set((s) => ({ groups: { ...s.groups, [scope]: fn(s.groups[scope]!) } }));
      },
      replaceKey: (from: string, to: string) => {
        ui.getState().set((s) => ({ groups: { ...s.groups, [scope]: replaceKey(s.groups[scope]!, from, to) } }));
      },
      openTab: vi.fn(),
      closeTab: vi.fn(),
      closeOtherTabs: vi.fn(),
      closeGroup: vi.fn(),
      splitPane: vi.fn(),
      reopenClosed: vi.fn(),
      overlays: {
        pop: vi.fn(() => () => {}),
        menu: vi.fn(() => () => {}),
        dialog: vi.fn(() => () => {}),
        confirm: vi.fn(async () => true),
        toast: vi.fn(),
        closeAll: vi.fn(),
        hasOverlay: vi.fn(() => false),
      },
    } as unknown as ShellApi;

    function ContinuousImageStub({ tabKey }: { tabKey: string }) {
      const [mounts] = useState(() => ++mountCount);
      const currentPath = tabKey.slice("file:w1:".length);
      const idx = paths.indexOf(currentPath);
      const nextHold = useHoldRepeat({
        onStep: () => {
          const next = paths[(idx + 1) % paths.length]!;
          api.replaceKey(tabKey, `file:w1:${next}`);
        },
      });
      return (
        <div data-testid="slot-body" data-mounts={mounts} data-path={currentPath}>
          <button type="button" aria-label="Next sibling" {...nextHold.bind}>
            Next
          </button>
        </div>
      );
    }

    const dest: DestDef = {
      id: "workbench",
      label: "rail.workbench",
      icon: "panels",
      Crumb: () => null,
      tabs: {
        seed: () => [],
        useInfo: (k) => ({ title: k.split("/").at(-1) ?? k }),
        Render: ({ tabKey }) => <ContinuousImageStub key="file-img:w1" tabKey={tabKey} />,
        slotFamily: (k) => (k.startsWith("file:w1:shots/") ? "file-img:w1" : null),
      },
    };

    render(
      <I18nProvider i18n={createI18n("en")}>
        <UiContext.Provider value={ui}>
          <ShellContext.Provider value={api}>
            <OverlayProvider>
              <Stage dest={dest} scope={scope} />
            </OverlayProvider>
          </ShellContext.Provider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const btnBefore = screen.getByRole("button", { name: "Next sibling" });
    expect(screen.getByTestId("slot-body").getAttribute("data-path")).toBe("shots/01.png");
    expect(mountCount).toBe(1);

    // Hold Next sibling across 3 in-place replaceKey swaps: exact same DOM button survives and auto-repeats!
    fireEvent.pointerDown(btnBefore, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 5, clientY: 5 });
    expect(screen.getByTestId("slot-body").getAttribute("data-path")).toBe("shots/02.png");
    expect(screen.getByRole("button", { name: "Next sibling" })).toBe(btnBefore);
    expect(mountCount).toBe(1);

    act(() => {
      vi.advanceTimersByTime(340);
    });
    expect(screen.getByTestId("slot-body").getAttribute("data-path")).toBe("shots/03.png");
    expect(btnBefore.getAttribute("data-holding")).toBe("true");
    expect(mountCount).toBe(1);

    act(() => {
      vi.advanceTimersByTime(140);
    });
    expect(screen.getByTestId("slot-body").getAttribute("data-path")).toBe("shots/04.png");
    expect(mountCount).toBe(1);

    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(btnBefore.getAttribute("data-holding")).toBeNull();
  });
});
