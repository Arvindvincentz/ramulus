import { createHostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import {
  PEEK_CLOSE_DELAY_MS,
  PEEK_COLLAPSE_COOLDOWN_MS,
  PEEK_DRAG_QUIET_MS,
  PEEK_EXIT_UNMOUNT_MS,
  PEEK_RAIL_EDGE_OPEN_DELAY_MS,
  PEEK_RECATCH_DELAY_MS,
  PEEK_RIGHT_OPEN_DELAY_MS,
  PEEK_TOGGLE_OPEN_DELAY_MS,
  PEEK_WHEEL_QUIET_MS,
} from "./use-sidebar-peek.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  cleanup();
});

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

async function mountWorkbench(width = 1440, height = 900, kind: "desktop" | "web" = "web") {
  setViewport(width, height);
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  render(<Workbench store={store} platform={{ ...webPlatform(), kind }} storageKey={null} synthetic />);
  await waitFor(() => expect(store.getState().connection).toBe("live"));
  const app = document.querySelector<HTMLElement>(".app");
  if (!app) throw new Error("Expected .app shell root");
  return {
    app,
    dispose: () => {
      store.stop();
      client.dispose();
    },
  };
}

const leftEdge = '.sidebar-peek-zone[data-side="left"]';

function mockEdge(side: "left" | "right") {
  const edge = document.querySelector<HTMLElement>(`.sidebar-peek-zone[data-side="${side}"]`);
  if (!edge) throw new Error(`Expected ${side} hover band`);
  const width = side === "left" ? 28 : 4;
  const x = side === "left" ? 54 : window.innerWidth - width;
  edge.getBoundingClientRect = () => new DOMRect(x, 60, width, window.innerHeight - 76);
  return edge;
}

function moveInStage(clientX: number, pointerType: string) {
  const stage = document.querySelector<HTMLElement>(".stage");
  if (!stage) throw new Error("Expected .stage");
  fireEvent.pointerMove(stage, { clientX, clientY: 400, pointerType });
}

function hoverEdge(side: "left" | "right" = "left", pointerType = "mouse") {
  moveInStage(side === "left" ? 74 : window.innerWidth - 2, pointerType);
}

function moveOffEdge() {
  moveInStage(400, "mouse");
}

