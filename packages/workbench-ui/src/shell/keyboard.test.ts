import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchNativeKeyboardEvent, getKeyboardState, type KeyboardState, keyboardLayoutHeight } from "./keyboard.ts";
import {
  buildContactScrollKeyframes,
  computeDockLiftPx,
  computeScrollShiftPx,
  createKeyboardMotionController,
  ensureFocusedEditableVisible,
  isKeyboardAnimating,
} from "./keyboard-motion.ts";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.dispatchEvent(new Event("resize"));
});

function tabletViewport() {
  vi.useFakeTimers();
  const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerWidth", 820);
  const resize = (layoutHeight: number, visibleHeight: number, top = 0, scale = 1) => {
    vi.stubGlobal("innerHeight", layoutHeight);
    Object.assign(viewport, { height: visibleHeight, offsetTop: top, scale });
    window.dispatchEvent(new Event("resize"));
    return getKeyboardState();
  };
  resize(800, 800);
  const input = document.body.appendChild(document.createElement("textarea"));
  input.focus();
  return { resize, input };
}

it("accounts for browser pan separately from keyboard height, tolerates fractional DPR scale drift, and ignores pinch zoom", () => {
  const { resize } = tabletViewport();
  const opening = resize(800, 480, 60);
  expect(opening).toMatchObject({ open: true, viewportHeight: 480, viewportOffsetTop: 60, inset: 260 });
  expect(opening.viewportDurationMs).toBeGreaterThan(0);
  expect(resize(800, 480, 60, 1.000001)).toMatchObject({
    open: true,
    viewportHeight: 480,
    viewportOffsetTop: 60,
    inset: 260,
  });
  expect(resize(800, 480, 320)).toMatchObject({ open: true, viewportHeight: 480, inset: 0 });
  expect(resize(800, 800).viewportDurationMs).toBeGreaterThan(0);
  expect(resize(800, 400, 100, 2)).toMatchObject({ open: false, viewportHeight: 800, viewportOffsetTop: 0, inset: 0 });
});

it("bounds a negative Safari visual height when the keyboard and tab bar meet in landscape", () => {
  const { resize } = tabletViewport();
  vi.stubGlobal("innerWidth", 874);
  expect(resize(292, -12)).toMatchObject({ open: true, viewportHeight: 0, rawHeight: 292, inset: 292 });
  expect(resize(292, 292)).toMatchObject({ open: false, viewportHeight: 292, rawHeight: 0, inset: 0 });
});

it("follows incremental layout resizes without a second animation or losing the pre-keyboard height on blur", () => {
  const { resize, input } = tabletViewport();
  vi.advanceTimersByTime(400);
  for (const height of [760, 700, 640, 560, 480]) {
    expect(resize(height, height)).toMatchObject({
      stableHeight: 800,
      viewportHeight: height,
      viewportDurationMs: 0,
      inset: 0,
    });
  }
  input.blur();
  expect(resize(480, 480)).toMatchObject({ open: true, stableHeight: 800 });
  expect(resize(800, 800)).toMatchObject({ open: false, viewportHeight: 800 });
});

it("ignores mismatched phone dimensions while the keyboard and shell resize in different frames", () => {
  const { resize } = tabletViewport();
  vi.stubGlobal("innerWidth", 844);
  const landscape = resize(390, 148);
  expect(keyboardLayoutHeight(landscape, 844)).toBe(390);
  vi.stubGlobal("innerWidth", 390);
  const portrait = resize(844, 526);
  expect(keyboardLayoutHeight(portrait, 844)).toBe(0);
  expect(keyboardLayoutHeight(landscape, 390)).toBe(0);
  expect(keyboardLayoutHeight(portrait, 390)).toBe(844);
});

it("rebases a focused tablet on rotation without inventing another keyboard gesture", () => {
  const { resize, input } = tabletViewport();
  resize(1180, 1180);
  expect(resize(1180, 773).phase).toBe("opening");
  vi.stubGlobal("innerWidth", 1180);
  expect(resize(820, 443)).toMatchObject({
    stableWidth: 1180,
    stableHeight: 820,
    viewportHeight: 443,
    inset: 377,
    phase: "open",
    viewportDurationMs: 0,
  });
  vi.stubGlobal("innerWidth", 820);
  expect(resize(1180, 773)).toMatchObject({
    stableWidth: 820,
    stableHeight: 1180,
    viewportHeight: 773,
    inset: 407,
    phase: "open",
    viewportDurationMs: 0,
  });
  vi.advanceTimersByTime(400);
  expect(document.activeElement).toBe(input);
  expect(getKeyboardState().viewportHeight).toBe(773);
  expect(resize(1180, 1180).phase).toBe("closing");
});

it("keeps native closing and interrupted opening frames authoritative while the browser viewport lags", () => {
  const { resize } = tabletViewport();
  try {
    resize(800, 500);
    const frames = [
      [300, "open"],
      [170, "closing"],
      [40, "closing"],
      [0, "closed"],
      [38, "opening"],
      [90, "opening"],
      [210, "opening"],
    ] as const;
    for (const [height, phase] of frames) {
      dispatchNativeKeyboardEvent({ height, phase, durationMs: 0 });
      expect(getKeyboardState()).toMatchObject({ inset: height, rawHeight: height, durationMs: 0 });
    }
  } finally {
    dispatchNativeKeyboardEvent({ height: 0 });
  }
});

it("finishes a native dismissal without starting an extra browser glide", () => {
  tabletViewport();
  dispatchNativeKeyboardEvent({ height: 312, phase: "open", durationMs: 0 });
  const mark = performance.now();
  dispatchNativeKeyboardEvent({ height: 0, targetHeight: 0, phase: "closing", durationMs: 277 });
  expect(getKeyboardState().dismissalStart).toBeGreaterThanOrEqual(mark);
  dispatchNativeKeyboardEvent({ height: 0, phase: "closed", durationMs: 0 });
  expect(getKeyboardState().dismissalStart).toBeUndefined();
  expect(getKeyboardState()).toMatchObject({ inset: 0, phase: "closed", durationMs: 0, viewportDurationMs: 0 });
});

it("samples the visual viewport on browser resize and reuses it across native animation frames", () => {
  const { resize } = tabletViewport();
  resize(800, 800);
  const read = vi.fn(() => 800);
  Object.defineProperty(window.visualViewport, "height", { configurable: true, get: read });
  window.dispatchEvent(new Event("resize"));
  expect(read).toHaveBeenCalled();
  read.mockClear();
  try {
    for (const height of [10, 80, 160, 280]) {
      dispatchNativeKeyboardEvent({ height, phase: "opening", durationMs: 0 });
      expect(getKeyboardState().inset).toBe(height);
    }
    expect(read).not.toHaveBeenCalled();
  } finally {
    dispatchNativeKeyboardEvent({ height: 0, phase: "closed", durationMs: 0 });
  }
});

it("drops synthetic viewport duration immediately when browser visualViewport streams consecutive same-direction frames", () => {
  const { resize } = tabletViewport();
  vi.advanceTimersByTime(400);
  // First jump >= 100px arms a brisk web catch-up glide.
  const first = resize(800, 680);
  expect(first.viewportDurationMs).toBeGreaterThan(0);
  expect(first.viewportDurationMs).toBeLessThanOrEqual(160);
  // Rapid follow-up step in the same direction proves live streaming: drop synthetic duration to 0 immediately.
  vi.advanceTimersByTime(16);
  const second = resize(800, 610);
  expect(second.viewportDurationMs).toBe(0);
  vi.advanceTimersByTime(16);
  const third = resize(800, 540);
  expect(third.viewportDurationMs).toBe(0);
  // Idle debounce MUST settle streaming H5 frames so keyboard-motion commits atomically instead of hanging forever.
  expect(third.phase).toBe("opening");
  vi.advanceTimersByTime(140);
  expect(getKeyboardState()).toMatchObject({ phase: "open", open: true, viewportDurationMs: 0 });
});

it("treats incremental streaming H5 frames as opening from frame 1 and settles cleanly after stream ends", () => {
  const { resize } = tabletViewport();
  vi.advanceTimersByTime(400);
  const f1 = resize(800, 740);
  expect(f1.phase).toBe("opening");
  expect(f1.viewportDurationMs).toBe(0);
  // Coincident resize/scroll events must not end the session below 100px.
  expect(resize(800, 740).phase).toBe("opening");
  vi.advanceTimersByTime(16);
  const f2 = resize(800, 620);
  expect(f2.phase).toBe("opening");
  expect(f2.viewportDurationMs).toBe(0);
  vi.advanceTimersByTime(16);
  const f3 = resize(800, 500);
  expect(f3.phase).toBe("opening");
  expect(f3.open).toBe(true);
  vi.advanceTimersByTime(140);
  expect(getKeyboardState().phase).toBe("open");

  // Streaming dismissal also starts in closing and settles cleanly to closed.
  const c1 = resize(800, 650);
  expect(c1.phase).toBe("closing");
  expect(resize(800, 650).phase).toBe("closing");
  vi.advanceTimersByTime(16);
  const c2 = resize(800, 800);
  expect(c2.phase).toBe("closing");
  expect(c2.viewportDurationMs).toBe(0);
  vi.advanceTimersByTime(140);
  expect(getKeyboardState()).toMatchObject({ phase: "closed", open: false, inset: 0 });
});

