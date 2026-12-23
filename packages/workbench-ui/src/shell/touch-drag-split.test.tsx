// @vitest-environment happy-dom

import { createHostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { Workbench } from "../index.tsx";
import { webPlatform } from "../platform.ts";
import {
  createGroup,
  panes,
  resolveMobileSplitPair,
  splitMobileAware,
  splitWith,
  swapSplitChildren,
} from "../state/layout.ts";
import { resolveStageSplitCapability } from "./context.ts";
import { dispatchNativeKeyboardEvent } from "./keyboard.ts";
import { TAB_DRAG_TYPE } from "./TreeRow.tsx";
import {
  cancelTouchDrag,
  getTouchDragSession,
  parseTabKeyMention,
  registerStageDropSink,
  restoreOnAbortedDrop,
  useTouchDragLongPress,
} from "./touch-drag.ts";

function setViewport(w: number, h: number) {
  Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: h, configurable: true, writable: true });
  window.dispatchEvent(new Event("resize"));
}

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  const full = {
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  };
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(full as DOMRect);
  return full;
}

function TouchDragHarness({
  onMenu,
  onTap,
  dragToward,
}: {
  onMenu: () => void;
  onTap?: () => void;
  dragToward?: "left" | "right";
}) {
  const gesture = useTouchDragLongPress({
    ...(dragToward ? { dragToward } : {}),
    getDragPayload: () => ({
      tabKey: "file:ws1:src/app.ts",
      title: "app.ts",
      fromPaneId: null,
      origin: "right-sheet",
    }),
    onLongPress: () => onMenu(),
  });
  return (
    <button
      type="button"
      data-testid="touch-item"
      data-pressing={gesture.pressing ? "true" : undefined}
      data-drag-armed={gesture.dragArmed ? "true" : undefined}
      onPointerDown={gesture.onPointerDown}
      onPointerMove={gesture.onPointerMove}
      onPointerUp={gesture.onPointerUp}
      onPointerCancel={gesture.onPointerCancel}
      onClick={onTap}
    >
      app.ts
    </button>
  );
}

