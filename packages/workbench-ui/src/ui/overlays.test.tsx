import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { FormTierContext } from "../shell/context.ts";
import { OverlayLayer, OverlayProvider, type Overlays, place, useOverlays } from "./overlays.tsx";

const i18n = createI18n("zh-CN");

function mountOverlays() {
  let api!: Overlays;
  function Probe() {
    api = useOverlays();
    return null;
  }
  const view = render(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <Probe />
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>,
  );
  return { api, ...view };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Dialog focus recovery", () => {
  it.each([false, true])(
    "restores the original trigger after inert clears without overriding a new focus target (%s)",
    (redirect) => {
      const { api } = mountOverlays();
      const { container } = render(
        <div className="app">
          <button type="button">Show targets</button>
          <button type="button">Other action</button>
        </div>,
      );
      const app = container.querySelector<HTMLElement>(".app")!;
      const open = screen.getByText("Show targets");
      const other = screen.getByText("Other action");
      open.focus();
      const focus = open.focus.bind(open);
      // Match native focus semantics even in DOM implementations that ignore inert.
      vi.spyOn(open, "focus").mockImplementation((opts) => {
        if (!app.inert) focus(opts);
      });
      act(() => {
        api.dialog(
          (close) => (
            <button type="button" onClick={close}>
              Cancel
            </button>
          ),
          { title: "Choose a target" },
        );
      });
      expect(app.inert).toBe(true);
      const cancel = screen.getByText("Cancel");
      cancel.focus();
      fireEvent.click(cancel);
      expect(app.inert).toBe(false);
      if (redirect) other.focus();
      act(() => {
        vi.advanceTimersByTime(40);
      });
      expect(document.activeElement).toBe(redirect ? other : open);
    },
  );
});