it("forwards zoom-normalized native targetHeight and clears it when settled", () => {
  vi.useFakeTimers();
  try {
    dispatchNativeKeyboardEvent({ height: 0, targetHeight: 336, phase: "opening", durationMs: 0 });
    expect(getKeyboardState()).toMatchObject({ inset: 0, targetHeight: 336, phase: "opening", durationMs: 0 });
    dispatchNativeKeyboardEvent({ height: 336, targetHeight: 336, phase: "open", durationMs: 0 });
    expect(getKeyboardState()).toMatchObject({ inset: 336, targetHeight: 336, phase: "open" });
  } finally {
    dispatchNativeKeyboardEvent({ height: 0, phase: "closed", durationMs: 0 });
  }
});

describe("keyboard-motion GPU glide math and lifecycle", () => {
  it("keeps the editor and its tray reachable", () => {
    const scroller = document.body.appendChild(document.createElement("div"));
    scroller.className = "scroll";
    scroller.innerHTML = `<div class="newwrap"><div class="dock">
      <div class="composer"><textarea></textarea></div>
    </div><div class="new-composer-tray"></div></div>`;
    const composer = scroller.querySelector<HTMLElement>(".composer")!;
    const tray = scroller.querySelector<HTMLElement>(".new-composer-tray")!;
    const kb = { ...getKeyboardState(), inset: 320, open: true };
    scroller.querySelector("textarea")!.focus();
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 500, 200));
    vi.spyOn(composer, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 180 - scroller.scrollTop, 500, 120),
    );
    const trayRect = vi.spyOn(tray, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 290, 500, 40));
    ensureFocusedEditableVisible(kb, 1);
    expect(scroller.scrollTop).toBe(40);
    trayRect.mockReturnValue(new DOMRect(0, 350, 500, 40));
    ensureFocusedEditableVisible(kb, 1);
    expect(scroller.scrollTop).toBe(72);
  });

  it.each([
    { platform: "H5", fit: true, padding: 0 },
    { platform: "native tablet", fit: false, padding: 66 },
  ])("uses only lost pane space to lift, crop and restore a draft on $platform", ({ fit, padding }) => {
    const app = document.body.appendChild(document.createElement("div"));
    app.innerHTML = `<div class="stage" style="padding-bottom:${padding}px"><div class="scroll"><div class="newwrap">
      <div class="dock"><div class="composer"><div class="composer-editor-wrap"></div><div class="cbar"></div></div></div>
      <div class="new-composer-tray"></div>
    </div></div></div>`;
    const wrap = app.querySelector<HTMLElement>(".newwrap")!;
    const tray = app.querySelector<HTMLElement>(".new-composer-tray")!;
    const toolbar = app.querySelector<HTMLElement>(".cbar")!;
    const body = app.querySelector<HTMLElement>(".composer-editor-wrap")!;
    Object.defineProperty(body, "offsetHeight", { value: 180 });
    vi.spyOn(app.querySelector(".scroll")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 500, 500));
    vi.spyOn(wrap, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 500, 500));
    vi.spyOn(wrap.querySelector(".composer")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 260, 500, 250));
    vi.spyOn(tray, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 500, 500, 40));
    const controller = createKeyboardMotionController({ getAppEl: () => app, commitLayout: () => {} });
    const original = Element.prototype.animate;
    if (!original) Object.defineProperty(Element.prototype, "animate", { configurable: true, value: vi.fn() });
    try {
      const rest: KeyboardState = {
        ...getKeyboardState(),
        phase: "closed",
        open: false,
        viewportHeight: 640,
        inset: 0,
      };
      controller.apply(rest, 1, fit, false);
      const opening = (inset: number) =>
        controller.apply({ ...rest, phase: "opening", open: true, viewportHeight: 640 - inset, inset }, 1, fit, true);
      opening(140 + padding);
      expect(wrap.style.transform).toBe("translate3d(0, -90px, 0)");
      expect(body.style.clipPath).toBe("");
      opening(300 + padding);
      expect(wrap.style.transform).toBe("translate3d(0, -152px, 0)");
      expect(tray.style.transform).toBe("translate3d(0, -98px, 0)");
      expect(toolbar.style.transform).toBe(tray.style.transform);
      expect(body.style.clipPath).toContain("98px");
      controller.apply({ ...rest, phase: "closing", viewportHeight: 570, inset: 70 }, 1, fit, true);
      expect(body.style.clipPath).toBe("");
      expect(tray.style.transform).toBe("");
      controller.apply(rest, 1, fit, false);
      expect(wrap.style.transform).toBe("");
      // Interrupt the streaming crop with a change of layout width while
      // the keyboard is still opening. No old transform may survive it.
      opening(300 + padding);
      expect(body.style.clipPath).not.toBe("");
      controller.apply(
        {
          ...rest,
          stableWidth: rest.stableWidth + 360,
          stableHeight: 1180,
          viewportHeight: 773,
          phase: "opening",
          open: true,
          inset: 407,
        },
        1,
        fit,
        true,
      );
      expect(isKeyboardAnimating()).toBe(false);
      expect(wrap.style.transform).toBe("");
      expect(body.style.clipPath).toBe("");
      expect(toolbar.style.transform).toBe("");
      expect(tray.style.transform).toBe("");
    } finally {
      controller.dispose();
      if (!original) Reflect.deleteProperty(Element.prototype, "animate");
    }
  });

  it("uses actual message height and keeps tracking from a fitted tablet's previous keyboard height", () => {
    const app = document.body.appendChild(document.createElement("div"));
    app.dataset.tier = "medium-dock";
    app.innerHTML = `<div class="conv"><div class="scroll-stage"><div class="scroll" data-pin="latest"><div class="col"></div></div></div><div class="dock"></div></div>`;
    const dock = app.querySelector<HTMLElement>(".dock")!;
    const scroll = app.querySelector<HTMLElement>(".scroll")!;
    const messages = app.querySelector<HTMLElement>(".col")!;
    let viewport = 640;
    const height = () => viewport - 200;
    const step = (inset: number, phase: KeyboardState["phase"]): KeyboardState => ({
      ...getKeyboardState(),
      inset,
      rawHeight: inset,
      targetHeight: null,
      phase,
      open: inset > 0,
      viewportHeight: 640 - inset,
      stableHeight: 640,
      durationMs: 0,
      viewportDurationMs: 0,
    });
    vi.spyOn(app.querySelector(".conv")!, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 100, 540, viewport - 100),
    );
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, viewport - 100, 540, 100));
    Object.defineProperties(scroll, {
      clientHeight: { get: height },
      scrollHeight: { get: () => Math.max(height(), 250) },
    });
    Object.defineProperty(messages, "offsetHeight", { value: 250 });
    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout(kb, opts) {
        if (!opts?.stateOnly) viewport = kb.viewportHeight;
      },
    });
    const original = Element.prototype.animate;
    if (!original) Object.defineProperty(Element.prototype, "animate", { configurable: true, value: vi.fn() });
    try {
      controller.apply(step(0, "closed"), 1, true, false);
      controller.apply(step(160, "opening"), 1, true, true);
      expect(messages.style.transform).toBe("");
      controller.apply(step(270, "opening"), 1, true, true);
      expect(messages.style.transform).toBe("translate3d(0, -80px, 0)");
      controller.apply(step(270, "open"), 1, true, false);
      expect(scroll.scrollTop).toBe(80);
      controller.apply(step(320, "opening"), 1, true, true);
      expect(dock.style.transform).toBe("translate3d(0, -50px, 0)");
      controller.apply(step(320, "open"), 1, true, false);
      // Closing and immediately reversing must restore the full travel range.
      controller.apply(step(230, "closing"), 1, true, true);
      expect(dock.style.transform).toBe("translate3d(0, -230px, 0)");
      controller.apply(step(315, "opening"), 1, true, true);
      expect(dock.style.transform).toBe("translate3d(0, -315px, 0)");
      controller.apply(step(315, "open"), 1, true, false);
      expect(viewport).toBe(325);
      expect(dock.style.transform).toBe("");
    } finally {
      controller.dispose();
      if (!original) Reflect.deleteProperty(Element.prototype, "animate");
    }
  });

  it("computes exact dock lift across Mobile Detail, Mobile Hub (Companion), Tablet Capacitor, and Tablet Web", () => {
    // Mobile Detail with 34px home indicator (restBottomOffset = 44px, baseGap = 10px)
    const mobileDetail = { isMobile: true, baseGap: 10, restBottomOffset: 44, stagePad0: 0 };
    expect(computeDockLiftPx(mobileDetail, 20, false, 0)).toBe(0);
    expect(computeDockLiftPx(mobileDetail, 34, false, 0)).toBe(0);
    expect(computeDockLiftPx(mobileDetail, 336, false, 0)).toBe(302);

    // Mobile Hub (Companion) with 74px bnav clearance + 44px dock floor = 118px
    const mobileHub = { isMobile: true, baseGap: 10, restBottomOffset: 118, stagePad0: 0 };
    expect(computeDockLiftPx(mobileHub, 60, false, 0)).toBe(0);
    expect(computeDockLiftPx(mobileHub, 108, false, 0)).toBe(0);
    expect(computeDockLiftPx(mobileHub, 336, false, 0)).toBe(228);

    // Tablet Capacitor (stagePad0 = 30px)
    const tabletNative = { isMobile: false, baseGap: 10, restBottomOffset: 16, stagePad0: 30 };
    expect(computeDockLiftPx(tabletNative, 20, false, 0)).toBe(0);
    expect(computeDockLiftPx(tabletNative, 336, false, 0)).toBe(306);

    // Tablet Web fitViewport
    expect(computeDockLiftPx(tabletNative, 0, true, 320)).toBe(320);

    // Phone Web fitViewport releases home indicator (44 -> 10) and hub bottom-nav clearance (118 -> 10) cleanly
    expect(computeDockLiftPx(mobileDetail, 0, true, 336)).toBe(302);
    expect(computeDockLiftPx(mobileHub, 0, true, 336)).toBe(228);
  });

  it("computes exact physical-contact scroll shift for short, medium, long pinned, and detached threads", () => {
    // Short thread (200px in 780px viewport, lifted 302px -> 478px visible): 0 shift
    expect(computeScrollShiftPx(200, 780, 0, true, 302)).toBe(0);
    // Medium thread (600px in 780px viewport): 0 shift before contact, then exact excess after contact
    expect(computeScrollShiftPx(600, 780, 0, true, 180)).toBe(0);
    expect(computeScrollShiftPx(600, 780, 0, true, 302)).toBe(122);
    // Long pinned thread (3000px, top=2220): 1:1 lockstep with composer
    expect(computeScrollShiftPx(3000, 780, 2220, true, 302)).toBe(302);
    // Detached reader (pinned=false): stays anchored
    expect(computeScrollShiftPx(3000, 780, 500, false, 302)).toBe(0);
    // Centered phone Create content loses half of the free space on each
    // side, then follows the dock only once the bottom actions reach it.
    expect(computeScrollShiftPx(392, 627, 0, true, 120, true)).toBe(60);
    expect(computeScrollShiftPx(392, 627, 0, true, 270, true)).toBe(152.5);
  });

  it("skips per-frame thread clip work on solid H5 tablet stages", () => {
    const app = document.body.appendChild(document.createElement("div"));
    app.className = "app";
    app.dataset.tier = "medium-dock";
    app.innerHTML = `
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="conv">
            <div class="scroll-stage"><div class="scroll" data-pin="latest"><div class="col"></div></div></div>
            <div class="dock"><div class="dock-in"><div class="composer"></div></div></div>
          </div>
        </div>
      </main>
    `;
    const dock = app.querySelector<HTMLElement>(".dock")!;
    const scrollStage = app.querySelector<HTMLElement>(".scroll-stage")!;
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 700, 820, 80));

    const controller = createKeyboardMotionController({ getAppEl: () => app, commitLayout: () => {} });
    const base: KeyboardState = {
      ...getKeyboardState(),
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 0,
      viewportDurationMs: 0,
      viewportHeight: 800,
      stableHeight: 800,
    };
    try {
      delete document.documentElement.dataset.backdropActive;
      controller.apply(base, 1, true, false);
      controller.apply(
        { ...base, inset: 300, rawHeight: 300, open: true, phase: "opening", viewportHeight: 500 },
        1,
        true,
        true,
      );
      expect(scrollStage.style.clipPath).toBe("");

      controller.apply(base, 1, false, false);
      controller.apply(
        { ...base, inset: 300, rawHeight: 300, open: true, phase: "opening", viewportHeight: 500 },
        1,
        false,
        true,
      );
      expect(scrollStage.style.clipPath).toBe("");

      document.documentElement.dataset.backdropActive = "true";
      controller.apply(base, 1, true, false);
      controller.apply(
        { ...base, inset: 300, rawHeight: 300, open: true, phase: "opening", viewportHeight: 500 },
        1,
        true,
        true,
      );
      expect(scrollStage.style.clipPath).toContain("inset");
    } finally {
      controller.dispose();
      delete document.documentElement.dataset.backdropActive;
    }
  });

  it("starts the native phone Talk dock and message clip on the same dismissal frame", () => {
    const app = document.body.appendChild(document.createElement("div"));
    app.dataset.tier = "mobile";
    app.dataset.companionTalk = "true";
    app.innerHTML = `<main class="stage"><div class="companion-talk-stage">
      <div class="companion-stream-wrap"><div class="companion-stream-scroll" data-pin="latest">
        <div class="companion-stream-inner"></div></div></div><div class="dock"></div>
    </div></main>`;
    const dock = app.querySelector<HTMLElement>(".dock")!;
    let top = 440;
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 390, 60));
    const original = Element.prototype.animate;
    const animations: { startTime: number | null; timeline: AnimationTimeline }[] = [];
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      writable: true,
      value: () => {
        const animation = { startTime: null, timeline: document.timeline, cancel: vi.fn() };
        animations.push(animation);
        return animation;
      },
    });
    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: (kb) => {
        top = kb.viewportHeight - 60;
      },
    });
    const open: KeyboardState = {
      ...getKeyboardState(),
      phase: "open",
      open: true,
      inset: 300,
      rawHeight: 300,
      stableWidth: 390,
      stableHeight: 800,
      viewportHeight: 500,
      viewportDurationMs: 0,
    };
    try {
      controller.apply(open, 1, false, false);
      const time = performance.now() - 25;
      controller.apply(
        {
          ...open,
          phase: "closing",
          dismissalStart: time,
          open: false,
          inset: 0,
          rawHeight: 0,
          targetHeight: 0,
          viewportHeight: 800,
          durationMs: 270,
        },
        1,
        false,
        false,
      );
      expect(animations.length).toBeGreaterThanOrEqual(2);
      expect(animations[0]?.startTime).toBe(time);
      expect(animations.every((a) => a.startTime === animations[0]?.startTime)).toBe(true);
    } finally {
      controller.dispose();
      if (original) Element.prototype.animate = original;
      else Reflect.deleteProperty(Element.prototype, "animate");
    }
  });

  it("streams Android API 30+ opening/closing frames purely via GPU transform with single atomic layout commits", () => {
    const app = document.createElement("div");
    app.className = "app";
    app.dataset.tier = "mobile";
    app.innerHTML = `
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="conv">
            <div class="scroll-stage">
              <div class="scroll" data-pin="latest"><div class="col"></div></div>
            </div>
            <div class="dock" style="padding-bottom: 44px;"><div class="dock-in"></div></div>
          </div>
        </div>
      </main>
    `;
    document.body.appendChild(app);
    const dock = app.querySelector<HTMLElement>(".dock")!;
    const scroller = app.querySelector<HTMLElement>(".scroll")!;
    const col = app.querySelector<HTMLElement>(".col")!;

    let dockTop = 760;
    let scrollerCh = 700;
    Object.defineProperty(dock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, dockTop, 390, 84),
    });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => scrollerCh });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 2000 });
    scroller.scrollTop = 1300;
    if (typeof Element.prototype.animate !== "function") {
      Object.defineProperty(Element.prototype, "animate", {
        configurable: true,
        writable: true,
        value: vi.fn(() => ({ cancel: vi.fn(), finished: Promise.resolve(), onfinish: null, oncancel: null })),
      });
    }

    const fullCommits: number[] = [];
    const stateOnlyCalls: string[] = [];
    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: (kb, opts) => {
        if (opts?.stateOnly) {
          stateOnlyCalls.push(kb.phase);
          return;
        }
        fullCommits.push(kb.inset);
        // Simulate real flexbox response on layout commit
        const lift = Math.max(0, 10 + kb.inset - 44);
        dockTop = 760 - lift;
        scrollerCh = 700 - lift;
        dock.style.paddingBottom = `${Math.max(44, 10 + kb.inset)}px`;
      },
    });

    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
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
      ...patch,
    });

    try {
      // Initial mount commit
      controller.apply(mkKb({}), 1, false, false);
      expect(fullCommits).toEqual([0]);

      // Android API 30+ onStart + onProgress opening frames: ZERO full layout commits during slide!
      controller.apply(mkKb({ inset: 0, targetHeight: 336, phase: "opening" }), 1, false, true);
      expect(isKeyboardAnimating()).toBe(true);
      expect(dock.dataset.kbLift).toBe("true");
      for (const h of [60, 140, 240, 336]) {
        controller.apply(
          mkKb({ inset: h, rawHeight: h, targetHeight: 336, open: h >= 100, phase: "opening" }),
          1,
          false,
          true,
        );
      }
      expect(fullCommits).toEqual([0]);
      expect(stateOnlyCalls).toEqual(["opening"]);
      expect(dock.style.transform).toBe("translate3d(0, -302px, 0)");
      expect(col.style.transform).toBe("translate3d(0, -302px, 0)");

      // Android onEnd (`open`): ONE single atomic layout commit + synchronous scrollTop snap + transform clear!
      controller.apply(
        mkKb({ inset: 336, rawHeight: 336, targetHeight: 336, open: true, phase: "open" }),
        1,
        false,
        false,
      );
      expect(fullCommits).toEqual([0, 336]);
      expect(dock.style.transform).toBe("");
      expect(col.style.transform).toBe("");
      expect(dock.dataset.kbLift).toBeUndefined();
      expect(scroller.scrollTop).toBe(1602);
      expect(isKeyboardAnimating()).toBe(false);

      // Android API 30+ onStart closing: ONE single closed layout commit at frame 0, then pure GPU transform frames!
      controller.apply(
        mkKb({ inset: 336, rawHeight: 336, targetHeight: 0, open: true, phase: "closing" }),
        1,
        false,
        true,
      );
      expect(fullCommits).toEqual([0, 336, 0]);
      expect(dock.style.transform).toBe("translate3d(0, -302px, 0)");
      expect(isKeyboardAnimating()).toBe(true);

      controller.apply(
        mkKb({ inset: 180, rawHeight: 180, targetHeight: 0, open: true, phase: "closing" }),
        1,
        false,
        true,
      );
      expect(fullCommits).toEqual([0, 336, 0]);
      expect(dock.style.transform).toBe("translate3d(0, -146px, 0)");

      controller.apply(
        mkKb({ inset: 0, rawHeight: 0, targetHeight: 0, open: false, phase: "closed" }),
        1,
        false,
        false,
      );
      expect(dock.style.transform).toBe("");
      expect(col.style.transform).toBe("");
      expect(isKeyboardAnimating()).toBe(false);
      expect(document.documentElement.dataset.kbAnimating).toBeUndefined();
    } finally {
      controller.dispose();
    }
  });

  it("handles open-keyboard height shrink (emoji->text), Tablet Web fitViewport streaming close, and closing->opening reversal", () => {
    const app = document.createElement("div");
    app.className = "app";
    app.dataset.tier = "mobile";
    app.innerHTML = `
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="conv">
            <div class="scroll-stage">
              <div class="scroll" data-pin="latest"><div class="col"></div></div>
            </div>
            <div class="dock" style="padding-bottom: 44px;"><div class="dock-in"></div></div>
          </div>
        </div>
      </main>
    `;
    document.body.appendChild(app);
    const dock = app.querySelector<HTMLElement>(".dock")!;
    const scroller = app.querySelector<HTMLElement>(".scroll")!;

    let dockTop = 760;
    let scrollerCh = 700;
    Object.defineProperty(dock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, dockTop, 390, 84),
    });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => scrollerCh });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 2000 });
    scroller.scrollTop = 1300;
    if (typeof Element.prototype.animate !== "function") {
      Object.defineProperty(Element.prototype, "animate", {
        configurable: true,
        writable: true,
        value: vi.fn(() => ({ cancel: vi.fn(), finished: Promise.resolve(), onfinish: null, oncancel: null })),
      });
    }

    const fullCommits: Array<{ inset: number; vpH: number }> = [];
    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: (kb, opts) => {
        if (opts?.stateOnly) return;
        fullCommits.push({ inset: kb.inset, vpH: kb.viewportHeight });
        const lift = Math.max(0, 10 + kb.inset - 44);
        dockTop = 760 - lift;
        scrollerCh = 700 - lift;
        dock.style.paddingBottom = `${Math.max(44, 10 + kb.inset)}px`;
      },
    });

    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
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
      ...patch,
    });

    try {
      // Mount + settle open at 336px
      controller.apply(mkKb({}), 1, false, false);
      controller.apply(mkKb({ inset: 336, rawHeight: 336, open: true, phase: "open" }), 1, false, false);
      expect(fullCommits.at(-1)).toEqual({ inset: 336, vpH: 844 });

      // Emoji -> text height shrink: 336 -> 290 (phase="closing", targetHeight=290)
      controller.apply(
        mkKb({ inset: 336, rawHeight: 336, targetHeight: 290, open: true, phase: "closing" }),
        1,
        false,
        true,
      );
      expect(document.documentElement.dataset.kbAnimating).toBe("true");
      expect(fullCommits.at(-1)).toEqual({ inset: 290, vpH: 844 });
      expect(dock.style.transform).toBe("translate3d(0, -46px, 0)");

      controller.apply(
        mkKb({ inset: 310, rawHeight: 310, targetHeight: 290, open: true, phase: "closing" }),
        1,
        false,
        true,
      );
      expect(dock.style.transform).toBe("translate3d(0, -20px, 0)");

      // Settle at 290
      controller.apply(
        mkKb({ inset: 290, rawHeight: 290, targetHeight: 290, open: true, phase: "open" }),
        1,
        false,
        false,
      );
      expect(dock.style.transform).toBe("");
      expect(isKeyboardAnimating()).toBe(false);

      // Streaming closing -> streaming opening reversal mid-flight
      controller.apply(
        mkKb({ inset: 290, rawHeight: 290, targetHeight: 0, open: true, phase: "closing" }),
        1,
        false,
        true,
      );
      expect(fullCommits.at(-1)?.inset).toBe(0);
      controller.apply(
        mkKb({ inset: 180, rawHeight: 180, targetHeight: 336, open: true, phase: "opening" }),
        1,
        false,
        true,
      );
      expect(dock.style.transform).toBe("translate3d(0, -146px, 0)");
      controller.apply(
        mkKb({ inset: 336, rawHeight: 336, targetHeight: 336, open: true, phase: "open" }),
        1,
        false,
        false,
      );
      expect(fullCommits.at(-1)?.inset).toBe(336);
      expect(isKeyboardAnimating()).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it("supports Tablet Web fitViewport streaming closing and Mobile H5 150ms jump duration + Create Hub dock", () => {
    const app = document.createElement("div");
    app.className = "app";
    app.dataset.tier = "medium-dock";
    app.innerHTML = `
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="conv">
            <div class="scroll-stage"><div class="scroll" data-pin="latest"><div class="col"></div></div></div>
            <div class="dock" style="padding-bottom: 16px;"><div class="dock-in"></div></div>
          </div>
        </div>
      </main>
    `;
    document.body.appendChild(app);
    const dock = app.querySelector<HTMLElement>(".dock")!;
    let dockTop = 760;
    Object.defineProperty(dock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, dockTop, 820, 80),
    });
    const animateSpy = vi.fn(
      (_keyframes: Keyframe[] | PropertyIndexedKeyframes | null, _options?: number | KeyframeAnimationOptions) => ({
        cancel: vi.fn(),
        finished: Promise.resolve(),
        onfinish: null,
        oncancel: null,
      }),
    );
    Object.defineProperty(Element.prototype, "animate", { configurable: true, writable: true, value: animateSpy });

    const committedVpHs: number[] = [];
    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: (kb, opts) => {
        if (opts?.stateOnly) return;
        committedVpHs.push(kb.viewportHeight);
        dockTop = kb.viewportHeight - 80;
      },
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 210,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      viewportOffsetTop: 0,
      stableWidth: window.innerWidth,
      viewportHeight: 800,
      viewportDurationMs: 0,
      stableHeight: 800,
      ...patch,
    });

    try {
      // Tablet Web fitViewport open at 500px
      controller.apply(mkKb({}), 1, true, false);
      controller.apply(mkKb({ open: true, phase: "open", viewportHeight: 500, rawHeight: 300 }), 1, true, false);
      expect(committedVpHs).toEqual([800, 500]);

      // Tablet Web streaming closing (500 -> 650 -> 800): commits full 800px once at frame 0, then tracks on GPU!
      controller.apply(mkKb({ open: true, phase: "closing", viewportHeight: 650, rawHeight: 150 }), 1, true, true);
      expect(committedVpHs).toEqual([800, 500, 800]);
      expect(dock.style.transform).toBe("translate3d(0, -150px, 0)");
      controller.apply(mkKb({ open: false, phase: "closed", viewportHeight: 800, rawHeight: 0 }), 1, true, false);
      expect(dock.style.transform).toBe("");

      // Mobile H5 one-shot jump uses snappy viewportDurationMs (150ms), NOT 210ms native durationMs!
      app.dataset.tier = "mobile";
      animateSpy.mockClear();
      controller.apply(
        mkKb({ inset: 300, rawHeight: 300, open: true, phase: "opening", durationMs: 210, viewportDurationMs: 150 }),
        1,
        false,
        false,
      );
      expect(animateSpy).toHaveBeenCalled();
      const firstCallOpts = animateSpy.mock.calls[0]?.[1] as KeyframeAnimationOptions | undefined;
      expect(firstCallOpts?.duration).toBe(150);
    } finally {
      controller.dispose();
    }
  });

  it("generates accurate cubic-bezier contact keyframes for partially-filled threads", () => {
    const frames = buildContactScrollKeyframes(300, 150, "cubic-bezier(0.32, 0.72, 0, 1)");
    expect(frames.length).toBeGreaterThanOrEqual(10);
    const contactOffset = Number(frames[1]?.offset ?? 1);
    expect(contactOffset).toBeGreaterThan(0.08);
    expect(contactOffset).toBeLessThan(0.36);
    expect(frames[0]?.transform).toBe("translate3d(0, 0, 0)");
    expect(frames[1]?.transform).toBe("translate3d(0, 0, 0)");
    expect(frames.at(-1)?.transform).toBe("translate3d(0, -150.00px, 0)");
  });

  it("GPU-glides mobile sheet dialogs and BottomSheets with single atomic layout commits on discrete WAAPI and Android streaming", () => {
    const veil = document.createElement("div");
    veil.className = "veil centered is-mobile-dlg";
    const dlg = document.createElement("div");
    dlg.className = "dlg is-mobile-sheet";
    veil.appendChild(dlg);
    document.body.appendChild(veil);

    let dlgBottom = 834;
    Object.defineProperty(dlg, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(10, dlgBottom - 260, 370, 260),
    });

    const animHandles: Array<{ cancel: ReturnType<typeof vi.fn>; onfinish: (() => void) | null; oncancel: null }> = [];
    const animateSpy = vi.fn(
      (_keyframes: Keyframe[] | PropertyIndexedKeyframes | null, _options?: number | KeyframeAnimationOptions) => {
        const handle = {
          cancel: vi.fn(),
          finished: Promise.resolve(),
          onfinish: null as (() => void) | null,
          oncancel: null,
        };
        animHandles.push(handle);
        return handle;
      },
    );
    Object.defineProperty(Element.prototype, "animate", { configurable: true, writable: true, value: animateSpy });

    const fullCommits: number[] = [];
    const controller = createKeyboardMotionController({
      getAppEl: () => null,
      commitLayout: (kb, opts) => {
        if (opts?.stateOnly) return;
        fullCommits.push(kb.inset);
        dlgBottom = 834 - kb.inset;
      },
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 250,
      easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      viewportOffsetTop: 0,
      stableWidth: window.innerWidth,
      viewportHeight: 844,
      viewportDurationMs: 0,
      stableHeight: 844,
      ...patch,
    });

    try {
      // Mount commit
      controller.apply(mkKb({}), 1, false, false);
      expect(fullCommits).toEqual([0]);

      // iOS / H5 discrete WAAPI opening: ONE atomic commit + FLIP translate3d(0, +320px, 0) -> (0, 0, 0)
      controller.apply(
        mkKb({ inset: 320, rawHeight: 320, open: true, phase: "opening", durationMs: 250 }),
        1,
        false,
        false,
      );
      expect(fullCommits).toEqual([0, 320]);
      expect(isKeyboardAnimating()).toBe(true);
      expect(dlg.dataset.kbGlide).toBe("true");
      expect(animateSpy).toHaveBeenCalledTimes(1);
      expect(animateSpy.mock.calls[0]?.[0]).toEqual([
        { transform: "translate3d(0, 320px, 0)" },
        { transform: "translate3d(0, 0, 0)" },
      ]);

      // Settle open
      animHandles[0]?.onfinish?.();
      expect(isKeyboardAnimating()).toBe(false);
      expect(dlg.dataset.kbGlide).toBeUndefined();

      // Android API 30+ streaming closing: ONE closed commit at frame 0, then pure GPU transform frames!
      controller.apply(
        mkKb({ inset: 320, rawHeight: 320, targetHeight: 0, open: true, phase: "closing", durationMs: 0 }),
        1,
        false,
        true,
      );
      expect(fullCommits).toEqual([0, 320, 0]);
      expect(dlg.style.transform).toBe("translate3d(0, -320px, 0)");

      controller.apply(
        mkKb({ inset: 160, rawHeight: 160, targetHeight: 0, open: true, phase: "closing", durationMs: 0 }),
        1,
        false,
        true,
      );
      expect(fullCommits).toEqual([0, 320, 0]);
      expect(dlg.style.transform).toBe("translate3d(0, -160px, 0)");

      controller.apply(
        mkKb({ inset: 0, rawHeight: 0, targetHeight: 0, open: false, phase: "closed", durationMs: 0 }),
        1,
        false,
        false,
      );
      expect(dlg.style.transform).toBe("");
      expect(isKeyboardAnimating()).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it("glides open tablet sidebar commit dock without moving the inert stage composer behind it", () => {
    const app = document.createElement("div");
    app.className = "app";
    app.dataset.tier = "medium-sheet";
    app.dataset.rightSeat = "sheet";
    app.dataset.right = "on";
    app.innerHTML = `
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="conv">
            <div class="scroll-stage"><div class="scroll"><div class="col"></div></div></div>
            <div class="dock" style="padding-bottom: 16px;"><div class="dock-in"></div></div>
          </div>
        </div>
      </main>
      <aside class="rb" style="bottom: 30px;">
        <div class="ccommit"><textarea class="ccommit-input"></textarea></div>
      </aside>
    `;
    document.body.appendChild(app);
    const stageDock = app.querySelector<HTMLElement>(".conv > .dock")!;
    const rb = app.querySelector<HTMLElement>(".rb")!;
    const commitDock = app.querySelector<HTMLElement>(".ccommit")!;

    Object.defineProperty(stageDock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, 740, 820, 80),
    });
    Object.defineProperty(rb, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(460, 60, 352, 740),
    });
    Object.defineProperty(commitDock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(460, 700, 352, 90),
    });

    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: () => {},
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 0,
      easing: "cubic-bezier(0.05, 0.7, 0.1, 1)",
      viewportOffsetTop: 0,
      stableWidth: window.innerWidth,
      viewportHeight: 820,
      viewportDurationMs: 0,
      stableHeight: 820,
      ...patch,
    });

    try {
      controller.apply(mkKb({}), 1, false, false);
      controller.apply(
        mkKb({ inset: 200, rawHeight: 200, targetHeight: 300, open: true, phase: "opening" }),
        1,
        false,
        true,
      );
      // The open right sidebar's `.ccommit` glides up; the inert `.conv > .dock` behind the scrim stays untouched!
      expect(commitDock.dataset.kbLift).toBe("true");
      expect(commitDock.style.transform).toBe("translate3d(0, -180px, 0)");
      expect(stageDock.dataset.kbLift).toBeUndefined();
      expect(stageDock.style.transform).toBe("");
    } finally {
      controller.dispose();
    }
  });

  it("upgrades mid-flight WAAPI opening directly into streaming without snapping .dock back to 0px", () => {
    const app = document.createElement("div");
    app.className = "app";
    app.dataset.tier = "mobile";
    app.innerHTML = `
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="conv">
            <div class="scroll-stage"><div class="scroll"><div class="col"></div></div></div>
            <div class="dock" style="padding-bottom: 44px;"><div class="dock-in"></div></div>
          </div>
        </div>
      </main>
    `;
    document.body.appendChild(app);
    const dock = app.querySelector<HTMLElement>(".dock")!;
    Object.defineProperty(dock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, 760, 390, 84),
    });
    const cancelSpy = vi.fn();
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      writable: true,
      value: vi.fn(() => ({ cancel: cancelSpy, finished: Promise.resolve(), onfinish: null, oncancel: null })),
    });

    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: () => {},
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 250,
      easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      viewportOffsetTop: 0,
      stableWidth: window.innerWidth,
      viewportHeight: 844,
      viewportDurationMs: 0,
      stableHeight: 844,
      ...patch,
    });

    try {
      controller.apply(mkKb({}), 1, false, false);
      // Frame 1: one-shot >=100px jump starts WAAPI
      controller.apply(
        mkKb({ inset: 140, rawHeight: 140, open: true, phase: "opening", viewportDurationMs: 150 }),
        1,
        false,
        false,
      );
      expect(dock.dataset.kbLift).toBe("true");

      // Frame 2: rapid follow-up proves streaming -> seamlessly upgrades to stream without clearing kbLift or snapping to 0!
      controller.apply(
        mkKb({ inset: 240, rawHeight: 240, open: true, phase: "opening", viewportDurationMs: 0 }),
        1,
        false,
        true,
      );
      expect(cancelSpy).toHaveBeenCalled();
      expect(dock.dataset.kbLift).toBe("true");
      expect(dock.style.transform).toBe("translate3d(0, -206px, 0)");
    } finally {
      controller.dispose();
    }
  });

  it("scrolls only the nearest inner scrollable container to keep a focused input above the soft keyboard", () => {
    const scroller = document.createElement("div");
    scroller.className = "dlg-b";
    scroller.style.overflowY = "auto";
    const input = document.createElement("input");
    scroller.appendChild(input);
    document.body.appendChild(scroller);
    input.focus();

    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 900 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 360 });
    Object.defineProperty(scroller, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, 120, 360, 360),
    });
    Object.defineProperty(input, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(16, 560, 328, 44),
    });
    const scrollBySpy = vi.fn();
    scroller.scrollBy = scrollBySpy;

    vi.stubGlobal("innerHeight", 844);
    vi.stubGlobal("visualViewport", { height: 520, offsetTop: 0, scale: 1 });

    ensureFocusedEditableVisible(
      {
        inset: 324,
        rawHeight: 324,
        targetHeight: null,
        open: true,
        phase: "open",
        durationMs: 250,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
        viewportOffsetTop: 0,
        stableWidth: window.innerWidth,
        viewportHeight: 520,
        viewportDurationMs: 0,
        stableHeight: 844,
      },
      1,
    );
    expect(scrollBySpy).toHaveBeenCalledTimes(1);
    const args = scrollBySpy.mock.calls[0]?.[0] as ScrollToOptions;
    expect(args.top).toBeGreaterThan(100);
  });

  it("preserves subpixel native keyboard geometry and stabilizes open=true at frame 0 when targetHeight opens keyboard", () => {
    vi.useFakeTimers();
    try {
      dispatchNativeKeyboardEvent({
        height: 12.36,
        targetHeight: 312.73,
        phase: "opening",
        durationMs: 220,
        easing: "cubic-bezier(0.05, 0.7, 0.1, 1)",
      });
      const opening = getKeyboardState();
      expect(opening.inset).toBe(12.36);
      expect(opening.targetHeight).toBe(312.73);
      // Frame-0 stabilization prevents mid-flight React re-renders as inset crosses 100px.
      expect(opening.open).toBe(true);
      expect(opening.easing).toBe("cubic-bezier(0.05, 0.7, 0.1, 1)");
    } finally {
      dispatchNativeKeyboardEvent({ height: 0, targetHeight: 0, phase: "closed", durationMs: 0 });
    }
  });

  it("animates iOS Safari visualViewport offsetTop-to-inset snaps and 2-event accessory+keyboard jumps smoothly", () => {
    const { resize } = tabletViewport();
    vi.advanceTimersByTime(400);

    // Accessory bar pops up first (+44px), followed quickly by full keyboard (+260px) ->
    // MUST stay a discrete animated jump (not falsely swallowed into 0ms streaming mode).
    const bar = resize(800, 756, 0);
    expect(bar.viewportDurationMs).toBe(0);
    vi.advanceTimersByTime(32);
    const full = resize(800, 496, 0);
    expect(full.open).toBe(true);
    expect(full.viewportDurationMs).toBeGreaterThanOrEqual(170);
    expect(full.viewportDurationMs).toBeLessThanOrEqual(230);

    // Safari scrolls offsetTop back to 0 while visualViewport.height stays 496 (inset jumps 0 -> 304):
    // effectiveDelta tracks inset delta so the correction glides instead of teleporting in 0ms.
    vi.advanceTimersByTime(400);
    resize(800, 496, 304);
    vi.advanceTimersByTime(400);
    const snap = resize(800, 496, 0);
    expect(snap.inset).toBe(304);
    expect(snap.viewportDurationMs).toBeGreaterThanOrEqual(180);
  });

  it("uses deferred GPU clip-path + footer lockstep for tall mobile dialogs shrinking/growing with keyboard", () => {
    const veil = document.createElement("div");
    veil.className = "veil centered is-mobile-dlg";
    veil.innerHTML = `<div class="dlg is-mobile-sheet"><div class="dlg-b"><input /></div><div class="dlg-f">Save</div></div>`;
    document.body.appendChild(veil);
    const dlg = veil.querySelector<HTMLElement>(".dlg")!;
    const foot = veil.querySelector<HTMLElement>(".dlg-f")!;

    let kbInset = 0;
    const commits: number[] = [];
    // Simulate tall dialog: height 720 at inset=0 (top=114..834), shrinks to height 480 at inset=320 (top=34..514).
    Object.defineProperty(dlg, "getBoundingClientRect", {
      configurable: true,
      value: () => (kbInset > 0 ? new DOMRect(10, 34, 370, 480) : new DOMRect(10, 114, 370, 720)),
    });

    const animHandles: Array<{
      el: HTMLElement;
      keyframes: Keyframe[];
      options: KeyframeAnimationOptions;
      onfinish: (() => void) | null;
      oncancel: (() => void) | null;
      cancel: ReturnType<typeof vi.fn>;
    }> = [];
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLElement, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
        const h = {
          el: this,
          keyframes,
          options,
          onfinish: null as (() => void) | null,
          oncancel: null as (() => void) | null,
          cancel: vi.fn(),
        };
        animHandles.push(h);
        return h;
      }),
    });

    const controller = createKeyboardMotionController({
      getAppEl: () => null,
      commitLayout: (kb, opts) => {
        if (opts?.stateOnly) return;
        kbInset = kb.inset;
        commits.push(kb.inset);
      },
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 320,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      viewportOffsetTop: 0,
      stableWidth: window.innerWidth,
      viewportHeight: 844,
      viewportDurationMs: 0,
      stableHeight: 844,
      ...patch,
    });

    try {
      controller.apply(mkKb({}), 1, false, false);
      expect(commits).toEqual([0]);

      // 1. Opening shrink (720px -> 480px): commits probe then restores prev layout (kbInset=0) during glide,
      // animating top translate3d + bottom clipPath + sticky footer in lockstep (zero frame-0 top teleport!).
      controller.apply(
        mkKb({ inset: 320, rawHeight: 320, open: true, phase: "opening", durationMs: 320 }),
        1,
        false,
        false,
      );
      expect(commits).toEqual([0, 320, 0]);
      const openDlgAnim = animHandles.find((h) => h.el === dlg)!;
      const openFootAnim = animHandles.find((h) => h.el === foot)!;
      expect(openDlgAnim.keyframes[0]).toEqual({
        transform: "translate3d(0, 0, 0)",
        clipPath: "inset(0px 0px 0px 0px round var(--radius-dialog))",
      });
      expect(openDlgAnim.keyframes[1]).toEqual({
        transform: "translate3d(0, -80px, 0)",
        clipPath: "inset(0px 0px 240.00px 0px round var(--radius-dialog))",
      });
      expect(openFootAnim.keyframes).toEqual([
        { transform: "translate3d(0, 0, 0)" },
        { transform: "translate3d(0, -240.00px, 0)" },
      ]);

      // Settle open commits target layout cleanly once
      openDlgAnim.onfinish?.();
      expect(commits).toEqual([0, 320, 0, 320]);
      expect(kbInset).toBe(320);

      // 2. Closing grow (480px -> 720px): starts at exact prevTop (y=-80px, NEVER clipped behind status bar)
      // and smoothly unclips bottom 240px -> 0px while sticky footer glides down in lockstep!
      animHandles.length = 0;
      controller.apply(
        mkKb({ inset: 0, rawHeight: 0, open: false, phase: "closing", durationMs: 320 }),
        1,
        false,
        false,
      );
      const closeDlgAnim = animHandles.find((h) => h.el === dlg)!;
      const closeFootAnim = animHandles.find((h) => h.el === foot)!;
      expect(closeDlgAnim.keyframes[0]).toEqual({
        transform: "translate3d(0, -80px, 0)",
        clipPath: "inset(0px 0px 240.00px 0px round var(--radius-dialog))",
      });
      expect(closeDlgAnim.keyframes[1]).toEqual({
        transform: "translate3d(0, 0, 0)",
        clipPath: "inset(0px 0px 0px 0px round var(--radius-dialog))",
      });
      expect(closeFootAnim.keyframes).toEqual([
        { transform: "translate3d(0, -240.00px, 0)" },
        { transform: "translate3d(0, 0, 0)" },
      ]);
      closeDlgAnim.onfinish?.();
      expect(isKeyboardAnimating()).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it("treats .veil.pal.is-mobile > .dlg.pal-mobile as top-anchored (never shifts top edge during keyboard resize)", () => {
    const veil = document.createElement("div");
    veil.className = "veil pal is-mobile";
    veil.innerHTML = `<div class="dlg pal-mobile"><input /></div>`;
    document.body.appendChild(veil);
    const dlg = veil.querySelector<HTMLElement>(".dlg")!;

    let kbInset = 0;
    // Top stays fixed at y=52 while height shrinks from 520 -> 360 when keyboard opens
    Object.defineProperty(dlg, "getBoundingClientRect", {
      configurable: true,
      value: () => (kbInset > 0 ? new DOMRect(10, 52, 370, 360) : new DOMRect(10, 52, 370, 520)),
    });

    const animSpy = vi.fn((_keyframes: Keyframe[], _options?: KeyframeAnimationOptions) => ({
      cancel: vi.fn(),
      finished: Promise.resolve(),
      onfinish: null,
      oncancel: null,
    }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, writable: true, value: animSpy });

    const controller = createKeyboardMotionController({
      getAppEl: () => null,
      commitLayout: (kb, opts) => {
        if (opts?.stateOnly) return;
        kbInset = kb.inset;
      },
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 320,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      viewportOffsetTop: 0,
      stableWidth: window.innerWidth,
      viewportHeight: 844,
      viewportDurationMs: 0,
      stableHeight: 844,
      ...patch,
    });

    try {
      controller.apply(mkKb({}), 1, false, false);
      controller.apply(mkKb({ inset: 320, rawHeight: 320, open: true, phase: "opening" }), 1, false, false);
      expect(animSpy).toHaveBeenCalledTimes(1);
      // Top edge stays pinned at translate3d(0, 0px, 0) while bottom trims via GPU clip-path!
      expect(animSpy.mock.calls[0]?.[0]).toEqual([
        {
          transform: "translate3d(0, 0, 0)",
          clipPath: "inset(0px 0px 0px 0px round var(--radius-dialog))",
        },
        {
          transform: "translate3d(0, 0, 0)",
          clipPath: "inset(0px 0px 160.00px 0px round var(--radius-dialog))",
        },
      ]);
    } finally {
      controller.dispose();
    }
  });

  it("clears sticky .dlg-f action bars inside short/landscape dialogs when revealing a focused input", () => {
    const scroller = document.createElement("div");
    scroller.className = "dlg-b";
    scroller.style.overflowY = "auto";
    const input = document.createElement("input");
    const foot = document.createElement("div");
    foot.className = "dlg-f";
    foot.style.position = "sticky";
    scroller.append(input, foot);
    document.body.appendChild(scroller);
    input.focus();

    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 420 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 140 });
    Object.defineProperty(scroller, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(200, 50, 420, 140),
    });
    // Sticky footer covers bottom 56px of .dlg-b (y=134..190), while focused input sits behind it (y=138..182)
    Object.defineProperty(foot, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(200, 134, 420, 56),
    });
    Object.defineProperty(input, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(216, 138, 388, 44),
    });
    const scrollBySpy = vi.fn();
    scroller.scrollBy = scrollBySpy;

    vi.stubGlobal("innerHeight", 390);
    vi.stubGlobal("visualViewport", { height: 210, offsetTop: 0, scale: 1 });

    ensureFocusedEditableVisible(
      {
        inset: 180,
        rawHeight: 180,
        targetHeight: null,
        open: true,
        phase: "open",
        durationMs: 240,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        viewportOffsetTop: 0,
        stableWidth: window.innerWidth,
        viewportHeight: 210,
        viewportDurationMs: 0,
        stableHeight: 390,
      },
      1,
    );
    expect(scrollBySpy).toHaveBeenCalledTimes(1);
    const args = scrollBySpy.mock.calls[0]?.[0] as ScrollToOptions;
    expect(args.top).toBeGreaterThanOrEqual(50);
  });

  it("keeps iPadOS landscape PWA 2-step visualViewport updates smoothly WAAPI-animated instead of snapping to 0ms", () => {
    vi.useFakeTimers();
    const viewport = Object.assign(new EventTarget(), { height: 820, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    vi.stubGlobal("innerWidth", 1180);
    vi.stubGlobal("innerHeight", 820);
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0",
      maxTouchPoints: 5,
    });

    const resize = (layoutHeight: number, visibleHeight: number, top = 0) => {
      vi.stubGlobal("innerHeight", layoutHeight);
      Object.assign(viewport, { height: visibleHeight, offsetTop: top, scale: 1 });
      window.dispatchEvent(new Event("resize"));
      return getKeyboardState();
    };

    const input = document.body.appendChild(document.createElement("textarea"));
    input.focus();
    resize(820, 820, 0);
    vi.advanceTimersByTime(400);

    // Step 1: iPadOS landscape keyboard opens with partial offsetTop
    const step1 = resize(820, 500, 40);
    expect(step1.open).toBe(true);
    expect(step1.easing).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
    expect(step1.viewportDurationMs).toBeGreaterThanOrEqual(200);
    expect(step1.viewportDurationMs).toBeLessThanOrEqual(285);

    // Step 2: 32ms later WebKit settles offsetTop -> 0 (same-direction inset jump): MUST NOT drop to 0ms streaming!
    vi.advanceTimersByTime(32);
    const step2 = resize(820, 500, 0);
    expect(step2.inset).toBe(320);
    expect(step2.viewportDurationMs).toBeGreaterThan(0);

    // Small iPadOS shortcut/accessory bar (~54px) also glides smoothly instead of teleporting in 0ms.
    vi.advanceTimersByTime(400);
    resize(820, 820, 0);
    vi.advanceTimersByTime(400);
    const accessory = resize(820, 766, 0);
    expect(accessory.inset).toBe(54);
    expect(accessory.viewportDurationMs).toBeGreaterThanOrEqual(145);
  });

  it("glides tablet landscape rounded .pane card bottom clip-path and docked .sb-dock scroll clip in lockstep", () => {
    const app = document.createElement("div");
    app.className = "app";
    app.dataset.tier = "wide";
    app.dataset.leftSeat = "dock";
    app.dataset.left = "on";
    app.dataset.keyboardViewport = "true";
    app.innerHTML = `
      <aside class="sb">
        <div class="sbb"></div>
        <div class="sb-dock"></div>
      </aside>
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="pane">
            <div class="pane-body">
              <div class="conv">
                <div class="scroll-stage"><div class="scroll" data-pin="latest"><div class="col"></div></div></div>
                <div class="dock"><div class="dock-in"></div></div>
              </div>
            </div>
          </div>
        </div>
      </main>
    `;
    document.body.appendChild(app);

    const pane = app.querySelector<HTMLElement>(".pane")!;
    const dock = app.querySelector<HTMLElement>(".dock")!;
    const sbDock = app.querySelector<HTMLElement>(".sb-dock")!;
    const sbb = app.querySelector<HTMLElement>(".sbb")!;

    Object.defineProperty(pane, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(280, 44, 890, 766),
    });
    Object.defineProperty(dock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(280, 706, 890, 104),
    });
    Object.defineProperty(sbDock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, 756, 268, 54),
    });

    const animatedEls = new Map<HTMLElement, Keyframe[]>();
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLElement, keyframes: Keyframe[]) {
        animatedEls.set(this, keyframes);
        return { cancel: vi.fn(), finished: Promise.resolve(), onfinish: null, oncancel: null };
      }),
    });

    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: () => {},
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 260,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      viewportOffsetTop: 0,
      stableWidth: window.innerWidth,
      viewportHeight: 820,
      viewportDurationMs: 0,
      stableHeight: 820,
      ...patch,
    });

    try {
      controller.apply(mkKb({}), 1, true, false);
      controller.apply(
        mkKb({
          inset: 320,
          rawHeight: 320,
          open: true,
          phase: "opening",
          viewportHeight: 500,
          viewportDurationMs: 260,
        }),
        1,
        true,
        false,
      );
      expect(animatedEls.get(pane)).toEqual([
        { clipPath: "inset(0px 0px 0.00px 0px round var(--radius-card))" },
        { clipPath: "inset(0px 0px 320.00px 0px round var(--radius-card))" },
      ]);
      expect(animatedEls.get(sbb)).toEqual([
        { clipPath: "inset(0px 0px 0.00px 0px)" },
        { clipPath: "inset(0px 0px 320.00px 0px)" },
      ]);
    } finally {
      controller.dispose();
    }
  });

  it("glides centered tablet dialogs smoothly with GPU clip-path + footer lockstep when shrinking for the keyboard", () => {
    const veil = document.createElement("div");
    veil.className = "veil centered";
    veil.innerHTML = `<div class="dlg"><div class="dlg-b"><input /></div><div class="dlg-f">Save</div></div>`;
    document.body.appendChild(veil);
    const dlg = veil.querySelector<HTMLElement>(".dlg")!;
    const foot = veil.querySelector<HTMLElement>(".dlg-f")!;

    let kbInset = 0;
    Object.defineProperty(dlg, "getBoundingClientRect", {
      configurable: true,
      value: () => (kbInset > 0 ? new DOMRect(310, 48, 560, 400) : new DOMRect(310, 130, 560, 560)),
    });

    const anims = new Map<HTMLElement, Keyframe[]>();
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLElement, keyframes: Keyframe[]) {
        anims.set(this, keyframes);
        return { cancel: vi.fn(), finished: Promise.resolve(), onfinish: null, oncancel: null };
      }),
    });

    const controller = createKeyboardMotionController({
      getAppEl: () => null,
      commitLayout: (kb, opts) => {
        if (!opts?.stateOnly) kbInset = kb.inset;
      },
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 260,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      viewportOffsetTop: 0,
      stableWidth: window.innerWidth,
      viewportHeight: 820,
      viewportDurationMs: 260,
      stableHeight: 820,
      ...patch,
    });

    try {
      controller.apply(mkKb({}), 1, true, false);
      controller.apply(
        mkKb({ inset: 320, rawHeight: 320, open: true, phase: "opening", viewportHeight: 500 }),
        1,
        true,
        false,
      );
      expect(anims.get(dlg)).toEqual([
        { transform: "translate3d(0, 0, 0)", clipPath: "inset(0px 0px 0px 0px round var(--radius-dialog))" },
        { transform: "translate3d(0, -82px, 0)", clipPath: "inset(0px 0px 160.00px 0px round var(--radius-dialog))" },
      ]);
      expect(anims.get(foot)).toEqual([
        { transform: "translate3d(0, 0, 0)" },
        { transform: "translate3d(0, -160.00px, 0)" },
      ]);
    } finally {
      controller.dispose();
    }
  });

  it("glides conv-fork-dock and conv-history-bar alongside jump-dock and folds active composer morph clip into scroll-stage", async () => {
    const { setActiveDockMorph, registerPendingMorphFinish } = await import("./keyboard-anim-state.ts");
    const app = document.createElement("div");
    app.className = "app";
    app.dataset.tier = "mobile";
    app.innerHTML = `
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="conv">
            <div class="scroll-stage">
              <div class="scroll" data-pin="latest"><div class="col"></div></div>
              <div class="conv-history-bar"></div>
              <div class="conv-fork-dock"></div>
              <div class="jump-dock"></div>
            </div>
            <div class="dock" style="padding-bottom: 10px;"><div class="dock-in"></div></div>
          </div>
        </div>
      </main>
    `;
    document.body.appendChild(app);
    const scrollStage = app.querySelector<HTMLElement>(".scroll-stage")!;
    const scroll = app.querySelector<HTMLElement>(".scroll")!;
    const col = app.querySelector<HTMLElement>(".col")!;
    const dock = app.querySelector<HTMLElement>(".dock")!;
    const historyBar = app.querySelector<HTMLElement>(".conv-history-bar")!;
    const forkDock = app.querySelector<HTMLElement>(".conv-fork-dock")!;
    const jumpDock = app.querySelector<HTMLElement>(".jump-dock")!;
    dock.getBoundingClientRect = () => new DOMRect(0, 744, 390, 100);
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 744 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(col, "offsetHeight", { configurable: true, value: 2000 });
    scroll.scrollTop = 1256;

    const anims = new Map<HTMLElement, Keyframe[]>();
    const waapiHandles = new Map<HTMLElement, { onfinish: (() => void) | null }>();
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLElement, keyframes: Keyframe[]) {
        anims.set(this, keyframes);
        const h = {
          cancel: vi.fn(),
          finished: Promise.resolve(),
          onfinish: null as (() => void) | null,
          oncancel: null,
          effect: { getComputedTiming: () => ({ progress: 0 }) },
        };
        waapiHandles.set(this, h);
        return h;
      }),
    });

    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: () => {},
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
      inset: 0,
      rawHeight: 0,
      targetHeight: null,
      open: false,
      phase: "closed",
      durationMs: 240,
      easing: "cubic-bezier(0.2, 0, 0, 1)",
      viewportOffsetTop: 0,
      stableWidth: window.innerWidth,
      viewportHeight: 844,
      viewportDurationMs: 240,
      stableHeight: 844,
      ...patch,
    });

    const handOffSpy = vi.fn();
    const morphFinishSpy = vi.fn();
    let unregisterPending: (() => void) | undefined;
    try {
      controller.apply(mkKb({}), 1, true, false);
      setActiveDockMorph(dock, {
        dock,
        getLiveShift: () => 14,
        endShift: 56,
        handOffClip: handOffSpy,
      });
      controller.apply(
        mkKb({ open: true, phase: "opening", rawHeight: 300, inset: 300, viewportHeight: 544 }),
        1,
        true,
        false,
      );
      expect(handOffSpy).toHaveBeenCalledTimes(1);
      expect(anims.get(scrollStage)).toEqual([
        { clipPath: "inset(0px 0px 14.00px 0px)" },
        { clipPath: "inset(0px 0px 356.00px 0px)" },
      ]);
      for (const pill of [jumpDock, forkDock, historyBar]) {
        expect(anims.get(pill)).toEqual([
          { transform: "translate3d(0, 0px, 0)" },
          { transform: "translate3d(0, -300px, 0)" },
        ]);
      }
      unregisterPending = registerPendingMorphFinish(morphFinishSpy);
      waapiHandles.get(dock)?.onfinish?.();
      expect(morphFinishSpy).toHaveBeenCalledTimes(1);
      expect(morphFinishSpy.mock.calls[0]?.[0]?.skipScrollScrollers?.has(scroll)).toBe(true);
    } finally {
      unregisterPending?.();
      setActiveDockMorph(dock, null);
      controller.dispose();
    }
  });

  it.each(["scroll", "reading", "pending"])("respects a reader interrupting a keyboard lift via %s", (signal) => {
    const app = document.createElement("div");
    app.className = "app";
    app.dataset.tier = "mobile";
    app.innerHTML = `
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="conv">
            <div class="scroll-stage">
              <div class="scroll" data-pin="latest"><div class="col"></div></div>
            </div>
            <div class="dock" style="padding-bottom: 44px;"><div class="dock-in"></div></div>
          </div>
        </div>
      </main>
    `;
    document.body.appendChild(app);
    const dock = app.querySelector<HTMLElement>(".dock")!;
    const scroller = app.querySelector<HTMLElement>(".scroll")!;
    const col = app.querySelector<HTMLElement>(".col")!;

    let dockTop = 760;
    let scrollerCh = 700;
    Object.defineProperty(dock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, dockTop, 390, 84),
    });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => scrollerCh });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 2000 });
    scroller.scrollTop = 1300;

    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: (kb, opts) => {
        if (opts?.stateOnly) return;
        const lift = Math.max(0, 10 + kb.inset - 44);
        dockTop = 760 - lift;
        scrollerCh = 700 - lift;
        dock.style.paddingBottom = `${Math.max(44, 10 + kb.inset)}px`;
      },
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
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
      ...patch,
    });

    try {
      controller.apply(mkKb({}), 1, false, false);
      controller.apply(
        mkKb({ inset: 160, rawHeight: 160, targetHeight: 320, open: true, phase: "opening" }),
        1,
        false,
        true,
      );
      expect(col.style.transform).not.toBe("");

      // Programmatic thread-scroll and virtualizer writes must NOT cancel the active GPU transform.
      scroller.dataset.threadScrollWriteAt = String(Date.now());
      scroller.dispatchEvent(new Event("scroll"));
      expect(col.style.transform).not.toBe("");

      scroller.dataset.virtScrollWriteAt = String(Date.now());
      scroller.dispatchEvent(new Event("scroll"));
      expect(col.style.transform).not.toBe("");

      // A drag can change pin state inside the write window, or even before
      // its first scroll event is delivered to the keyboard controller.
      if (signal === "scroll") {
        delete scroller.dataset.threadScrollWriteAt;
        delete scroller.dataset.virtScrollWriteAt;
        delete scroller.dataset.kbScrollWriteAt;
      } else {
        scroller.dataset.pin = "reading";
      }
      scroller.scrollTop = 1150;
      if (signal !== "pending") {
        scroller.dispatchEvent(new Event("scroll"));
        expect(col.style.transform).toBe("");
      }
      controller.apply(mkKb({ inset: 320, rawHeight: 320, open: true, phase: "open" }), 1, false, false);
      expect(col.style.transform).toBe("");
      expect(scroller.scrollTop).toBe(1150);
    } finally {
      controller.dispose();
    }
  });

  it("skips off-screen GPU scroll translation when re-pinned far above tail, then commits maxTop cleanly on settle", () => {
    const app = document.createElement("div");
    app.className = "app";
    app.dataset.tier = "mobile";
    app.innerHTML = `
      <main class="stage">
        <div data-stage-scope="wb" data-stage-active="true">
          <div class="conv">
            <div class="scroll-stage">
              <div class="scroll" data-pin="latest"><div class="col"></div></div>
            </div>
            <div class="dock" style="padding-bottom: 44px;"><div class="dock-in"></div></div>
          </div>
        </div>
      </main>
    `;
    document.body.appendChild(app);
    const dock = app.querySelector<HTMLElement>(".dock")!;
    const scroller = app.querySelector<HTMLElement>(".scroll")!;
    const col = app.querySelector<HTMLElement>(".col")!;

    let dockTop = 760;
    let scrollerCh = 700;
    Object.defineProperty(dock, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, dockTop, 390, 84),
    });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => scrollerCh });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 4000 });
    // An explicit jump to latest was requested far above the tail (scrollTop=200 vs maxTop=3300).
    scroller.scrollTop = 200;

    const controller = createKeyboardMotionController({
      getAppEl: () => app,
      commitLayout: (kb, opts) => {
        if (opts?.stateOnly) return;
        const lift = Math.max(0, 10 + kb.inset - 44);
        dockTop = 760 - lift;
        scrollerCh = 700 - lift;
        dock.style.paddingBottom = `${Math.max(44, 10 + kb.inset)}px`;
      },
    });
    const mkKb = (patch: Partial<KeyboardState>): KeyboardState => ({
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
      ...patch,
    });

    try {
      controller.apply(mkKb({}), 1, false, false);
      controller.apply(
        mkKb({ inset: 180, rawHeight: 180, targetHeight: 320, open: true, phase: "opening" }),
        1,
        false,
        true,
      );
      // Must NOT GPU-translate `.col` by thousands of pixels into unmounted virtual space.
      expect(col.style.transform).toBe("");
      expect(dock.style.transform).not.toBe("");

      // On settle, `finishDockSession` commits the final bottom scrollTop atomically.
      controller.apply(mkKb({ inset: 320, rawHeight: 320, open: true, phase: "open" }), 1, false, false);
      const lift = 10 + 320 - 44; // 286
      expect(scroller.scrollTop).toBe(4000 - (700 - lift));
    } finally {
      controller.dispose();
      app.remove();
    }
  });
});
