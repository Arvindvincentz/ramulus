import { describe, expect, it, vi } from "vitest";
import { releaseTiming, releaseVelocity } from "../ui/gesture-motion.ts";
import { drawerMotion, ownsHorizontalScroll, resolveSwipe, swipeStart } from "./swipe.ts";

type Context = Parameters<typeof resolveSwipe>[0];

describe("gesture release", () => {
  it("coasts for less time near the edge and after a fling toward the target", () => {
    const style = document.createElement("div").style;
    style.cssText = "--motion-feedback: .12s; --motion-sheet: .3s; --motion-sheet-exit: .22s";
    const timing = (dx: number, vx: number) => releaseTiming(style, dx, 390, vx, false);
    expect(timing(390, 0).duration).toBe(300);
    expect(timing(80, 0).duration).toBeLessThan(timing(300, 0).duration);
    expect(timing(250, 2).duration).toBeLessThan(timing(250, 0).duration);
    expect(timing(-250, -2)).toEqual(timing(250, 2));
    expect(timing(-250, 2)).toEqual(timing(250, 0));
    expect(timing(0, 3).duration).toBe(120);
    expect(releaseTiming(style, -390, 390, 0, true).duration).toBe(220);
  });

  it("drops stale momentum after holding still and bounds coalesced samples", () => {
    expect(releaseVelocity(1, 12)).toBe(1);
    expect(releaseVelocity(-1, 60)).toBe(-0.5);
    expect(releaseVelocity(3, 125)).toBe(0);
    expect(releaseVelocity(70, 1)).toBe(4);
  });

  it("keeps tablet drawer, scrim and visibility in sync and ignores an interrupted release", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const app = document.body.appendChild(document.createElement("div"));
    try {
      app.dataset.tier = "medium-sheet";
      app.dataset.right = "off";
      const panel = app.appendChild(document.createElement("aside"));
      const scrim = app.appendChild(document.createElement("button"));
      scrim.className = "drawer-scrim";
      panel.style.right = "8px";
      Object.defineProperty(panel, "offsetWidth", { value: 352 });
      const move = vi.fn();
      const dim = vi.fn();
      const hide = vi.fn();
      const transition = (transitionProperty: string, updateTiming: typeof move) =>
        ({ transitionProperty, effect: { updateTiming } }) as unknown as Animation;
      panel.getAnimations = () => [transition("transform", move), transition("visibility", hide)];
      scrim.getAnimations = () => [transition("opacity", dim)];
      const drag = drawerMotion(app, panel, false);
      drag.paint(184);
      expect(Number(scrim.style.opacity)).toBeCloseTo(0.5);
      drag.release(290, 1, false);
      delete panel.dataset.swiping;
      vi.advanceTimersToNextFrame();
      const timing = move.mock.calls[0]?.[0];
      expect(timing.duration).toBeLessThan(220);
      expect(dim).toHaveBeenCalledWith(timing);
      expect(hide).toHaveBeenCalledWith({ delay: timing.duration });

      drag.release(300, 1, false);
      panel.dataset.swiping = "true";
      vi.advanceTimersToNextFrame();
      expect(move).toHaveBeenCalledOnce();
    } finally {
      app.remove();
      vi.useRealTimers();
    }
  });
});

function directions(overrides: Partial<Context> = {}) {
  const context: Context = {
    tier: "medium-sheet",
    hub: null,
    singleWorkspace: false,
    settings: false,
    immersive: false,
    planOverview: false,
    canOpenLeft: true,
    canOpenRight: true,
    leftShown: false,
    rightShown: false,
    start: "reading",
    fromLeft: false,
    fromRight: false,
    reserved: false,
    ...overrides,
  };
  return [resolveSwipe(context, true), resolveSwipe(context, false)];
}