describe("sidebar hover-peek when collapsed", () => {
  it.each([
    ["desktop", "Win32", ".topbar", false],
    ["desktop", "Linux x86_64", ".hd-right", false],
    ["desktop", "MacIntel", ".hd-right", true],
    ["web", "Win32", ".hd-right", true],
    ["web", "Linux x86_64", ".hd-right", true],
  ] as const)("places the docked inspector controls on %s / %s", async (kind, platform, selector, hasClose) => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0");
    const { app, dispose } = await mountWorkbench(1440, 900, kind);
    try {
      const toggle = app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]');
      if (!toggle) throw new Error("Expected the right sidebar toggle");
      fireEvent.click(toggle);
      const head = app.querySelector(selector);
      if (!head) throw new Error("Expected the inspector header");
      expect(head.querySelectorAll('[data-act="rtab"]')).toHaveLength(4);
      expect(app.querySelectorAll(".rtab-track")).toHaveLength(1);
      expect(!!head.querySelector(".rclose")).toBe(hasClose);
      if (selector === ".topbar") {
        expect(head.querySelector(".tb-util + .rtab-track")).toBeTruthy();
        expect(head.querySelector(".rtitle")).toBeNull();
        expect(app.querySelector(".rb-dock-tabs")).toBeNull();
        for (const button of head.querySelectorAll('[data-act="rtab"]')) {
          expect(button.getAttribute("aria-label")).toBeTruthy();
          expect(button.getAttribute("data-tip")).toBe(button.getAttribute("aria-label"));
        }
      }
      expect(app.querySelectorAll('[data-act="toggle-right"]')).toHaveLength(hasClose ? 2 : 1);
      if (hasClose) return;

      const changes = head.querySelectorAll<HTMLButtonElement>('[data-act="rtab"]')[1];
      if (!changes) throw new Error("Expected the Changes tab");
      fireEvent.click(changes);
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
      expect(changes.getAttribute("aria-pressed")).toBe("true");
      await act(async () => setViewport(820, 1180));
      fireEvent.click(toggle);
      const close = app.querySelector<HTMLButtonElement>("#right-sidebar .rb-tabs .rclose");
      if (!close) throw new Error("Expected a close button on the sheet");
      fireEvent.click(close);
      expect(app.dataset.right).toBe("off");
      await act(async () => setViewport(1440, 900));
      expect(app.querySelector(`${selector} .rclose`)).toBeNull();
      expect(app.querySelector(`${selector} [data-act="rtab"][aria-pressed="true"]`)?.getAttribute("aria-label")).toBe(
        changes.getAttribute("aria-label"),
      );
      vi.useFakeTimers();
      fireEvent.click(toggle);
      act(() => vi.advanceTimersByTime(PEEK_COLLAPSE_COOLDOWN_MS + 20));
      mockEdge("right");
      hoverEdge("right");
      act(() => vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS));
      const pin = app.querySelector<HTMLButtonElement>('.rb-peek-tabs [data-act="pin-right"]');
      if (!pin) throw new Error("Expected a pin button on the preview");
      fireEvent.click(pin);
      expect(app.dataset.right).toBe("on");
      expect(app.querySelectorAll(`${selector} .rtab-track`)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      dispose();
    }
  });

  it.each(["Win32", "MacIntel"])(
    "keeps the account in the left dock until the dock is hidden on %s",
    async (platform) => {
      const prevW = window.innerWidth;
      const prevH = window.innerHeight;
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0");
      const { app, dispose } = await mountWorkbench(1440, 900, "desktop");
      try {
        const expectAccount = (selector: string) => {
          expect(app.querySelectorAll("[data-avatar-trigger]")).toHaveLength(1);
          expect(app.querySelector(selector)).toBeTruthy();
        };
        fireEvent.click(app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]')!);
        expectAccount(".sb-dock .avatar.is-dock");
        fireEvent.click(app.querySelector<HTMLButtonElement>('.hd-left [data-act="toggle-left"]')!);
        expectAccount(".topbar > .tb-util + .avatar.is-topbar");
        fireEvent.click(app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-left"]')!);
        expectAccount(".sb-dock .avatar.is-dock");
        await act(async () => setViewport(820, 1180));
        expectAccount(".topbar > .tb-util + .avatar.is-topbar");
      } finally {
        setViewport(prevW, prevH);
        dispose();
      }
    },
  );

  it("moves Windows tabs between rows without losing selection or focus as space changes", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0");
    let available = 320;
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")?.get;
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.matches(".topbar > .crumb"))
        return available - (this.parentElement?.querySelector(".rtab-track") ? 179 : 0);
      if (this.matches(".rtab-track")) return 171;
      return width?.call(this) ?? 0;
    });
    let resize: () => void;
    const Observer = window.ResizeObserver;
    vi.stubGlobal(
      "ResizeObserver",
      class extends Observer {
        private readonly notify: () => void;
        constructor(callback: ResizeObserverCallback) {
          super(callback);
          this.notify = () => callback([], this);
        }
        override observe(target: Element, options?: ResizeObserverOptions) {
          if (target.matches(".topbar > .crumb")) resize = this.notify;
          super.observe(target, options);
        }
      },
    );
    const { app, dispose } = await mountWorkbench(1024, 640, "desktop");
    try {
      fireEvent.click(app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]')!);
      const bar = app.querySelector(".topbar")!;
      expect(bar.querySelector(".tb-util + .avatar.is-topbar")).toBeTruthy();
      expect(app.querySelectorAll("[data-avatar-trigger]")).toHaveLength(1);
      const changes = app.querySelectorAll<HTMLButtonElement>(".rb-dock-tabs .rtab-btn")[1]!;
      fireEvent.click(changes);
      changes.focus();
      expect(app.querySelector(".rb-dock-tabs .rtitle")).toBeNull();
      for (const [space, parent] of [
        [342, ".rb-dock-tabs"],
        [438, ".topbar"],
        [356, ".topbar"],
        [342, ".topbar"],
        [338, ".rb-dock-tabs"],
      ] as const) {
        available = space;
        act(() => resize());
        if (parent === ".topbar") {
          expect(bar.lastElementChild?.matches(".avatar.is-topbar + .rtab-track")).toBe(true);
        }
        expect(app.querySelectorAll(".rtab-track")).toHaveLength(1);
        expect(app.querySelector(`${parent} .rtab-btn[aria-pressed="true"]`)).toBe(document.activeElement);
        expect(document.activeElement?.getAttribute("aria-label")).toBe(changes.getAttribute("aria-label"));
      }
    } finally {
      setViewport(prevW, prevH);
      dispose();
    }
  });

  it("keeps idle hover targets out of sheet transitions and allows immediate reopening", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { app, dispose } = await mountWorkbench(820, 1180);
    try {
      expect(app.dataset.tier).toBe("medium-sheet");
      expect(app.querySelector(leftEdge)).toBeTruthy();
      for (const side of ["left", "right"]) {
        const panel = app.querySelector<HTMLElement>(side === "left" ? ".sb" : ".rb")!;
        const toggle = app.querySelector<HTMLButtonElement>(`.topbar [data-act="toggle-${side}"]`)!;
        expect(panel.dataset.peek).toBeUndefined();
        fireEvent.click(toggle);
        expect(panel.hasAttribute("inert")).toBe(false);
        fireEvent.click(toggle);
        expect(panel.hasAttribute("inert")).toBe(true);
        expect(panel.dataset.peek).toBeUndefined();
        fireEvent.click(toggle);
        expect(panel.hasAttribute("inert")).toBe(false);
        expect(panel.dataset.rightIdle).toBeUndefined();
        fireEvent.click(toggle);
      }
    } finally {
      setViewport(prevW, prevH);
      dispose();
    }
  });

  it("enforces post-collapse cooldown, deliberate edge dwell, smooth exit, and pin-to-dock", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { app, dispose } = await mountWorkbench(1440, 900);
    try {
      expect(app.dataset.left).toBe("on");
      expect(app.dataset.leftPeek).toBe("off");
      expect(document.querySelector(leftEdge)).toBeNull();

      vi.useFakeTimers();

      // Collapse the left sidebar via the header toggle.
      const hdToggle = document.querySelector<HTMLButtonElement>('.hd-left [data-act="toggle-left"]');
      expect(hdToggle).toBeTruthy();
      fireEvent.click(hdToggle as HTMLButtonElement);
      expect(app.dataset.left).toBe("off");
      expect(app.dataset.leftPeek).toBe("off");

      const edge = mockEdge("left");
      const sb = document.getElementById("destination-sidebar") as HTMLElement;
      expect(edge).toBeTruthy();
      expect(sb.hasAttribute("inert")).toBe(true);

      // Anti-bounce cooldown: hovering immediately after collapse must NOT pop back open.
      hoverEdge();
      act(() => {
        vi.advanceTimersByTime(PEEK_RAIL_EDGE_OPEN_DELAY_MS + 50);
      });
      expect(app.dataset.leftPeek).toBe("off");
      moveOffEdge();

      // Advance past post-collapse cooldown.
      act(() => {
        vi.advanceTimersByTime(PEEK_COLLAPSE_COOLDOWN_MS);
      });

      // Swift pass-through across the edge (< dwell delay) arms briefly then cancels without opening.
      hoverEdge();
      expect(edge?.dataset.armed).toBe("true");
      act(() => {
        vi.advanceTimersByTime(Math.floor(PEEK_RAIL_EDGE_OPEN_DELAY_MS / 2));
      });
      expect(app.dataset.leftPeek).toBe("off");
      moveOffEdge();
      expect(edge?.dataset.armed).toBeUndefined();
      act(() => {
        vi.advanceTimersByTime(PEEK_RAIL_EDGE_OPEN_DELAY_MS + 40);
      });
      expect(app.dataset.leftPeek).toBe("off");

      // Deliberate dwell opens the floating peek sidebar without shifting docked layout (`data-left` stays "off").
      hoverEdge();
      act(() => {
        vi.advanceTimersByTime(PEEK_RAIL_EDGE_OPEN_DELAY_MS + 10);
      });
      expect(app.dataset.left).toBe("off");
      expect(app.dataset.leftPeek).toBe("on");
      expect(sb.hasAttribute("inert")).toBe(false);
      expect(document.querySelector(".sb-peek-head")).toBeTruthy();
      const topToggle = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-left"]');
      expect(topToggle?.dataset.peeking).toBe("true");
      expect(topToggle?.dataset.tip).toBeUndefined();

      // Leaving sidebar waits for grace period then closes cleanly.
      fireEvent.pointerEnter(sb, { pointerType: "mouse" });
      fireEvent.pointerLeave(sb, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(PEEK_CLOSE_DELAY_MS - 60);
      });
      expect(app.dataset.leftPeek).toBe("on");
      act(() => {
        vi.advanceTimersByTime(80);
      });
      expect(app.dataset.leftPeek).toBe("off");
      expect(sb.hasAttribute("inert")).toBe(true);

      // Hovering topbar LeftToggle also opens peek, and clicking Pin docks the sidebar cleanly.
      expect(topToggle).toBeTruthy();
      fireEvent.pointerEnter(topToggle as HTMLButtonElement, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(PEEK_TOGGLE_OPEN_DELAY_MS + 10);
      });
      expect(app.dataset.leftPeek).toBe("on");

      const pinBtn = document.querySelector<HTMLButtonElement>('.sb-peek-head [data-act="pin-left"]');
      expect(pinBtn).toBeTruthy();
      fireEvent.click(pinBtn as HTMLButtonElement);
      expect(app.dataset.left).toBe("on");
      expect(app.dataset.leftPeek).toBe("off");
      expect(document.querySelector(leftEdge)).toBeNull();
      expect(document.querySelector(".sb-peek-head")).toBeNull();
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      dispose();
    }
  });

  it("holds peek open for focused filter inputs and popovers, and dismisses on dialog, Escape, or stage click", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { app, dispose } = await mountWorkbench(1440, 900);
    try {
      vi.useFakeTimers();

      // Collapse sidebar and wait out cooldown.
      fireEvent.click(document.querySelector<HTMLButtonElement>('.hd-left [data-act="toggle-left"]') as HTMLElement);
      act(() => {
        vi.advanceTimersByTime(PEEK_COLLAPSE_COOLDOWN_MS + 20);
      });

      mockEdge("left");
      const sb = document.getElementById("destination-sidebar") as HTMLElement;

      // Open peek.
      hoverEdge();
      act(() => {
        vi.advanceTimersByTime(PEEK_RAIL_EDGE_OPEN_DELAY_MS + 10);
      });
      expect(app.dataset.leftPeek).toBe("on");

      // Focus the sidebar search input — leaving with mouse must NOT close peek while typing.
      const input = sb.querySelector<HTMLInputElement>(".sb-filter input");
      expect(input).toBeTruthy();
      input?.focus();
      fireEvent.pointerLeave(sb, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(PEEK_CLOSE_DELAY_MS + 100);
      });
      expect(app.dataset.leftPeek).toBe("on");

      // Pressing Escape outside an editable filter closes peek immediately.
      input?.blur();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(app.dataset.leftPeek).toBe("off");

      moveOffEdge();
      // Re-open peek and verify popover holds it open, then modal dialog dismisses it.
      hoverEdge();
      act(() => {
        vi.advanceTimersByTime(PEEK_RAIL_EDGE_OPEN_DELAY_MS + 10);
      });
      expect(app.dataset.leftPeek).toBe("on");

      const fakePop = document.createElement("div");
      fakePop.className = "pop";
      document.body.appendChild(fakePop);
      fireEvent.pointerLeave(sb, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(PEEK_CLOSE_DELAY_MS + 100);
      });
      expect(app.dataset.leftPeek).toBe("on");

      // Opening a modal dialog (.veil) immediately dismisses peek.
      const fakeVeil = document.createElement("div");
      fakeVeil.className = "veil";
      document.body.appendChild(fakeVeil);
      await act(async () => {
        await Promise.resolve();
      });
      expect(app.dataset.leftPeek).toBe("off");
      fakePop.remove();
      fakeVeil.remove();

      moveOffEdge();
      // Re-open peek and verify clicking into `.stage` dismisses immediately.
      hoverEdge();
      act(() => {
        vi.advanceTimersByTime(PEEK_RAIL_EDGE_OPEN_DELAY_MS + 10);
      });
      expect(app.dataset.leftPeek).toBe("on");

      const stage = document.querySelector<HTMLElement>(".stage") as HTMLElement;
      fireEvent.pointerDown(stage, { pointerType: "mouse" });
      expect(app.dataset.leftPeek).toBe("off");
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      dispose();
    }
  });

  it("works alongside the docked inspector and ignores touch pointers and mobile layouts", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { app, dispose } = await mountWorkbench(960, 900);
    try {
      vi.useFakeTimers();
      expect(app.dataset.tier).toBe("medium-dock");
      expect(app.dataset.left).toBe("on");

      // Open right inspector in medium-dock -> yields left docked sidebar (`data-left="off"`, `data-right="on"`).
      const rightBtn = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]');
      expect(rightBtn).toBeTruthy();
      fireEvent.click(rightBtn as HTMLButtonElement);
      expect(app.dataset.right).toBe("on");
      expect(app.dataset.left).toBe("off");

      act(() => {
        vi.advanceTimersByTime(PEEK_COLLAPSE_COOLDOWN_MS + 20);
      });

      mockEdge("left");

      // Touch pointer on edge must never trigger hover-peek.
      hoverEdge("left", "touch");
      act(() => {
        vi.advanceTimersByTime(PEEK_RAIL_EDGE_OPEN_DELAY_MS + 50);
      });
      expect(app.dataset.leftPeek).toBe("off");

      // Mouse hover peeks left sidebar without disturbing the docked right inspector!
      hoverEdge();
      act(() => {
        vi.advanceTimersByTime(PEEK_RAIL_EDGE_OPEN_DELAY_MS + 10);
      });
      expect(app.dataset.leftPeek).toBe("on");
      expect(app.dataset.right).toBe("on");

      fireEvent.keyDown(document, { key: "Escape" });
      expect(app.dataset.leftPeek).toBe("off");

      // Switch to mobile viewport -> hover-peek zone is removed completely.
      await act(async () => {
        setViewport(390, 844);
      });
      expect(app.dataset.tier).toBe("mobile");
      expect(document.querySelector(".sidebar-peek-zone")).toBeNull();
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      dispose();
    }
  });

  it("previews inspector tabs over the existing dock and pins with the existing dock priority", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { app, dispose } = await mountWorkbench(960, 900);
    try {
      vi.useFakeTimers();
      const right = app.querySelector<HTMLElement>("#right-sidebar") as HTMLElement;
      const stage = app.querySelector<HTMLElement>(".stage") as HTMLElement;
      const edge = mockEdge("right");
      expect(app.dataset.left).toBe("on");
      expect(right.hasAttribute("inert")).toBe(true);

      hoverEdge("right");
      expect(edge.dataset.armed).toBe("true");
      fireEvent.pointerDown(stage, { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS));
      expect(app.dataset.rightPeek).toBe("off");

      moveOffEdge();
      hoverEdge("right");
      act(() => vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS));
      expect(app.dataset.rightPeek).toBe("on");
      expect(app.dataset.right).toBe("off");
      expect(app.dataset.left).toBe("on");
      expect(right.hasAttribute("inert")).toBe(false);
      expect(stage.hasAttribute("inert")).toBe(false);

      const changes = right.querySelectorAll<HTMLButtonElement>('[data-act="rtab"]')[1];
      expect(changes).toBeDefined();
      if (!changes) throw new Error("Expected Changes tab");
      fireEvent.click(changes);
      expect(changes.getAttribute("aria-pressed")).toBe("true");
      expect(app.dataset.rightPeek).toBe("on");
      expect(app.dataset.right).toBe("off");

      const pin = right.querySelector<HTMLButtonElement>('[data-act="pin-right"]');
      if (!pin) throw new Error("Expected inspector pin");
      fireEvent.click(pin);
      expect(app.dataset.rightPeek).toBe("off");
      expect(app.dataset.right).toBe("on");
      expect(app.dataset.left).toBe("off");
      expect(app.querySelector('.hd-right [data-act="rtab"][aria-pressed="true"]')?.getAttribute("aria-label")).toBe(
        changes.getAttribute("aria-label"),
      );
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      dispose();
    }
  });

  it("tracks magnetic proximity vertically, tags origin source, keeps glass live on exit, catches soft re-entry, respects wheel quiet grace, and keeps opposite peeks mutually exclusive", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { app, dispose } = await mountWorkbench(1440, 900);
    try {
      vi.useFakeTimers();

      // Collapse left sidebar and wait out cooldown so both sides are summonable.
      fireEvent.click(document.querySelector<HTMLButtonElement>('.hd-left [data-act="toggle-left"]') as HTMLElement);
      act(() => {
        vi.advanceTimersByTime(PEEK_COLLAPSE_COOLDOWN_MS + 20);
      });

      const leftZone = mockEdge("left");
      const rightZone = mockEdge("right");
      const sb = document.getElementById("destination-sidebar") as HTMLElement;
      const right = document.getElementById("right-sidebar") as HTMLElement;
      const stage = document.querySelector<HTMLElement>(".stage") as HTMLElement;

      // Approaching within 64px of the right edge wakes magnetic proximity and tracks cursor Y.
      fireEvent.pointerMove(stage, { clientX: 1390, clientY: 220, pointerType: "mouse", buttons: 0 });
      expect(rightZone.dataset.near).toBe("true");
      expect(rightZone.dataset.armed).toBeUndefined();
      expect(Number.parseFloat(rightZone.style.getPropertyValue("--peek-dy"))).toBeLessThan(0);
      expect(Number.parseFloat(rightZone.style.getPropertyValue("--peek-prox"))).toBeGreaterThan(0);

      // Moving back toward stage center relaxes the edge handle cleanly.
      moveOffEdge();
      expect(rightZone.dataset.near).toBeUndefined();
      expect(rightZone.style.getPropertyValue("--peek-dy")).toBe("");

      // Wheel scrolling invokes a short quiet grace so resting near the right scrollbar does not arm peek.
      fireEvent.wheel(stage, { deltaY: 80 });
      hoverEdge("right");
      expect(rightZone.dataset.armed).toBeUndefined();
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS + 20);
      });
      expect(app.dataset.rightPeek).toBe("off");

      // After the wheel quiet window, nudging inside the edge re-arms without leaving it.
      act(() => {
        vi.advanceTimersByTime(PEEK_WHEEL_QUIET_MS);
      });
      fireEvent.pointerMove(stage, { clientX: 1436, clientY: 240, pointerType: "mouse", buttons: 0 });
      expect(rightZone.dataset.armed).toBe("true");
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS + 10);
      });
      expect(app.dataset.rightPeek).toBe("on");
      expect(right.dataset.peekSource).toBe("edge");
      expect(right.dataset.peekLive).toBe("true");
      expect(right.style.getPropertyValue("--peek-origin-y")).toMatch(/^\d+%$/);

      // Diagonal hover corridor between topbar toggle and open right peek keeps it open.
      const rightToggle = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]') as HTMLElement;
      right.getBoundingClientRect = () => new DOMRect(1114, 48, 316, 842);
      rightToggle.getBoundingClientRect = () => new DOMRect(1396, 8, 30, 30);
      fireEvent.pointerMove(stage, { clientX: 1180, clientY: 28, pointerType: "mouse", buttons: 0 });
      act(() => {
        vi.advanceTimersByTime(PEEK_CLOSE_DELAY_MS + 40);
      });
      expect(app.dataset.rightPeek).toBe("on");

      // Opening left peek via topbar toggle dismisses right peek (mutually exclusive) and tags toggle source.
      const leftToggle = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-left"]') as HTMLElement;
      fireEvent.pointerEnter(leftToggle, { pointerType: "mouse", buttons: 0 });
      act(() => {
        vi.advanceTimersByTime(PEEK_TOGGLE_OPEN_DELAY_MS + 10);
      });
      expect(app.dataset.leftPeek).toBe("on");
      expect(sb.dataset.peekSource).toBe("toggle");
      expect(sb.style.getPropertyValue("--peek-origin-y")).toBe("");
      expect(app.dataset.rightPeek).toBe("off");
      // Right card keeps frosted backdrop live during the exit glide, then releases it cleanly.
      expect(right.dataset.peekLive).toBe("true");
      act(() => {
        vi.advanceTimersByTime(PEEK_EXIT_UNMOUNT_MS + 10);
      });
      expect(right.dataset.peekLive).toBeUndefined();

      // Leaving left peek begins the exit glide; returning to the edge mid-exit catches it back open quickly.
      fireEvent.pointerLeave(sb, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(PEEK_CLOSE_DELAY_MS + 10);
      });
      expect(app.dataset.leftPeek).toBe("off");
      expect(sb.dataset.peekLive).toBe("true");

      moveOffEdge();
      fireEvent.pointerMove(stage, { clientX: 74, clientY: 420, pointerType: "mouse", buttons: 0 });
      expect(leftZone.dataset.armed).toBe("true");
      act(() => {
        vi.advanceTimersByTime(PEEK_RECATCH_DELAY_MS + 10);
      });
      expect(app.dataset.leftPeek).toBe("on");
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      dispose();
    }
  });

  it("requires a settled right hover even on the toggle and cancels pending previews on press", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { app, dispose } = await mountWorkbench();
    try {
      vi.useFakeTimers();
      const toggle = app.querySelector<HTMLElement>('.topbar [data-act="toggle-right"]')!;
      const edge = mockEdge("right");
      const trigger = edge.querySelector<HTMLElement>(".sidebar-peek-trigger")!;

      // Crossing straight into the browser produces no further stage pointer moves.
      hoverEdge("right");
      fireEvent.pointerLeave(edge, { pointerType: "mouse", relatedTarget: document.createElement("iframe") });
      act(() => vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS));
      expect(app.dataset.rightPeek).toBe("off");

      hoverEdge("right");
      act(() => vi.advanceTimersByTime(400));
      expect(app.dataset.rightPeek).toBe("off");
      fireEvent.pointerDown(trigger, { pointerType: "mouse", buttons: 1 });
      act(() => vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS));
      expect(app.dataset.rightPeek).toBe("off");
      fireEvent.pointerUp(trigger, { pointerType: "mouse" });

      fireEvent.pointerEnter(toggle, { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(400));
      expect(app.dataset.rightPeek).toBe("off");
      fireEvent.pointerLeave(toggle, { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS));
      expect(app.dataset.rightPeek).toBe("off");
      fireEvent.pointerEnter(toggle, { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS));
      expect(app.dataset.rightPeek).toBe("on");
      fireEvent.click(toggle);
      expect(app.dataset.rightPeek).toBe("off");
      expect(app.dataset.right).toBe("on");
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      dispose();
    }
  });

  it("keeps the right edge calm against scrollbar hovers, brief brushes, vertical edge travel, and drag releases", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const { app, dispose } = await mountWorkbench(1440, 900);
    try {
      vi.useFakeTimers();
      const rightZone = mockEdge("right");
      const stage = document.querySelector<HTMLElement>(".stage") as HTMLElement;

      // Resting on the stage scrollbar (8px from the right edge) wakes proximity subtly but never arms or opens peek.
      fireEvent.pointerMove(stage, { clientX: 1432, clientY: 360, pointerType: "mouse", buttons: 0 });
      expect(rightZone.dataset.near).toBe("true");
      expect(rightZone.dataset.armed).toBeUndefined();
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS + 100);
      });
      expect(app.dataset.rightPeek).toBe("off");

      // A brief pass across the outermost right seam (< seam dwell) cancels cleanly without popping open.
      fireEvent.pointerMove(stage, { clientX: 1437, clientY: 360, pointerType: "mouse", buttons: 0 });
      expect(rightZone.dataset.armed).toBe("true");
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS - 40);
      });
      expect(app.dataset.rightPeek).toBe("off");
      moveOffEdge();
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS);
      });
      expect(app.dataset.rightPeek).toBe("off");

      // Sliding vertically along the right edge defers opening until the pointer actually settles.
      fireEvent.pointerMove(stage, { clientX: 1437, clientY: 500, pointerType: "mouse", buttons: 0 });
      expect(rightZone.dataset.armed).toBe("true");
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS - 30);
      });
      fireEvent.pointerMove(stage, { clientX: 1437, clientY: 490, pointerType: "mouse", buttons: 0 });
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS - 30);
      });
      expect(app.dataset.rightPeek).toBe("off");
      act(() => {
        vi.advanceTimersByTime(40);
      });
      expect(app.dataset.rightPeek).toBe("on");

      // Dismiss and verify releasing a pressed drag (e.g. scrollbar drag / text selection) engages drag-release quiet grace.
      fireEvent.keyDown(document, { key: "Escape" });
      expect(app.dataset.rightPeek).toBe("off");
      moveOffEdge();

      fireEvent.pointerDown(stage, { clientX: 1425, clientY: 360, pointerType: "mouse", buttons: 1 });
      fireEvent.pointerMove(stage, { clientX: 1436, clientY: 440, pointerType: "mouse", buttons: 1 });
      fireEvent.pointerUp(stage, { clientX: 1436, clientY: 440, pointerType: "mouse", buttons: 0 });
      fireEvent.pointerMove(stage, { clientX: 1436, clientY: 442, pointerType: "mouse", buttons: 0 });
      expect(rightZone.dataset.armed).toBeUndefined();
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS + 20);
      });
      expect(app.dataset.rightPeek).toBe("off");

      // Once drag-release quiet grace elapses, deliberate edge hover opens normally.
      act(() => {
        vi.advanceTimersByTime(PEEK_DRAG_QUIET_MS);
      });
      fireEvent.pointerMove(stage, { clientX: 1436, clientY: 444, pointerType: "mouse", buttons: 0 });
      expect(rightZone.dataset.armed).toBe("true");
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS + 10);
      });
      expect(app.dataset.rightPeek).toBe("on");
    } finally {
      vi.useRealTimers();
      setViewport(prevW, prevH);
      dispose();
    }
  });
});