describe("Tooltip anchors", () => {
  it("clears pending and visible tooltips when a nested scroll moves their anchor", () => {
    mountOverlays();
    const { container } = render(
      <div>
        <button type="button" data-tip="Hover detail">
          Hover target
        </button>
      </div>,
    );
    const button = screen.getByText("Hover target");
    const hover = () => fireEvent.pointerOver(button, { pointerType: "mouse" });
    const show = () =>
      act(() => {
        vi.advanceTimersByTime(500);
      });

    hover();
    fireEvent.scroll(container);
    show();
    expect(screen.queryByRole("tooltip")).toBeNull();
    hover();
    show();
    expect(screen.getByRole("tooltip").textContent).toBe("Hover detail");
    fireEvent.scroll(container);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("OverlayProvider toast lifecycle and stacking", () => {
  it("refreshes one keyed action toast when it repeats and exposes full detail as a tooltip", () => {
    const { api } = mountOverlays();
    const first = vi.fn();
    const latest = vi.fn();

    act(() => {
      api.toast("找不到「a.png」", {
        kind: "err",
        detail: "/Volumes/x/a.png",
        dedupeKey: "a",
        action: { label: "复制完整路径", run: first },
      });
      api.toast("找不到「a.png」", {
        kind: "err",
        detail: "/Volumes/x/a.png",
        dedupeKey: "a",
        action: { label: "复制完整路径", run: first },
      });
      api.toast("找不到「a.png」", {
        kind: "err",
        detail: "/Volumes/x/a.png",
        dedupeKey: "a",
        action: { label: "复制完整路径", run: latest },
      });
    });

    const live = Array.from(document.querySelectorAll(".toast-item")).filter(
      (el) => el.getAttribute("data-phase") !== "leaving",
    );
    expect(live).toHaveLength(1);
    const msg = screen.getByText("找不到「a.png」");
    expect(msg.getAttribute("title")).toBe("/Volumes/x/a.png");
    fireEvent.click(screen.getByRole("button", { name: "复制完整路径" }));
    expect(latest).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });
  it("uses crisp default durations and transitions through a leaving phase before removal", () => {
    const { api } = mountOverlays();

    act(() => {
      api.toast("已保存", { kind: "ok" });
    });
    expect(screen.getByText("已保存")).toBeTruthy();

    // Still visible just before 2200ms
    act(() => {
      vi.advanceTimersByTime(2100);
    });
    const item = document.querySelector(".toast-item");
    expect(item?.getAttribute("data-phase")).not.toBe("leaving");

    // At 2200ms it enters graceful leaving phase rather than snapping out immediately
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).toBe("leaving");

    // Removed after exit transition completes (190ms)
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("已保存")).toBeNull();
  });

  it("uses 3500ms default for action toasts and 3400ms for error toasts", () => {
    const { api } = mountOverlays();

    act(() => {
      api.toast("已归档「test」", { action: { label: "撤销", run: vi.fn() } });
    });
    act(() => {
      vi.advanceTimersByTime(3400);
    });
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).not.toBe("leaving");

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).toBe("leaving");
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("已归档「test」")).toBeNull();

    act(() => {
      api.toast("网络断开", { kind: "err" });
    });
    act(() => {
      vi.advanceTimersByTime(3300);
    });
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).not.toBe("leaving");
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).toBe("leaving");
  });

  it("pauses countdown on mouse hover and resumes cleanly on leave, even after manual dismiss", () => {
    const { api } = mountOverlays();

    act(() => {
      api.toast("已归档「Workspace check」", { action: { label: "撤销", run: vi.fn() } });
    });

    const stack = document.querySelector(".toast-stack") as HTMLElement;
    expect(stack).toBeTruthy();

    // Advance 1500ms, then hover
    act(() => {
      vi.advanceTimersByTime(1500);
      fireEvent.pointerEnter(stack, { pointerType: "mouse" });
    });
    expect(stack.getAttribute("data-paused")).toBe("true");

    // Stays active while hovered well past 3500ms
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).not.toBe("leaving");

    // Leave resumes with ~2000ms remaining
    act(() => {
      fireEvent.pointerLeave(stack, { pointerType: "mouse" });
    });
    expect(stack.getAttribute("data-paused")).toBe("false");

    act(() => {
      vi.advanceTimersByTime(1800);
    });
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).not.toBe("leaving");

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).toBe("leaving");
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText("已归档「Workspace check」")).toBeNull();

    // Dismissing while hovered must NOT leave subsequent toasts stuck paused
    act(() => {
      api.toast("第一条");
    });
    const stack2 = document.querySelector(".toast-stack") as HTMLElement;
    act(() => {
      fireEvent.pointerEnter(stack2, { pointerType: "mouse" });
    });
    expect(stack2.getAttribute("data-paused")).toBe("true");

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
      vi.advanceTimersByTime(220);
    });
    expect(screen.queryByText("第一条")).toBeNull();

    act(() => {
      api.toast("第二条");
    });
    expect(document.querySelector(".toast-stack")?.getAttribute("data-paused")).toBe("false");
    act(() => {
      vi.advanceTimersByTime(2450);
    });
    expect(screen.queryByText("第二条")).toBeNull();
  });

  it("stacks up to 3 toasts into a concentric deck, evicts oldest on 4th, and fans out on hover/focus", () => {
    const { api } = mountOverlays();

    act(() => {
      api.toast("已归档「A」", { action: { label: "撤销", run: vi.fn() } });
      api.toast("已归档「B」", { action: { label: "撤销", run: vi.fn() } });
      api.toast("已归档「C」", { action: { label: "撤销", run: vi.fn() } });
    });

    const stack = document.querySelector(".toast-stack") as HTMLElement;
    expect(stack.getAttribute("data-count")).toBe("3");
    expect(stack.getAttribute("data-expanded")).toBe("false");

    const items = [...document.querySelectorAll(".toast-item")];
    expect(items).toHaveLength(3);
    // Newest ("C") is at depth 0 (not tucked); older ("A", "B") are tucked behind
    expect(items[2]?.getAttribute("data-depth")).toBe("0");
    expect(items[2]?.getAttribute("data-tucked")).toBeNull();
    expect(items[1]?.getAttribute("data-depth")).toBe("1");
    expect(items[1]?.getAttribute("data-tucked")).toBe("true");
    expect(items[0]?.getAttribute("data-depth")).toBe("2");
    expect(items[0]?.getAttribute("data-tucked")).toBe("true");

    // Hovering expands the deck and reveals all toasts
    act(() => {
      fireEvent.pointerEnter(stack, { pointerType: "mouse" });
    });
    expect(stack.getAttribute("data-expanded")).toBe("true");
    for (const el of document.querySelectorAll(".toast-item")) {
      expect(el.getAttribute("data-tucked")).toBeNull();
    }

    // Leaving collapses back
    act(() => {
      fireEvent.pointerLeave(stack, { pointerType: "mouse" });
    });
    expect(stack.getAttribute("data-expanded")).toBe("false");

    // A 4th toast transitions the oldest ("A") to leaving and keeps active count capped at 3
    act(() => {
      api.toast("已归档「D」", { action: { label: "撤销", run: vi.fn() } });
    });
    expect(stack.getAttribute("data-count")).toBe("3");
    const leavingItem = [...document.querySelectorAll(".toast-item")].find(
      (el) => el.getAttribute("data-phase") === "leaving",
    );
    expect(leavingItem?.textContent).toContain("已归档「A」");

    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(screen.queryByText("已归档「A」")).toBeNull();
    expect(screen.getByText("已归档「D」")).toBeTruthy();
  });

  it("deduplicates identical non-action and error toasts while keeping distinct action toasts", () => {
    const { api } = mountOverlays();

    act(() => {
      api.toast("已复制");
      api.toast("已复制");
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(1);

    const undo1 = vi.fn();
    const undo2 = vi.fn();
    act(() => {
      api.toast("已归档「x」", { action: { label: "撤销", run: undo1 } });
      api.toast("已归档「x」", { action: { label: "撤销", run: undo2 } });
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(3);
  });

  it("runs action callback and dismisses on click, and supports swipe-down dismissal", () => {
    const { api } = mountOverlays();
    const undo = vi.fn();

    act(() => {
      api.toast("已归档「Runtime check」", { action: { label: "撤销", run: undo } });
    });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    });
    expect(undo).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).toBe("leaving");
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(screen.queryByText("已归档「Runtime check」")).toBeNull();

    // Swipe down to dismiss
    act(() => {
      api.toast("可下滑关闭");
    });
    const pill = document.querySelector(".toast") as HTMLElement;
    act(() => {
      fireEvent.pointerDown(pill, { pointerId: 1, pointerType: "touch", clientY: 100 });
      fireEvent.pointerMove(pill, { pointerId: 1, pointerType: "touch", clientY: 142 });
      fireEvent.pointerUp(pill, { pointerId: 1, pointerType: "touch", clientY: 142 });
    });
    expect(document.querySelector(".toast-item")?.getAttribute("data-phase")).toBe("leaving");
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(screen.queryByText("可下滑关闭")).toBeNull();
  });
});

