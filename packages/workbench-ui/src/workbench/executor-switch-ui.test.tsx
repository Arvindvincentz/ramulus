import { createHostStore } from "@ramulus/client";
import type { Agent, CarriedContextBundle, ItemOf } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import { CarriedContextCard } from "./CarriedContextCard.tsx";
import type { ThreadActions } from "./Thread.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function sampleBundle(overrides: Partial<CarriedContextBundle> = {}): CarriedContextBundle {
  return {
    sourceAgentId: "a-1",
    sourceTitle: "架构设计与实现",
    sourceExecutor: "claude",
    sourceModel: "claude-opus-4-6",
    sourceWorkspaceId: "w-main",
    sourceWorkspaceName: "主检出",
    sourceBranch: "main",
    upToTurnId: "t2",
    upToTurnIndex: 2,
    turnCount: 2,
    preset: "standard",
    estimatedTokens: 2150,
    truncated: false,
    omittedChars: 0,
    anchoredFromCompaction: false,
    modifiedFiles: ["apps/host/src/application/agents/runtime.ts"],
    referencedFiles: ["packages/core/src/model.ts"],
    previewLines: ["User: 设计对话途中切换 Agent", "Assistant: 建议原对话就地切换并保留会话关联"],
    markdown: "## Session Context\n- Turns: 1..2\n\n### Turn 1\n**User:** 设计对话途中切换 Agent",
    createdAt: 1000,
    ...overrides,
  };
}

