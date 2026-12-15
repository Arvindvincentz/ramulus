import { createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { I18nProvider } from "../i18n.tsx";
import { Workbench, webPlatform } from "../index.tsx";
import { FormTierContext } from "../shell/context.ts";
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

describe("HoverCard primitive physics", () => {
  it("delays cold open, switches warmly between siblings, stays open when hovered, and supports Pin + Escape", () => {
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

    // Intentional dwell opens the card after 340ms.
    fireEvent.pointerEnter(trigA, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(360);
    });
    const cardA = document.querySelector(".hcard");
    expect(cardA?.textContent).toContain("Full Command A");
    expect(cardA?.textContent).toContain("--reporter=verbose");

    // Gliding to sibling B switches warmly within 70ms without cold delay.
    fireEvent.pointerLeave(trigA, { pointerType: "mouse" });
    fireEvent.pointerEnter(trigB, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(90);
    });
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

  it("ignores touch pointer events so coarse-pointer taps never trigger sticky hover cards", () => {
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
    fireEvent.pointerEnter(trigA, { pointerType: "touch" });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector(".hcard")).toBeNull();
  });
});

describe("Workbench integrated HoverCard cases", () => {
  it("previews Fold timeline, full multiline execute command + output, DiffRow historical diff, and Sidebar agent", async () => {
    localStorage.clear();
    const client = createFixtureClient({ script: false });
    const store = createHostStore(client);

    try {
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      // Open the fixture showcase agent (`a-wiki`) from the sidebar.
      fireEvent.click(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ }));
      await waitFor(() => {
        expect(container.querySelector("button.work-head")).toBeTruthy();
      });

      vi.useFakeTimers();

      // 1. Hovering collapsed Fold (`已工作 ...`) stays quiet (no HoverCard); clicking expands it cleanly.
      const foldHead = container.querySelector<HTMLButtonElement>("button.work-head");
      expect(foldHead).toBeTruthy();
      if (foldHead) fireEvent.pointerEnter(foldHead, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(450);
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
        vi.advanceTimersByTime(380);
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
        vi.advanceTimersByTime(380);
      });
      const diffCard = document.querySelector(".hcard");
      expect(diffCard).toBeTruthy();
      expect(diffCard?.querySelector(".inline-diff")).toBeTruthy();
      expect(diffCard?.textContent).toContain("post-edit hook: markdown-lint 0 warnings");
      fireEvent.keyDown(document, { key: "Escape" });

      // 4. Hovering a Sidebar Agent row previews its full title, workspace, and branch.
      const agentNode = container.querySelector<HTMLElement>('.sb-agent-node[data-flip-key="a-scroll"]');
      expect(agentNode).toBeTruthy();
      if (agentNode) fireEvent.pointerEnter(agentNode, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(480);
      });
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