describe("Touch drag, foldable/tablet 4-way split & mobile top/bottom split", () => {
  afterEach(() => {
    cancelTouchDrag();
    vi.useRealTimers();
    vi.restoreAllMocks();
    cleanup();
    localStorage.clear();
  });

  it("resolves stage split capabilities across desktop, tablet, unfolded foldable, portrait phone, and short landscape", () => {
    expect(resolveStageSplitCapability(1440, 900, "wide")).toMatchObject({
      mode: "full",
      allowRow: true,
      allowCol: true,
    });
    expect(resolveStageSplitCapability(820, 1180, "medium-sheet")).toMatchObject({
      mode: "full",
      allowRow: true,
      allowCol: true,
    });
    // Unfolded square foldable (<720px but wide & tall): supports both row & col 2-pane split
    expect(resolveStageSplitCapability(680, 840, "mobile")).toMatchObject({
      mode: "mobile-pair",
      allowRow: true,
      allowCol: true,
      maxPanes: 2,
    });
    // Portrait phone: top/bottom (col) 2-pane split
    expect(resolveStageSplitCapability(390, 844, "mobile")).toMatchObject({
      mode: "mobile-pair",
      allowRow: false,
      allowCol: true,
      maxPanes: 2,
      defaultDir: "col",
    });
    // Wide short phone landscape: side-by-side (row) 2-pane split
    expect(resolveStageSplitCapability(844, 390, "mobile")).toMatchObject({
      mode: "mobile-pair",
      allowRow: true,
      allowCol: false,
      maxPanes: 2,
      defaultDir: "row",
    });
    // Very tiny viewport: single pane only
    expect(resolveStageSplitCapability(480, 360, "mobile")).toMatchObject({
      mode: "single",
      allowRow: false,
      allowCol: false,
      maxPanes: 1,
    });
  });

  it("projects multi-pane desktop trees into a 2-pane mobile pair, swaps branches cleanly, and caps splits at 2 panes", () => {
    let seq = 10;
    const newId = (p: string) => `${p}${++seq}`;

    // Build a 3-pane desktop tree: (p1 | (p2 / p3))
    let g = createGroup(["agent:a1"], "p1");
    g = splitWith(g, "file:ws:a.ts", "right", "p1", newId);
    const p2Id = g.focus;
    g = splitWith(g, "file:ws:b.ts", "down", p2Id, newId);
    expect(panes(g.root)).toHaveLength(3);

    // Mobile projection focuses p3 + its sibling p2 without destroying p1
    const pair = resolveMobileSplitPair(g);
    expect(pair.kind).toBe("pair");
    if (pair.kind !== "pair") throw new Error("expected pair");
    expect(pair.first.id).toBe(p2Id);
    expect(pair.second.id).toBe(g.focus);

    // Swapping branches reverses order and flips ratio
    const swapped = swapSplitChildren(g, pair.splitId);
    const pairAfterSwap = resolveMobileSplitPair(swapped);
    expect(pairAfterSwap.kind).toBe("pair");
    if (pairAfterSwap.kind !== "pair") throw new Error("expected pair");
    expect(pairAfterSwap.first.id).toBe(pair.second.id);
    expect(pairAfterSwap.second.id).toBe(pair.first.id);

    // splitMobileAware creates a 2-pane split from 1 pane, then routes subsequent drops into the 2 panes without nesting a 3rd
    let m = createGroup(["agent:a1"], "m1");
    m = splitMobileAware(m, "file:ws:README.md", "down", "m1", newId).group;
    expect(panes(m.root)).toHaveLength(2);
    const mPair1 = resolveMobileSplitPair(m);
    expect(mPair1.kind).toBe("pair");

    // Dropping a new file onto "down" reuses the bottom pane instead of creating a 3rd pane
    m = splitMobileAware(m, "file:ws:NOTES.md", "down", "m1", newId).group;
    expect(panes(m.root)).toHaveLength(2);
    const mPair2 = resolveMobileSplitPair(m);
    if (mPair2.kind !== "pair") throw new Error("expected pair");
    expect(mPair2.first.tabs).toEqual(["agent:a1"]);
    expect(mPair2.second.tabs).toContain("file:ws:NOTES.md");

    // Dragging the top pane's sole tab down swaps top and bottom panes
    m = splitMobileAware(m, "agent:a1", "down", mPair2.second.id, newId, { fromId: mPair2.first.id }).group;
    expect(panes(m.root)).toHaveLength(2);
    const mPair3 = resolveMobileSplitPair(m);
    if (mPair3.kind !== "pair") throw new Error("expected pair");
    expect(mPair3.second.tabs).toEqual(["agent:a1"]);
  });

  it("parses file, diff, and agent tab keys into Composer mention specs", () => {
    expect(parseTabKeyMention("file:ws1:src/main.ts")).toEqual({
      kind: "file",
      ref: "src/main.ts",
      label: "main.ts",
      token: "@src/main.ts",
    });
    expect(parseTabKeyMention("diff:ws1:unstaged:docs/README.md")).toMatchObject({
      kind: "file",
      ref: "docs/README.md",
      label: "README.md",
      token: "@docs/README.md",
    });
    expect(
      parseTabKeyMention("agent:a1", {
        agents: [{ id: "a1", title: "Fix tests" } as never],
        changesByWorkspace: {},
      }),
    ).toEqual({
      kind: "agent",
      ref: "a1",
      label: "Fix tests",
      token: "@a1",
    });
  });

  it("separates lift-to-drag (240ms + move), stationary long-press menu (460ms), and immediate scroll (<240ms)", () => {
    vi.useFakeTimers();
    const onMenu = vi.fn();
    render(<TouchDragHarness onMenu={onMenu} />);
    const item = screen.getByTestId("touch-item");

    // 1. Immediate movement (<240ms) cancels cleanly so list scroll is unaffected
    fireEvent.pointerDown(item, { pointerId: 1, pointerType: "touch", clientX: 50, clientY: 50 });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.pointerMove(item, { pointerId: 1, pointerType: "touch", clientX: 50, clientY: 75 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(getTouchDragSession()).toBeNull();
    expect(onMenu).not.toHaveBeenCalled();
    fireEvent.pointerUp(item, { pointerId: 1, pointerType: "touch", clientX: 50, clientY: 75 });

    // 2. Stationary hold past 460ms fires context menu without starting drag
    fireEvent.pointerDown(item, { pointerId: 2, pointerType: "touch", clientX: 50, clientY: 50 });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(item.dataset.dragArmed).toBe("true");
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(onMenu).toHaveBeenCalledTimes(1);
    expect(getTouchDragSession()).toBeNull();
    fireEvent.pointerUp(item, { pointerId: 2, pointerType: "touch", clientX: 50, clientY: 50 });

    // 3. Hold to 240ms (armed), then drag >8px -> engages touch drag and suppresses context menu
    onMenu.mockClear();
    fireEvent.pointerDown(item, { pointerId: 3, pointerType: "touch", clientX: 50, clientY: 50 });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(item.dataset.dragArmed).toBe("true");
    act(() => {
      fireEvent.pointerMove(item, { pointerId: 3, pointerType: "touch", clientX: 50, clientY: 72 });
    });
    expect(getTouchDragSession()?.payload.tabKey).toBe("file:ws1:src/app.ts");
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onMenu).not.toHaveBeenCalled();
    act(() => {
      fireEvent.pointerUp(window, { pointerId: 3, pointerType: "touch", clientX: 50, clientY: 72 });
    });
    expect(getTouchDragSession()).toBeNull();
  });

  it.each(["cancel", "reject", "accept"] as const)("settles a detached drag origin once on %s", (outcome) => {
    const restore = vi.fn();
    const drop = vi.fn(() => outcome === "accept");
    const unregister = registerStageDropSink({ onMove: () => null, onCancel: vi.fn(), onDrop: drop });
    try {
      const { unmount } = render(<TouchDragHarness onMenu={vi.fn()} dragToward="right" />);
      const item = screen.getByTestId("touch-item");
      const event = { pointerType: "touch", pointerId: 17, clientX: 90, clientY: 320 };
      fireEvent.pointerDown(item, event);
      fireEvent.pointerMove(item, { ...event, clientX: 150 });
      const session = getTouchDragSession();
      expect(session).not.toBeNull();
      if (!session) return;
      restoreOnAbortedDrop(session.payload, restore);
      unmount();
      if (outcome === "cancel") fireEvent.touchCancel(item);
      else fireEvent.touchEnd(item, { touches: [], changedTouches: [{ clientX: 180, clientY: 310 }] });
      expect(getTouchDragSession()).toBeNull();
      fireEvent.pointerUp(window, event);
      expect(drop).toHaveBeenCalledTimes(outcome === "cancel" ? 0 : 1);
      expect(restore).toHaveBeenCalledTimes(outcome === "accept" ? 0 : 1);
    } finally {
      unregister();
    }
  });

  it.each(["left", "right"] as const)(
    "starts a %s pull without waiting and keeps other list gestures",
    (dragToward) => {
      vi.useFakeTimers();
      const onMenu = vi.fn();
      const onTap = vi.fn();
      render(<TouchDragHarness dragToward={dragToward} onMenu={onMenu} onTap={onTap} />);
      const item = screen.getByTestId("touch-item");
      const direction = dragToward === "left" ? -1 : 1;
      const down = (pointerId: number) =>
        fireEvent.pointerDown(item, { pointerId, pointerType: "touch", clientX: 100, clientY: 100 });
      const move = (pointerId: number, dx: number, dy: number) =>
        fireEvent.pointerMove(item, { pointerId, pointerType: "touch", clientX: 100 + dx, clientY: 100 + dy });
      const up = (pointerId: number) => fireEvent.pointerUp(item, { pointerId, pointerType: "touch" });

      down(11);
      move(11, 4 * direction, 3);
      expect(getTouchDragSession()).toBeNull();
      move(11, 12 * direction, 4);
      expect(getTouchDragSession()?.payload.tabKey).toBe("file:ws1:src/app.ts");
      fireEvent.pointerCancel(item, { pointerId: 11, pointerType: "touch" });
      expect(getTouchDragSession()).toBeNull();

      for (const [pointerId, dx, dy] of [
        [12, 8 * direction, 32],
        [13, -24 * direction, 2],
      ] as const) {
        down(pointerId);
        move(pointerId, dx, dy);
        act(() => vi.advanceTimersByTime(500));
        move(pointerId, direction * 42, 6);
        expect(getTouchDragSession()).toBeNull();
        expect(onMenu).not.toHaveBeenCalled();
        up(pointerId);
      }

      down(14);
      act(() => vi.advanceTimersByTime(145));
      expect(item.dataset.dragArmed).toBe("true");
      up(14);
      fireEvent.click(item);
      expect(onTap).toHaveBeenCalledOnce();

      down(15);
      act(() => vi.advanceTimersByTime(145));
      move(15, 2, -18);
      expect(getTouchDragSession()?.payload.tabKey).toBe("file:ws1:src/app.ts");
      up(15);
      expect(getTouchDragSession()).toBeNull();
      expect(onMenu).not.toHaveBeenCalled();

      down(16);
      act(() => vi.advanceTimersByTime(460));
      expect(onMenu).toHaveBeenCalledOnce();
      expect(getTouchDragSession()).toBeNull();
      up(16);
    },
  );

  it("supports phone (390×844) dragging from Inspector sheet into top/bottom split, swap, and drag-to-edge merge", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(screen.getAllByText(/完善仓库 Wiki 工作台/).length).toBeGreaterThan(0));

      // Enter Detail view for an Agent conversation
      fireEvent.click(screen.getAllByText(/完善仓库 Wiki 工作台/)[0] as HTMLElement);
      await waitFor(() => expect(document.querySelector<HTMLElement>(".app")?.dataset.mobileView).toBe("detail"));

      // Open Mobile Inspector Bottom Sheet (Files)
      fireEvent.click(screen.getByRole("button", { name: "工作区与详情" }));
      await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy(), { timeout: 3000 });

      const stagePane = document.querySelector<HTMLElement>(".stage .pane:not(.single)");
      const grp = document.querySelector<HTMLElement>(".stage .grp");
      expect(stagePane).toBeTruthy();
      expect(grp).toBeTruthy();
      if (!stagePane || !grp) throw new Error("expected stage pane");
      mockRect(grp, { left: 0, top: 50, width: 390, height: 794 });
      mockRect(stagePane, { left: 0, top: 50, width: 390, height: 794 });

      const fileRow = screen.getByText("README.md").closest<HTMLElement>(".frow");
      expect(fileRow).toBeTruthy();
      if (!fileRow) throw new Error("expected file row");

      // Pull a file toward the center, then release over the lower split target.
      vi.useFakeTimers();
      fireEvent.pointerDown(fileRow, { pointerId: 11, pointerType: "touch", clientX: 260, clientY: 600 });
      fireEvent.pointerMove(fileRow, { pointerId: 11, pointerType: "touch", clientX: 242, clientY: 601 });
      // Blocking mobile inspector sheet auto-tucked and floating touch ghost is visible
      expect(document.querySelector(".touch-drag-ghost")).toBeTruthy();
      expect(document.querySelector(".mob-insp-sheet.is-on")).toBeNull();

      await act(async () => {
        fireEvent.pointerMove(window, { pointerId: 11, pointerType: "touch", clientX: 195, clientY: 720 });
        vi.advanceTimersByTime(30);
        fireEvent.pointerUp(window, { pointerId: 11, pointerType: "touch", clientX: 195, clientY: 720 });
      });
      vi.useRealTimers();

      // Now in mobile vertical 2-pane split!
      await waitFor(() => {
        expect(document.querySelector('.stage .grp[data-mobile-pair="col"]')).toBeTruthy();
        expect(document.querySelectorAll(".stage .pane.is-mobile-pair").length).toBe(2);
      });
      const initialBars = [...document.querySelectorAll<HTMLElement>(".mob-pane-bar .mob-pane-title")].map((b) =>
        b.textContent?.trim(),
      );
      expect(initialBars[1]).toContain("README.md");

      // Swap top and bottom panes via the compact split bar button
      const swapBtn = document.querySelector<HTMLButtonElement>('.mob-pane-bar [data-act="mob-swap"]');
      expect(swapBtn).toBeTruthy();
      fireEvent.click(swapBtn as HTMLButtonElement);
      await waitFor(() => {
        const swappedBars = [...document.querySelectorAll<HTMLElement>(".mob-pane-bar .mob-pane-title")].map((b) =>
          b.textContent?.trim(),
        );
        expect(swappedBars[0]).toContain("README.md");
      });

      // Releasing at the top edge moves the file into the other pane and keeps its live panel.
      const file = document.querySelector('.stage [data-tab-panel$=":README.md"]');
      expect(file).toBeTruthy();
      const splitEl = document.querySelector<HTMLElement>(".split.is-mobile-pair");
      const divider = document.querySelector<HTMLElement>(".divider.is-mobile-pair");
      expect(splitEl).toBeTruthy();
      expect(divider).toBeTruthy();
      expect(splitEl?.closest("[data-split-layout]")).toBeNull();
      if (!splitEl || !divider) throw new Error("expected mobile split divider");
      mockRect(splitEl, { left: 0, top: 50, width: 390, height: 794 });
      mockRect(divider, { left: 0, top: 440, width: 390, height: 14 });

      fireEvent.pointerDown(divider, { pointerId: 21, pointerType: "touch", button: 0, clientX: 195, clientY: 447 });
      fireEvent.pointerMove(divider, { pointerId: 21, pointerType: "touch", button: 0, clientX: 195, clientY: 80 });
      expect(divider.dataset.snapClose).toBe("a");
      expect(document.querySelector(".divider-snap-pill")).toBeTruthy();
      fireEvent.pointerUp(divider, { pointerId: 21, pointerType: "touch", button: 0, clientX: 195, clientY: 80 });

      await waitFor(() => {
        expect(document.querySelector(".stage .grp[data-mobile-pair]")).toBeNull();
        expect(document.querySelectorAll(".stage .pane.is-mobile-pair").length).toBe(0);
        expect(file?.isConnected).toBe(true);
        expect(file?.getAttribute("data-inactive")).toBe("true");
        expect(
          file?.closest(".pane-body")?.querySelector('[data-tab-panel^="agent:"]:not([data-inactive])'),
        ).toBeTruthy();
      });
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  }, 15_000);

  it("inserts an atomic @file mention when touch-dragging a file onto the Agent Composer on phone", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(screen.getAllByText(/完善仓库 Wiki 工作台/).length).toBeGreaterThan(0));

      fireEvent.click(screen.getAllByText(/完善仓库 Wiki 工作台/)[0] as HTMLElement);
      await waitFor(() =>
        expect(
          document.querySelector<HTMLElement>('[data-tab-panel]:not([aria-hidden="true"]) .composer'),
        ).toBeTruthy(),
      );

      const composer = document.querySelector<HTMLElement>('[data-tab-panel]:not([aria-hidden="true"]) .composer');
      if (!composer) throw new Error("expected active composer");
      mockRect(composer, { left: 10, top: 720, width: 370, height: 110 });

      fireEvent.click(screen.getByRole("button", { name: "工作区与详情" }));
      await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy(), { timeout: 5000 });
      const fileRow = screen.getByText("README.md").closest<HTMLElement>(".frow");
      if (!fileRow) throw new Error("expected file row");

      vi.useFakeTimers();
      fireEvent.pointerDown(fileRow, { pointerId: 31, pointerType: "touch", clientX: 120, clientY: 520 });
      await act(async () => {
        vi.advanceTimersByTime(260);
      });
      await act(async () => {
        fireEvent.pointerMove(fileRow, { pointerId: 31, pointerType: "touch", clientX: 180, clientY: 760 });
      });
      await act(async () => {
        fireEvent.pointerMove(window, { pointerId: 31, pointerType: "touch", clientX: 180, clientY: 760 });
        vi.advanceTimersByTime(30);
      });
      expect(composer.classList.contains("is-drag")).toBe(true);
      await act(async () => {
        fireEvent.pointerUp(window, { pointerId: 31, pointerType: "touch", clientX: 180, clientY: 760 });
      });
      vi.useRealTimers();

      await waitFor(() => {
        expect(composer.textContent).toContain("README.md");
      });
      // Dropping onto Composer inserts a mention without splitting the stage
      expect(document.querySelector(".stage .grp[data-mobile-pair]")).toBeNull();
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  }, 15_000);

  it("auto-folds the unfocused pane into a tap-to-restore bar when the soft keyboard opens during phone vertical split", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(screen.getAllByText(/完善仓库 Wiki 工作台/).length).toBeGreaterThan(0));

      fireEvent.click(screen.getAllByText(/完善仓库 Wiki 工作台/)[0] as HTMLElement);
      await waitFor(() => expect(document.querySelector<HTMLElement>(".app")?.dataset.mobileView).toBe("detail"));

      // Open README.md below via its Inspector context menu.
      fireEvent.click(screen.getByRole("button", { name: "工作区与详情" }));
      await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy(), { timeout: 3000 });
      const fileRow = screen.getByText("README.md").closest<HTMLElement>(".frow");
      if (!fileRow) throw new Error("expected file row");
      fireEvent.contextMenu(fileRow, { clientX: 120, clientY: 500 });
      await waitFor(() => expect(screen.getByRole("menuitem", { name: "在下方打开" })).toBeTruthy());
      fireEvent.click(screen.getByRole("menuitem", { name: "在下方打开" }));

      await waitFor(() => {
        expect(document.querySelector('.stage .grp[data-mobile-pair="col"]')).toBeTruthy();
        expect(document.querySelectorAll(".stage .pane.is-mobile-pair").length).toBe(2);
      });

      // The editor lives in a Stage portal, outside its pane's React subtree.
      // The file was opened last, but it must fold when we type in the Agent.
      const editor = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".pane.is-mobile-pair .conv .composer-editor");
        if (!el) throw new Error("expected split conversation editor");
        return el;
      });
      const agentPane = editor.closest(".pane");
      fireEvent.pointerDown(editor, { pointerType: "touch", pointerId: 4 });
      expect(agentPane?.getAttribute("data-focus")).toBe("true");

      // Simulate virtual keyboard opening (height 320px)
      await act(async () => {
        dispatchNativeKeyboardEvent({ height: 320, phase: "open" });
      });

      await waitFor(() => {
        expect(document.querySelector('.stage .grp[data-mobile-kb-folded="true"]')).toBeTruthy();
        expect(document.querySelector(".mob-pane-folded")).toBeTruthy();
        expect(agentPane?.matches(".is-mobile-folded")).toBe(false);
        expect(agentPane?.contains(editor)).toBe(true);
      });

      // Close virtual keyboard -> vertical split restores cleanly
      await act(async () => {
        dispatchNativeKeyboardEvent({ height: 0, phase: "closed" });
      });
      await waitFor(() => {
        expect(document.querySelector('.stage .grp[data-mobile-kb-folded="true"]')).toBeNull();
        expect(document.querySelector(".mob-pane-folded")).toBeNull();
        expect(document.querySelectorAll(".mob-pane-bar").length).toBe(2);
      });

      const closeFile = document.querySelector<HTMLButtonElement>(
        '.pane[data-focus="false"] .mob-pane-acts [aria-label="关闭窗组"]',
      )!;
      fireEvent.pointerDown(closeFile, { pointerType: "touch", pointerId: 5 });
      expect(agentPane?.getAttribute("data-focus")).toBe("true");
      fireEvent.click(closeFile);
      await waitFor(() => expect(document.querySelectorAll(".stage .pane")).toHaveLength(1));
      expect(document.querySelector('.stage .tab[data-key$=":README.md"]')).toBeNull();
      expect(editor.isConnected).toBe(true);
    } finally {
      dispatchNativeKeyboardEvent({ height: 0, phase: "closed" });
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  }, 15_000);

  it("supports tablet medium-sheet (820×1180) touch-dragging files from right drawer (auto-tuck) and touch-dragging tabs to split", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(820, 1180);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app");
      expect(app?.dataset.tier).toBe("medium-sheet");

      // Open right overlay sheet (Files)
      fireEvent.click(screen.getByRole("button", { name: "右侧栏" }));
      await waitFor(() => {
        expect(app?.dataset.right).toBe("on");
        expect(screen.getByText("README.md")).toBeTruthy();
      });

      const grp = document.querySelector<HTMLElement>(".stage .grp");
      const stagePane = document.querySelector<HTMLElement>(".stage .pane:not(.single)");
      if (!grp || !stagePane) throw new Error("expected tablet stage pane");
      mockRect(grp, { left: 54, top: 44, width: 766, height: 1136 });
      mockRect(stagePane, { left: 54, top: 44, width: 766, height: 1136 });

      const fileRow = screen.getByText("README.md").closest<HTMLElement>(".frow");
      if (!fileRow) throw new Error("expected file row");

      // Long-press drag README.md to the right edge (x=760) -> right glass sheet auto-tucks & opens 2nd pane on right
      vi.useFakeTimers();
      fireEvent.pointerDown(fileRow, { pointerId: 41, pointerType: "touch", clientX: 680, clientY: 300 });
      await act(async () => {
        vi.advanceTimersByTime(260);
      });
      await act(async () => {
        fireEvent.pointerMove(fileRow, { pointerId: 41, pointerType: "touch", clientX: 760, clientY: 500 });
      });
      expect(app?.dataset.right).toBe("off");
      await act(async () => {
        fireEvent.pointerMove(window, { pointerId: 41, pointerType: "touch", clientX: 760, clientY: 500 });
        vi.advanceTimersByTime(30);
        fireEvent.pointerUp(window, { pointerId: 41, pointerType: "touch", clientX: 760, clientY: 500 });
      });
      vi.useRealTimers();

      await waitFor(() => {
        expect(document.querySelectorAll(".stage .pane").length).toBe(2);
      });

      // Touch-drag the 2nd pane's tab onto the bottom edge of the 1st pane -> rearranges into a vertical split
      expect(document.querySelectorAll(".stage [data-split-layout] .split > .pane-slot > .pane-tint")).toHaveLength(2);
      const tabsNow = [...document.querySelectorAll<HTMLElement>(".stage .tab")];
      const readmeTab = tabsNow.find((el) => el.dataset.key?.includes("README.md"));
      const firstPane = document.querySelectorAll<HTMLElement>(".stage .pane")[0];
      expect(readmeTab).toBeTruthy();
      expect(firstPane).toBeTruthy();
      if (!readmeTab || !firstPane) throw new Error("expected readme tab and first pane");
      mockRect(firstPane, { left: 54, top: 44, width: 380, height: 1136 });

      vi.useFakeTimers();
      fireEvent.pointerDown(readmeTab, { pointerId: 44, pointerType: "touch", clientX: 520, clientY: 60 });
      fireEvent.pointerMove(readmeTab, { pointerId: 44, pointerType: "touch", clientX: 538, clientY: 60 });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(readmeTab.dataset.dragArmed).toBeUndefined();
      expect(getTouchDragSession()).toBeNull();
      fireEvent.pointerCancel(readmeTab, { pointerId: 44, pointerType: "touch" });

      fireEvent.pointerDown(readmeTab, { pointerId: 43, pointerType: "touch", clientX: 520, clientY: 60 });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      fireEvent.pointerUp(readmeTab, { pointerId: 43, pointerType: "touch", clientX: 520, clientY: 60 });
      expect(fireEvent.click(readmeTab)).toBe(true);

      fireEvent.pointerDown(readmeTab, { pointerId: 42, pointerType: "touch", clientX: 520, clientY: 60 });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(readmeTab.dataset.dragArmed).toBe("true");
      fireEvent.pointerMove(readmeTab, { pointerId: 42, pointerType: "touch", clientX: 523, clientY: 60 });
      expect(getTouchDragSession()).toBeNull();
      fireEvent.pointerMove(readmeTab, { pointerId: 42, pointerType: "touch", clientX: 524, clientY: 60 });
      expect(getTouchDragSession()?.payload.tabKey).toBe(readmeTab.dataset.key);
      await act(async () => {
        fireEvent.pointerMove(window, { pointerId: 42, pointerType: "touch", clientX: 200, clientY: 1050 });
        vi.advanceTimersByTime(30);
        fireEvent.pointerUp(window, { pointerId: 42, pointerType: "touch", clientX: 200, clientY: 1050 });
      });
      vi.useRealTimers();

      await waitFor(() => {
        expect(document.querySelector(".stage .split.split-col")).toBeTruthy();
      });
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  }, 15_000);

  it("allows desktop HTML5 dragging a workspace file directly into Composer to insert @file without splitting the stage", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await waitFor(() => expect(document.querySelector<HTMLElement>(".composer")).toBeTruthy());

      const composer = document.querySelector<HTMLElement>(".composer") as HTMLElement;
      const dt = {
        types: [TAB_DRAG_TYPE, "text/plain"],
        dropEffect: "none",
        files: [],
        getData: (type: string) => (type === TAB_DRAG_TYPE ? "file:ws-1:README.md" : "README.md"),
      };
      fireEvent.dragEnter(composer, { dataTransfer: dt });
      fireEvent.dragOver(composer, { dataTransfer: dt });
      expect(composer.classList.contains("is-drag")).toBe(true);
      fireEvent.drop(composer, { dataTransfer: dt });

      await waitFor(() => {
        expect(composer.textContent).toContain("README.md");
      });
      expect(document.querySelectorAll(".stage .pane").length).toBe(1);
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  }, 15_000);
});
