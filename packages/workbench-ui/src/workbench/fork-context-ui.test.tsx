import { createHostStore } from "@ramulus/client";
import type { Agent, CarriedContextBundle, ExecutorInfo, Item, ItemOf, Turn } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { getInputModality, setInputModalityForTest } from "../shell/environment.ts";
import { loadPersistedMaterials, materialsStorageKey } from "../state/draft-store.ts";
import { Workbench } from "../Workbench.tsx";
import { agentMenuItems, forkLineageLabel, forkStrategyLabel } from "./actions.tsx";
import { CarriedContextCard, ForkMarker } from "./CarriedContextCard.tsx";
import { buildEntries } from "./model/entries.ts";
import { usePendingForks } from "./model/pending-forks.ts";
import type { ThreadActions } from "./Thread.tsx";

afterEach(() => {
  usePendingForks.getState().reset();
  cleanup();
  vi.restoreAllMocks();
  try {
    window.getSelection()?.removeAllRanges();
  } catch {
    // ignore jsdom selection cleanup errors
  }
});

function sampleBundle(overrides: Partial<CarriedContextBundle> = {}): CarriedContextBundle {
  return {
    sourceAgentId: "a-src",
    sourceTitle: "源对话标题",
    sourceExecutor: "codex",
    sourceModel: "gpt-5-codex",
    sourceWorkspaceId: "w-main",
    sourceWorkspaceName: "主检出",
    sourceBranch: "main",
    upToTurnId: "t2",
    upToTurnIndex: 2,
    turnCount: 2,
    preset: "standard",
    estimatedTokens: 3420,
    truncated: false,
    omittedChars: 0,
    anchoredFromCompaction: true,
    modifiedFiles: ["packages/core/src/items.ts", "packages/workbench-ui/src/workbench/Thread.tsx"],
    referencedFiles: ["docs/en/product/phase-1.md", "DESIGN.md", "ARCHITECTURE.md"],
    previewLines: ["第一行摘要内容", "第二行摘要内容"],
    markdown: "# 上下文快照\n\n这里是完整的 **Markdown** 正文内容。",
    createdAt: 1000,
    ...overrides,
  };
}

function sampleAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "a-target",
    workspaceId: "w-main",
    title: "测试分支",
    executor: "codex",
    model: "gpt-5-codex",
    effort: "medium",
    permissionMode: "ask",
    parentId: null,
    forkOf: "a-src",
    forkMode: "context_carry",
    forkSourceTurnId: "t2",
    state: "idle",
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function stubThreadActions(overrides: Partial<ThreadActions> = {}): ThreadActions {
  return {
    agent: sampleAgent(),
    executorName: "Codex",
    openFile: vi.fn(),
    openDiff: vi.fn(),
    openAgent: vi.fn(),
    answerPermission: vi.fn(),
    focusQuestion: vi.fn(),
    stop: vi.fn(),
    canStop: false,
    inspectTurn: vi.fn(),
    checkTurn: vi.fn(),
    restoreInput: vi.fn(),
    copy: vi.fn(),
    onLink: vi.fn(),
    updateCarriedContext: vi.fn(async () => null),
    ...overrides,
  };
}

