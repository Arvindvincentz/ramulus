import { describe, expect, it } from "vitest";
import { ownsHorizontalScroll, resolveSwipe, swipeStart } from "./swipe.ts";

type Context = Parameters<typeof resolveSwipe>[0];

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
