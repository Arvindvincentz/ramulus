import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider, type T } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createGroup, type LayoutNode, panes, splitWith } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import type { Overlays } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { createShellApi } from "./api.ts";
import { computeSeats, ShellContext } from "./context.ts";
import {
  animateDividerReset,
  animateMobileCreate,
  animateMobileDetailEnter,
  animateMobileHubEnter,
  animateRailReveal,
  animateSidebarDockEnter,
  animateSidebarDockExit,
  animateStageDockSettle,
  animateStageLayoutChange,
  animateTabletTurn,
  animateTabPanelReveal,
  animateTabStripFlip,
  cancelStageMotion,
  captureMobileCreateComposer,
  handoffMobileCreate,
  isPhoneTurn,
  isTabletTurn,
  layoutTopologySignature,
  mergedPaneRect,
  type PaneRectSnap,
  SIDEBAR_DOCK_EXIT_MS,
} from "./stage-motion.ts";
import type { DestDef } from "./types.ts";
import { useMobileStack } from "./use-mobile-stack.ts";

function stubOverlays(): Overlays {
  const noop = () => () => {};
  return {
    popover: noop,
    menu: noop,
    dialog: noop,
    confirm: async () => false,
    toast: () => {},
    closeAll: () => {},
    hasOverlay: () => false,
  };
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

describe("atomic openTab, tab-info isolation, divider 50/50 reset, and stage-motion", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
    document.documentElement.classList.remove("is-shell-resizing");
  });

  it("commits openTab atomically in a single UiStore notification and invokes tabs.prefetch immediately", () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    ui.getState().set(() => ({
      ws: "ws-1",
      onboarded: true,
      groups: { "workbench@ws-1": createGroup(["agent:a1"]) },
    }));
    const i18n = createI18n("en");
    const t: T = (key, values) => translate(i18n, key, values);
    const prefetch = vi.fn();
    const wb = workbenchDest();
    const wrappedWb: DestDef = {
      ...wb,
      tabs: { ...wb.tabs!, prefetch },
    };
    const singleDest = (id: DestDef["id"]): DestDef => ({
      id,
      label: "rail.workbench",
      icon: "panels",
      Crumb: () => null,
      Single: () => null,
    });
    const dests: Record<DestDef["id"], DestDef> = {
      workbench: wrappedWb,
      computer: singleDest("computer"),
      companion: singleDest("companion"),
      history: singleDest("history"),
      plans: singleDest("plans"),
      spec: singleDest("spec"),
      library: singleDest("library"),
    };
    const api = createShellApi({
      ui,
      host,
      overlays: stubOverlays(),
      platform: webPlatform(),
      dests,
      t,
      actions: createWorkbenchActions,
    });

    let notifications = 0;
    const unsub = ui.subscribe(() => {
      notifications += 1;
    });
    try {
      setViewport(1440, 900);
      api.openTab("file:ws-1:src/main.ts", { dest: "workbench", beside: true });
      expect(notifications).toBe(1);
      expect(prefetch).toHaveBeenCalledTimes(1);
      expect(prefetch).toHaveBeenCalledWith(host, "file:ws-1:src/main.ts", "commit");
      expect(panes(api.group().root)).toHaveLength(2);
    } finally {
      unsub();
      client.dispose();
    }
  });

  it("computes layoutTopologySignature ignoring split ratios while tracking structure and child order", () => {
    const a: LayoutNode = { kind: "pane", id: "p1", tabs: ["agent:a1"], act: 0 };
    const b: LayoutNode = { kind: "pane", id: "p2", tabs: ["file:w:a.ts"], act: 0 };
    const split50: LayoutNode = { kind: "split", id: "s1", dir: "row", ratio: 0.5, a, b };
    const split30: LayoutNode = { kind: "split", id: "s1", dir: "row", ratio: 0.3, a, b };
    const swapped: LayoutNode = { kind: "split", id: "s1", dir: "row", ratio: 0.5, a: b, b: a };

    expect(layoutTopologySignature(split50)).toBe(layoutTopologySignature(split30));
    expect(layoutTopologySignature(split50)).not.toBe(layoutTopologySignature(swapped));
    expect(layoutTopologySignature(split50)).not.toBe(layoutTopologySignature(a));
  });

  it("animates split open, unobscured split collapse, split swap, and tab strip FLIP", () => {
    const animatedCalls: Array<{ el: HTMLElement; frames: Keyframe[]; opts: KeyframeAnimationOptions }> = [];
    const origAnimate = Element.prototype.animate;
    const origMatchMedia = window.matchMedia;
    const fakeAnim = () =>
      ({
        cancel: vi.fn(),
        onfinish: null as (() => void) | null,
        oncancel: null as (() => void) | null,
      }) as unknown as Animation;

    const createdAnims: Animation[] = [];
    Element.prototype.animate = vi.fn(function (this: HTMLElement, frames: Keyframe[], opts: KeyframeAnimationOptions) {
      animatedCalls.push({ el: this, frames, opts });
      const a = fakeAnim();
      createdAnims.push(a);
      return a;
    }) as unknown as typeof Element.prototype.animate;

    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const grp = document.createElement("div");
      grp.className = "grp";
      const p1 = document.createElement("section");
      p1.className = "pane";
      p1.dataset.pane = "p1";
      const body = p1.appendChild(document.createElement("div"));
      body.className = "pane-body";
      const p2 = document.createElement("section");
      p2.className = "pane";
      p2.dataset.pane = "p2";
      const divider = document.createElement("div");
      divider.className = "divider";
      divider.setAttribute("aria-orientation", "vertical");
      grp.append(p1, divider, p2);
      document.body.appendChild(grp);

      // 1. Split open: p2 is newly added on the right.
      const prevOpen = new Map<string, PaneRectSnap>([["p1", { left: 0, top: 0, width: 1000, height: 800 }]]);
      const nextOpen = new Map<string, PaneRectSnap>([
        ["p1", { left: 0, top: 0, width: 497, height: 800 }],
        ["p2", { left: 503, top: 0, width: 497, height: 800 }],
      ]);
      animateStageLayoutChange(grp, prevOpen, nextOpen);
      expect(animatedCalls.some((c) => c.el === p2)).toBe(true);
      expect(animatedCalls.some((c) => c.el === divider)).toBe(true);

      // Split the right pane down. The first pane is not its sibling, and
      // the divider between the two existing columns must stay stationary.
      const nested = new Map(nextOpen);
      nested.set("p2", { left: 503, top: 0, width: 497, height: 397 });
      nested.set("p3", { left: 503, top: 403, width: 497, height: 397 });
      const layout = grp.appendChild(document.createElement("div"));
      layout.className = "grp-layout";
      layout.innerHTML = `<div class="split split-col">
        <div class="pane-slot" data-slot-pane="p2"></div>
        <div class="divider" aria-orientation="horizontal"></div>
        <div class="pane-slot" data-slot-pane="p3"></div></div>`;
      const bottom = grp.appendChild(document.createElement("section"));
      bottom.className = "pane";
      bottom.dataset.pane = "p3";
      const content = bottom.appendChild(document.createElement("div"));
      content.className = "pane-body";
      for (const flat of [true, false]) {
        if (!flat) {
          layout.className = "";
          layout.querySelector('[data-slot-pane="p3"]')!.append(bottom);
        }
        animatedCalls.length = 0;
        animateStageLayoutChange(grp, nextOpen, nested);
        expect(animatedCalls.map((call) => call.el)).toEqual([content, layout.querySelector(".divider")]);
        expect(animatedCalls[0]?.frames[0]?.transform).toBe("translate3d(0px, -12px, 0)");
        expect(animatedCalls[1]?.frames[0]?.transform).toBe("scaleX(0.45)");
      }
      layout.remove();

      // 2. No exit surface over the expanded page, even when interrupted by a new split.
      animatedCalls.length = 0;
      p2.remove();
      divider.remove();
      expect(mergedPaneRect(nextOpen, "p1")).toEqual(prevOpen);
      animateStageLayoutChange(grp, nextOpen, prevOpen);
      expect(grp.childElementCount).toBe(1);
      expect(animatedCalls.map((call) => call.el)).toEqual([body]);
      expect(animatedCalls[0]?.frames[0]?.transform).toContain("-16px");
      const settle = createdAnims.at(-1)!;
      animateStageLayoutChange(grp, prevOpen, nextOpen);
      expect(settle.cancel).toHaveBeenCalled();

      // Glass keeps the pane border stationary during the same content settle.
      for (const attr of ["data-backdrop-active", "data-native-translucency"]) {
        document.documentElement.setAttribute(attr, "true");
        try {
          animatedCalls.length = 0;
          animateStageLayoutChange(grp, nextOpen, prevOpen);
          expect(grp.querySelector(".pane-exit-ghost")).toBeNull();
          expect(animatedCalls.map((call) => call.el)).toEqual([body]);
          expect(animatedCalls[0]?.frames.every((frame) => Number(frame.opacity) > 0.9)).toBe(true);
          const split = document.createElement("div");
          split.append(divider, p2);
          animateDividerReset(split, 0.68, 0.5);
          expect(animatedCalls.at(-1)?.el).toBe(p2);
          expect(animatedCalls.at(-1)?.frames.every((frame) => !frame.transform)).toBe(true);
        } finally {
          document.documentElement.removeAttribute(attr);
        }
      }

      // 3. Tab strip FLIP: existing tab shifts left, new tab enters.
      animatedCalls.length = 0;
      const strip = document.createElement("div");
      const t1 = document.createElement("div");
      t1.className = "tab";
      t1.dataset.key = "file:w:a.ts";
      Object.defineProperty(t1, "offsetLeft", { value: 120, configurable: true });
      Object.defineProperty(t1, "offsetTop", { value: 0, configurable: true });
      const t2 = document.createElement("div");
      t2.className = "tab";
      t2.dataset.key = "file:w:b.ts";
      Object.defineProperty(t2, "offsetLeft", { value: 240, configurable: true });
      Object.defineProperty(t2, "offsetTop", { value: 0, configurable: true });
      strip.append(t1, t2);

      const prevOffsets = new Map([["file:w:a.ts", { left: 0, top: 0 }]]);
      const nextOffsets = animateTabStripFlip(strip, prevOffsets);
      expect(nextOffsets.get("file:w:a.ts")).toEqual({ left: 120, top: 0 });
      expect(nextOffsets.get("file:w:b.ts")).toEqual({ left: 240, top: 0 });
      expect(animatedCalls.some((c) => c.el === t1)).toBe(true);
      expect(animatedCalls.some((c) => c.el === t2)).toBe(true);

      // A second rearrangement starts 30 px short of the previous target.
      Object.assign(createdAnims.at(-2)!, { effect: { getComputedTiming: () => ({ progress: 0.75 }) } });
      Object.defineProperty(t1, "offsetLeft", { value: 0, configurable: true });
      Object.defineProperty(t2, "offsetLeft", { value: 0, configurable: true });
      Object.defineProperty(t2, "offsetTop", { value: 42, configurable: true });
      animatedCalls.length = 0;
      animateTabStripFlip(strip, nextOffsets);
      expect(animatedCalls[0]?.frames[0]?.transform).toBe("translate3d(90px, 0px, 0)");
      expect(animatedCalls[1]?.frames[0]?.transform).toBe("translate3d(0px, -10px, 0)");

      // 4. Respects prefers-reduced-motion: zero animations started.
      animatedCalls.length = 0;
      (window.matchMedia as ReturnType<typeof vi.fn>).mockImplementation((q: string) => ({
        matches: q.includes("prefers-reduced-motion"),
        media: q,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
      animateStageLayoutChange(grp, prevOpen, nextOpen);
      expect(animatedCalls).toHaveLength(0);

      grp.remove();
    } finally {
      Element.prototype.animate = origAnimate;
      window.matchMedia = origMatchMedia;
    }
  });

  it("distinguishes tablet turns from the keyboard, browser chrome, a narrow split or a phone", () => {
    const seats = (w: number, h: number) => computeSeats(w, h, { sbw: 288, rbw: 308, left: true, right: false });
    const portrait = seats(820, 1180);
    const landscape = seats(1180, 820);
    expect(isTabletTurn(portrait, landscape)).toBe(true);
    expect(isTabletTurn(landscape, portrait)).toBe(true);
    expect(isTabletTurn(seats(1024, 1366), seats(1366, 1024))).toBe(true);
    expect(isTabletTurn(portrait, seats(820, 730))).toBe(false);
    expect(isTabletTurn(landscape, seats(800, 820))).toBe(false);
    expect(isTabletTurn(seats(834, 840), seats(840, 834))).toBe(false);
    expect(isTabletTurn(seats(390, 844), seats(844, 390))).toBe(false);
    expect(isPhoneTurn(seats(390, 844), seats(844, 390))).toBe(true);
    expect(isPhoneTurn(seats(390, 844), seats(390, 440))).toBe(false);
  });

  it("reverses both layers at the live edge, retires obsolete finishes and yields to gestures", () => {
    const app = document.body.appendChild(document.createElement("div"));
    app.style.cssText = "--motion-sheet: 300ms; --ease-sheet: ease-out";
    app.innerHTML =
      '<main class="stage"></main><section class="mob-hub"></section><header class="mob-top" data-mode="detail"></header>';
    const calls: { frames: Keyframe[]; cancel: ReturnType<typeof vi.fn>; onfinish: (() => void) | null }[] = [];
    for (const el of app.children) {
      el.animate = vi.fn((frames: Keyframe[]) => {
        const animation = {
          frames,
          cancel: vi.fn(),
          onfinish: null,
          effect: { getComputedTiming: () => ({ progress: 0.75 }) },
        };
        calls.push(animation);
        return animation;
      }) as unknown as typeof el.animate;
    }
    const ref = { current: app };
    const { result, rerender, unmount } = renderHook(
      ({ detail, blocked }) => useMobileStack(ref, "workbench", detail, blocked),
      { initialProps: { detail: false, blocked: false } },
    );
    try {
      expect(calls).toHaveLength(0);
      rerender({ detail: true, blocked: false });
      expect(result.current).toBe("push");
      const stale = calls[0]?.onfinish;
      rerender({ detail: false, blocked: false });
      expect(result.current).toBe("pop");
      expect(calls[3]?.frames[0]?.translate).toBe("25% 0");
      expect(calls[5]?.frames).toEqual(calls[3]?.frames);
      act(() => {
        stale?.();
      });
      expect(result.current).toBe("pop");
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(result.current).toBeNull();
      expect(calls.every((a) => a.cancel.mock.calls.length === 1)).toBe(true);
      rerender({ detail: true, blocked: true });
      expect(calls).toHaveLength(6);
    } finally {
      unmount();
      app.remove();
    }
  });

  it("drives GPU sidebar dock enter/exit, stage settle, rail reveal, and clean interruptible toggles", async () => {
    const animatedCalls: { el: Element; frames: Keyframe[]; opts: KeyframeAnimationOptions }[] = [];
    const createdAnims: { cancel: ReturnType<typeof vi.fn>; onfinish: (() => void) | null }[] = [];
    const origAnimate = Element.prototype.animate;
    const origMatchMedia = window.matchMedia;
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    Element.prototype.animate = function mockAnimate(
      this: Element,
      frames: Keyframe[] | PropertyIndexedKeyframes | null,
      opts?: number | KeyframeAnimationOptions,
    ) {
      const normalizedFrames = Array.isArray(frames) ? frames : [];
      const normalizedOpts = typeof opts === "number" ? { duration: opts } : (opts ?? {});
      animatedCalls.push({ el: this, frames: normalizedFrames, opts: normalizedOpts });
      const anim = { cancel: vi.fn(), onfinish: null as (() => void) | null, oncancel: null as (() => void) | null };
      createdAnims.push(anim);
      return anim as unknown as Animation;
    };
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      // Pure helper coverage: enter (standard & fromPeek), exit, stage settle (webview skip), rail reveal.
      const panel = document.createElement("div");
      const header = document.createElement("div");
      const stageWithIframe = document.createElement("div");
      stageWithIframe.innerHTML =
        '<div data-stage-active="true"><section class="pane"><div class="pane-body"><iframe></iframe></div></section></div>';
      const plainStage = document.createElement("div");
      plainStage.innerHTML = `<div data-stage-active="true"><section class="pane"><div class="pane-body"></div></section>
        <section class="pane" inert><div class="pane-body"></div></section></div>
        <div data-stage-active="false"><section class="pane"><div class="pane-body"></div></section></div>`;
      const rail = document.createElement("div");

      animateSidebarDockEnter(panel, "left", { headerEl: header });
      expect(
        animatedCalls.some(
          (c) =>
            c.el === panel &&
            c.frames[0]?.opacity === 0.25 &&
            String(c.frames[0]?.transform).includes("translate3d(-56%") &&
            String(c.frames[0]?.clipPath).includes("56%"),
        ),
      ).toBe(true);
      expect(animatedCalls.some((c) => c.el === header)).toBe(true);

      animatedCalls.length = 0;
      animateSidebarDockEnter(panel, "right", { fromPeek: true });
      expect(animatedCalls[0]?.frames[0]?.opacity).toBeUndefined();
      expect(String(animatedCalls[0]?.frames[0]?.transform)).toContain("translate3d(10px");

      animatedCalls.length = 0;
      const exitAnim = animateSidebarDockExit(panel, "left");
      expect(exitAnim).toBeTruthy();
      expect(animatedCalls[0]?.opts.fill).toBe("forwards");
      expect(String(animatedCalls[0]?.frames[1]?.transform)).toContain("translate3d(-100%");
      expect(String(animatedCalls[0]?.frames[1]?.clipPath)).toContain("100%");
      expect(animatedCalls[0]?.frames.every((frame) => frame.opacity === undefined)).toBe(true);
      cancelStageMotion(panel);
      expect(createdAnims[createdAnims.length - 1]?.cancel).toHaveBeenCalled();

      animatedCalls.length = 0;
      animateStageDockSettle(stageWithIframe, 18);
      expect(animatedCalls).toHaveLength(0);
      animateStageDockSettle(plainStage, 18);
      expect(animatedCalls).toHaveLength(1);
      expect(animatedCalls[0]?.el).toBe(plainStage.querySelector(".pane-body"));
      const priorSettle = createdAnims.at(-1);
      for (const attr of ["data-native-translucency", "data-backdrop-active"]) {
        document.documentElement.setAttribute(attr, "true");
        try {
          animateStageDockSettle(plainStage, -26);
          animateStageDockSettle(plainStage, 26);
          expect(animatedCalls).toHaveLength(1);
          expect(priorSettle?.cancel).toHaveBeenCalledOnce();
        } finally {
          document.documentElement.removeAttribute(attr);
        }
      }
      const root = document.documentElement;
      const { backdrop, stageGlass } = root.dataset;
      try {
        root.dataset.backdrop = "none";
        delete root.dataset.stageGlass;
        animateStageDockSettle(plainStage, 26);
        expect(animatedCalls).toHaveLength(1);
        root.dataset.stageGlass = "off";
        animateStageDockSettle(plainStage, 26);
        expect(animatedCalls).toHaveLength(2);
      } finally {
        if (backdrop === undefined) delete root.dataset.backdrop;
        else root.dataset.backdrop = backdrop;
        if (stageGlass === undefined) delete root.dataset.stageGlass;
        else root.dataset.stageGlass = stageGlass;
      }
      animateSidebarDockExit(panel, "right");
      expect(animatedCalls.at(-1)?.frames[1]?.transform).toBe("translate3d(100%, 0, 0)");
      expect(animatedCalls.at(-1)?.frames.every((frame) => frame.opacity === undefined)).toBe(true);
      // Reopen a partially closed dock and immediately reverse it again.
      // The inspector animates its inner track on entry, the left dock reuses the panel.
      for (const side of ["left", "right"] as const) {
        const outer = document.createElement("div");
        const inner = side === "right" ? document.createElement("div") : outer;
        const sign = side === "left" ? "-" : "";
        const exit = animateSidebarDockExit(outer, side, inner)!;
        Object.assign(exit, { effect: { getComputedTiming: () => ({ progress: 0.4 }) } });
        animateSidebarDockEnter(inner, side, { exitEl: outer });
        expect(exit.cancel).toHaveBeenCalledOnce();
        expect(animatedCalls.at(-1)?.frames[0]).toMatchObject({
          transform: `translate3d(${sign}40%, 0, 0)`,
          opacity: 1,
        });
        const enter = createdAnims.at(-1)!;
        cancelStageMotion(outer, exit);
        expect(enter.cancel).not.toHaveBeenCalled();
        Object.assign(enter, { effect: { getComputedTiming: () => ({ progress: 0.75 }) } });
        animateSidebarDockExit(outer, side, inner);
        expect(enter.cancel).toHaveBeenCalledOnce();
        expect(animatedCalls.at(-1)?.frames[0]?.transform).toBe(`translate3d(${sign}10%, 0, 0)`);
      }
      animateRailReveal(rail);
      expect(animatedCalls.some((c) => c.el === rail)).toBe(true);

      const tablet = document.body.appendChild(document.createElement("div"));
      tablet.style.cssText = "--motion-sheet:300ms; --ease-standard:ease-out";
      tablet.innerHTML = `<aside class="sb"></aside><main class="stage"><div data-stage-active="true">
        <div class="pane-body"></div><div class="pane-body"><div class="wbb-webview"></div></div>
      </div><div data-stage-active="false"><div class="pane-body"></div></div></main>`;
      tablet.className = "app";
      tablet.dataset.formFactor = "tablet";
      tablet.style.setProperty("--motion-sheet-exit", ".22s");
      tablet.style.setProperty("--ease-sheet", "ease-in-out");
      const drawer = tablet.querySelector<HTMLElement>(".sb")!;
      animateSidebarDockEnter(drawer, "left");
      expect(animatedCalls.at(-1)?.opts).toMatchObject({ duration: 300, easing: "ease-in-out" });
      animateSidebarDockExit(drawer, "left");
      expect(animatedCalls.at(-1)?.opts).toMatchObject({ duration: 220, easing: "ease-out" });

      const opts = { sbw: 288, rbw: 308, left: true, right: false };
      const portrait = computeSeats(820, 1180, opts);
      const landscape = computeSeats(1180, 820, opts);
      animatedCalls.length = 0;
      animateTabletTurn(tablet, landscape, portrait);
      expect(animatedCalls.map((c) => c.el)).toEqual([tablet.querySelector(".pane-body")]);
      const portraitAnimation = createdAnims.at(-1);
      animateTabletTurn(tablet, portrait, landscape);
      expect(portraitAnimation?.cancel).toHaveBeenCalledOnce();
      expect(animatedCalls.at(-1)?.el).toBe(tablet.querySelector(".sb"));
      expect(animatedCalls.at(-1)?.opts).toMatchObject({ duration: 300, easing: "ease-out" });
      const body = tablet.querySelector<HTMLElement>(".pane-body")!;
      body.innerHTML =
        '<div data-tab-panel><div class="conv"><div class="scroll-stage"></div><div class="dock"><div class="dock-in"><textarea></textarea></div></div></div></div>';
      animatedCalls.length = 0;
      animateTabletTurn(tablet, landscape, portrait);
      expect(animatedCalls.map((c) => c.el.className)).toEqual(["scroll-stage", "dock-in"]);
      body.querySelector("textarea")!.focus();
      tablet.dataset.kbOpen = "true";
      animatedCalls.length = 0;
      animateTabletTurn(tablet, landscape, portrait);
      expect(animatedCalls.map((c) => c.el.className)).toEqual(["scroll-stage"]);
      expect(animatedCalls[0]?.frames[0]?.transform).toMatch(/px, 0px, 0\)/);
      tablet.remove();

      // End-to-end Shell dock toggle: closing left/right plays exit glide before marking idle,
      // and reopening mid-exit cancels cleanly without getting stuck.
      setViewport(1440, 900);
      render(<Workbench store={host} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app")!;
      const left = document.getElementById("destination-sidebar")!;
      const right = document.getElementById("right-sidebar")!;
      const toggleLeftBtn = document.querySelector<HTMLButtonElement>('[data-act="toggle-left"]')!;
      const toggleRightBtn = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]')!;

      vi.useFakeTimers();
      // Close left sidebar -> enters exiting glide, then transitions cleanly to data-left-idle="true".
      expect(app.dataset.left).toBe("on");
      fireEvent.click(toggleLeftBtn);
      expect(app.dataset.left).toBe("off");
      expect(left.dataset.dockExiting).toBe("true");
      expect(left.dataset.leftIdle).toBeUndefined();
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_DOCK_EXIT_MS + 30);
      });
      expect(left.dataset.dockExiting).toBeUndefined();
      expect(left.dataset.leftIdle).toBe("true");

      // Reopen left sidebar cleanly.
      const topToggleLeft = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-left"]')!;
      fireEvent.click(topToggleLeft);
      expect(app.dataset.left).toBe("on");
      expect(left.dataset.leftIdle).toBeUndefined();

      // Open right sidebar, close, then immediately interrupt mid-exit by reopening.
      fireEvent.click(toggleRightBtn);
      expect(app.dataset.right).toBe("on");
      fireEvent.click(toggleRightBtn);
      expect(app.dataset.right).toBe("off");
      expect(right.dataset.dockExiting).toBe("true");
      expect(right.dataset.rightIdle).toBeUndefined();
      fireEvent.click(toggleRightBtn);
      expect(app.dataset.right).toBe("on");
      expect(right.dataset.dockExiting).toBeUndefined();
      expect(right.dataset.rightIdle).toBeUndefined();
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      Element.prototype.animate = origAnimate;
      window.matchMedia = origMatchMedia;
      host.stop();
      client.dispose();
    }
  });

  it("resets split divider to 50/50 on double-click", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    setViewport(1440, 900);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={host} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      await waitFor(() => expect(document.querySelectorAll(".stage .pane")).toHaveLength(1));

      // Split right via pane toolbar button
      const splitBtn = document.querySelector<HTMLButtonElement>('.stage .pane .tacts [data-act="split"]');
      expect(splitBtn).toBeTruthy();
      fireEvent.click(splitBtn!);
      await waitFor(() => expect(document.querySelectorAll(".stage .pane")).toHaveLength(2));

      const divider = document.querySelector<HTMLElement>(".stage .divider");
      expect(divider).toBeTruthy();
      expect(divider?.getAttribute("aria-valuenow")).toBe("50");

      // Shift ratio via keyboard ArrowRight (50 -> 53), then double-click to snap back to 50.
      fireEvent.keyDown(divider!, { key: "ArrowRight" });
      await waitFor(() => expect(divider?.getAttribute("aria-valuenow")).toBe("53"));

      fireEvent.doubleClick(divider!);
      await waitFor(() => expect(divider?.getAttribute("aria-valuenow")).toBe("50"));
    } finally {
      setViewport(prevW, prevH);
      host.stop();
      client.dispose();
    }
  }, 15_000);

  it("does not re-render file tab useInfo consumers on unrelated pane focus or tab switches", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    host.start();
    const ui = createUiStore(null);
    const i18n = createI18n("en");
    const t: T = (key, values) => translate(i18n, key, values);
    const wb = workbenchDest();
    let apiRef: ReturnType<typeof createShellApi> | null = null;
    let renders = 0;

    function FileTabProbe({ tabKey }: { tabKey: string }) {
      const info = wb.tabs!.useInfo(tabKey);
      return <span data-testid="probe">{info.title}</span>;
    }

    try {
      await waitFor(() => expect(host.getState().connection).toBe("live"));
      const wsId = host.getState().workspaces[0]!.id;
      const g0 = splitWith(createGroup(["agent:a1"]), `file:${wsId}:README.md`, "right", "p1", () => "p2", {
        keepSource: true,
      });
      ui.getState().set(() => ({
        ws: wsId,
        onboarded: true,
        groups: { [`workbench@${wsId}`]: g0 },
      }));

      const api = createShellApi({
        ui,
        host,
        overlays: stubOverlays(),
        platform: webPlatform(),
        dests: { workbench: wb } as Record<DestDef["id"], DestDef>,
        t,
        actions: createWorkbenchActions,
      });
      apiRef = api;

      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <UiContext.Provider value={ui}>
              <ShellContext.Provider value={api}>
                <Profiler
                  id="file-tab-probe"
                  onRender={() => {
                    renders += 1;
                  }}
                >
                  <FileTabProbe tabKey={`file:${wsId}:README.md`} />
                </Profiler>
              </ShellContext.Provider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      const rendersBefore = renders;
      act(() => {
        apiRef?.updateGroup((g) => ({ ...g, focus: "p1" }));
        apiRef?.updateGroup((g) => ({ ...g, focus: "p2" }));
      });
      expect(renders).toBe(rendersBefore);
    } finally {
      host.stop();
      client.dispose();
    }
  });

  it("animates Mobile/H5 Hub->Detail push cleanly and avoids double-fading cold-load conversation columns", () => {
    const calls: Array<{ el: HTMLElement; frames: Keyframe[]; opts: KeyframeAnimationOptions }> = [];
    const origAnimate = Element.prototype.animate;
    const origMatchMedia = window.matchMedia;
    Element.prototype.animate = vi.fn(function (this: HTMLElement, frames: Keyframe[], opts: KeyframeAnimationOptions) {
      calls.push({ el: this, frames, opts });
      return { cancel: vi.fn(), effect: { getComputedTiming: () => ({ endTime: opts.duration }) } };
    }) as unknown as typeof Element.prototype.animate;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      const stage = document.createElement("main");
      animateMobileDetailEnter(stage);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.frames[0]).toMatchObject({ transform: "translate3d(20px, 0, 0)" });
      expect(calls[0]?.frames[1]).toMatchObject({ opacity: 1, transform: "translate3d(0, 0, 0)" });

      // Embedded iframe falls back to pure opacity (no transform containing block).
      const iframeStage = document.createElement("main");
      iframeStage.appendChild(document.createElement("iframe"));
      animateMobileDetailEnter(iframeStage);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.frames[0]).not.toHaveProperty("transform");

      // Tab panel hosting a cold-load `.col[data-reveal="fade"]` skips redundant panel opacity animation.
      const panel = document.createElement("div");
      const col = document.createElement("div");
      col.className = "col";
      col.dataset.reveal = "fade";
      panel.appendChild(col);
      animateTabPanelReveal(panel);
      expect(calls).toHaveLength(2);

      // Existing messages and the composer stay fully opaque on return.
      delete col.dataset.reveal;
      panel.dataset.tabPanel = "agent:reading";
      animateTabPanelReveal(panel);
      expect(calls).toHaveLength(2);

      panel.dataset.tabPanel = "file:readme";
      animateTabPanelReveal(panel);
      expect(calls).toHaveLength(3);
      expect(calls[2]?.frames[0]).toEqual({ opacity: 0.84 });

      // An inactive, cached tab can precede the visible conversation in DOM order.
      const conversation = '<div class="conv"><div class="dock"><div class="dock-in"></div></div></div>';
      stage.innerHTML = `<div data-stage-active="true"><div data-tab-panel inert>${conversation}</div>
        <div data-tab-panel>${conversation}</div></div>`;
      animateMobileDetailEnter(stage);
      expect(calls).toHaveLength(5);
      expect(calls[4]?.el).toBe(stage.querySelector("[data-tab-panel]:not([inert]) .dock-in"));
      expect(calls[4]?.frames.every((frame) => frame.transform === undefined)).toBe(true);
      expect(calls[4]?.opts.duration).toBe(calls[3]?.opts.duration);
    } finally {
      Element.prototype.animate = origAnimate;
      window.matchMedia = origMatchMedia;
    }
  });

  it("follows the phone dock order, cancels obsolete entrances and respects reduced motion", () => {
    const original = Element.prototype.animate;
    const originalMedia = window.matchMedia;
    const calls: Keyframe[][] = [];
    Element.prototype.animate = vi.fn((frames: Keyframe[]) => {
      calls.push(frames);
      return { cancel: vi.fn() };
    }) as unknown as typeof Element.prototype.animate;
    try {
      const hub = document.createElement("section");
      hub.style.cssText = "--motion-overlay: .22s; --ease-sheet: ease-out";
      const first = animateMobileHubEnter(hub, "workbench", "more");
      expect(calls[0]?.[0]?.transform).toBe("translate3d(8px, 0, 0)");
      expect(animateMobileHubEnter(hub, "more", "more")).toBeNull();
      expect(first?.cancel).not.toHaveBeenCalled();
      animateMobileHubEnter(hub, "more", "create");
      expect(first?.cancel).toHaveBeenCalledOnce();
      expect(calls[1]?.[0]?.transform).toBe("translate3d(-8px, 0, 0)");
      animateMobileHubEnter(hub, null, "workbench");
      expect(calls[2]?.[0]?.transform).toBe("translate3d(-12px, 0, 0)");
      window.matchMedia = vi.fn().mockReturnValue({ matches: true });
      expect(animateMobileHubEnter(hub, "workbench", "companion")).toBeNull();
      expect(calls).toHaveLength(3);
    } finally {
      Element.prototype.animate = original;
      window.matchMedia = originalMedia;
    }
  });

  it("animates Create once and suppresses only that conversation's second entrance", () => {
    const origAnimate = Element.prototype.animate;
    const app = document.createElement("div");
    const calls: Array<{ el: HTMLElement; frames: Keyframe[]; opts: KeyframeAnimationOptions }> = [];
    Element.prototype.animate = vi.fn(function (this: HTMLElement, frames: Keyframe[], opts: KeyframeAnimationOptions) {
      calls.push({ el: this, frames, opts });
      return { cancel: vi.fn() } as unknown as Animation;
    }) as unknown as typeof Element.prototype.animate;
    try {
      const stage = document.createElement("main");
      const panel = document.createElement("div");
      app.className = "app";
      Object.assign(app.dataset, { tier: "mobile", mobileView: "hub", mobileTab: "create" });
      app.style.setProperty("--motion-sheet", ".3s");
      app.style.setProperty("--ease-standard", "ease-out");
      const draft = document.createElement("div");
      draft.innerHTML =
        '<div class="scroll-stage"><div class="scroll"><div class="col"></div></div></div><div class="dock"><div class="dock-in"><div class="composer"><span class="composer-surface"></span></div></div></div>';
      app.append(draft, stage);
      document.body.append(app);
      stage.append(panel);
      const composer = draft.querySelector<HTMLElement>(".composer")!;
      vi.spyOn(composer, "getBoundingClientRect")
        .mockReturnValueOnce(new DOMRect(12, 672, 366, 96))
        .mockReturnValue(new DOMRect(20, 790, 350, 44));
      const origin = captureMobileCreateComposer(draft);
      expect(origin?.rect.height).toBe(96);
      const motion = animateMobileCreate(draft, origin);
      expect(calls[0]?.frames[0]).toMatchObject({ transform: "translate3d(0, -66px, 0)" });
      expect(calls[0]?.opts.duration).toBe(300);
      expect(calls[1]?.el).toBe(composer.querySelector(".composer-surface"));
      expect(calls[2]?.el).toBe(draft.querySelector(".col"));
      motion?.cancel();
      handoffMobileCreate(draft, "agent:first");
      app.dataset.mobileView = "detail";
      panel.dataset.tabPanel = "agent:first";
      animateTabPanelReveal(panel);
      animateMobileDetailEnter(stage, "agent:first");
      expect(calls).toHaveLength(3);
      animateMobileDetailEnter(stage, "agent:first");
      expect(calls).toHaveLength(4);
      document.documentElement.classList.add("is-shell-resizing");
      expect(animateMobileCreate(draft, origin)).toBeUndefined();
      expect(calls).toHaveLength(4);
    } finally {
      app.remove();
      Element.prototype.animate = origAnimate;
    }
  });
});
