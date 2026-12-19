import { createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { Workbench, webPlatform } from "../index.tsx";
import { FormTierContext } from "../shell/context.ts";
import { FileChipHoverPeek } from "../workbench/FileChipPeek.tsx";
import { ToolCallHoverPeek } from "../workbench/HoverPeeks.tsx";
import { HoverCardShell, hoverCard, useHoverCard } from "./HoverCard.tsx";
import { OverlayLayer, OverlayProvider } from "./overlays.tsx";

const i18n = createI18n("zh-CN");

function HoverHarness({ disabledA = false }: { disabledA?: boolean }) {
  const a = useHoverCard({
    key: "item-a",
    disabled: disabledA,
    ariaLabel: "Preview A",
    render: (ctx) => (
      <HoverCardShell ctx={ctx} icon={<span>A</span>} title="Full Command A">
        <pre className="hcard-pre">$ pnpm test --reporter=verbose</pre>
      </HoverCardShell>
    ),
  });
  const b = useHoverCard({
    key: "item-b",
    ariaLabel: "Preview B",
    render: (ctx) => (
      <HoverCardShell ctx={ctx} icon={<span>B</span>} title="Full Command B">
        <pre className="hcard-pre">$ git status --short</pre>
      </HoverCardShell>
    ),
  });
  return (
    <div>
      <button type="button" data-testid="trig-a" {...a.triggerProps}>
        Trigger A
      </button>
      <button type="button" data-testid="trig-b" {...b.triggerProps}>
        Trigger B
      </button>
    </div>
  );
}

beforeEach(() => {
  hoverCard.resetForTests();
});

afterEach(() => {
  hoverCard.resetForTests();
  cleanup();
  vi.useRealTimers();
});

function renderTriggers() {
  vi.useFakeTimers();
  render(
    <I18nProvider i18n={i18n}>
      <FormTierContext.Provider value="wide">
        <OverlayProvider>
          <HoverHarness />
          <OverlayLayer />
        </OverlayProvider>
      </FormTierContext.Provider>
    </I18nProvider>,
  );

  const trigA = screen.getByTestId("trig-a");
  const trigB = screen.getByTestId("trig-b");

  return { trigA, trigB };
}

const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
const mouse = { pointerType: "mouse" };

describe("HoverCard preview intent", () => {
  it("waits for a steady pointer, allowing small movements within the row", () => {
    const { trigA } = renderTriggers();
    fireEvent.pointerEnter(trigA, { ...mouse, clientX: 10, clientY: 20 });
    advance(400);
    fireEvent.pointerMove(trigA, { ...mouse, clientX: 60, clientY: 20 });
    advance(400);
    fireEvent.pointerMove(trigA, { ...mouse, clientX: 63, clientY: 22 });
    advance(149);
    expect(hoverCard.activeKey()).toBeNull();
    advance(1);
    expect(hoverCard.activeKey()).toBe("item-a");
  });

  it("ignores rows scrolling under a stationary pointer until it moves again", () => {
    const { trigA, trigB } = renderTriggers();
    fireEvent.pointerEnter(trigA, mouse);
    advance(300);
    fireEvent.scroll(trigA.parentElement!);
    advance(600);
    expect(hoverCard.activeKey()).toBeNull();
    fireEvent.scroll(trigA.parentElement!);
    fireEvent.pointerLeave(trigA, mouse);
    fireEvent.pointerEnter(trigB, mouse);
    advance(600);
    expect(hoverCard.activeKey()).toBeNull();
    fireEvent.pointerMove(trigB, { ...mouse, clientX: 20 });
    advance(549);
    expect(hoverCard.activeKey()).toBeNull();
    advance(1);
    expect(hoverCard.activeKey()).toBe("item-b");
  });

  it("keeps a preview under the pointer through external scroll and live updates until the reader leaves", () => {
    const { trigA } = renderTriggers();
    fireEvent.pointerEnter(trigA, mouse);
    advance(550);
    const card = document.querySelector<HTMLElement>(".hcard")!;
    const top = card.style.top;
    fireEvent.pointerLeave(trigA, mouse);
    fireEvent.pointerEnter(card, mouse);
    fireEvent.scroll(trigA.parentElement!);
    fireEvent.wheel(card, { deltaY: 50 });
    vi.spyOn(trigA, "getBoundingClientRect").mockReturnValue(new DOMRect(5, 300, 50, 20));
    act(() => hoverCard.update("item-a", () => <span>New output</span>));
    fireEvent(window, new Event("resize"));
    expect(card.style.top).toBe(top);
    act(() => hoverCard.release("item-a"));
    advance(550);
    expect(document.querySelector(".hcard")).toBe(card);
    expect(card.textContent).toBe("New output");
    fireEvent.pointerLeave(card, mouse);
    advance(200);
    expect(hoverCard.isOpen()).toBe(false);
  });

  it("keeps the same preview as auto-follow moves rows under a stationary pointer, but honors wheel intent", () => {
    const { trigA, trigB } = renderTriggers();
    const scroller = trigA.parentElement!;
    scroller.dataset.autoScroll = "true";
    fireEvent.pointerEnter(trigA, mouse);
    advance(550);
    fireEvent.scroll(scroller);
    fireEvent.pointerLeave(trigA, mouse);
    fireEvent.pointerEnter(trigB, mouse);
    advance(600);
    expect(hoverCard.activeKey()).toBe("item-a");
    fireEvent.pointerMove(trigB, { ...mouse, clientX: 25 });
    advance(200);
    expect(hoverCard.activeKey()).toBe("item-b");
    fireEvent.wheel(scroller, { deltaY: 50 });
    expect(hoverCard.activeKey()).toBeNull();
  });

  it("places tall previews above the trigger when the space below would cover it", () => {
    const { trigA } = renderTriggers();
    const y = window.innerHeight - 305;
    vi.spyOn(trigA, "getBoundingClientRect").mockReturnValue(new DOMRect(20, y, window.innerWidth - 40, 24));
    fireEvent.pointerEnter(trigA, mouse);
    advance(550);
    const card = document.querySelector<HTMLElement>(".hcard")!;
    Object.defineProperty(card, "offsetHeight", { configurable: true, value: 350 });
    fireEvent(window, new Event("resize"));
    expect(card.dataset.side).toBe("top");
    expect(Number.parseFloat(card.style.top) + card.offsetHeight).toBeLessThan(y);
  });

  it("skips the exit transition with reduced motion", () => {
    const { trigA } = renderTriggers();
    fireEvent.pointerEnter(trigA, mouse);
    advance(550);
    expect(hoverCard.isOpen()).toBe(true);
    const media = vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    try {
      fireEvent.pointerLeave(trigA, mouse);
      fireEvent.pointerMove(document.body, { ...mouse, clientX: 300 });
      expect(document.querySelector(".hcard")).toBeNull();
    } finally {
      media.mockRestore();
    }
  });

  it("releases input on a confirmed departure and lets the same row reverse the fade", () => {
    const { trigA } = renderTriggers();
    fireEvent.pointerEnter(trigA, mouse);
    advance(550);
    const card = document.querySelector<HTMLElement>(".hcard")!;
    fireEvent.pointerLeave(trigA, mouse);
    fireEvent.pointerEnter(card, mouse);
    fireEvent.pointerMove(card, { ...mouse, clientX: 40 });
    expect(card.hasAttribute("inert")).toBe(false);
    fireEvent.pointerLeave(card, mouse);
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 400 });
    expect(hoverCard.isOpen()).toBe(false);
    expect(card.hasAttribute("inert")).toBe(true);
    advance(40);
    fireEvent.pointerEnter(trigA, mouse);
    expect(card.hasAttribute("inert")).toBe(false);
    advance(250);
    expect(document.querySelector(".hcard")).toBe(card);
    expect(hoverCard.activeKey()).toBe("item-a");
  });

  it("finishes an interrupted exit without cancelling the next warm preview", () => {
    const { trigA, trigB } = renderTriggers();
    fireEvent.pointerEnter(trigA, mouse);
    advance(550);
    fireEvent.pointerLeave(trigA, mouse);
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 300 });
    expect(hoverCard.activeKey()).toBeNull();
    fireEvent.pointerEnter(trigB, mouse);
    advance(170);
    expect(document.querySelector(".hcard")).toBeNull();
    advance(10);
    expect(hoverCard.activeKey()).toBe("item-b");
  });

  it.each(["scroll-first", "leave-first"])("waits for real movement after auto-follow (%s)", (order) => {
    const { trigA } = renderTriggers();
    const scroller = trigA.parentElement!;
    scroller.dataset.autoScroll = "true";
    fireEvent.pointerEnter(trigA, { ...mouse, clientX: 20 });
    advance(550);
    if (order === "scroll-first") fireEvent.scroll(scroller);
    fireEvent.pointerLeave(trigA, mouse);
    if (order === "leave-first") fireEvent.scroll(scroller);
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 20 });
    advance(250);
    expect(hoverCard.activeKey()).toBe("item-a");
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 50 });
    expect(hoverCard.activeKey()).toBeNull();
  });

  it("keeps the original close deadline when passing through a second row", () => {
    const { trigA, trigB } = renderTriggers();
    fireEvent.pointerEnter(trigA, mouse);
    advance(550);
    fireEvent.pointerLeave(trigA, mouse);
    fireEvent.pointerEnter(trigB, mouse);
    advance(40);
    fireEvent.pointerLeave(trigB, mouse);
    advance(159);
    expect(hoverCard.activeKey()).toBe("item-a");
    advance(1);
    expect(hoverCard.activeKey()).toBeNull();
  });

  it("cancels pending previews on Escape and click and waits in full after dismissal", () => {
    const { trigA, trigB } = renderTriggers();
    fireEvent.pointerEnter(trigA, mouse);
    advance(550);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.pointerEnter(trigB, mouse);
    advance(549);
    expect(hoverCard.activeKey()).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    advance(600);
    expect(hoverCard.activeKey()).toBeNull();
    fireEvent.pointerEnter(trigA, mouse);
    advance(200);
    fireEvent.pointerDown(document.body, mouse);
    advance(600);
    expect(hoverCard.activeKey()).toBeNull();
  });

  it("delays cold open, switches warmly between siblings, stays open when hovered, and supports Pin + Escape", () => {
    const { trigA, trigB } = renderTriggers();

    // Passing swiftly over a target must not flash a card.
    fireEvent.pointerEnter(trigA, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(document.querySelector(".hcard")).toBeNull();
    fireEvent.pointerLeave(trigA, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector(".hcard")).toBeNull();

    fireEvent.pointerEnter(trigA, mouse);
    advance(549);
    expect(hoverCard.activeKey()).toBeNull();
    advance(1);
    const cardA = document.querySelector(".hcard");
    expect(cardA?.textContent).toContain("Full Command A");
    expect(cardA?.textContent).toContain("--reporter=verbose");

    fireEvent.pointerLeave(trigA, mouse);
    fireEvent.pointerEnter(trigB, mouse);
    fireEvent.pointerMove(trigB, mouse);
    advance(179);
    expect(hoverCard.activeKey()).toBe("item-a");
    advance(1);
    const cardB = document.querySelector<HTMLElement>(".hcard");
    expect(cardB?.textContent).toContain("Full Command B");
    expect(cardB?.dataset.warm).toBe("true");

    // Moving pointer into the HoverCard itself cancels close grace so users can scroll/select/copy.
    fireEvent.pointerLeave(trigB, { pointerType: "mouse" });
    if (cardB) fireEvent.pointerEnter(cardB, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector(".hcard")?.textContent).toContain("Full Command B");

    // Pinning locks the card across pointer leave and external scroll; Escape still closes it.
    const pinBtn = document.querySelector<HTMLButtonElement>(".hcard-pin-btn");
    expect(pinBtn).toBeTruthy();
    if (pinBtn) fireEvent.click(pinBtn);
    expect(document.querySelector<HTMLElement>(".hcard")?.dataset.pinned).toBe("true");
    if (cardB) fireEvent.pointerLeave(cardB, { pointerType: "mouse" });
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 400 });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    fireEvent.scroll(document.body);
    expect(document.querySelector(".hcard")?.textContent).toContain("Full Command B");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(".hcard")).toBeNull();
  });

  it("keeps a pending switch alive across the old card's close deadline", () => {
    const { trigA, trigB } = renderTriggers();
    fireEvent.pointerEnter(trigA, mouse);
    advance(550);
    fireEvent.pointerLeave(trigA, mouse);
    advance(50);
    fireEvent.pointerEnter(trigB, mouse);
    advance(180);
    expect(hoverCard.activeKey()).toBe("item-b");
  });

  it("ignores touch pointer events so coarse-pointer taps never trigger sticky hover cards", () => {
    const { trigA } = renderTriggers();
    fireEvent.pointerEnter(trigA, { pointerType: "touch" });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(document.querySelector(".hcard")).toBeNull();
  });
});