describe("Popover scrolling and placement", () => {
  it("renders menu icons in a fixed slot and keeps preview rows top-aligned", () => {
    const { api } = mountOverlays();
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);

    act(() => {
      api.menu(anchor, [
        { label: "Copy ID", icon: "copyId", preview: "companion-example" },
        { label: "Settings", icon: "sliders" },
      ]);
    });

    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.firstElementChild?.classList.contains("mi-icon-slot")).toBe(true);
      expect(item.querySelector(".mi-icon-slot > svg.i")).not.toBeNull();
    }
    expect(items[0]?.classList.contains("has-preview")).toBe(true);
    expect(items[1]?.classList.contains("has-preview")).toBe(false);

    anchor.remove();
  });

  it("ignores scroll events originating inside the popover so scrolling down never resets scrollTop", () => {
    const { api } = mountOverlays();
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    const rectSpy = vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(new DOMRect(400, 500, 100, 32));

    act(() => {
      api.menu(
        anchor,
        Array.from({ length: 15 }, (_, idx) => ({
          label: `Agent ${idx + 1}`,
          run: vi.fn(),
        })),
        { side: "top", align: "center", cls: "agent-picker" },
      );
    });

    const pop = document.querySelector<HTMLElement>(".pop.agent-picker");
    if (!pop) throw new Error("expected agent picker popover");

    rectSpy.mockClear();
    pop.scrollTop = 180;
    act(() => {
      pop.dispatchEvent(new Event("scroll"));
    });

    // Internal scroll must not re-run reposition()/place(), preserving scrollTop.
    expect(rectSpy).not.toHaveBeenCalled();
    expect(pop.scrollTop).toBe(180);

    // Even when place() runs explicitly (e.g. viewport resize), scrollTop is restored even if widening maxHeight clamps it.
    let simulatedScrollTop = 180;
    const styleState: Record<string, string> = {};
    const fakeEl = {
      offsetWidth: 240,
      offsetHeight: 360,
      get scrollTop() {
        return simulatedScrollTop;
      },
      set scrollTop(v: number) {
        simulatedScrollTop = v;
      },
      scrollLeft: 12,
      style: {
        set maxHeight(val: string) {
          styleState.maxHeight = val;
          if (Number.parseInt(val, 10) >= 600) simulatedScrollTop = 0;
        },
        get maxHeight() {
          return styleState.maxHeight ?? "";
        },
        left: "",
        top: "",
      },
    } as unknown as HTMLElement;

    place(fakeEl, new DOMRect(400, 500, 100, 32), "center", "top");
    expect(simulatedScrollTop).toBe(180);
    expect(fakeEl.scrollLeft).toBe(12);
    expect(fakeEl.style.top).toBe("auto");
    expect(fakeEl.style.bottom).toMatch(/px$/);

    // Bottom-placed popover clears bottom and positions via top
    place(fakeEl, new DOMRect(400, 40, 100, 32), "start", "bottom");
    expect(fakeEl.style.bottom).toBe("");
    expect(fakeEl.style.top).toMatch(/px$/);

    anchor.remove();
  });

  it("exposes data-side/data-align and locks horizontal edge to rect.left when lockX + align=start", () => {
    const { api } = mountOverlays();
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(new DOMRect(120, 620, 110, 28));

    act(() => {
      api.popover(anchor, () => <div>Studio</div>, {
        side: "top",
        align: "start",
        cls: "orch-studio-pop",
        lockX: true,
      });
    });

    const pop = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
    if (!pop) throw new Error("expected popover");
    expect(pop.getAttribute("data-side")).toBe("top");
    expect(pop.getAttribute("data-align")).toBe("start");
    expect(pop.style.left).toBe("120px");

    anchor.remove();
  });

  it("drills into submenu items inside the same menu popover and supports back button and ArrowRight/ArrowLeft", () => {
    const { api } = mountOverlays();
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    const onExportMd = vi.fn();

    act(() => {
      api.menu(anchor, [
        { label: "复制上下文", icon: "copy", run: vi.fn() },
        {
          label: "导出对话",
          icon: "download",
          submenu: [
            { label: "Markdown (.md)", icon: "file", run: onExportMd },
            { label: "JSON (.json)", icon: "code", run: vi.fn() },
          ],
        },
      ]);
    });

    const pop = document.querySelector<HTMLElement>('[role="menu"]')!;
    const trigger = screen.getByRole("menuitem", { name: "导出对话" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");

    // ArrowRight drills into submenu inside the exact same popover element
    act(() => {
      fireEvent.keyDown(trigger, { key: "ArrowRight" });
    });
    expect(document.querySelector('[role="menu"]')).toBe(pop);
    const mdItem = screen.getByRole("menuitem", { name: "Markdown (.md)" });
    expect(mdItem).toBeTruthy();

    // ArrowLeft returns to parent menu and restores focus to trigger
    act(() => {
      fireEvent.keyDown(mdItem, { key: "ArrowLeft" });
    });
    expect(screen.getByRole("menuitem", { name: "复制上下文" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "导出对话" }));

    // Clicking drills in, back button returns, clicking leaf runs action and closes menu
    act(() => {
      fireEvent.click(screen.getByRole("menuitem", { name: "导出对话" }));
    });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "返回" }));
    });
    expect(screen.getByRole("menuitem", { name: "导出对话" })).toBeTruthy();

    act(() => {
      fireEvent.click(screen.getByRole("menuitem", { name: "导出对话" }));
    });
    act(() => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Markdown (.md)" }));
    });
    expect(onExportMd).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="menu"]')).toBeNull();

    anchor.remove();
  });

  it("does not re-invoke open dialog render() when toasts are pushed, hovered, or dismissed", () => {
    const { api } = mountOverlays();
    const renderBody = vi.fn(() => <div data-testid="stable-dlg-body">Waiting for OAuth…</div>);

    act(() => {
      api.dialog(renderBody, { title: "Connect Service" });
    });
    expect(screen.getByTestId("stable-dlg-body")).toBeTruthy();
    const initialCalls = renderBody.mock.calls.length;

    act(() => {
      api.toast("Link copied", { kind: "ok" });
      api.toast("Background sync updated", { kind: "info" });
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(2);
    expect(renderBody.mock.calls.length).toBe(initialCalls);

    const stack = document.querySelector(".toast-stack") as HTMLElement;
    act(() => {
      fireEvent.pointerEnter(stack, { pointerType: "mouse" });
      fireEvent.pointerLeave(stack, { pointerType: "mouse" });
    });
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(renderBody.mock.calls.length).toBe(initialCalls);
  });

  it("animates mobile Dialog drag snap-back smoothly and spawns a semantics-free detached exit clone on dismiss", () => {
    const animHandles: Array<{
      el: HTMLElement;
      keyframes: Keyframe[];
      options: KeyframeAnimationOptions;
      onfinish: (() => void) | null;
      oncancel: (() => void) | null;
      cancel: ReturnType<typeof vi.fn>;
    }> = [];
    const origAnimate = Element.prototype.animate;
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

    let api!: Overlays;
    function Probe() {
      api = useOverlays();
      return null;
    }
    try {
      render(
        <I18nProvider i18n={i18n}>
          <FormTierContext.Provider value="mobile">
            <OverlayProvider>
              <Probe />
              <OverlayLayer />
            </OverlayProvider>
          </FormTierContext.Provider>
        </I18nProvider>,
      );

      act(() => {
        api.dialog(() => <div data-testid="mob-dlg-body">Dialog body</div>, { title: "Mobile Sheet" });
      });
      const dlg = screen.getByRole("dialog", { name: "Mobile Sheet" });
      Object.defineProperty(dlg, "offsetHeight", { configurable: true, value: 360 });
      Object.defineProperty(dlg, "getBoundingClientRect", {
        configurable: true,
        value: () => new DOMRect(10, 474, 370, 360),
      });

      const grab = document.querySelector(".dlg-grab-zone") as HTMLElement;
      const body = document.querySelector(".dlg-b") as HTMLElement;

      // 1. Small drag below dismiss threshold + release triggers smooth spring WAAPI snap-back instead of 0ms teleport
      fireEvent.pointerDown(grab, { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 180, clientY: 500 });
      fireEvent.pointerMove(grab, { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 180, clientY: 524 });
      expect(dlg.dataset.dragging).toBe("true");
      animHandles.length = 0;
      fireEvent.pointerUp(grab, { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 180, clientY: 524 });
      expect(dlg.dataset.dragging).toBeUndefined();
      expect(animHandles.some((h) => h.el === dlg)).toBe(true);
      expect(screen.getByRole("dialog", { name: "Mobile Sheet" })).toBeTruthy();

      // 2. Scroll-top body handoff past dismiss threshold removes real dialog synchronously AND animates detached exit clone
      Object.defineProperty(body, "scrollTop", { configurable: true, value: 0 });
      animHandles.length = 0;
      fireEvent.pointerDown(body, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 180, clientY: 520 });
      fireEvent.pointerMove(body, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 180, clientY: 536 });
      expect(dlg.dataset.dragging).toBe("true");
      fireEvent.pointerMove(body, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 180, clientY: 700 });
      act(() => {
        fireEvent.pointerUp(body, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 180, clientY: 700 });
      });

      // Real semantic dialog unmounted immediately; detached visual exit clone has zero roles/testids!
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.querySelector('[data-testid="mob-dlg-body"]')).toBeNull();
      const exitClone = document.querySelector<HTMLElement>('[data-overlay-exit="true"]');
      expect(exitClone).not.toBeNull();
      expect(exitClone?.getAttribute("aria-hidden")).toBe("true");

      const exitBoxAnim = animHandles.find((h) => h.el.classList.contains("dlg"));
      expect(exitBoxAnim).toBeTruthy();
      exitBoxAnim?.onfinish?.();
      expect(document.querySelector('[data-overlay-exit="true"]')).toBeNull();
    } finally {
      Object.defineProperty(Element.prototype, "animate", { configurable: true, writable: true, value: origAnimate });
    }
  });

  it("toggles closed on same-anchor click and seamlessly re-anchors when resolveAnchor recovers an unmounted trigger", () => {
    const { api } = mountOverlays();
    const firstBtn = document.createElement("button");
    const secondBtn = document.createElement("button");
    document.body.append(firstBtn, secondBtn);
    Object.defineProperty(firstBtn, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(12, 580, 44, 44),
    });
    Object.defineProperty(secondBtn, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(940, 8, 38, 38),
    });
    try {
      act(() => {
        api.popover(firstBtn, () => <div data-testid="reanchor-pop">Menu</div>, {
          role: "menu",
          side: "top",
          align: "start",
          toggle: true,
          resolveAnchor: () => ({ anchor: secondBtn, side: "bottom", align: "end" }),
        });
      });
      expect(screen.getByTestId("reanchor-pop")).toBeTruthy();
      expect(firstBtn.getAttribute("aria-expanded")).toBe("true");

      // Unmounting the original trigger and dispatching ramulus:reanchor keeps the popover open on secondBtn
      firstBtn.remove();
      act(() => {
        window.dispatchEvent(new Event("ramulus:reanchor"));
      });
      const pop = document.querySelector<HTMLElement>(".pop");
      expect(pop).toBeTruthy();
      expect(secondBtn.getAttribute("aria-expanded")).toBe("true");
      expect(pop?.dataset.align).toBe("end");

      // Re-clicking the migrated anchor toggles the popover closed cleanly
      act(() => {
        api.popover(secondBtn, () => <div data-testid="reanchor-pop">Menu</div>, {
          role: "menu",
          side: "bottom",
          align: "end",
          toggle: true,
        });
      });
      expect(screen.queryByTestId("reanchor-pop")).toBeNull();
    } finally {
      firstBtn.remove();
      secondBtn.remove();
    }
  });

  it("clamps place() within panned visualViewport.offsetTop bounds on landscape tablet H5", () => {
    const origVV = window.visualViewport;
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const el = document.createElement("div");
    Object.defineProperty(el, "offsetWidth", { configurable: true, value: 300 });
    Object.defineProperty(el, "offsetHeight", { configurable: true, value: 360 });
    document.body.appendChild(el);
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 640 });
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: { width: 1024, height: 340, offsetTop: 120, addEventListener: vi.fn(), removeEventListener: vi.fn() },
      });
      place(el, new DOMRect(12, 410, 44, 44), "start", "top");
      expect(Number.parseFloat(el.style.top)).toBeGreaterThanOrEqual(128);
      expect(Number.parseFloat(el.style.maxHeight)).toBeLessThanOrEqual(324);
    } finally {
      el.remove();
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevW });
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: prevH });
      Object.defineProperty(window, "visualViewport", { configurable: true, value: origVV });
    }
  });

  it("toggles data-scroll-more on .dlg-b only while content overflows below the fold", () => {
    const { api } = mountOverlays();
    act(() => {
      api.dialog(() => <div data-testid="scroll-more-body">Long content</div>, { title: "Scrollable", cls: "wiz" });
    });
    const body = document.querySelector<HTMLElement>(".dlg-b");
    expect(body).toBeTruthy();
    if (!body) return;

    const flushFrame = () =>
      act(() => {
        vi.advanceTimersByTime(32);
      });

    // Non-overflowing dialog has no data-scroll-more
    let scrollHeight = 260;
    let clientHeight = 320;
    let scrollTop = 0;
    Object.defineProperty(body, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(body, "clientHeight", { configurable: true, get: () => clientHeight });
    Object.defineProperty(body, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
    });

    fireEvent.scroll(body);
    flushFrame();
    expect(body.hasAttribute("data-scroll-more")).toBe(false);

    // Overflowing dialog sets data-scroll-more="true"
    scrollHeight = 640;
    clientHeight = 320;
    scrollTop = 0;
    fireEvent.scroll(body);
    flushFrame();
    expect(body.getAttribute("data-scroll-more")).toBe("true");

    // Scrolling to the bottom removes data-scroll-more
    scrollTop = 319;
    fireEvent.scroll(body);
    flushFrame();
    expect(body.hasAttribute("data-scroll-more")).toBe(false);
  });
});