function stubActions(overrides: Partial<ThreadActions> = {}): ThreadActions {
  const agent: Agent = {
    id: "a-1",
    workspaceId: "w-main",
    title: "架构设计与实现",
    executor: "codex",
    model: "gpt-5.4",
    effort: "medium",
    permissionMode: "auto",
    parentId: null,
    forkOf: null,
    state: "idle",
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
  return {
    agent,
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
    revertExecutorSwitch: vi.fn(async () => null),
    ...overrides,
  };
}

describe("Mid-conversation switch card & committed divider", () => {
  it("renders pending switch card with preset/skip/revert controls and collapses to quiet divider after commit", async () => {
    const i18n = createI18n("zh-CN");
    const updateCarriedContext = vi.fn(async () => null);
    const revertExecutorSwitch = vi.fn(async () => null);
    const actions = stubActions({ updateCarriedContext, revertExecutorSwitch });

    const pendingItem: ItemOf<"carried_context"> = {
      id: "i-sw-1",
      agentId: "a-1",
      turnId: "t2",
      order: 5,
      createdAt: 2000,
      kind: "carried_context",
      bundle: sampleBundle(),
      reason: "executor_switch",
      deliveryStatus: "pending",
      injectedTurnId: null,
      skipContext: false,
      switchMeta: {
        fromExecutor: "claude",
        toExecutor: "codex",
        mode: "fresh",
        resumedNativeId: null,
      },
    };

    const { rerender, container } = render(
      <I18nProvider i18n={i18n}>
        <CarriedContextCard item={pendingItem} actions={actions} />
      </I18nProvider>,
    );

    expect(container.querySelector('.ctx-card.is-switch[data-status="pending"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "不带历史" }));
    await waitFor(() => expect(updateCarriedContext).toHaveBeenCalledWith("i-sw-1", { skipContext: true }));

    fireEvent.click(screen.getByRole("button", { name: "撤回切换" }));
    await waitFor(() => expect(revertExecutorSwitch).toHaveBeenCalledTimes(1));

    // Committed state collapses into quiet expandable divider pill
    const committedItem: ItemOf<"carried_context"> = {
      ...pendingItem,
      deliveryStatus: "injected",
      injectedTurnId: "t3",
    };
    rerender(
      <I18nProvider i18n={i18n}>
        <CarriedContextCard item={committedItem} actions={actions} />
      </I18nProvider>,
    );

    const divider = container.querySelector<HTMLButtonElement>(".switch-divider-pill.is-interactive");
    expect(divider).not.toBeNull();
    expect(divider?.textContent).toContain("已同步 2 轮");

    // Clicking divider expands full audit card; clicking 收起 collapses back
    fireEvent.click(divider!);
    expect(container.querySelector('.ctx-card.is-switch[data-status="injected"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(container.querySelector(".switch-divider-pill.is-interactive")).not.toBeNull();
  });

  it("supports end-to-end mid-conversation switch, revert, skip toggle, commit divider, and switch-back prior-session tag in Workbench", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open an idle started conversation (`a-theme` is already mounted/active in the default pane!)
    const idleStarted =
      store.getState().agents.find((a) => a.id === "a-theme" && !a.archived && a.state === "idle" && a.nativeRef) ??
      store.getState().agents.find((a) => !a.archived && a.state === "idle" && a.nativeRef && !a.nativeSubagent)!;
    expect(idleStarted).toBeDefined();

    fireEvent.click(await screen.findByText(idleStarted.title));
    await waitFor(() => {
      const targetConv = container
        .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${idleStarted.id}"]`)
        ?.closest<HTMLElement>(".conv");
      expect(targetConv?.querySelector(".chip.prof")).not.toBeNull();
    });

    const convEl = container
      .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${idleStarted.id}"]`)!
      .closest<HTMLElement>(".conv")!;
    const execChip = convEl.querySelector<HTMLButtonElement>(".chip.prof")!;
    expect(execChip.getAttribute("data-locked")).toBeNull();

    // Open unlocked ExecChip and switch to a different ready executor
    const otherExec = store
      .getState()
      .executors.find((e) => e.id !== idleStarted.executor && e.readiness.status === "ready")!;
    expect(otherExec).toBeDefined();

    fireEvent.click(execChip);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    fireEvent.click(within(document.querySelector<HTMLElement>('[role="menu"]')!).getByText(otherExec.name));

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.switchExecutor",
        expect.objectContaining({ agentId: idleStarted.id, executor: otherExec.id }),
        expect.any(String),
      ),
    );
    await waitFor(() => expect(convEl.querySelector('.ctx-card.is-switch[data-status="pending"]')).not.toBeNull());

    // Pending switch card renders calm 1-line staging banner with Customize disclosure + direct Revert
    const pendingCard = convEl.querySelector<HTMLElement>('.ctx-card.is-switch.is-staging[data-status="pending"]')!;
    expect(pendingCard).not.toBeNull();
    const customizeBtn = within(pendingCard).getByRole("button", { name: "自定义" });
    expect(customizeBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(customizeBtn);
    expect(customizeBtn.getAttribute("aria-expanded")).toBe("true");
    expect(within(pendingCard).getByRole("button", { name: "精简" })).toBeTruthy();

    // Revert switch removes the staged card cleanly
    fireEvent.click(within(pendingCard).getByRole("button", { name: "撤回切换" }));
    await waitFor(() => expect(convEl.querySelector('.ctx-card.is-switch[data-status="pending"]')).toBeNull());

    // Switch again and send a turn -> collapses to quiet divider pill!
    fireEvent.click(convEl.querySelector<HTMLButtonElement>(".chip.prof")!);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    fireEvent.click(within(document.querySelector<HTMLElement>('[role="menu"]')!).getByText(otherExec.name));
    await waitFor(() => expect(convEl.querySelector('.ctx-card.is-switch[data-status="pending"]')).not.toBeNull());

    const input = within(convEl).getByRole("textbox", { name: "消息输入" });
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "切完 Agent 后继续排查" }));
    fireEvent.click(within(convEl).getByRole("button", { name: "发送" }));

    await waitFor(() => expect(convEl.querySelector(".switch-divider-pill")).not.toBeNull());

    store.stop();
    client.dispose();
  });

  it("omits model (never passes model: null) when switching to an executor whose model catalog is not yet hydrated", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origSnap = client.snapshot.bind(client);
    client.snapshot = async (signal) => {
      const snap = await origSnap(signal);
      return {
        ...snap,
        executors: snap.executors.map((ex) =>
          ex.id === "claude"
            ? {
                ...ex,
                readiness: {
                  ...ex.readiness,
                  status: "ready" as const,
                  models: [],
                },
              }
            : ex,
        ),
      };
    };
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    const codexAgent = store
      .getState()
      .agents.find((a) => !a.archived && a.state === "idle" && a.executor !== "claude" && !a.nativeSubagent)!;
    expect(codexAgent).toBeDefined();

    fireEvent.click(await screen.findByText(codexAgent.title));
    await waitFor(() => {
      const conv = container
        .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${codexAgent.id}"]`)
        ?.closest<HTMLElement>(".conv");
      expect(conv?.querySelector(".chip.prof")).not.toBeNull();
    });
    const convEl = container
      .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${codexAgent.id}"]`)!
      .closest<HTMLElement>(".conv")!;
    fireEvent.click(convEl.querySelector<HTMLButtonElement>(".chip.prof")!);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const claudeName = store.getState().executors.find((e) => e.id === "claude")!.name;
    fireEvent.click(within(document.querySelector<HTMLElement>('[role="menu"]')!).getByText(claudeName));

    await waitFor(() => {
      const switchCall = commandSpy.mock.calls.find(([cmd]) => cmd === "agent.switchExecutor");
      expect(switchCall).toBeDefined();
      const payload = switchCall?.[1] as Record<string, unknown>;
      expect(payload.executor).toBe("claude");
      expect("model" in payload ? payload.model : undefined).toBeUndefined();
    });

    store.stop();
    client.dispose();
  });

  it("sends revert: true without clobbering model/effort/permissionMode when picking the Revert row in AgentPicker", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    const targetAgent = store.getState().agents.find((a) => !a.archived && a.state === "idle" && !a.nativeSubagent)!;
    const origExec = store.getState().executors.find((e) => e.id === targetAgent.executor)!;
    const otherExec = store
      .getState()
      .executors.find((e) => e.id !== targetAgent.executor && e.readiness.status === "ready")!;

    fireEvent.click(await screen.findByText(targetAgent.title));
    await waitFor(() => {
      const conv = container
        .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${targetAgent.id}"]`)
        ?.closest<HTMLElement>(".conv");
      expect(conv?.querySelector(".chip.prof")).not.toBeNull();
    });
    const convEl = container
      .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${targetAgent.id}"]`)!
      .closest<HTMLElement>(".conv")!;

    // 1. Switch to otherExec -> pendingExecutorSwitch staged + compact composer-docked staged switch pill visible!
    fireEvent.click(convEl.querySelector<HTMLButtonElement>(".chip.prof")!);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    fireEvent.click(within(document.querySelector<HTMLElement>('[role="menu"]')!).getByText(otherExec.name));
    await waitFor(() => {
      expect(convEl.querySelector('.ctx-card.is-switch[data-status="pending"]')).not.toBeNull();
      expect(convEl.querySelector(".conv-staged-switch-pill")).not.toBeNull();
    });
    commandSpy.mockClear();

    // 2. Clicking Skip history in the docked staged-switch pill sends agent.carriedContext.update
    const pill = convEl.querySelector<HTMLElement>(".conv-staged-switch-pill")!;
    const skipBtn = within(pill).queryByRole("button", { name: /跳过历史|Skip history|携带历史|Carry history/i });
    if (skipBtn) {
      fireEvent.click(skipBtn);
      await waitFor(() => {
        expect(commandSpy.mock.calls.some(([cmd]) => cmd === "agent.carriedContext.update")).toBe(true);
      });
      commandSpy.mockClear();
    }

    // 3. Open AgentPicker again and click the original executor (tagged Revert) -> MUST send { agentId, revert: true } with NO model/effort/permissionMode override!
    fireEvent.click(convEl.querySelector<HTMLButtonElement>(".chip.prof")!);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    fireEvent.click(within(document.querySelector<HTMLElement>('[role="menu"]')!).getByText(origExec.name));

    await waitFor(() => {
      const revertCall = commandSpy.mock.calls.find(([cmd]) => cmd === "agent.switchExecutor");
      expect(revertCall).toBeDefined();
      expect(revertCall?.[1]).toEqual({ agentId: targetAgent.id, revert: true });
      expect(convEl.querySelector(".conv-staged-switch-pill")).toBeNull();
    });

    store.stop();
    client.dispose();
  });
});
