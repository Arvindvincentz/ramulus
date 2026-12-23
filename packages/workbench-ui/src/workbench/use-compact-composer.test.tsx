import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchNativeKeyboardEvent, type KeyboardState } from "../shell/keyboard.ts";
import { isComposerMorphing, setKeyboardMotionCount } from "../shell/keyboard-anim-state.ts";
import { createKeyboardMotionController } from "../shell/keyboard-motion.ts";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor.tsx";
import { useCompactComposer, useFoldedDraftCaretLock } from "./use-compact-composer.ts";

interface MockResizeObserverInstance {
  callback: ResizeObserverCallback;
  targets: Element[];
}

const observers: MockResizeObserverInstance[] = [];

class MockResizeObserver implements ResizeObserver {
  private readonly record: MockResizeObserverInstance;

  constructor(callback: ResizeObserverCallback) {
    this.record = { callback, targets: [] };
    observers.push(this.record);
  }

  observe(target: Element) {
    this.record.targets.push(target);
  }

  unobserve(target: Element) {
    this.record.targets = this.record.targets.filter((t) => t !== target);
  }

  disconnect() {
    this.record.targets = [];
  }
}

function triggerResize() {
  act(() => {
    for (const obs of observers) {
      obs.callback([], {} as ResizeObserver);
    }
  });
}

function setBoxSize(el: HTMLElement, { width, height }: { width: number; height: number }) {
  Object.defineProperty(el, "clientWidth", { configurable: true, value: width });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: height });
}

function Harness({
  enabled = true,
  tier = "wide",
  surface = "pane-body",
  alwaysCompact = false,
  expandOnFocus = true,
  forceExpanded = false,
  resetKey,
}: {
  enabled?: boolean;
  tier?: string;
  surface?: string;
  alwaysCompact?: boolean;
  expandOnFocus?: boolean;
  forceExpanded?: boolean;
  resetKey?: string;
}) {
  const { box, compact, expanded } = useCompactComposer(enabled, {
    alwaysCompact,
    expandOnFocus,
    forceExpanded,
    resetKey,
  });
  return (
    <div className="app" data-tier={tier}>
      <div className={surface}>
        <div
          ref={box}
          className="composer"
          data-testid="composer"
          data-compact={compact ? "auto" : "off"}
          data-expanded={expanded ? "true" : "false"}
        >
          <input data-testid="editor" />
          <button type="button" data-testid="shortcut" data-composer-rest-action="" />
        </div>
      </div>
    </div>
  );
}