describe("Workbench integrated HoverCard cases", () => {
  it("silently hydrates tool previews while keeping the command and available output visible", () => {
    vi.useFakeTimers();
    const loadItemDetail = vi.fn(() => new Promise<void>(() => {}));
    const copy = vi.fn();
    const actions = {
      agent: { id: "agent", workspaceId: "w1", executor: "codex" as const, title: "Demo" },
      openFile: vi.fn(),
      openDiff: vi.fn(),
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: true,
      inspectTurn: vi.fn(),
      checkTurn: vi.fn(),
      restoreInput: vi.fn(),
      copy,
      onLink: vi.fn(),
      loadItemDetail,
    };
    const view = (omitted: boolean, output = "") => (
      <I18nProvider i18n={i18n}>
        <ToolCallHoverPeek
          actions={actions}
          ctx={{ close: vi.fn(), togglePin: vi.fn(), pinned: false, isSheet: false }}
          item={{
            kind: "tool_call",
            toolKind: "execute",
            id: "tool",
            order: 1,
            agentId: "agent",
            turnId: "turn",
            callId: "call_123",
            createdAt: 1000,
            input: { command: "echo 测试", cwd: "/repo" },
            title: "echo 测试",
            output,
            detailOmitted: omitted,
            exitCode: 0,
            status: "completed",
            locations: [],
            diffs: [],
          }}
        />
      </I18nProvider>
    );
    const { container, rerender } = render(view(true));
    expect(container.querySelector(".hcard-loading")).toBeNull();
    advance(5000);
    expect(container.querySelector(".hcard-command pre")?.textContent).toBe("echo 测试");
    expect(container.querySelector(".hcard-loading, .hcard-empty, .hcard-output")).toBeNull();
    rerender(view(true, "测"));
    expect(container.querySelector(".hcard-output")?.textContent).toBe("测");
    expect(container.querySelector(".hcard-loading")).toBeNull();
    rerender(view(false, "测试\n"));
    expect(loadItemDetail).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".hcard-loading")).toBeNull();
    expect(container.querySelector(".hcard-output")?.textContent).toBe("测试\n");
    expect(container.querySelector(".hcard-sec-meta")?.textContent).toContain("1 行 · 7 B");
    fireEvent.click(container.querySelector(".hcard-command button")!);
    expect(copy).toHaveBeenCalledWith("echo 测试");
  });

  it("highlights the referenced line and never substitutes the last line for a missing one", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const preview = (line: number) => (
      <I18nProvider i18n={i18n}>
        <HostProvider store={store}>
          <FileChipHoverPeek
            path="docs/en/product/phase-1.md"
            workspaceId="w-main"
            line={line}
            ctx={{ close: vi.fn(), togglePin: vi.fn(), pinned: false, isSheet: false }}
          />
        </HostProvider>
      </I18nProvider>
    );
    try {
      const { container, rerender } = render(preview(6));
      await waitFor(() =>
        expect(container.querySelector(".hcard-code-line.is-hl")?.textContent).toContain("A working Workbench"),
      );
      expect(container.querySelector(".hcard-badge")?.textContent).toBe("L6");
      rerender(preview(12));
      expect(container.querySelector(".hcard-code-line")).toBeTruthy();
      expect(container.querySelector(".hcard-code-line.is-hl")).toBeNull();
      expect(container.querySelector(".hcard-badge")).toBeNull();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("previews Fold timeline, full multiline execute command + output, DiffRow historical diff, and Sidebar agent", async () => {
    localStorage.clear();
    const client = createFixtureClient({ script: false });
    const store = createHostStore(client);

    try {
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      // Open the fixture showcase agent (`a-wiki`) from the sidebar.
      const agent = await waitFor(() => {
        const row = container.querySelector<HTMLElement>('.sb-agent-node[data-flip-key="a-wiki"] [role="treeitem"]');
        expect(row).toBeTruthy();
        return row!;
      });
      fireEvent.click(agent);
      await waitFor(() => {
        expect(container.querySelector("button.work-head")).toBeTruthy();
      });

      vi.useFakeTimers();

      // 1. Hovering collapsed Fold (`已工作 ...`) stays quiet (no HoverCard); clicking expands it cleanly.
      const foldHead = container.querySelector<HTMLButtonElement>("button.work-head");
      expect(foldHead).toBeTruthy();
      if (foldHead) fireEvent.pointerEnter(foldHead, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(document.querySelector(".hcard")).toBeNull();

      if (foldHead) fireEvent.click(foldHead);
      expect(foldHead?.getAttribute("aria-expanded")).toBe("true");
      // Expand inner step cluster if folded so individual tool rows are visible.
      const clusterHead = container.querySelector<HTMLButtonElement>("button.cluster-line");
      if (clusterHead && clusterHead.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(clusterHead);
      }

      // 2. Hovering the multiline `execute` ToolRow shows full untruncated command, cwd & output.
      const execRow = Array.from(container.querySelectorAll<HTMLButtonElement>("button.tool")).find((b) =>
        b.textContent?.includes("pnpm --filter @ramulus/core test"),
      );
      expect(execRow).toBeTruthy();
      if (execRow) fireEvent.pointerEnter(execRow, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(550);
      });
      const execCard = document.querySelector(".hcard");
      expect(execCard).toBeTruthy();
      expect(execCard?.textContent).toContain("--reporter=verbose");
      expect(execCard?.textContent).toContain("packages/core");
      expect(execCard?.textContent).toContain("src/items.test.ts");
      expect(execCard?.querySelector(".hcard-cwd")?.textContent).toContain("packages/core");
      expect(execCard?.querySelector(".hcard-command pre")?.textContent).toContain("--reporter=verbose");
      expect(execCard?.querySelector(".hcard-output")?.textContent).toContain("src/items.test.ts");
      const wrap = execCard?.querySelector<HTMLButtonElement>(".hcard-sec-btn[aria-pressed]");
      if (!wrap) throw new Error("Missing wrap control");
      fireEvent.click(wrap);
      expect(wrap.getAttribute("aria-pressed")).toBe("false");
      expect(execCard?.querySelector(".hcard-output.is-nowrap")).toBeTruthy();

      // Expanding the `execute` ToolRow inline also shows the full command (fixing `!isExec` hiding).
      if (execRow) fireEvent.click(execRow);
      expect(document.querySelector(".hcard")).toBeNull();
      const inlineExecIn = execRow?.closest(".tool-wrap")?.querySelector(".tool-in");
      expect(inlineExecIn?.textContent).toContain("--reporter=verbose");

      // 3. Hovering a collapsed DiffRow shows BOTH the historical InlineDiff and accompanying output!
      const diffRow = container.querySelector<HTMLButtonElement>("button.tool.tool-diff");
      expect(diffRow).toBeTruthy();
      if (diffRow) fireEvent.pointerEnter(diffRow, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(550);
      });
      const diffCard = document.querySelector(".hcard");
      expect(diffCard).toBeTruthy();
      expect(diffCard?.querySelector(".inline-diff")).toBeTruthy();
      expect(diffCard?.textContent).toContain("post-edit hook: markdown-lint 0 warnings");
      fireEvent.keyDown(document, { key: "Escape" });

      // File references use a single rich preview, with no intermediate path tooltip.
      const link = container.querySelector<HTMLElement>("a[data-file-path][data-tip-file]")!;
      expect(link.dataset.fileLine).toBe("6");
      fireEvent.pointerOver(link, mouse);
      advance(300);
      expect(document.querySelector(".tip-file")).toBeNull();
      advance(250);
      expect(document.querySelector(".hcard")).toBeTruthy();
      expect(document.querySelector(".tip-file")).toBeNull();
      fireEvent.pointerOut(link, mouse);

      // 4. The session card shows model settings without repeating sidebar ancestry or internal IDs.
      const agentNode = container.querySelector<HTMLElement>('.sb-agent-node[data-flip-key="a-scroll"] > .row');
      expect(agentNode).toBeTruthy();
      if (agentNode) fireEvent.pointerEnter(agentNode, { pointerType: "mouse" });
      advance(200);
      expect(hoverCard.activeKey()).toBeNull();
      advance(279);
      expect(hoverCard.activeKey()).toBeNull();
      advance(1);
      const agentCard = document.querySelector(".hcard");
      expect(agentCard).toBeTruthy();
      expect(agentCard?.textContent).toContain("验证虚拟列表滚动修复");
      expect(agentCard?.querySelector(".sb-preview-model")?.textContent).toContain("GPT-5-Codex");
      expect(agentCard?.querySelector('.ef[data-tier="medium"]')).toBeTruthy();
      expect(agentCard?.textContent).not.toMatch(/a-scroll|rebuild-desktop-renderer/);
    } finally {
      vi.useRealTimers();
      store.stop();
      client.dispose();
    }
  });
});