describe("entries model for fork_marker and carried_context", () => {
  it("keeps carried_context on synthetic turn 0 and never folds fork_marker into work folds", () => {
    const turn0: Turn = {
      id: "t0",
      agentId: "a1",
      index: 0,
      status: "completed",
      startedAt: 1000,
      endedAt: 1000,
      message: null,
    };
    const carried: ItemOf<"carried_context"> = {
      id: "i-carry",
      agentId: "a1",
      turnId: "t0",
      order: 0,
      createdAt: 1000,
      kind: "carried_context",
      bundle: sampleBundle(),
      reason: "unsupported_executor",
      deliveryStatus: "pending",
      injectedTurnId: null,
    };
    const entriesOnlyCarry = buildEntries([turn0], [carried]);
    expect(entriesOnlyCarry).toHaveLength(1);
    expect(entriesOnlyCarry[0]?.k).toBe("carriedContext");

    const turn1: Turn = {
      id: "t1",
      agentId: "a1",
      index: 1,
      status: "completed",
      startedAt: 2000,
      endedAt: 5000,
      message: null,
    };
    const items: Item[] = [
      {
        id: "i-u1",
        agentId: "a1",
        turnId: "t1",
        order: 0,
        createdAt: 2000,
        kind: "user_message",
        text: "查看源码",
        mentions: [],
      },
      {
        id: "i-r1",
        agentId: "a1",
        turnId: "t1",
        order: 1,
        createdAt: 2500,
        kind: "reasoning",
        text: "分析中",
        streaming: false,
      },
      {
        id: "i-a1",
        agentId: "a1",
        turnId: "t1",
        order: 2,
        createdAt: 4000,
        kind: "agent_message",
        text: "完成分析",
        streaming: false,
      },
      {
        id: "i-fm",
        agentId: "a1",
        turnId: "t1",
        order: 3,
        createdAt: 5000,
        kind: "fork_marker",
        sourceAgentId: "a-src",
        sourceTitle: "源对话标题",
        sourceTurnIndex: 1,
        forkMode: "native",
      },
    ];
    const entriesWithMarker = buildEntries([turn1], items);
    expect(entriesWithMarker.some((e) => e.k === "forkMarker")).toBe(true);
    expect(entriesWithMarker.at(-1)?.k).toBe("forkMarker");
  });
});

describe("CarriedContextCard and ForkMarker components", () => {
  it("renders pending CarriedContextCard collapsed, supports preset switch, inline edit, expand, copy, and source jump", async () => {
    const updateCarriedContext = vi.fn(async () => null);
    const openAgent = vi.fn();
    const openFile = vi.fn();
    const copy = vi.fn();
    const actions = stubThreadActions({ updateCarriedContext, openAgent, openFile, copy });
    const item: ItemOf<"carried_context"> = {
      id: "i-carry-1",
      agentId: "a-target",
      turnId: "t0",
      order: 0,
      createdAt: 1000,
      kind: "carried_context",
      bundle: sampleBundle({ truncated: true, omittedChars: 120 }),
      reason: "unsupported_executor",
      deliveryStatus: "pending",
      injectedTurnId: null,
    };

    const { container } = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <CarriedContextCard item={item} actions={actions} />
      </I18nProvider>,
    );

    // Header, status pill, stats, tags, up to 4 file pills + overflow, 2 preview lines
    expect(screen.getByText("继承的对话上下文")).toBeTruthy();
    expect(screen.getByText("待随首轮消息注入")).toBeTruthy();
    expect(screen.getByText(/Codex 暂不支持原生分叉/)).toBeTruthy();
    expect(screen.getByText(/2 轮对话 · 约 3\.4k tokens/)).toBeTruthy();
    expect(screen.getByText("已按预算精简")).toBeTruthy();
    expect(screen.getByText("已衔接压缩摘要")).toBeTruthy();
    expect(container.querySelectorAll(".ctx-file-pill")).toHaveLength(4);
    expect(screen.getByText("+1")).toBeTruthy();
    expect(screen.getByText("第一行摘要内容")).toBeTruthy();
    // Collapsed by default: markdown body is not mounted yet
    expect(container.querySelector(".ctx-doc")).toBeNull();

    // Source pill opens source Agent
    fireEvent.click(container.querySelector(".ctx-source-pill")!);
    expect(openAgent).toHaveBeenCalledWith("a-src");

    // File pill opens file
    fireEvent.click(container.querySelector(".ctx-file-pill")!);
    expect(openFile).toHaveBeenCalledWith("packages/core/src/items.ts");

    // Switch preset calls updateCarriedContext
    fireEvent.click(screen.getByRole("button", { name: "精简" }));
    await waitFor(() => expect(updateCarriedContext).toHaveBeenCalledWith("i-carry-1", { preset: "compact" }));

    // Expand shows Markdown body
    fireEvent.click(screen.getByRole("button", { name: "展开检视" }));
    expect(container.querySelector(".ctx-doc")).not.toBeNull();
    expect(screen.getByText(/这里是完整的/)).toBeTruthy();

    // Copy raw copies markdown
    fireEvent.click(screen.getByRole("button", { name: "复制原文" }));
    expect(copy).toHaveBeenCalledWith(item.bundle.markdown);

    // Inline edit + Save
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const editor = container.querySelector<HTMLTextAreaElement>(".ctx-editor")!;
    expect(editor).not.toBeNull();
    fireEvent.change(editor, { target: { value: "# 已修订的快照" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(updateCarriedContext).toHaveBeenCalledWith("i-carry-1", { markdown: "# 已修订的快照" }));
  });

  it("renders injected CarriedContextCard as read-only audit snapshot with no edit/preset controls", () => {
    const actions = stubThreadActions();
    const item: ItemOf<"carried_context"> = {
      id: "i-carry-2",
      agentId: "a-target",
      turnId: "t0",
      order: 0,
      createdAt: 1000,
      kind: "carried_context",
      bundle: sampleBundle(),
      reason: "handoff",
      deliveryStatus: "injected",
      injectedTurnId: "t1",
    };

    render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <CarriedContextCard item={item} actions={actions} />
      </I18nProvider>,
    );

    expect(screen.getByText("已注入至本会话")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
    expect(screen.queryByRole("button", { name: "精简" })).toBeNull();
  });

  it("renders ForkMarker with native turn label and conditional deferred hint", () => {
    const openAgent = vi.fn();
    const actions = stubThreadActions({ openAgent });
    const item: ItemOf<"fork_marker"> = {
      id: "i-fm-1",
      agentId: "a-target",
      turnId: "t2",
      order: 4,
      createdAt: 3000,
      kind: "fork_marker",
      sourceAgentId: "a-src",
      sourceTitle: "源对话标题",
      sourceTurnIndex: 2,
      forkMode: "native",
      deferred: true,
    };

    const { rerender } = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <ForkMarker item={item} actions={actions} hasPendingNativeFork />
      </I18nProvider>,
    );
    expect(screen.getByText("原生分叉自「源对话标题」· 第 2 轮")).toBeTruthy();
    expect(screen.getByText("首轮发送时由原生运行时创建独立会话")).toBeTruthy();
    fireEvent.click(screen.getByRole("button"));
    expect(openAgent).toHaveBeenCalledWith("a-src");

    rerender(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <ForkMarker item={item} actions={actions} hasPendingNativeFork={false} />
      </I18nProvider>,
    );
    expect(screen.queryByText("首轮发送时由原生运行时创建独立会话")).toBeNull();
  });
});

