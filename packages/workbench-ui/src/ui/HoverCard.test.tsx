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

      // 4. Hovering a Sidebar Agent row previews its full title, workspace, and branch.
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
      expect(agentCard?.textContent).toContain("a-scroll");
      expect(agentCard?.textContent).toContain("rebuild-desktop-renderer");
    } finally {
      vi.useRealTimers();
      store.stop();
      client.dispose();
    }
  });
});