describe("useCompactComposer responsive sizing", () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    observers.length = 0;
    globalThis.ResizeObserver = MockResizeObserver;
    document.documentElement.dataset.pointer = "fine";
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  afterEach(() => {
    cleanup();
    globalThis.ResizeObserver = originalResizeObserver;
    window.matchMedia = originalMatchMedia;
    delete document.documentElement.dataset.pointer;
  });

  it("reveals a rewrapped caret inside the two-line landscape editor without moving a selection", () => {
    const { getByRole } = render(
      <ComposerEditor value="Long draft" placeholder="" ariaLabel="Editor" onChange={vi.fn()} />,
    );
    const editor = getByRole("textbox");
    setBoxSize(editor, { width: 350, height: 47 });
    Object.defineProperties(editor, { offsetHeight: { value: 47 }, scrollHeight: { value: 69 } });
    editor.getBoundingClientRect = () => new DOMRect(0, 118, 350, 47);
    editor.focus();
    const text = editor.querySelector("p")!.firstChild!;
    const selection = document.getSelection()!;
    selection.collapse(text, 10);
    selection.getRangeAt(0).getBoundingClientRect = () => new DOMRect(70, 164, 0, 19);
    triggerResize();
    expect(editor.scrollTop).toBe(22);
    expect(selection.focusOffset).toBe(10);
    expect(editor.parentElement?.scrollTop).toBe(0);

    selection.selectAllChildren(editor);
    editor.scrollTop = 0;
    triggerResize();
    expect(editor.scrollTop).toBe(0);
  });

  it("keeps a resting shortcut reachable while its picker is open", () => {
    const { getByTestId } = render(<Harness tier="mobile" alwaysCompact />);
    const composer = getByTestId("composer");
    const shortcut = getByTestId("shortcut");
    shortcut.setAttribute("aria-expanded", "true");
    act(() => shortcut.focus());
    expect(composer.dataset.expanded).toBe("false");
    expect(document.activeElement).toBe(shortcut);
    shortcut.removeAttribute("aria-expanded");
    act(() => getByTestId("editor").focus());
    expect(composer.dataset.expanded).toBe("true");
  });

  it("keeps the capsule resting on editor focus when focus expansion is disabled", () => {
    const { getByTestId } = render(<Harness tier="mobile" alwaysCompact expandOnFocus={false} />);
    const composer = getByTestId("composer");
    const editor = getByTestId("editor");

    act(() => editor.focus());

    expect(composer.dataset.expanded).toBe("false");
  });

  it("waits for layout to size a desktop composer when the first prompt opens", () => {
    const { getByTestId, rerender } = render(<Harness enabled={false} />);
    const composer = getByTestId("composer");
    const width = vi.fn(() => 420);
    Object.defineProperty(composer, "clientWidth", { configurable: true, get: width });
    rerender(<Harness />);
    expect(width).not.toHaveBeenCalled();
    triggerResize();
    expect(composer.dataset.compact).toBe("auto");
  });

  it("collapses narrow fine-pointer windows even when shell tier is mobile", () => {
    const { getByTestId } = render(<Harness tier="mobile" />);
    const composer = getByTestId("composer");
    const pane = composer.closest<HTMLElement>(".pane-body")!;
    setBoxSize(composer, { width: 456, height: 88 });
    setBoxSize(pane, { width: 480, height: 540 });
    triggerResize();
    expect(composer.dataset.compact).toBe("auto");
  });

  it("stays in compact capsule mode across wide mobile panes when alwaysCompact is enabled and resets expansion on resetKey change", () => {
    const { getByTestId, rerender } = render(<Harness tier="mobile" alwaysCompact resetKey="companion-a" />);
    const composer = getByTestId("composer");
    const editor = getByTestId("editor");
    const pane = composer.closest<HTMLElement>(".pane-body")!;
    setBoxSize(composer, { width: 640, height: 88 });
    setBoxSize(pane, { width: 680, height: 800 });
    triggerResize();
    expect(composer.dataset.compact).toBe("auto");
    expect(composer.dataset.expanded).toBe("false");

    act(() => {
      editor.focus();
    });
    expect(composer.dataset.expanded).toBe("true");

    rerender(<Harness tier="mobile" alwaysCompact resetKey="companion-b" />);
    expect(composer.dataset.compact).toBe("auto");
    expect(composer.dataset.expanded).toBe("false");
  });

  it("keeps a forced multiline draft expanded after focus leaves the editor", () => {
    const { getByTestId } = render(<Harness tier="mobile" alwaysCompact forceExpanded />);
    const composer = getByTestId("composer");
    const editor = getByTestId("editor");

    expect(composer.dataset.expanded).toBe("true");
    act(() => {
      editor.focus();
      editor.blur();
    });
    expect(composer.dataset.expanded).toBe("true");
  });

  it("collapses coarse-pointer phone panes into a sleek single-line Liquid Glass pill at rest", () => {
    document.documentElement.dataset.pointer = "coarse";
    const { getByTestId } = render(<Harness tier="mobile" />);
    const composer = getByTestId("composer");
    const pane = composer.closest<HTMLElement>(".pane-body")!;
    setBoxSize(composer, { width: 370, height: 88 });
    setBoxSize(pane, { width: 390, height: 740 });
    triggerResize();
    expect(composer.dataset.compact).toBe("auto");
  });

  it("keeps the reply capsule compact before the Create preview joins a short landscape pane", () => {
    const { getByTestId } = render(<Harness tier="mobile" surface="mob-create-stage" />);
    const composer = getByTestId("composer");
    setBoxSize(composer, { width: 780, height: 88 });
    setBoxSize(composer.parentElement!, { width: 844, height: 390 });
    triggerResize();
    expect(composer.dataset.compact).toBe("auto");
  });

  it("collapses short coarse-pointer panes (split view or short landscape)", () => {
    document.documentElement.dataset.pointer = "coarse";
    const { getByTestId } = render(<Harness tier="mobile" />);
    const composer = getByTestId("composer");
    const pane = composer.closest<HTMLElement>(".pane-body")!;
    setBoxSize(composer, { width: 370, height: 88 });
    setBoxSize(pane, { width: 390, height: 260 });
    triggerResize();
    expect(composer.dataset.compact).toBe("auto");
  });

  it("collapses wide panes when vertical height is short, and stays expanded when generous", () => {
    const { getByTestId } = render(<Harness tier="wide" />);
    const composer = getByTestId("composer");
    const pane = composer.closest<HTMLElement>(".pane-body")!;
    setBoxSize(composer, { width: 720, height: 108 });
    setBoxSize(pane, { width: 900, height: 760 });
    triggerResize();
    expect(composer.dataset.compact).toBe("off");

    setBoxSize(pane, { width: 900, height: 340 });
    triggerResize();
    expect(composer.dataset.compact).toBe("auto");
  });

  it("stays compact across pointer modality switches on narrow phone panes", async () => {
    document.documentElement.dataset.pointer = "coarse";
    const { getByTestId } = render(<Harness tier="mobile" />);
    const composer = getByTestId("composer");
    const pane = composer.closest<HTMLElement>(".pane-body")!;
    setBoxSize(composer, { width: 440, height: 88 });
    setBoxSize(pane, { width: 460, height: 600 });
    triggerResize();
    expect(composer.dataset.compact).toBe("auto");

    await act(async () => {
      document.documentElement.dataset.pointer = "fine";
      await Promise.resolve();
    });
    expect(composer.dataset.compact).toBe("auto");
  });

  it("reverses from the visible rim and releases the static slices when the capsule is interrupted", () => {
    vi.useFakeTimers();
    const animations: { cancel: ReturnType<typeof vi.fn>; onfinish?: () => void }[] = [];
    const animate = vi.fn(() => {
      const animation = { cancel: vi.fn() };
      animations.push(animation);
      return animation;
    });
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
    try {
      const { getByTestId, rerender } = render(<Harness tier="mobile" alwaysCompact resetKey="one" />);
      const composer = getByTestId("composer");
      // The production stylesheet minifies time tokens to fractional seconds.
      composer.style.cssText = "--motion-sheet: .3s; --motion-sheet-exit: .22s; --ease-standard: ease;";
      const surface = document.createElement("span");
      surface.className = "composer-surface";
      composer.prepend(surface);
      surface.getBoundingClientRect = () => {
        const height = composer.dataset.expanded === "true" || composer.dataset.morphing ? 100 : 60;
        return new DOMRect(0, 800 - height, 360, height);
      };
      const editor = getByTestId("editor");
      act(() => editor.focus());
      expect(animate).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({ duration: 300, easing: "ease" }),
      );
      const upper = composer.querySelector<HTMLElement>(".composer-surface-top");
      expect(upper).toBeTruthy();
      if (!upper) return;
      upper.getBoundingClientRect = () => new DOMRect(0, 720, 360, 100);
      act(() => {
        editor.blur();
        vi.advanceTimersByTime(32);
      });
      expect(animations[0]?.cancel).toHaveBeenCalled();
      expect(animate).toHaveBeenCalledWith(
        [
          expect.objectContaining({ transform: "translate3d(0px, 20px, 0)" }),
          expect.objectContaining({ transform: "translate3d(0px, 40px, 0)" }),
        ],
        expect.objectContaining({ duration: 220 * Math.sqrt(0.5) }),
      );
      animations[0]?.onfinish?.();
      expect(composer.querySelectorAll(".composer-surface")).toHaveLength(3);
      rerender(<Harness tier="mobile" alwaysCompact resetKey="two" />);
      expect(composer.querySelectorAll(".composer-surface")).toHaveLength(1);
      expect(surface.style.clipPath).toBe("");
      expect(composer.style.marginTop).toBe("");
      expect(composer.dataset.morphing).toBeUndefined();
    } finally {
      if (original) Object.defineProperty(Element.prototype, "animate", original);
      else Reflect.deleteProperty(Element.prototype, "animate");
      vi.useRealTimers();
    }
  });

  it("holds a multiline draft to one line until it clears the controls and reverses before the toolbar appears", () => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
    const frames = new Map<Element, Keyframe[]>();
    const crops = new Map<Element, Keyframe[]>();
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value(this: Element, keys: Keyframe[]) {
        if (keys[0]?.clipPath) crops.set(this, keys);
        else frames.set(this, keys);
        return { cancel: vi.fn() };
      },
    });
    try {
      const { getByTestId, unmount } = render(<Harness tier="mobile" alwaysCompact />);
      const composer = getByTestId("composer");
      composer.style.cssText =
        "--motion-sheet: 300ms; --motion-sheet-exit: 220ms; --radius-composer: 28px; --ease-standard: ease;";
      const surface = document.createElement("span");
      surface.className = "composer-surface";
      composer.prepend(surface);
      const editor = getByTestId("editor");
      editor.className = "composer-editor-wrap";
      editor.style.cssText = "line-height: 20px; padding: 2px 0";
      const toolbar = document.createElement("div");
      toolbar.className = "cbar";
      const left = document.createElement("div");
      left.className = "l";
      const model = document.createElement("button");
      model.style.opacity = "1";
      left.append(model);
      toolbar.append(left);
      composer.append(toolbar);
      const open = () => composer.dataset.expanded === "true" || composer.dataset.morphing;
      composer.getBoundingClientRect = () => (open() ? new DOMRect(0, 676, 360, 124) : new DOMRect(0, 756, 360, 44));
      surface.getBoundingClientRect = composer.getBoundingClientRect;
      editor.getBoundingClientRect = () => (open() ? new DOMRect(20, 688, 330, 70) : new DOMRect(54, 766, 240, 30));
      for (const el of [editor, model]) {
        Object.defineProperty(el, "getClientRects", { value: () => [el.getBoundingClientRect()] });
      }
      act(() => editor.focus());
      const upper = composer.querySelector<HTMLElement>(".composer-surface-top")!;
      const opening = crops.get(editor)!;
      expect(opening[0]?.clipPath).toBe("inset(0 90px 48px 0)");
      expect(opening[0]?.transform).toBeUndefined();
      expect(frames.get(editor)?.[0]?.transform).toBe("translate3d(34px, 78px, 0)");
      expect(crops.has(upper)).toBe(false);
      expect(opening[1]?.clipPath).toBe(opening[0]?.clipPath);
      expect(opening.at(-1)?.clipPath).toBe("inset(0 0px 0px 0)");
      expect(frames.get(model)?.at(-1)?.opacity).toBe(1);
      // At 50px the two 28px corners still don't fit. The skin is shorter
      // than the underlying 124px layout, which must stay pinned on reversal.
      upper.getBoundingClientRect = () => new DOMRect(0, 750, 360, 110);
      surface.getBoundingClientRect = () =>
        composer.dataset.morphing ? new DOMRect(0, 690, 360, 110) : composer.getBoundingClientRect();
      act(() => {
        editor.blur();
        vi.advanceTimersByTime(32);
      });
      expect(composer.style.marginTop).toBe("-80px");
      expect(frames.get(model)?.map((k) => k.opacity)).toEqual([0, 0]);
      expect(crops.get(editor)?.at(-1)?.clipPath).toBe(opening[0]?.clipPath);
      expect(frames.get(surface)?.at(-1)?.transform).toContain("scaleY(");
      unmount();
    } finally {
      if (original) Object.defineProperty(Element.prototype, "animate", original);
      else Reflect.deleteProperty(Element.prototype, "animate");
      vi.useRealTimers();
    }
  });

  it.each([
    ["chat", "latest", 980, 40],
    ["chat", "latest", 680, 20],
    ["chat", "latest", 500, 0],
    ["chat", "reading", 980, 0],
    ["companion", "latest", 980, 40],
    ["companion", "latest", 560, 20],
    ["companion", "latest", 500, 0],
    ["companion", "reading", 980, 0],
  ] as const)(
    "composes %s %s scroll motion with a keyboard lift for %ipx of messages",
    (surfaceKind, pin, height, shift) => {
      const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
      const animations = new Map<Element, { keys: Keyframe[]; onfinish?: () => void }>();
      Object.defineProperty(Element.prototype, "animate", {
        configurable: true,
        value(this: Element, keys: Keyframe[]) {
          const animation = { keys, cancel: vi.fn() };
          animations.set(this, animation);
          return animation;
        },
      });
      try {
        const { getByTestId } = render(<Harness tier="mobile" alwaysCompact />);
        const composer = getByTestId("composer");
        const stage = composer.parentElement!;
        const talk = surfaceKind === "companion";
        stage.classList.add(talk ? "companion-talk-stage" : "conv");
        stage.insertAdjacentHTML(
          "afterbegin",
          talk
            ? '<div class="companion-stream-host"><div class="companion-stream-wrap"><div class="companion-stream-scroll" style="padding:100px 0 20px"><div class="companion-stream-inner"></div></div><div class="jump-dock"></div></div></div>'
            : '<div class="scroll-stage"><div class="scroll"><div class="col"></div></div><div class="jump-dock"></div></div>',
        );
        const col = stage.querySelector<HTMLElement>(".col, .companion-stream-inner")!;
        const scroll = col.parentElement!;
        scroll.dataset.pin = pin;
        setBoxSize(scroll, { width: 360, height: 660 });
        Object.defineProperty(col, "offsetHeight", { value: height });
        Object.defineProperty(scroll, "scrollHeight", { value: Math.max(660, height) });
        col.style.transform = "translate3d(0, -180px, 0)";
        composer.style.cssText = "--motion-sheet: 300ms";
        const surface = document.createElement("span");
        surface.className = "composer-surface";
        composer.prepend(surface);
        surface.getBoundingClientRect = () => {
          const h = composer.dataset.expanded === "true" ? 100 : 60;
          return new DOMRect(0, 800 - h, 360, h);
        };
        act(() => getByTestId("editor").focus());
        const last = animations.get(col)?.keys.at(-1);
        expect(last?.translate).toBe(shift ? `0 -${shift}px` : undefined);
        expect(last?.transform).toBeUndefined();
        const jump = stage.querySelector<HTMLElement>(".jump-dock")!;
        const dockShift = pin === "reading" ? 40 : shift;
        expect(animations.get(jump)?.keys.at(-1)?.translate).toBe(`0 ${(-dockShift).toFixed(2)}px`);
        setKeyboardMotionCount(1);
        animations.get(composer.querySelector(".composer-surface-top")!)?.onfinish?.();
        if (shift) {
          expect(composer.style.marginTop).toBe(`-${shift}px`);
          expect(scroll.dataset.kbScrollWriteAt).toBeUndefined();
        }
        setKeyboardMotionCount(0);
        expect(composer.style.marginTop).toBe("");
        expect(col.style.transform).toContain("-180px");
        expect(Boolean(scroll.dataset.kbScrollWriteAt)).toBe(shift > 0);
      } finally {
        setKeyboardMotionCount(0);
        if (original) Object.defineProperty(Element.prototype, "animate", original);
        else Reflect.deleteProperty(Element.prototype, "animate");
      }
    },
  );

  it("keeps the reply focused between Safari's layout and visual viewport rotation frames", () => {
    vi.useFakeTimers();
    const viewport = Object.assign(new EventTarget(), { width: 402, height: 714, offsetTop: 0, scale: 1 });
    const resize = () => act(() => void window.dispatchEvent(new Event("resize")));
    try {
      vi.stubGlobal("visualViewport", viewport);
      vi.stubGlobal("innerWidth", 402);
      vi.stubGlobal("innerHeight", 714);
      const { getByTestId } = render(<Harness tier="mobile" alwaysCompact />);
      const editor = getByTestId("editor");
      editor.className = "composer-editor";
      resize();
      act(() => editor.focus());
      viewport.height = 376;
      resize();
      act(() => vi.advanceTimersByTime(500));

      // The old visual viewport is taller than the new landscape window.
      vi.stubGlobal("innerWidth", 874);
      vi.stubGlobal("innerHeight", 292);
      resize();
      expect(document.activeElement).toBe(editor);
      viewport.width = 874;
      viewport.height = 60;
      resize();
      act(() => vi.advanceTimersByTime(500));
      expect(document.activeElement).toBe(editor);
      expect(getByTestId("composer").dataset.expanded).toBe("true");

      viewport.height = 292;
      resize();
      act(() => vi.advanceTimersByTime(500));
      expect(document.activeElement).not.toBe(editor);
      expect(getByTestId("composer").dataset.expanded).toBe("false");
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      resize();
      vi.useRealTimers();
    }
  });

  it("folds on Android Back with focus retained, without consuming the next tap or a toolbar handoff", () => {
    const { getByTestId } = render(<Harness tier="mobile" alwaysCompact />);
    const editor = getByTestId("editor");
    editor.className = "composer-editor";
    const composer = getByTestId("composer");
    const tool = document.createElement("button");
    composer.append(tool);
    const open = () => dispatchNativeKeyboardEvent({ height: 320, durationMs: 0, phase: "open" });
    const close = () => dispatchNativeKeyboardEvent({ height: 0, targetHeight: 0, durationMs: 277, phase: "closing" });
    try {
      act(() => {
        editor.focus();
        open();
        dispatchNativeKeyboardEvent({ height: 280, targetHeight: 280, durationMs: 0, phase: "closing" });
      });
      expect(document.activeElement).toBe(editor);
      act(close);
      expect(composer.dataset.expanded).toBe("false");
      expect(document.activeElement).not.toBe(editor);
      act(() => {
        editor.focus();
        dispatchNativeKeyboardEvent({ height: 0, durationMs: 0, phase: "closed" });
      });
      expect(document.activeElement).toBe(editor);
      expect(composer.dataset.expanded).toBe("true");
      act(() => {
        open();
        tool.focus();
        close();
      });
      expect(document.activeElement).toBe(tool);
      expect(composer.dataset.expanded).toBe("true");
    } finally {
      act(() => dispatchNativeKeyboardEvent({ height: 0, durationMs: 0, phase: "closed" }));
    }
  });

  it.each([false, true])("reuses only unchanged phone rows on timed dismissal (resized: %s)", (resized) => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
    const animations: { startTime: number | null; onfinish?: () => void }[] = [];
    const animate = () => {
      const animation = { startTime: null, timeline: document.timeline, cancel: vi.fn() };
      animations.push(animation);
      return animation;
    };
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
    try {
      const { getByTestId } = render(<Harness tier="mobile" alwaysCompact />);
      const field = getByTestId("editor");
      field.className = "composer-editor";
      const box = getByTestId("composer");
      const parent = box.parentElement!;
      parent.classList.add("dock");
      parent.dataset.phoneTalk = "true";
      box.style.cssText = "--motion-sheet: .3s; --motion-sheet-exit: .22s;";
      const surface = document.createElement("span");
      surface.className = "composer-surface";
      box.prepend(surface);
      let foldedReads = 0;
      let width = 380;
      surface.getBoundingClientRect = () => {
        const expanded = box.dataset.expanded === "true" || box.dataset.morphing;
        if (!expanded) foldedReads++;
        const height = expanded ? 102 : 52;
        // Android can report slightly different fractional coordinates for
        // the same dock edge when the taller editor closes with the IME.
        return new DOMRect(0, (expanded ? 800.00002 : 800) - height, width, height);
      };
      act(() => field.focus());
      animations[0]?.onfinish?.();
      animations.length = 0;
      act(() => dispatchNativeKeyboardEvent({ height: 320, phase: "open", durationMs: 0 }));
      if (resized) width = 340;
      foldedReads = 0;
      act(() => dispatchNativeKeyboardEvent({ height: 0, phase: "closing", targetHeight: 0, durationMs: 270 }));
      expect(foldedReads).toBe(resized ? 1 : 0);
      expect(animations.length).toBeGreaterThan(1);
      expect(animations.every((animation) => animation.startTime === performance.now())).toBe(true);
      animations[0]?.onfinish?.();
      expect(box.dataset.morphing).toBeUndefined();
      expect(box.dataset.expanded).toBe("false");
    } finally {
      act(() => dispatchNativeKeyboardEvent({ height: 0, durationMs: 0, phase: "closed" }));
      if (original) Object.defineProperty(Element.prototype, "animate", original);
      else Reflect.deleteProperty(Element.prototype, "animate");
      vi.useRealTimers();
    }
  });

  it("joins a confirmed keyboard dismissal after blur without shrinking during an accessory height change", () => {
    vi.useFakeTimers();
    try {
      const { getByTestId } = render(<Harness tier="mobile" alwaysCompact />);
      const editor = getByTestId("editor");
      const composer = getByTestId("composer");
      act(() => {
        editor.focus();
        dispatchNativeKeyboardEvent({ height: 320, durationMs: 0, phase: "open" });
      });
      act(() => {
        editor.blur();
        vi.advanceTimersByTime(32);
        dispatchNativeKeyboardEvent({ height: 300, targetHeight: 270, durationMs: 0, phase: "closing" });
      });
      expect(composer.dataset.expanded).toBe("true");
      act(() => {
        dispatchNativeKeyboardEvent({ height: 270, targetHeight: 0, durationMs: 0, phase: "closing" });
      });
      expect(composer.dataset.expanded).toBe("false");
    } finally {
      act(() => dispatchNativeKeyboardEvent({ height: 0, durationMs: 0, phase: "closed" }));
      vi.useRealTimers();
    }
  });

  it("defers blur collapse while keyboard motion is animating and collapses once settled", async () => {
    vi.useFakeTimers();
    try {
      const { getByTestId } = render(<Harness tier="mobile" />);
      const composer = getByTestId("composer");
      const pane = composer.closest<HTMLElement>(".pane-body")!;
      setBoxSize(composer, { width: 370, height: 88 });
      setBoxSize(pane, { width: 390, height: 740 });
      triggerResize();
      expect(composer.dataset.compact).toBe("auto");

      const textarea = document.createElement("textarea");
      composer.appendChild(textarea);
      act(() => {
        textarea.focus();
        textarea.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      });
      expect(composer.dataset.expanded).toBe("true");

      // Start an active keyboard-motion session on a mock stage dock
      const stageApp = document.createElement("div");
      stageApp.className = "app";
      stageApp.dataset.tier = "mobile";
      stageApp.innerHTML = `<main class="stage"><div class="conv"><div class="dock" style="padding-bottom: 44px;"></div></div></main>`;
      document.body.appendChild(stageApp);
      const dock = stageApp.querySelector<HTMLElement>(".dock")!;
      Object.defineProperty(dock, "getBoundingClientRect", {
        configurable: true,
        value: () => new DOMRect(0, 760, 390, 84),
      });
      if (typeof Element.prototype.animate !== "function") {
        Object.defineProperty(Element.prototype, "animate", {
          configurable: true,
          writable: true,
          value: vi.fn(() => ({ cancel: vi.fn(), finished: Promise.resolve(), onfinish: null, oncancel: null })),
        });
      }
      const ctrl = createKeyboardMotionController({ getAppEl: () => stageApp, commitLayout: () => {} });
      const baseKb: KeyboardState = {
        inset: 0,
        rawHeight: 0,
        targetHeight: null,
        open: false,
        phase: "closed",
        durationMs: 0,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
        viewportOffsetTop: 0,
        stableWidth: window.innerWidth,
        viewportHeight: 844,
        viewportDurationMs: 0,
        stableHeight: 844,
      };
      try {
        ctrl.apply(baseKb, 1, false, false);
        ctrl.apply(
          { ...baseKb, inset: 120, rawHeight: 120, targetHeight: 336, open: true, phase: "opening" },
          1,
          false,
          true,
        );

        // Blur while keyboard motion is active -> collapse is deferred so `.dock` doesn't jump mid-air!
        act(() => {
          textarea.blur();
          textarea.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
          vi.advanceTimersByTime(32);
        });
        expect(composer.dataset.expanded).toBe("true");

        // Once keyboard motion settles -> deferred collapse runs cleanly!
        act(() => {
          ctrl.apply({ ...baseKb, inset: 336, rawHeight: 336, open: true, phase: "open" }, 1, false, false);
        });
        expect(composer.dataset.expanded).toBe("false");
      } finally {
        ctrl.dispose();
        stageApp.remove();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("glides dock-above siblings, all floating stage pills, and horizontal scaleX bloom without overlapping or triple-stacking shadows", () => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
    const animations = new Map<
      Element,
      { keys: Keyframe[]; cancel: ReturnType<typeof vi.fn>; onfinish?: () => void }
    >();
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value(this: Element, keys: Keyframe[]) {
        const anim = {
          keys,
          cancel: vi.fn(),
          effect: { getComputedTiming: () => ({ progress: 0.5 }) },
        };
        animations.set(this, anim);
        return anim;
      },
    });
    try {
      function DockHarness() {
        const { box, compact, expanded } = useCompactComposer(true, { alwaysCompact: true });
        return (
          <div className="app" data-tier="mobile">
            <div className="conv">
              <div className="scroll-stage">
                <div className="scroll" data-pin="latest">
                  <div className="col" />
                </div>
                <div className="conv-history-bar" data-testid="history-bar" />
                <div className="conv-fork-dock" data-testid="fork-dock" />
                <div className="jump-dock" data-testid="jump-dock" />
              </div>
              <div className="dock" data-testid="dock">
                <div className="dock-in">
                  <div className="goal-dock" data-testid="goal-dock" />
                  <div className="queue-strip" data-testid="queue-strip" />
                  <div
                    ref={box}
                    className="composer"
                    data-testid="composer"
                    data-compact={compact ? "auto" : "off"}
                    data-expanded={expanded ? "true" : undefined}
                  >
                    <span className="composer-surface" data-testid="surface" />
                    <input data-testid="editor" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      }

      const { getByTestId } = render(<DockHarness />);
      const dock = getByTestId("dock");
      const composer = getByTestId("composer");
      const surface = getByTestId("surface");
      const queueStrip = getByTestId("queue-strip");
      const goalDock = getByTestId("goal-dock");
      const jumpDock = getByTestId("jump-dock");
      const forkDock = getByTestId("fork-dock");
      const historyBar = getByTestId("history-bar");
      const scroll = dock.parentElement!.querySelector<HTMLElement>(".scroll")!;
      const col = scroll.querySelector<HTMLElement>(".col")!;

      composer.style.cssText = "--motion-sheet: 260ms; --motion-sheet-exit: 200ms; --radius-composer: 28px;";
      setBoxSize(scroll, { width: 390, height: 660 });
      Object.defineProperty(col, "offsetHeight", { configurable: true, value: 1400 });
      Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1400 });
      scroll.scrollTop = 740;
      dock.getBoundingClientRect = () => new DOMRect(0, 730, 390, 114);
      const isExpandedBox = () => composer.dataset.expanded === "true" || composer.dataset.morphing === "true";
      // Resting pill is 16px narrower (350px centered) and 44px tall; expanded card is 366px × 100px.
      composer.getBoundingClientRect = () =>
        isExpandedBox() ? new DOMRect(12, 734, 366, 100) : new DOMRect(20, 790, 350, 44);
      surface.getBoundingClientRect = composer.getBoundingClientRect;

      act(() => getByTestId("editor").focus());
      expect(isComposerMorphing()).toBe(true);
      // Margin hold belongs to `.dock` (NOT `.composer`) so `.queue-strip` & `.goal-dock` are never overlapped.
      expect(dock.style.marginTop).toBe("-56px");
      expect(composer.style.getPropertyValue("--composer-morph-height")).toBe("100px");
      expect(composer.style.marginTop).toBe("");
      // Middle surface slice suppresses boxShadow so drop shadows never triple-stack during morph.
      const surfaces = composer.querySelectorAll<HTMLElement>(".composer-surface");
      expect(surfaces).toHaveLength(3);
      expect(surfaces[2]?.style.boxShadow).toBe("none");
      // Horizontal + vertical bloom ("小一号转大") scales X smoothly from 350/366 -> 1.
      const upper = composer.querySelector<HTMLElement>(".composer-surface-top")!;
      expect(animations.get(upper)?.keys[0]?.transform).toContain("scale(0.9563,");
      expect(animations.get(upper)?.keys.at(-1)?.transform).toContain("scaleX(1.0000)");
      // Siblings above `.composer` inside `.dock-in` ride upward from +56px -> 0px in 1:1 lockstep with rim.
      expect(animations.get(queueStrip)?.keys[0]?.translate).toBe("0 56.00px");
      expect(animations.get(queueStrip)?.keys.at(-1)?.translate).toBe("0 0.00px");
      expect(animations.get(goalDock)?.keys[0]?.translate).toBe("0 56.00px");
      expect(animations.get(goalDock)?.keys.at(-1)?.translate).toBe("0 0.00px");
      // All floating stage pills glide up together in lockstep.
      for (const pill of [jumpDock, forkDock, historyBar]) {
        expect(animations.get(pill)?.keys[0]?.translate).toBe("0 0.00px");
        expect(animations.get(pill)?.keys.at(-1)?.translate).toBe("0 -56.00px");
      }
      // Standalone morph clips `.scroll` cleanly.
      expect(animations.get(scroll)?.keys.at(-1)?.clipPath).toBe("inset(0px 0px 56.00px 0px)");

      act(() => animations.get(upper)?.onfinish?.());
      expect(isComposerMorphing()).toBe(false);
      expect(dock.style.marginTop).toBe("");
      expect(composer.style.getPropertyValue("--composer-morph-height")).toBe("");
    } finally {
      if (original) Object.defineProperty(Element.prototype, "animate", original);
      else Reflect.deleteProperty(Element.prototype, "animate");
      vi.useRealTimers();
    }
  });

  it("prevents frame-0 upward jump when collapsing a partially-filled thread where scrollTop clamps by less than growth", () => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
    const animations = new Map<
      Element,
      { keys: Keyframe[]; cancel: ReturnType<typeof vi.fn>; onfinish?: () => void }
    >();
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value(this: Element, keys: Keyframe[]) {
        const anim = { keys, cancel: vi.fn() };
        animations.set(this, anim);
        return anim;
      },
    });
    try {
      const { getByTestId } = render(<Harness tier="mobile" alwaysCompact />);
      const composer = getByTestId("composer");
      const stage = composer.parentElement!;
      stage.classList.add("conv");
      stage.insertAdjacentHTML(
        "afterbegin",
        '<div class="scroll-stage"><div class="scroll" data-pin="latest"><div class="col"></div></div></div>',
      );
      const col = stage.querySelector<HTMLElement>(".col")!;
      const scroll = col.parentElement!;
      setBoxSize(scroll, { width: 360, height: 620 });
      Object.defineProperty(col, "offsetHeight", { configurable: true, value: 640 });
      Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 640 });
      // Partially filled: only 20px of overflow while expanded (growth is 56px).
      scroll.scrollTop = 20;
      composer.style.cssText = "--motion-sheet: 260ms; --motion-sheet-exit: 200ms;";
      const surface = document.createElement("span");
      surface.className = "composer-surface";
      composer.prepend(surface);
      const openBox = () => composer.dataset.expanded === "true" || composer.dataset.morphing === "true";
      composer.getBoundingClientRect = () => (openBox() ? new DOMRect(0, 700, 360, 100) : new DOMRect(0, 756, 360, 44));
      surface.getBoundingClientRect = composer.getBoundingClientRect;

      // Expand first, finish cleanly
      act(() => getByTestId("editor").focus());
      act(() => animations.get(composer.querySelector(".composer-surface-top")!)?.onfinish?.());
      scroll.scrollTop = 20;
      animations.clear();

      // Now blur to collapse: browser only has 20px of scrollTop to clamp (NOT 56px!)
      act(() => {
        getByTestId("editor").blur();
        vi.advanceTimersByTime(32);
      });
      const colKeys = animations.get(col)?.keys;
      expect(colKeys?.[0]?.translate).toBe("0 -20px");
      expect(colKeys?.at(-1)?.translate).toBe("0 0px");
    } finally {
      if (original) Object.defineProperty(Element.prototype, "animate", original);
      else Reflect.deleteProperty(Element.prototype, "animate");
      vi.useRealTimers();
    }
  });

  it("fires onExpand once on each resting-to-expanded transition without re-firing while already expanded", () => {
    vi.useFakeTimers();
    const onExpand = vi.fn();
    function ExpandHarness() {
      const { box, compact, expanded } = useCompactComposer(true, { alwaysCompact: true, onExpand });
      return (
        <div
          ref={box}
          className="composer"
          data-testid="composer"
          data-compact={compact ? "auto" : "off"}
          data-expanded={expanded ? "true" : "false"}
        >
          <input data-testid="editor" />
          <button type="button" data-testid="chip">
            Model
          </button>
        </div>
      );
    }
    try {
      const { getByTestId } = render(<ExpandHarness />);
      const editor = getByTestId("editor");
      const chip = getByTestId("chip");

      expect(onExpand).not.toHaveBeenCalled();

      act(() => {
        editor.focus();
      });
      expect(onExpand).toHaveBeenCalledTimes(1);

      // Moving focus between controls while already expanded must NOT re-fire onExpand.
      act(() => {
        chip.focus();
        editor.focus();
      });
      expect(onExpand).toHaveBeenCalledTimes(1);

      // Collapsing back to resting capsule does not fire onExpand.
      act(() => {
        editor.blur();
        vi.advanceTimersByTime(32);
      });
      expect(getByTestId("composer").dataset.expanded).toBe("false");
      expect(onExpand).toHaveBeenCalledTimes(1);

      // Expanding again from resting fires onExpand once more.
      act(() => {
        editor.focus();
      });
      expect(onExpand).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("locks folded draft caret and editor scroll to the end on capsule tap without overriding later expanded taps", () => {
    vi.useFakeTimers();
    const onExpandThread = vi.fn();
    const draftValue = "First line preview\nSecond line\nThird final line";

    function FoldedDraftHarness() {
      const editorRef = useRef<ComposerEditorHandle>(null);
      const restingRef = useRef(true);
      const caretLock = useFoldedDraftCaretLock({
        isRestingCapsule: () => restingRef.current,
        getText: () => draftValue,
        focusEnd: () => editorRef.current?.focus(),
      });
      const { box, compact, expanded } = useCompactComposer(true, {
        alwaysCompact: true,
        onExpand: () => {
          onExpandThread();
          caretLock.onExpand();
        },
      });
      restingRef.current = compact && !expanded;
      return (
        // biome-ignore lint/a11y/noStaticElementInteractions: mirrors Composer's resting-capsule tap container in test harness
        // biome-ignore lint/a11y/useKeyWithClickEvents: test harness exercises pointer tap on folded composer draft
        <div
          ref={box}
          className="composer"
          data-testid="composer"
          data-compact={compact ? "auto" : "off"}
          data-expanded={expanded ? "true" : "false"}
          onPointerDown={(e) => caretLock.armFromPointer(e.target)}
          onMouseDown={(e) => {
            if (restingRef.current) caretLock.armFromPointer(e.target);
          }}
          onClick={(e) => {
            caretLock.consumeClick(e.target);
          }}
        >
          <button type="button" data-testid="add-btn">
            +
          </button>
          <ComposerEditor
            ref={editorRef}
            value={draftValue}
            placeholder="Reply"
            ariaLabel="Editor"
            onChange={vi.fn()}
          />
        </div>
      );
    }

    try {
      const { getByRole, getByTestId } = render(<FoldedDraftHarness />);
      const editor = getByRole("textbox");
      const firstPara = editor.querySelector("p")!;
      setBoxSize(editor, { width: 320, height: 60 });
      Object.defineProperty(editor, "scrollHeight", { configurable: true, value: 180 });

      // Simulate tapping directly on line 1 of the folded single-line capsule.
      act(() => {
        fireEvent.pointerDown(firstPara);
        editor.focus();
        // Native browser tap placement initially drops the DOM caret at offset 3 on line 1 before click.
        const sel = document.getSelection()!;
        sel.collapse(firstPara.firstChild!, 3);
        fireEvent.click(firstPara);
        vi.advanceTimersByTime(32);
      });

      expect(onExpandThread).toHaveBeenCalledTimes(1);
      expect(getByTestId("composer").dataset.expanded).toBe("true");
      // Caret must land at the end of the final paragraph, and editor scrollTop must reveal the bottom.
      const selAfterExpand = document.getSelection()!;
      const lastPara = editor.querySelectorAll("p")[2]!;
      expect(lastPara.contains(selAfterExpand.focusNode)).toBe(true);
      expect(selAfterExpand.focusOffset).toBe("Third final line".length);
      expect(editor.scrollTop).toBe(180);

      // Once already expanded, tapping line 1 must leave the user's chosen caret position intact.
      act(() => {
        fireEvent.pointerDown(firstPara);
        const sel = document.getSelection()!;
        sel.collapse(firstPara.firstChild!, 5);
        fireEvent.click(firstPara);
        vi.advanceTimersByTime(32);
      });
      expect(firstPara.contains(document.getSelection()!.focusNode)).toBe(true);
      expect(document.getSelection()!.focusOffset).toBe(5);
      expect(onExpandThread).toHaveBeenCalledTimes(1);

      // Collapse back, then expand via the `+` button: must NOT steal focus from `+` to the editor.
      act(() => {
        editor.blur();
        vi.advanceTimersByTime(32);
      });
      expect(getByTestId("composer").dataset.expanded).toBe("false");
      const addBtn = getByTestId("add-btn");
      act(() => {
        addBtn.focus();
        vi.advanceTimersByTime(32);
      });
      expect(document.activeElement).toBe(addBtn);
      expect(onExpandThread).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Responsive dialog and composer CSS guardrails", () => {
  const stylesDir = resolve(import.meta.dirname, "../styles");
  const baseCss = readFileSync(resolve(stylesDir, "base.css"), "utf8");
  const touchCss = readFileSync(resolve(stylesDir, "touch.css"), "utf8");
  const mobileCss = readFileSync(resolve(stylesDir, "mobile.css"), "utf8");
  const settingsCss = readFileSync(resolve(stylesDir, "settings.css"), "utf8");

  it("scales modal dialogs monotonically via --dlg-max-w and --dlg-scale tokens", () => {
    expect(baseCss).toContain("--dlg-max-w:");
    expect(baseCss).toContain("--dlg-scale:");
    expect(baseCss).toContain("calc(var(--dlg-max-w) * var(--dlg-scale))");
    expect(touchCss).toContain("@media (max-width: 440px)");
    expect(touchCss).toMatch(/\.dlg\.is-mobile-sheet\.wiz\s*\{[^}]*min-height:\s*0;/);
    expect(touchCss).not.toContain("min-height: min(460px");
  });

  it("keeps Command Palette and Shortcut Cheatsheet scaled cleanly without grid collapse", () => {
    expect(mobileCss).toMatch(/\.dlg\.pal-mobile\s*\{[^}]*calc\(var\(--dlg-max-w/);
    expect(mobileCss).not.toMatch(/\.dlg\.pal-mobile\s*\{[^}]*width:\s*100%;\s*max-width:\s*none;/);
    expect(settingsCss).toMatch(/\.dlg\.cs-dlg\s*\{[^}]*--dlg-max-w:\s*860px;/);
    expect(settingsCss).not.toMatch(/\.cs-veil\s*\{[^}]*display:\s*grid;/);
  });

  it("scopes iOS/coarse 16px anti-zoom rule away from fine-pointer narrow desktop windows", () => {
    expect(mobileCss).toContain(':root:is([data-os="ios"], [data-os="ipados"], [data-pointer="coarse"])');
    expect(mobileCss).not.toContain(':root:is([data-tier="mobile"], [data-os="ios"], [data-os="ipados"])');
  });

  it("keeps the composer toolbar on a single row with progressive @container composer compression", () => {
    const threadCss = readFileSync(resolve(stylesDir, "thread.css"), "utf8");
    expect(threadCss).toContain("container-name: composer;");
    expect(threadCss).toContain("@container composer (max-width: 540px)");
    expect(threadCss).toContain("@container composer (max-width: 420px)");
    expect(threadCss).toContain("@container composer (max-width: 390px)");
    expect(threadCss).toContain(":where(.cbar .r) .chip:not(.icon)");
    expect(threadCss).not.toMatch(/\.cbar\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(threadCss).not.toContain('.composer[data-compact="auto"] .cbar > .l {\n    flex-basis: 100%;');
    expect(touchCss).toContain("@container composer (max-width: 520px)");
    expect(touchCss).toContain("@container composer (max-width: 400px)");
  });

  it("keeps mobile composer GPU-composited (zero backdrop-filter blur and zero layout-reflow keyboard transitions)", () => {
    const shellCss = readFileSync(resolve(stylesDir, "shell.css"), "utf8");
    const composerRule =
      /\.app\[data-tier="mobile"\]\s+\.composer:not\(\[data-compact="auto"\]\),\s*\.app\[data-tier="mobile"\]\s+\.composer\[data-compact="auto"\]\s*>\s*\.composer-surface\s*\{[\s\S]*?\}/.exec(
        mobileCss,
      )?.[0] ?? "";
    expect(composerRule).toContain("background: var(--glass-composer);");
    expect(composerRule).not.toContain("backdrop-filter");
    // Dock, mobile hub pane-body, dialogs, BottomSheets, tablet sidebars, and keyboard-viewport rely on
    // single-pass GPU translate3d glides, never per-frame layout transitions on padding-bottom / margin-bottom / bottom / height.
    expect(mobileCss).not.toMatch(/\.app\[data-tier="mobile"\]\s+\.dock\s*\{[^}]*transition:\s*padding-bottom/);
    expect(mobileCss).not.toMatch(/\.dock\s*\{[^}]*transition:\s*margin-bottom/);
    expect(shellCss).not.toMatch(/\.app\[data-keyboard-viewport\]\s*\{[^}]*transition:\s*height/);
    expect(baseCss).not.toMatch(/\.veil\s*\{[^}]*transition:\s*padding-bottom/);
    expect(touchCss).not.toMatch(/\.veil\.is-mobile-dlg\s*\{[^}]*transition:\s*padding-bottom/);
    expect(touchCss).not.toMatch(/\.rsheet\s*\{[^}]*bottom\s+var\(--kb-duration/);
    expect(shellCss).not.toMatch(/\.app\[data-left-seat="sheet"\]\s+\.sb\s*\{[^}]*padding-bottom\s+var\(--kb-duration/);
    expect(shellCss).not.toMatch(
      /\.app\[data-right-seat="sheet"\]\s+\.rb\s*\{[^}]*padding-bottom\s+var\(--kb-duration/,
    );
    // Tablet Web/H5 medium-sheet sidebars must stay anchored inside `.app[data-keyboard-viewport]`
    // spanning the full CSS Grid area (`1 / -1`) so `top`/`bottom` resolve against `.app`, not row 2.
    expect(shellCss).toContain('.app[data-keyboard-viewport][data-left-seat="sheet"] .sb');
    expect(shellCss).toContain('.app[data-keyboard-viewport][data-right-seat="sheet"] .rb');
    expect(shellCss).toMatch(
      /\.app\[data-keyboard-viewport\]\[data-right-seat="sheet"\]\s+\.rb\s*\{[^}]*position:\s*absolute;[^}]*grid-column:\s*1\s*\/\s*-1;[^}]*grid-row:\s*1\s*\/\s*-1;/,
    );
    // Bottom corner clearance must not override inheriting custom properties on :root[data-kb-open="true"].
    expect(baseCss).not.toMatch(/:root\[data-kb-open="true"\]\s*\{[^}]*--corner-bl-x/);
  });

  it("drives compact composer and expand surface motion strictly on GPU (zero layout-reflow WAAPI)", () => {
    const hookSrc = readFileSync(resolve(import.meta.dirname, "use-compact-composer.ts"), "utf8");
    const modeBarSrc = readFileSync(resolve(import.meta.dirname, "ComposerModeBar.tsx"), "utf8");
    const onboardingCss = readFileSync(resolve(import.meta.dirname, "../onboarding/onboarding.css"), "utf8");

    expect(hookSrc).toContain("translate3d(");
    expect(hookSrc).not.toContain("borderRadius:");
    expect(modeBarSrc).not.toMatch(/height:\s*`\$\{fromH\}px`/);
    expect(onboardingCss).not.toMatch(/\.ob\s*\{[^}]*transition:\s*padding-bottom/);
    expect(mobileCss).not.toMatch(/\.mob-bnav-wrap::before\s*\{[^}]*position:\s*fixed;/);

    // Bottom-anchored bloom, data-corner-fit="off" keyboard inset parity, and GPU blur pausing on active motion.
    const threadCss = readFileSync(resolve(stylesDir, "thread.css"), "utf8");
    expect(threadCss).toMatch(/\.composer-surface\s*\{[^}]*transform-origin:\s*bottom;/);
    expect(touchCss).toMatch(
      /:root\[data-corner-fit="off"\]\s+\.rsheet:is\(\.is-on,\s*\[data-open="true"\]\)\s*\{[^}]*bottom:\s*var\(--kb-inset,\s*0px\);/,
    );
    expect(touchCss).toMatch(
      /:root\[data-corner-fit="off"\]\s+\.veil\.is-mobile-dlg\s*\{[^}]*var\(--kb-inset,\s*0px\)/,
    );
    expect(touchCss).toContain('.rsheet[data-sheet-animating="true"]');
    expect(touchCss).toContain('[data-overlay-exit="true"] :is(.dlg, .rsheet, .pop)');
    expect(mobileCss).toContain(':root[data-tier="mobile"][data-kb-animating="true"]');

    // Top-bar lock & viewport stability guardrails: html+body lock scroll, mobile topbar never transitions transform
    // by default or gates --vv-offset-top behind data-kb-open, and mobile Web shells fit visual viewport cleanly.
    const shellCss = readFileSync(resolve(stylesDir, "shell.css"), "utf8");
    const shellTsx = readFileSync(resolve(import.meta.dirname, "../shell/Shell.tsx"), "utf8");
    expect(baseCss).toMatch(/html,\s*body\s*\{[^}]*overflow:\s*clip;/);
    expect(shellCss).toMatch(/\.app\s*\{[^}]*overflow:\s*clip;/);
    expect(shellCss).toMatch(/\.pane\s*\{[^}]*overflow:\s*clip;/);
    expect(shellCss).toMatch(/\.pane-body\.flex\s*\{[^}]*overflow:\s*clip;/);
    expect(mobileCss).toMatch(/\.app\[data-tier="mobile"\]\s*\{[^}]*overflow:\s*clip;/);
    expect(threadCss).toMatch(/\.scroll-stage\s*\{[^}]*overflow:\s*clip;/);
    expect(shellTsx).toContain('const fitKeyboardViewport = api.platform.kind === "web" && env.keyboardAware;');
    expect(mobileCss).toContain('.app[data-tier="mobile"][data-keyboard-viewport]');
    expect(mobileCss).toMatch(
      /\.app\[data-tier="mobile"\]:where\(\[data-keyboard-viewport\]\)\s+\.dock:not\(\s*\.mob-create-stage:not\(\[data-sending\]\) > \.dock,\s*\.newwrap > \.dock\s*\)/,
    );
    const mobTopRule = /^\.mob-top\s*\{[\s\S]*?\}/m.exec(mobileCss)?.[0] ?? "";
    expect(mobTopRule).not.toContain("transform var(--motion-overlay)");
    expect(mobileCss).not.toContain(
      ':root[data-kb-open="true"] .app[data-tier="mobile"]:not([data-computer-immersive="true"]) > .mob-top',
    );
    expect(mobileCss).toContain(
      '.app[data-tier="mobile"]:not([data-keyboard-viewport], [data-computer-immersive="true"]) > .mob-top',
    );
    expect(settingsCss).not.toContain(
      ':root[data-tier="mobile"][data-kb-open="true"] .set-veil[data-seat="push"] .set-hd',
    );
    expect(threadCss).toContain('.queue-strip:has(+ .composer[data-compact="auto"])');
    expect(mobileCss).toMatch(
      /\.composer\[data-compact="auto"\]:not\(\[data-expanded\], \[data-morphing\], \[data-has-blocked\], \[data-has-materials\]\)\s*\{[^}]*margin-inline:\s*8px;/,
    );
  });

  it("tightens the mobile floating top bar height and tall safe-area cushion uniformly across surfaces", () => {
    const shellCss = readFileSync(resolve(stylesDir, "shell.css"), "utf8");
    const computerCss = readFileSync(
      resolve(import.meta.dirname, "../destinations/computer/computer-dest.css"),
      "utf8",
    );

    expect(mobileCss).toContain("--mob-top-pill-h: 38px;");
    expect(mobileCss).toContain(
      "--mob-top-pad-t: max(6px, calc(var(--sat-eff) - min(5px, max(0px, calc(var(--sat-eff) - 48px)))));",
    );
    expect(mobileCss).toContain(
      "--mob-top-total: calc(var(--mob-top-pad-t) + var(--mob-top-pill-h) + var(--mob-top-pad-b));",
    );
    expect(mobileCss).toContain("--mob-top-pill-h: 34px;");
    expect(mobileCss).toMatch(/\.app\[data-tier="mobile"\]\s+\.mob-title-subrow\s*\{[^}]*display:\s*none;/);
    // Unified top scroll-fade mask starts at --mob-top-pad-t so scrolled content never peeks above topbar pills.
    expect(mobileCss).toContain("transparent var(--mob-top-pad-t)");
    expect(computerCss).toContain("var(--mob-top-total,");
    expect(computerCss).toContain("transparent var(--mob-top-pad-t,");
    expect(shellCss).toContain("--update-top: calc(var(--mob-top-total,");
  });
});