describe("Workbench horizontal navigation", () => {
  it("can suspend only the detail back gesture without trapping other navigation", () => {
    const target = { tier: "mobile", mobileSwipeBack: false } as const;
    expect(directions(target)).toEqual([null, "open-right"]);
    expect(directions({ ...target, hub: "create" })[0]).toBe("create-back");
    expect(directions({ ...target, settings: true, fromLeft: true })[0]).toBe("settings-back");
  });
  it.each(["medium-sheet", "medium-dock", "wide"] as const)(
    "resolves both directions from reading surfaces in %s",
    (tier) => {
      expect(directions({ tier })).toEqual(["open-left", "open-right"]);
      expect(directions({ tier, start: "stage" })).toEqual([null, null]);
      expect(directions({ tier, start: "stage", fromRight: true })).toEqual([null, "open-right"]);
      expect(directions({ tier, start: "stage", fromLeft: true })).toEqual(["open-left", null]);
      expect(directions({ tier, immersive: true })).toEqual([null, null]);
    },
  );

  it("honors mutual exclusion, closed destinations and scrim direction", () => {
    expect(directions({ leftShown: true })).toEqual([null, null]);
    expect(directions({ leftShown: true, start: "scrim" })).toEqual([null, "close-left"]);
    expect(directions({ rightShown: true, start: "scrim" })).toEqual(["close-right", null]);
    expect(directions({ tier: "medium-dock", leftShown: true })).toEqual([null, "open-right"]);
    expect(directions({ tier: "wide", leftShown: true, rightShown: true })).toEqual(["close-right", "close-left"]);
    expect(directions({ canOpenLeft: false, canOpenRight: false })).toEqual([null, null]);
  });

  it("uses only the visible phone destination", () => {
    const tier = "mobile";
    expect(directions({ tier })).toEqual(["mobile-back", "open-right"]);
    expect(directions({ tier, reserved: true, fromLeft: true })).toEqual([null, "open-right"]);
    expect(directions({ tier, hub: "create" })).toEqual(["create-back", "open-right"]);
    expect(directions({ tier, hub: "workbench", singleWorkspace: true, fromRight: true })).toEqual([
      null,
      "open-right",
    ]);
    for (const hub of ["workbench", "more", "computer", "companion"] as const) {
      expect(directions({ tier, hub, fromRight: true })).toEqual([null, null]);
    }
    expect(directions({ tier, start: "stage", planOverview: true })).toEqual(["plan-section", "plan-section"]);
    expect(directions({ tier, hub: "companion", fromLeft: true })).toEqual([null, null]);
    expect(directions({ tier, hub: "companion", fromLeft: true, reserved: true })).toEqual([null, null]);
    expect(directions({ tier, hub: "companion", fromLeft: true, canOpenLeft: false })).toEqual([null, null]);
    expect(directions({ tier, start: "stage", planOverview: true, fromLeft: true })).toEqual(["mobile-back", null]);
    expect(directions({ tier, settings: true, fromLeft: true })).toEqual(["settings-back", null]);
  });

  it("reserves local interactions even through SVG descendants", () => {
    const zone = document.createElement("div");
    zone.dataset.shellSwipe = "reading";
    expect(swipeStart(zone)).toBe("reading");
    for (const tag of ["input", "button", "pre", "code", "table", "canvas", "iframe", "a", "textarea"]) {
      const control = document.createElement(tag);
      zone.replaceChildren(control);
      expect(swipeStart(control)).toBeNull();
    }
    const child = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const scroller = document.createElement("div");
    zone.replaceChildren(scroller);
    scroller.append(child);
    for (const cls of ["dock", "swipe-row", "divider", "resizer", "xterm", "cm-editor"]) {
      scroller.className = cls;
      expect(swipeStart(child)).toBeNull();
    }
    scroller.className = "";
    scroller.dataset.gestureLock = "all";
    expect(swipeStart(child)).toBeNull();
    delete scroller.dataset.gestureLock;
    scroller.style.overflowX = "auto";
    Object.defineProperty(scroller, "scrollWidth", { value: 400 });
    document.body.append(zone);
    try {
      expect(ownsHorizontalScroll(child, zone, false)).toBe(true);
      expect(ownsHorizontalScroll(child, zone, true)).toBe(false);
      // Vertical-only conversation scrollers (`overflow-x: hidden; overflow-y: auto`) never hijack horizontal swipes
      scroller.style.overflowX = "hidden";
      scroller.style.overflowY = "auto";
      expect(ownsHorizontalScroll(child, zone, false)).toBe(false);
    } finally {
      zone.remove();
    }

    // Vertical BottomSheets (including MobileInspectorSheet) own touch gestures locally; only their scrim dismisses horizontally
    const sheet = document.createElement("div");
    sheet.className = "rsheet mob-insp-sheet is-on";
    const sheetBody = document.createElement("div");
    sheetBody.className = "rsheet-body";
    sheet.append(sheetBody);
    expect(swipeStart(sheetBody)).toBeNull();

    const scrim = document.createElement("button");
    scrim.className = "rsheet-scrim is-on";
    expect(swipeStart(scrim)).toBe("scrim");
  });
});