describe("actions helpers, DraftMaterial persistence, and honest fork labeling", () => {
  it("never disables Fork for unsupported executors and adds Copy Context, Hand off, and Session ID actions", () => {
    const geminiExec = {
      id: "gemini",
      name: "Gemini CLI",
      capabilities: { fork: false },
    } as unknown as ExecutorInfo;
    const codexExec = {
      id: "codex",
      name: "Codex",
      capabilities: { fork: true, forkFromTurn: true },
    } as unknown as ExecutorInfo;

    const geminiAgent = sampleAgent({
      id: "a-gem",
      executor: "gemini",
      nativeRef: { executor: "gemini", nativeId: "gem-sess-1" },
    });
    const codexAgent = sampleAgent({
      id: "a-cdx",
      executor: "codex",
      nativeRef: { executor: "codex", nativeId: "cdx-sess-1" },
    });
    const fakeApi = {
      platform: webPlatform(),
      t: (k: string, v?: Record<string, string | number>) => `${k}${v ? JSON.stringify(v) : ""}`,
      host: {
        getState: () => ({
          executors: [geminiExec, codexExec],
          agents: [geminiAgent, codexAgent],
          workspaces: [],
        }),
      },
      ui: { getState: () => ({ tabs: {}, panes: {}, prefs: { zoom: 1 } }) },
    } as unknown as Parameters<typeof agentMenuItems>[0];

    const gemItems = agentMenuItems(fakeApi, geminiAgent);
    const gemFork = gemItems.find((m) => !("sep" in m) && m.label === "agent.fork");
    expect(gemFork && !("sep" in gemFork) && gemFork.disabled).toBeFalsy();
    expect(gemFork && !("sep" in gemFork) && gemFork.sub).toBe("agent.forkCarrySub");
    // Secondary collaboration and export/copy actions stay neatly grouped in drill-in submenus.
    const collab = gemItems.find((m) => m.label === "agent.menu.collaborate");
    const collabSub = typeof collab?.submenu === "function" ? collab.submenu() : collab?.submenu;
    expect(collabSub?.some((m) => m.label === "agent.handOffToAgent")).toBe(true);
    expect(collabSub?.some((m) => m.label === "agent.delegate")).toBe(true);

    // Sidebar keeps the Agent ID and URI direct and folds the native session ID into Export & copy.
    expect(gemItems.some((m) => m.label === "context.inspectAction")).toBe(true);
    expect(gemItems.some((m) => m.label === "agent.copyContext")).toBe(true);
    expect(gemItems.some((m) => m.label === "agent.copyAgentId")).toBe(true);
    expect(gemItems.some((m) => m.label === "sessions.copyUri")).toBe(true);
    expect(gemItems.some((m) => m.label === "agent.copyNativeSessionId")).toBe(false);

    const exportChat = gemItems.find((m) => m.label === "agent.menu.exportCopy");
    const exportSub = typeof exportChat?.submenu === "function" ? exportChat.submenu() : exportChat?.submenu;
    expect(exportSub?.some((m) => m.label === "chat.export.md")).toBe(true);
    expect(exportSub?.some((m) => m.label === "chat.export.html")).toBe(true);
    expect(exportSub?.some((m) => m.label === "chat.export.pdf")).toBe(true);
    expect(exportSub?.some((m) => m.label === "chat.export.json")).toBe(true);
    expect(exportSub?.find((m) => m.label === "agent.copyNativeSessionId")?.preview).toBe("gem-sess-1");
    expect(exportSub?.some((m) => m.label === "context.inspectAction")).toBe(false);
    expect(exportSub?.some((m) => m.label === "agent.copyContext")).toBe(false);
    expect(exportSub?.some((m) => m.label === "agent.copyAgentId")).toBe(false);

    const topbarItems = agentMenuItems(fakeApi, geminiAgent, { surface: "topbar" });
    for (const label of ["agent.copyAgentId", "agent.copyNativeSessionId", "sessions.copyUri"]) {
      expect(topbarItems.find((m) => m.label === label)?.run).toBeDefined();
    }

    const cdxItems = agentMenuItems(fakeApi, codexAgent);
    const cdxFork = cdxItems.find((m) => !("sep" in m) && m.label === "agent.fork");
    expect(cdxFork && !("sep" in cdxFork) && cdxFork.sub).toBe("agent.forkNativeSub");

    // Honest strategy & lineage helpers
    const mockT = ((k: string) => k) as unknown as Parameters<typeof forkStrategyLabel>[0];
    expect(forkStrategyLabel(mockT, geminiExec, geminiAgent)).toBe("agent.forkCarrySub");
    expect(forkStrategyLabel(mockT, codexExec, codexAgent)).toBe("agent.forkNativeSub");
    expect(forkLineageLabel(mockT, sampleAgent({ forkMode: "context_carry" }), "源")).toBe("agent.forkOfCarry");
    expect(forkLineageLabel(mockT, sampleAgent({ forkMode: "native" }), "源")).toBe("agent.forkOfNative");
  });

  it("persists and reloads context_bundle DraftMaterial cleanly", () => {
    const storageKey = `ramulus-ctx-draft-test-${Date.now()}`;
    window.localStorage.setItem(
      materialsStorageKey(storageKey),
      JSON.stringify({
        "new-agent:w-main": [
          {
            id: "cb-1",
            kind: "context_bundle",
            sourceAgentId: "a-wiki",
            sourceTitle: "完善仓库 Wiki 工作台",
            upToTurnId: "a-wiki-t2",
            upToTurnIndex: 2,
            turnCount: 2,
            preset: "standard",
            estimatedTokens: 1200,
            truncated: false,
            markdown: "# Snapshot",
          },
        ],
      }),
    );
    const loaded = loadPersistedMaterials(storageKey);
    expect(loaded["new-agent:w-main"]).toHaveLength(1);
    expect(loaded["new-agent:w-main"]?.[0]?.kind).toBe("context_bundle");
    window.localStorage.removeItem(materialsStorageKey(storageKey));
  });
});

