import { createHostStore } from "@ramulus/client";
import type { Item, Turn } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import { buildEntries } from "./model/entries.ts";
import { SubagentCard } from "./OrchestrationCards.tsx";
import type { ThreadActions } from "./Thread.tsx";

afterEach(() => {
  cleanup();
});

describe("Native subagent Workbench UI", () => {
  it("batches contiguous subagent items and deduplicates paired spawn tool_call items in entries.ts", () => {
    const turn: Turn = {
      id: "t1",
      agentId: "a-parent",
      index: 1,
      status: "completed",
      startedAt: 1000,
      endedAt: 5000,
      message: null,
    };
    const items: Item[] = [
      {
        id: "i0",
        agentId: "a-parent",
        turnId: "t1",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Audit in parallel",
        mentions: [],
      },
      {
        id: "i-tc-1",
        agentId: "a-parent",
        turnId: "t1",
        order: 1,
        createdAt: 1050,
        kind: "tool_call",
        callId: "tu-sub-1",
        toolKind: "agent",
        title: "Agent",
        input: { description: "Explore" },
        output: "ok",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "i-sub-1",
        agentId: "a-parent",
        turnId: "t1",
        order: 2,
        createdAt: 1100,
        kind: "subagent",
        subagentId: "tu-sub-1",
        childAgentId: "a-child-1",
        parentToolCallId: "tu-sub-1",
        title: "Explore auth",
        role: "explore",
        status: "completed",
        summary: "Auth OK",
      },
      {
        id: "i-sub-2",
        agentId: "a-parent",
        turnId: "t1",
        order: 3,
        createdAt: 1120,
        kind: "subagent",
        subagentId: "tu-sub-2",
        childAgentId: "a-child-2",
        parentToolCallId: "tu-sub-2",
        title: "Audit tests",
        role: "tester",
        status: "running",
        summary: null,
      },
      {
        id: "i-ans",
        agentId: "a-parent",
        turnId: "t1",
        order: 4,
        createdAt: 4500,
        kind: "agent_message",
        text: "All checked.",
        streaming: false,
      },
    ];

    const entries = buildEntries([turn], items);
    // Paired `tu-sub-1` tool_call must be deduplicated, and the two subagents coalesced into one batch entry.
    expect(entries.some((e) => e.k === "tool" || e.k === "process")).toBe(false);
    const subEntry = entries.find((e) => e.k === "subagent");
    expect(subEntry?.k).toBe("subagent");
    if (subEntry?.k === "subagent") {
      expect(subEntry.items).toHaveLength(2);
      expect(subEntry.items.map((x) => x.childAgentId)).toEqual(["a-child-1", "a-child-2"]);
    }
  });

  it("renders parallel batch SubagentCard and navigates to childAgentId on click", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    const openAgent = vi.fn();
    const i18n = createI18n("zh-CN");
    const noop = () => {};
    const actions: ThreadActions = {
      agent: { id: "a-review", workspaceId: "w-main", executor: "claude", title: "审阅渲染器订阅清理" },
      openFile: noop,
      openDiff: noop,
      answerPermission: noop,
      focusQuestion: noop,
      stop: noop,
      canStop: false,
      inspectTurn: noop,
      checkTurn: noop,
      restoreInput: noop,
      copy: noop,
      onLink: noop,
      openAgent,
    };
    try {
      store.start();
      await waitFor(() => expect(store.getState().agents.some((a) => a.id === "a-sub2")).toBe(true));
      // Pre-load the running child conversation so SubagentCard can surface its live tool activity.
      await store.loadConversation("a-sub2");

      render(
        <HostProvider store={store}>
          <I18nProvider i18n={i18n}>
            <SubagentCard
              fresh={false}
              actions={actions}
              items={[
                {
                  id: "sub-1",
                  agentId: "a-review",
                  turnId: "t1",
                  order: 1,
                  createdAt: 1000,
                  kind: "subagent",
                  subagentId: "toolu_sub_cleanup",
                  childAgentId: "a-sub2",
                  parentToolCallId: "toolu_sub_cleanup",
                  title: "检查清理路径",
                  role: "explore",
                  model: "claude-sonnet-4-6",
                  status: "running",
                  summary: "排查退订调用",
                },
                {
                  id: "sub-2",
                  agentId: "a-review",
                  turnId: "t1",
                  order: 2,
                  createdAt: 1001,
                  kind: "subagent",
                  subagentId: "toolu_sub_tests",
                  childAgentId: "a-sub2b",
                  parentToolCallId: "toolu_sub_tests",
                  title: "审计事件退订测试",
                  role: "tester",
                  model: "claude-haiku-4-5",
                  status: "completed",
                  summary: "4 个用例已复核",
                },
              ]}
            />
          </I18nProvider>
        </HostProvider>,
      );

      const card = document.querySelector<HTMLElement>(".orch-subagent.is-batch");
      expect(card).toBeTruthy();
      expect(within(card!).getByText("2 个原生子 Agent")).toBeTruthy();
      // Running child `a-sub2` surfaces its live command execution right on the parent card!
      expect(within(card!).getByText(/pnpm vitest run store/)).toBeTruthy();
      expect(card!.querySelector(".orch-elapsed")).toBeTruthy();

      fireEvent.click(within(card!).getByRole("button", { name: "检查清理路径" }));
      expect(openAgent).toHaveBeenCalledWith("a-sub2");

      fireEvent.click(within(card!).getByRole("button", { name: "审计事件退订测试" }));
      expect(openAgent).toHaveBeenCalledWith("a-sub2b");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders native subagents nested in Sidebar, opens managed-by-parent Conversation without Composer, and links back to parent", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      const parent = await screen.findByRole("treeitem", { name: /^审阅渲染器订阅清理/ });
      expect(parent.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(parent.querySelector(".row-chev")!);

      // Native subagents appear nested in the Left Sidebar with data-native-subagent="true" and role chips.
      const subRow = await screen.findByText("审计事件退订测试");
      const subNode = subRow.closest<HTMLElement>(".sb-agent-node");
      expect(subNode?.dataset.nativeSubagent).toBe("true");
      expect(within(subNode!).getByText("tester")).toBeTruthy();

      // Clicking opens the native subagent conversation with managed footer instead of Composer.
      fireEvent.click(subRow);

      await waitFor(() => {
        expect(document.querySelector(".subagent-managed-dock")).toBeTruthy();
      });
      const subDock = document.querySelector<HTMLElement>(".subagent-managed-dock")!;
      const activeConv = subDock.closest<HTMLElement>(".conv");
      expect(activeConv).toBeTruthy();
      expect(activeConv!.querySelector(".composer")).toBeNull();
      expect(document.querySelector('.composer[data-target="agent:a-sub2b"]')).toBeNull();
      const parentLink = within(activeConv!).getByRole("button", { name: "来自 审阅渲染器订阅清理 的原生子 Agent" });
      expect(parentLink.querySelector(".conv-lineage-short")?.textContent).toBe("审阅渲染器订阅清理");
      expect(parentLink.dataset.tip).toBe(parentLink.getAttribute("aria-label"));
      expect(screen.getByRole("button", { name: "分支继续对话" })).toBeTruthy();

      // Sibling subagent stepper (`1/2` on a-sub2b) navigates directly to sibling `a-sub2` (`2/2`).
      expect(within(activeConv!).getByText("1/2")).toBeTruthy();
      fireEvent.click(within(activeConv!).getByRole("button", { name: /下一个同级子 Agent：检查清理路径/ }));
      await waitFor(() => {
        expect(screen.getByText("2/2")).toBeTruthy();
      });

      // Clicking "回到父 Agent" navigates back to the parent Agent with its parallel SubagentCard batch.
      fireEvent.click(screen.getAllByRole("button", { name: "回到父 Agent" }).at(-1)!);
      await waitFor(() => {
        expect(document.querySelector(".orch-subagent.is-batch")).toBeTruthy();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);
});