describe("Conversation end-to-end: 5-group context menu, Find-in-chat, pre-send carry & handoff", () => {
  it("opens 5-group context menu on blank/message targets, honors Native Interaction Guard, and runs Find in chat", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open showcase conversation (a-wiki) explicitly and wait for user bubbles
    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() => expect(container.querySelector('.m.user[data-msg-turn-id="a-wiki-t1"]')).not.toBeNull());

    const msgEl = container.querySelector<HTMLElement>('.m.user[data-msg-turn-id="a-wiki-t1"]')!;
    const convEl = msgEl.closest<HTMLElement>(".conv")!;
    const expectedTurnId = msgEl.dataset.msgTurnId!;

    // 1. Blank area right-click -> condensed conversation menu (NO message items; Export/Copy & Split drill-ins)
    fireEvent.contextMenu(convEl, { clientX: 200, clientY: 200 });
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const blankMenu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(within(blankMenu).queryByText("复制此消息")).toBeNull();
    expect(within(blankMenu).getByText("交接给其他 Agent…")).toBeTruthy();
    expect(within(blankMenu).getByText("页内查找")).toBeTruthy();
    expect(within(blankMenu).getByText("快捷指令")).toBeTruthy();
    expect(within(blankMenu).getByText("关闭当前标签")).toBeTruthy();

    expect(within(blankMenu).getByText("查看详细上下文")).toBeTruthy();
    expect(within(blankMenu).getByText("复制上下文")).toBeTruthy();
    for (const name of ["复制 Agent ID", "复制原生会话 ID", "复制 ramulus:// URI"]) {
      expect(within(blankMenu).getByRole("menuitem", { name }).hasAttribute("aria-haspopup")).toBe(false);
    }

    // Drill into Export submenu -> 4 pure export formats, then step back cleanly with Escape
    fireEvent.click(within(blankMenu).getByRole("menuitem", { name: "导出对话" }));
    expect(within(blankMenu).getByText("Markdown (.md)")).toBeTruthy();
    expect(within(blankMenu).queryByText("复制原生会话 ID")).toBeNull();
    expect(within(blankMenu).queryByText("复制上下文")).toBeNull();
    expect(within(blankMenu).queryByText("复制 Agent ID")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(blankMenu).getByRole("menuitem", { name: "导出对话" })).toBeTruthy();

    // Drill into Split submenu -> Split right & Split down, then return via back button
    fireEvent.click(within(blankMenu).getByRole("menuitem", { name: "分屏" }));
    expect(within(blankMenu).getByText("向右分屏")).toBeTruthy();
    expect(within(blankMenu).getByText("向下分屏")).toBeTruthy();
    fireEvent.click(within(blankMenu).getByRole("button", { name: "返回" }));

    // Clicking "Find in chat" opens the floating findbar
    fireEvent.click(within(blankMenu).getByText("页内查找"));
    await waitFor(() => expect(container.querySelector(".conv-findbar")).not.toBeNull());

    const findInput = container.querySelector<HTMLInputElement>(".conv-findbar-input")!;
    fireEvent.change(findInput, { target: { value: "Wiki" } });
    await waitFor(() => expect(container.querySelector(".conv-findbar-count")?.textContent).toMatch(/\d+ \/ \d+/));
    expect(container.querySelector('[data-find-hit="active"]')).not.toBeNull();

    // Press Escape to close findbar
    fireEvent.keyDown(findInput, { key: "Escape" });
    await waitFor(() => expect(container.querySelector(".conv-findbar")).toBeNull());

    // 2. Native Interaction Guard: right-click inside composer textarea yields to native menu
    const composerInput = await screen.findByRole("textbox", { name: "消息输入" });
    const composerEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 500,
    });
    composerInput.dispatchEvent(composerEvent);
    expect(composerEvent.defaultPrevented).toBe(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();

    // 3. Native Interaction Guard: non-empty text selection yields to native menu
    const selSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => "selected prose text",
    } as unknown as Selection);
    const selEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200 });
    msgEl.dispatchEvent(selEvent);
    expect(selEvent.defaultPrevented).toBe(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    selSpy.mockRestore();

    // A touch contextmenu can arrive before the browser establishes its selection.
    const previousInput = getInputModality();
    const init = { bubbles: true, cancelable: true, button: 2 };
    try {
      const bubble = msgEl.querySelector(".bubble")!;
      const reply = convEl.querySelector(".m.prose .prose-a")!;
      expect(fireEvent(bubble, new PointerEvent("contextmenu", { ...init, pointerType: "touch" }))).toBe(true);
      expect(fireEvent(reply, new PointerEvent("contextmenu", { ...init, pointerType: "pen" }))).toBe(true);
      setInputModalityForTest({ lastInput: "touch" });
      expect(fireEvent(reply, new MouseEvent("contextmenu", init))).toBe(true);
      expect(document.querySelector('[role="menu"]')).toBeNull();

      // An explicit mouse right-click still works on a hybrid device.
      fireEvent(bubble, new PointerEvent("contextmenu", { ...init, pointerType: "mouse", clientX: 220, clientY: 180 }));
    } finally {
      setInputModalityForTest(previousInput);
    }
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const msgMenu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(within(msgMenu).getByText("复制此消息")).toBeTruthy();
    expect(within(msgMenu).getByText("复制 Agent ID")).toBeTruthy();
    expect(within(msgMenu).getByText("复制 ramulus:// URI")).toBeTruthy();
    expect(within(msgMenu).getByText("复制原生会话 ID")).toBeTruthy();
    expect(within(msgMenu).getByText("复制截至此处上下文")).toBeTruthy();
    expect(within(msgMenu).getByRole("menuitem", { name: "对话操作" })).toBeTruthy();
    expect(within(msgMenu).queryByText("关闭当前标签")).toBeNull();
    fireEvent.click(within(msgMenu).getByText("从此处分叉"));

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.fork",
        expect.objectContaining({ agentId: "a-wiki", fromTurnId: expectedTurnId }),
        expect.any(String),
      ),
    );

    store.stop();
    client.dispose();
  });

  it("renders unstarted context_carry fork with CarriedContextCard (not EmptyState) and supports hand-off ContextBundleChip into NewAgent", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const bundleSpy = vi.spyOn(client, "readAgentContextBundle");
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open showcase unstarted context-carried fork from sidebar
    const carryRow = await screen.findByText("Wiki 架构对比 · 携上下文分支");
    fireEvent.click(carryRow);

    await waitFor(() => expect(container.querySelector(".ctx-card")).not.toBeNull());
    expect(screen.getByText("继承的对话上下文")).toBeTruthy();
    expect(screen.getByText("待随首轮消息注入")).toBeTruthy();
    const carryConv = container.querySelector(".ctx-card")!.closest<HTMLElement>(".conv")!;
    // Should NOT show EmptyState!
    expect(carryConv.querySelector(".empty")).toBeNull();

    // Right-click on the active thread and choose "交接给其他 Agent…" to attach a ContextBundleChip in a NewAgent draft
    fireEvent.contextMenu(carryConv, { clientX: 200, clientY: 200 });
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    fireEvent.click(within(document.querySelector<HTMLElement>('[role="menu"]')!).getByText("交接给其他 Agent…"));

    await waitFor(() => expect(bundleSpy).toHaveBeenCalled());
    await waitFor(() => expect(container.querySelector(".draft-material.is-context-bundle")).not.toBeNull());

    // Open ContextBundleChip popover and switch preset to Compact (re-fetches bundle live)
    fireEvent.click(container.querySelector(".ctx-bundle-open")!);
    await waitFor(() => expect(document.querySelector(".pop.ctx-bundle-pop")).not.toBeNull());
    const pop = document.querySelector<HTMLElement>(".pop.ctx-bundle-pop")!;
    fireEvent.click(within(pop).getByRole("button", { name: "精简" }));
    await waitFor(() =>
      expect(bundleSpy).toHaveBeenCalledWith("a-fork-carry", expect.objectContaining({ preset: "compact" })),
    );

    // Submit NewAgent prompt and verify carriedContext is sent cleanly without duplicating markdown into text
    const inputs = await screen.findAllByRole("textbox", { name: "消息输入" });
    const draftInput = inputs.at(-1)!;
    fireEvent(draftInput, new CustomEvent("ramulus:set-value", { detail: "请按精简上下文继续评审" }));
    const sendBtns = screen.getAllByRole("button", { name: "发送" });
    fireEvent.click(sendBtns.at(-1)!);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.create",
        expect.objectContaining({
          text: "请按精简上下文继续评审",
          carriedContext: expect.objectContaining({
            sourceAgentId: "a-fork-carry",
            preset: "compact",
          }),
        }),
        expect.any(String),
      ),
    );

    store.stop();
    client.dispose();
  });

  it("allows pre-send executor switching and carried-context preset updates on unstarted context_carry fork, then locks on first send", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByText("Wiki 架构对比 · 携上下文分支"));
    await waitFor(() => expect(container.querySelector('.ctx-card[data-status="pending"]')).not.toBeNull());
    const carryConv = container.querySelector('.ctx-card[data-status="pending"]')!.closest<HTMLElement>(".conv")!;

    // Pre-send executor switch: Codex -> Claude Code via unlocked ExecChip
    const execChip = carryConv.querySelector<HTMLButtonElement>(".chip.prof")!;
    expect(execChip).not.toBeNull();
    fireEvent.click(execChip);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    fireEvent.click(within(document.querySelector<HTMLElement>('[role="menu"]')!).getByText("Claude Code"));

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.configure",
        expect.objectContaining({ agentId: "a-fork-carry", executor: "claude" }),
        expect.any(String),
      ),
    );

    // Pre-send preset switch directly on CarriedContextCard
    const card = carryConv.querySelector<HTMLElement>(".ctx-card")!;
    fireEvent.click(within(card).getByRole("button", { name: "精简" }));
    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.carriedContext.update",
        expect.objectContaining({ agentId: "a-fork-carry", preset: "compact" }),
        expect.any(String),
      ),
    );

    // First send flips CarriedContextCard to injected and removes pending edit controls
    const input = within(carryConv).getByRole("textbox", { name: "消息输入" });
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "请开始第一轮方案对比" }));
    fireEvent.click(within(carryConv).getByRole("button", { name: "发送" }));

    await waitFor(() => expect(carryConv.querySelector('.ctx-card[data-status="injected"]')).not.toBeNull());
    expect(
      within(carryConv.querySelector<HTMLElement>(".ctx-card")!).queryByRole("button", { name: "编辑" }),
    ).toBeNull();

    store.stop();
    client.dispose();
  });

  it("renders sidebar ghost fork row, source pulse, floating conversation fork capsule, and turn highlight while agent.fork is in flight", async () => {
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    let resolveFork!: () => void;
    const forkGate = new Promise<void>((resolve) => {
      resolveFork = resolve;
    });
    const delayedClient = {
      ...baseClient,
      async command(type: string, payload: unknown, idempotencyKey?: string) {
        if (type === "agent.fork") {
          await forkGate;
        }
        return baseClient.command(type as never, payload as never, idempotencyKey as never);
      },
    } as typeof baseClient;

    const store = createHostStore(delayedClient, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open the idle Codex agent (a-fork)
    const snap = await baseClient.snapshot();
    const forkAgent = snap.agents.find((a) => a.id === "a-fork")!;
    fireEvent.click(await screen.findByText(forkAgent.title));
    await waitFor(() => expect(container.querySelector(".m.prose[data-msg-turn-id]")).not.toBeNull());

    // Trigger inline turn fork button
    const forkBtn = container.querySelector<HTMLButtonElement>(
      '.turn-foot button[aria-label="Fork conversation here"], .turn-foot button[aria-label="从此处分叉对话"]',
    )!;
    expect(forkBtn).not.toBeNull();
    fireEvent.click(forkBtn);

    // While in flight: sidebar ghost fork row, source pulse, conversation floating capsule, and turn highlight all appear immediately!
    await waitFor(() => {
      expect(container.querySelector(".row.agent.is-forking")).not.toBeNull();
      expect(container.querySelector(".row.agent.is-forking-source")).not.toBeNull();
      expect(container.querySelector(".conv-fork-dock .conv-fork-pill")).not.toBeNull();
      expect(container.querySelector('[data-forking-turn="true"]')).not.toBeNull();
    });

    // Resolve fork -> ghost row and floating capsule clear cleanly, and newly forked row receives arrival highlight.
    resolveFork();
    await waitFor(() => {
      expect(container.querySelector(".row.agent.is-forking")).toBeNull();
      expect(container.querySelector(".conv-fork-dock")).toBeNull();
      expect(container.querySelector(".row.agent.is-fresh-fork")).not.toBeNull();
    });

    store.stop();
    baseClient.dispose();
  });
});
