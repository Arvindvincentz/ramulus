import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHostStore, type HostDirectory, type HostSourceSummary } from "@ramulus/client";
import type { Agent, HostCapacitySnapshot } from "@ramulus/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { formatWorkspacePath, indexAgents, workspaceSignals } from "../model/tree.ts";
import { webPlatform } from "../platform.ts";
import { getInputModality, setInputModalityForTest } from "../shell/environment.ts";
import { chooseDestinationMenuItem, selectWorktrees } from "../shell/navigation.test-support.ts";
import { buildRowRails } from "../shell/rails.ts";
import { Workbench } from "../Workbench.tsx";
// Compile the destinations before timing the cross-destination interaction.
import "../destinations/LibraryViews.tsx";
import "../destinations/SpecViews.tsx";

afterEach(() => cleanup());

function makeAgent(overrides: Partial<Agent> & Pick<Agent, "id" | "title">): Agent {
  return {
    workspaceId: "w-1",
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "ask",
    state: "idle",
    parentId: null,
    forkOf: null,
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

describe("sidebar tree model", () => {
  it("defaults to created order and supports recent, attention, created, name and settled recent maps while keeping pinned items first", () => {
    const list: Agent[] = [
      makeAgent({ id: "a", title: "Charlie", createdAt: 10, updatedAt: 500, state: "idle" }),
      makeAgent({ id: "b", title: "Alpha", createdAt: 30, updatedAt: 200, state: "waiting", attention: "approval" }),
      makeAgent({ id: "c", title: "Bravo", createdAt: 20, updatedAt: 100, pinned: true, state: "done" }),
      makeAgent({ id: "d", title: "Delta", createdAt: 40, updatedAt: 300, state: "running" }),
    ];

    // Default sort is newest created first (with pinned first)
    expect(
      indexAgents(list)
        .roots.get("w-1")
        ?.map((x) => x.id),
    ).toEqual(["c", "d", "b", "a"]);
    expect(
      indexAgents(list, "recent")
        .roots.get("w-1")
        ?.map((x) => x.id),
    ).toEqual(["c", "a", "d", "b"]);
    // Settled recent timestamp map overrides live updatedAt for calm recent ranking
    expect(
      indexAgents(
        list,
        "recent",
        undefined,
        new Map([
          ["a", 150],
          ["b", 400],
          ["d", 250],
        ]),
      )
        .roots.get("w-1")
        ?.map((x) => x.id),
    ).toEqual(["c", "b", "d", "a"]);
    expect(
      indexAgents(list, "attention")
        .roots.get("w-1")
        ?.map((x) => x.id),
    ).toEqual(["c", "b", "d", "a"]);
    expect(
      indexAgents(list, "created")
        .roots.get("w-1")
        ?.map((x) => x.id),
    ).toEqual(["c", "d", "b", "a"]);
    expect(
      indexAgents(list, "name")
        .roots.get("w-1")
        ?.map((x) => x.id),
    ).toEqual(["c", "b", "a", "d"]);
  });

  it("keeps active agents ahead of archived agents regardless of pinned status or recency", () => {
    const list: Agent[] = [
      makeAgent({ id: "arch-pin", title: "Archived Pinned", pinned: true, archived: true, updatedAt: 999 }),
      makeAgent({ id: "active", title: "Active", archived: false, updatedAt: 100 }),
    ];
    expect(
      indexAgents(list, "recent")
        .roots.get("w-1")
        ?.map((x) => x.id),
    ).toEqual(["active", "arch-pin"]);
  });

  it("compacts OS home paths cleanly for workspace captions", () => {
    expect(formatWorkspacePath("/Users/dev/Ramulus")).toBe("~/Ramulus");
    expect(formatWorkspacePath("/Users/dev/dev/ramulus")).toBe("~/dev/ramulus");
    expect(formatWorkspacePath("/Users/dev/dev/work/deep/ramulus")).toBe("~/…/ramulus");
    expect(formatWorkspacePath("/home/dev/dev/ramulus")).toBe("~/dev/ramulus");
    expect(formatWorkspacePath("/srv/ramulus")).toBe("/srv/ramulus");
    expect(formatWorkspacePath("/var/lib/ci/builds/ramulus")).toBe("…/builds/ramulus");
  });

  it("aggregates attention and running signals across descendants while skipping archived agents", () => {
    const idx = indexAgents([
      makeAgent({ id: "root", title: "Root", state: "idle" }),
      makeAgent({ id: "kid1", title: "Kid 1", parentId: "root", state: "running" }),
      makeAgent({ id: "kid2", title: "Kid 2", parentId: "root", state: "waiting", attention: "question" }),
      makeAgent({ id: "arch", title: "Archived", state: "failed", archived: true }),
    ]);
    expect(workspaceSignals(idx, "w-1")).toEqual({ attention: 1, running: 1 });
  });

  it("propagates descendantAttention, workspaceSignals, and parent resolution across cross-worktree assignments", async () => {
    const { descendantAttention, resolveParentAgentId } = await import("../model/tree.ts");
    const supervisor = makeAgent({ id: "sup", workspaceId: "w-main", title: "Supervisor", state: "idle" });
    const wtWorker = makeAgent({
      id: "wt-1",
      workspaceId: "w-wt",
      parentId: null,
      title: "Worktree Worker",
      state: "waiting",
      attention: "approval",
    });
    const completedWorker = makeAgent({
      id: "wt-2",
      workspaceId: "w-wt2",
      parentId: null,
      title: "Done Worker",
      state: "idle",
      unread: true,
    });
    const assignments = [
      {
        id: "asgn-1",
        coordinationId: "coord-1",
        suiteName: null,
        suiteDigest: null,
        runId: null,
        hasExplicitReport: false,
        dispatchCommandId: null,
        rootAgent: { hostId: "local", dataEpoch: "e1", workspaceId: "w-main", agentId: "sup" },
        parentAssignmentId: null,
        fromAgent: { hostId: "local", dataEpoch: "e1", workspaceId: "w-main", agentId: "sup" },
        toAgent: { hostId: "local", dataEpoch: "e1", workspaceId: "w-wt", agentId: "wt-1" },
        targetWorkspaceId: "w-wt",
        targetHostId: "local",
        scope: "sibling-worktree" as const,
        depth: 1,
        title: "Fix in worktree",
        profile: "worker",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto" as const,
        status: "running" as const,
        dependsOn: [],
        gate: "auto" as const,
        gateApprovedAt: null,
        context: {
          objective: "Fix",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
        latestReportId: null,
        reason: null,
        createdAt: 1,
        updatedAt: 1,
        completedAt: null,
      },
      {
        id: "asgn-2",
        coordinationId: "coord-1",
        suiteName: null,
        suiteDigest: null,
        runId: null,
        hasExplicitReport: false,
        dispatchCommandId: null,
        rootAgent: { hostId: "local", dataEpoch: "e1", workspaceId: "w-main", agentId: "sup" },
        parentAssignmentId: null,
        fromAgent: { hostId: "local", dataEpoch: "e1", workspaceId: "w-main", agentId: "sup" },
        toAgent: { hostId: "local", dataEpoch: "e1", workspaceId: "w-wt2", agentId: "wt-2" },
        targetWorkspaceId: "w-wt2",
        targetHostId: "local",
        scope: "sibling-worktree" as const,
        depth: 1,
        title: "Completed work",
        profile: "worker",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto" as const,
        status: "completed" as const,
        dependsOn: [],
        gate: "auto" as const,
        gateApprovedAt: null,
        context: {
          objective: "Done",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
        latestReportId: null,
        reason: null,
        createdAt: 2,
        updatedAt: 2,
        completedAt: 3,
      },
    ];
    const idx = indexAgents([supervisor, wtWorker, completedWorker], "attention", undefined, undefined, assignments);
    expect(descendantAttention(idx, "sup")).toBe(1);
    expect(workspaceSignals(idx, "w-main")).toEqual({ attention: 1, running: 0 });
    expect(resolveParentAgentId(wtWorker, assignments)).toBe("sup");
  });

  it("builds nested connector rails with active path lighting and ancestor through-guides", () => {
    const wsRails = buildRowRails({
      d: 1,
      hasNextSibling: false,
      isSelfOnPath: false,
      isAboveActiveSibling: false,
      hasExpandedChildren: true,
      childrenContainActive: true,
      ancestors: [],
    });
    expect(wsRails).toEqual([{ cls: "guide stem", g: 2, path: true }]);

    const midRails = buildRowRails({
      d: 2,
      hasNextSibling: true,
      isSelfOnPath: true,
      isAboveActiveSibling: false,
      hasExpandedChildren: true,
      childrenContainActive: true,
      ancestors: [],
    });
    expect(midRails).toEqual([
      { cls: "elbow mid", g: 2, path: true },
      { cls: "guide up", g: 2, path: true },
      { cls: "guide tail", g: 2, path: false },
      { cls: "guide stem", g: 3, path: true },
    ]);

    const childRails = buildRowRails({
      d: 3,
      hasNextSibling: false,
      isSelfOnPath: true,
      isAboveActiveSibling: false,
      hasExpandedChildren: false,
      childrenContainActive: false,
      ancestors: [{ g: 2, path: false }],
    });
    expect(childRails).toEqual([
      { cls: "guide", g: 2, path: false },
      { cls: "elbow end", g: 3, path: true },
      { cls: "guide up end", g: 3, path: true },
    ]);
  });
});

describe("rebuilt destination sidebars", () => {
  it("shows the checked view without focusing another row on a pointer click and keeps keyboard navigation", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const trigger = await screen.findByRole("button", { name: "工作台视图 · 对话" });
      trigger.focus();
      fireEvent.click(trigger, { detail: 1 });
      const views = await screen.findAllByRole("menuitemradio");
      expect(views.map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false"]);
      expect(document.activeElement).toBe(trigger);
      fireEvent.click(trigger, { detail: 1 });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");

      fireEvent.click(trigger, { detail: 0 });
      const [threads, worktrees] = await screen.findAllByRole("menuitemradio");
      expect(document.activeElement).toBe(threads);
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(worktrees);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(document.activeElement).toBe(trigger);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("shows the same roots across projects, preserves the selected panel and returns from a temporary reveal", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const sidebar = await screen.findByRole("button", { name: "工作台视图 · 对话" });
      fireEvent.click(sidebar);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /^工作树/ }));
      expect(document.querySelector(".sb-proj-head .sb-seg")).toBeNull();
      const row = (node: string) => document.querySelector<HTMLElement>(`[data-node="${node}"]`)!;
      await waitFor(() => expect(row("a:a-review")).toBeTruthy());
      expect(row("a:a-review").querySelector(".sb-agent-location")).toBeNull();
      const rootIds = () =>
        [...document.querySelectorAll<HTMLElement>(".sb-agent-node > .row.agent")]
          .filter((el) => !el.parentElement?.parentElement?.closest(".sb-agent-node"))
          .map((el) => el.dataset.node)
          .sort();
      const expected = rootIds();
      expect(expected).toContain("a:a-review");
      fireEvent.click(row("a:a-review"));
      const panel = () => document.querySelector('[data-tab-panel="agent:a-review"]');
      await waitFor(() => expect(panel()).toBeTruthy());
      const before = panel();
      expect(screen.queryByRole("button", { name: "在对话中定位" })).toBeNull();
      expect(document.querySelector(".tabs .conversation-locate")).toBeNull();
      fireEvent.click(row("w:w-renderer"));
      expect(row("w:w-renderer").getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(sidebar);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /^对话/ }));
      expect(rootIds()).toEqual(expected);
      expect(row("w:w-main")).toBeNull();
      expect(row("a:a-review").getAttribute("aria-current")).toBeTruthy();
      expect(row("a:a-review").querySelector(".sb-agent-location")).toBeNull();
      expect(row("a:a-wiki").querySelector(".sb-agent-location")?.textContent).toBe("main");
      expect(panel()).toBe(before);
      fireEvent.click(await screen.findByRole("button", { name: "在工作树中定位" }));
      expect(row("w:w-main")).toBeTruthy();
      expect(row("w:w-renderer").getAttribute("aria-expanded")).toBe("true");
      expect(row("a:a-review").getAttribute("aria-current")).toBe("true");
      fireEvent.click(row("w:w-renderer"));
      expect(row("w:w-renderer").getAttribute("aria-expanded")).toBe("false");
      expect(panel()).toBe(before);
      fireEvent.click(screen.getByRole("button", { name: "回到对话视图" }));
      expect(row("w:w-main")).toBeNull();
      expect(panel()).toBe(before);
      expect(sidebar.getAttribute("data-view")).toBe("threads");
    } finally {
      store.stop();
      client.dispose();
    }
  });
  it("keeps touch thread actions beside the title and targets the pressed row without selecting it", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const input = getInputModality();
    try {
      setInputModalityForTest({ primaryPointer: "coarse", canHover: false });
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await screen.findByRole("button", { name: "工作台视图 · 对话" });
      const row = await screen.findByRole("treeitem", { name: /^审阅渲染器订阅清理/ });
      const active = () => document.querySelector(".conversation-heading")?.textContent;
      await waitFor(() => expect(active()).toBeTruthy());
      const before = active();
      expect(row.classList.contains("sb-thread-inline")).toBe(true);
      const archive = within(row).getByRole("button", { name: "归档" });
      expect(archive.dataset.tip).toContain("会先停止");
      expect(archive.nextElementSibling?.getAttribute("aria-haspopup")).toBe("menu");
      expect(document.querySelector(".sb-thread-inline .lbl .s time")).toBeTruthy();
      const expanded = row.getAttribute("aria-expanded");
      fireEvent.keyDown(row, { key: "F10", shiftKey: true });
      expect((await screen.findByRole("menu")).textContent).toContain("a-review");
      expect(row.dataset.contextMenuOpen).toBe("true");
      expect(row.getAttribute("aria-expanded")).toBe(expanded);
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(row.dataset.contextMenuOpen).toBeUndefined());
      fireEvent.click(archive);
      await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-review")?.archived).toBe(true));
      expect(active()).toBe(before);
    } finally {
      store.stop();
      client.dispose();
      setInputModalityForTest(input);
    }
  });

  it("gives the thread title a context menu distinct from its open conversation list", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await screen.findByRole("button", { name: "工作台视图 · 对话" });
      fireEvent.click(await screen.findByRole("treeitem", { name: /^审阅渲染器订阅清理/ }));
      const heading = await waitFor(() => {
        const button = document.querySelector<HTMLButtonElement>(".conversation-heading");
        expect(button?.textContent).toContain("审阅渲染器订阅清理");
        return button!;
      });
      fireEvent.pointerDown(heading, { pointerType: "mouse", button: 2 });
      fireEvent.contextMenu(heading, { button: 2, clientX: 400, clientY: 55 });
      const menu = await screen.findByRole("menu");
      expect(menu.textContent).toContain("a-review");
      expect(menu.textContent).toContain("归档");
      expect(menu.textContent).not.toContain("复核主题预设对比度");
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      fireEvent.click(heading);
      expect((await screen.findByRole("menu")).textContent).toContain("审阅渲染器订阅清理");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("previews projects, workspaces and sessions with status counts and readable model labels", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await client.snapshot();
    const executor = "%5B%22demo%22%2C%22epoch%22%2Cnull%5D~claude";
    const agents = snapshot.agents.map((a) => (a.id === "a-review" ? { ...a, executor, effort: "high" } : a));
    const executors = snapshot.executors.map((e) => (e.id === "claude" ? { ...e, id: executor } : e));
    vi.spyOn(client, "snapshot").mockResolvedValue({ ...snapshot, agents, executors });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      await screen.findByRole("treeitem", { name: /^主检出，Ramulus/ });
      vi.useFakeTimers();
      const peek = async (node: string) => {
        const row = document.querySelector<HTMLElement>(`[data-node="${node}"]`)!;
        fireEvent.pointerEnter(row, { pointerType: "mouse" });
        await act(async () => vi.advanceTimersByTimeAsync(520));
        const card = document.querySelector<HTMLElement>(".sb-preview")!;
        expect(card).toBeTruthy();
        fireEvent.pointerLeave(row, { pointerType: "mouse" });
        return card;
      };
      const project = await peek("p:p-ramulus");
      expect(within(project).getByRole("img", { name: "3 个工作区" }).textContent).toBe("3");
      expect(within(project).getByRole("img", { name: "14 个 Agent" }).textContent).toBe("14");
      expect(within(project).getByRole("img", { name: /进行中/ }).textContent).toBe("2");
      expect(within(project).getByRole("img", { name: /需要你/ }).textContent).toBe("5");
      expect(project.querySelectorAll(".sb-preview-stat svg")).toHaveLength(4);
      expect(within(project).getByRole("button", { name: "项目详情" })).toBeTruthy();
      const workspace = await peek("w:w-main");
      expect(within(workspace).getByRole("img", { name: "7 个 Agent" })).toBeTruthy();
      expect(within(workspace).getByRole("img", { name: /需要你/ }).textContent).toBe("3");
      expect(within(workspace).queryByRole("img", { name: /进行中/ })).toBeNull();
      expect(workspace.textContent).toContain("main");
      expect(workspace.textContent).toContain("~/dev/ramulus");
      expect(within(workspace).getByRole("button", { name: "打开工作区" })).toBeTruthy();
      const session = await peek("a:a-review");
      expect(session.textContent).toContain("审阅渲染器订阅清理");
      expect(session.textContent).toContain("Claude Sonnet 4.5");
      expect(session.querySelector('.ef[data-tier="high"]')?.textContent).toBe("高");
      expect(session.textContent).not.toMatch(/%5B|~claude|claude-sonnet|a-review|~\/dev|Ramulus/);
      fireEvent.click(within(session).getByRole("button", { name: "打开会话" }));
      expect(document.querySelector(".sb-preview")).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(50));
      expect(document.querySelector('.tab[data-key="agent:a-review"][aria-selected="true"]')).toBeTruthy();
    } finally {
      vi.useRealTimers();
      store.stop();
      client.dispose();
    }
  });

  it("waits for a confirmed empty tree and recovers a failed cold start without offering a false create action", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const fail = vi.spyOn(client, "snapshot").mockRejectedValue(new Error("offline"));
    const store = createHostStore(client, { treeCacheKey: null, reconnectDelayMs: 60_000 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("reconnecting"));
      await waitFor(() => expect(document.querySelector(".sb-boot-skel")).toBeTruthy());
      expect(screen.queryByText("还没有项目或工作区")).toBeNull();
      expect(screen.queryByText("还没有可用的工作区")).toBeNull();
      fail.mockRestore();
      await act(async () => store.recheck?.({ resetBackoff: true, force: true }));
      await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台 · 另一版/ });
      expect(document.querySelector(".sb-boot-skel")).toBeNull();
    } finally {
      fail.mockRestore();
      store.stop();
    }
  });

  it("keeps an Agent in Done after reading its reply and removes it while running", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0, streamIntervalMs: 1 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const title = "完善仓库 Wiki 工作台 · 另一版";
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      const idleRow = await screen.findByRole("treeitem", { name: `${title}，Codex，空闲` });
      expect(idleRow.querySelector(".amark .chk")).toBeNull();
      const filters = within(screen.getByRole("group", { name: "按状态筛选" }));
      fireEvent.click(filters.getByRole("button", { name: "已完成" }));
      expect(screen.getByRole("treeitem", { name: `${title}，Codex，空闲` })).toBeTruthy();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await act(async () => {
        const receipt = store.command("agent.send", {
          agentId: "a-fork",
          text: "Check completion",
          mentions: [],
          mode: "queue",
        });
        await vi.advanceTimersByTimeAsync(1);
        expect((await receipt).status).toBe("accepted");
      });
      expect(screen.queryByRole("treeitem", { name: new RegExp(title) })).toBeNull();
      fireEvent.click(filters.getByRole("button", { name: "进行中" }));
      const runningRow = screen.getByRole("treeitem", { name: `${title}，Codex，运行中` });
      expect(runningRow.querySelector(".amark .chk")).toBeNull();

      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(screen.queryByRole("treeitem", { name: new RegExp(title) })).toBeNull();
      fireEvent.click(filters.getByRole("button", { name: "已完成" }));
      const unreadRow = screen.getByRole("treeitem", { name: `${title}，Codex，已完成` });
      expect(unreadRow.classList.contains("is-unread")).toBe(true);
      expect(unreadRow.querySelector('.amark [data-s="done"] .chk')).toBeTruthy();

      fireEvent.click(unreadRow);
      await act(async () => vi.advanceTimersByTimeAsync(16));
      const readRow = screen.getByRole("treeitem", { name: `${title}，Codex，空闲` });
      expect(readRow.classList.contains("is-unread")).toBe(false);
      expect(readRow.querySelector(".amark .chk")).toBeNull();
    } finally {
      store.stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("folds thread projects including the active one and restores the previous list without remounting the panel", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const row = (node: string) => document.querySelector<HTMLElement>(`.sb-wb-tree [data-node="${node}"]`);
      const panel = () => document.querySelector('[data-tab-panel="agent:a-review"]');
      await waitFor(() => expect(row("a:a-review")).toBeTruthy());
      fireEvent.click(row("a:a-review")!);
      await waitFor(() => expect(panel()).toBeTruthy());
      const active = panel();
      fireEvent.click(row("p:p-personal")!);
      const button = screen.getByRole<HTMLButtonElement>("button", { name: "收起所有项目" });
      fireEvent.click(button);
      expect(button.getAttribute("aria-label")).toBe("恢复项目展开状态");
      expect(row("host-sessions")?.getAttribute("aria-expanded")).toBe("false");
      expect(row("p:p-ramulus")?.getAttribute("aria-expanded")).toBe("false");
      expect(row("p:p-essay")?.getAttribute("aria-expanded")).toBe("false");
      await waitFor(() => expect(document.querySelector(".sb-wb-tree .row.agent")).toBeNull());
      expect(panel()).toBe(active);

      const filters = within(screen.getByRole("group", { name: "按状态筛选" }));
      fireEvent.click(filters.getByRole("button", { name: "需要你" }));
      expect(button.disabled).toBe(false);
      expect(row("a:a-wiki")).toBeTruthy();
      fireEvent.click(button);
      expect(row("p:p-ramulus")?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(button);
      expect(row("a:a-wiki")).toBeTruthy();
      fireEvent.click(filters.getByRole("button", { name: "全部" }));
      expect(row("p:p-ramulus")?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(button);
      expect(row("p:p-personal")?.getAttribute("aria-expanded")).toBe("false");
      expect(row("p:p-essay")?.getAttribute("aria-expanded")).toBe("true");
      expect(row("a:a-review")?.getAttribute("aria-current")).toBe("true");
      expect(panel()).toBe(active);

      fireEvent.click(button);
      fireEvent.click(filters.getByRole("button", { name: "已完成" }));
      fireEvent.click(screen.getByRole("button", { name: "清除筛选并定位" }));
      expect(row("a:a-review")?.getAttribute("aria-current")).toBe("true");
      expect(row("p:p-personal")?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("expands manually closed thread groups without expanding all subtasks and supports folding from More", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const row = (node: string) => document.querySelector<HTMLElement>(`.sb-wb-tree [data-node="${node}"]`);
      await waitFor(() => expect(row("host-sessions")).toBeTruthy());
      fireEvent.click(row("a:a-review")!.querySelector(".row-chev")!);
      expect(row("a:a-sub2")).toBeTruthy();
      const groups = [...document.querySelectorAll<HTMLElement>(".sb-wb-tree .row.proj")];
      for (const group of groups) fireEvent.click(group);
      const button = screen.getByRole("button", { name: "展开所有项目" });
      fireEvent.click(button);
      expect(groups.every((group) => group.getAttribute("aria-expanded") === "true")).toBe(true);
      expect(row("a:a-sub2")).toBeTruthy();
      expect(row("a:a-scroll")?.getAttribute("aria-expanded")).toBe("false");

      fireEvent.click(
        within(document.querySelector<HTMLElement>(".sb-proj-head")!).getByRole("button", { name: "更多操作" }),
      );
      fireEvent.click(await screen.findByRole("menuitem", { name: "收起所有项目" }));
      expect(groups.every((group) => group.getAttribute("aria-expanded") === "false")).toBe(true);
      fireEvent.click(button);
      expect(row("a:a-sub2")).toBeTruthy();
      expect(row("a:a-scroll")?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("keeps visible worktrees when folding conversations and restores manual disclosures after filtering", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      const row = (node: string) => document.querySelector<HTMLElement>(`.sb-wb-tree [data-node="${node}"]`);
      await waitFor(() => expect(row("a:a-scroll")).toBeTruthy());
      fireEvent.click(row("a:a-scroll")!);
      await waitFor(() => expect(row("a:a-scroll")?.hasAttribute("aria-current")).toBe(true));
      fireEvent.click(row("p:p-personal")!);
      const button = screen.getByRole("button", { name: "收拢项目树" });
      fireEvent.click(button);
      expect(button.getAttribute("aria-label")).toBe("摊开项目树");
      expect(row("p:p-personal")?.getAttribute("aria-expanded")).toBe("true");
      expect(row("p:p-essay")?.getAttribute("aria-expanded")).toBe("true");
      expect(row("w:w-book")).toBeTruthy();
      expect(row("w:w-linux")).toBeTruthy();
      expect(row("w:w-main")).toBeTruthy();
      expect(row("w:w-renderer")).toBeTruthy();
      expect(row("a:a-scroll")).toBeTruthy();
      await waitFor(() => expect(row("a:a-theme")).toBeTruthy());
      expect(row("a:a-composer")).toBeTruthy();
      expect(row("w:w-book")?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(row("w:w-renderer")!);
      expect(row("a:a-composer")).toBeTruthy();
      fireEvent.click(row("p:p-personal")!);
      expect(row("w:w-home")).toBeTruthy();
      const filters = within(screen.getByRole("group", { name: "按状态筛选" }));
      fireEvent.click(filters.getByRole("button", { name: "需要你" }));
      expect(button.hasAttribute("disabled")).toBe(false);
      expect(button.getAttribute("aria-label")).toBe("收拢项目树");
      expect(row("a:a-wiki")).toBeTruthy();
      fireEvent.click(row("w:w-main")!);
      expect(row("w:w-main")?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(row("w:w-main")!);
      expect(row("w:w-main")?.getAttribute("aria-expanded")).toBe("true");
      expect(row("a:a-wiki")).toBeTruthy();
      fireEvent.click(filters.getByRole("button", { name: "全部" }));
      expect(button.getAttribute("aria-label")).toBe("摊开项目树");
      fireEvent.click(button);
      expect(row("p:p-personal")?.getAttribute("aria-expanded")).toBe("false");
      expect(row("p:p-essay")?.getAttribute("aria-expanded")).toBe("true");
      expect(row("a:a-theme")).toBeTruthy();
      expect(row("a:a-scroll")?.hasAttribute("aria-current")).toBe(true);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("lets filtered Threads collapse projects and sessions without changing the full tree", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await screen.findByRole("button", { name: "工作台视图 · 对话" });
      const row = (node: string) => document.querySelector<HTMLElement>(`.sb-wb-tree [data-node="${node}"]`);
      const filters = within(screen.getByRole("group", { name: "按状态筛选" }));
      const agent = () => row("a:a-scroll")!;
      const session = () => row("asessitem:computer:cs-fx-1");
      await waitFor(() => expect(agent()).toBeTruthy());
      expect(agent().getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(filters.getByRole("button", { name: "进行中" }));
      expect(session()).toBeTruthy();
      fireEvent.click(agent().querySelector(".row-chev")!);
      await waitFor(() => expect(session()).toBeNull());
      fireEvent.click(row("p:p-ramulus")!);
      await waitFor(() => expect(agent()).toBeNull());
      expect(row("p:p-ramulus")?.querySelector(".sb-wt-disc-pill")).toBeNull();
      fireEvent.click(row("p:p-ramulus")!);
      expect(agent().getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(agent().querySelector(".row-chev")!);
      expect(session()).toBeTruthy();
      fireEvent.click(row("host-sessions")!);
      expect(row("host-sessions")?.getAttribute("aria-expanded")).toBe("false");

      const fold = screen.getByRole("button", { name: "收起所有项目" });
      fireEvent.click(fold);
      expect(row("p:p-ramulus")?.getAttribute("aria-expanded")).toBe("false");
      await waitFor(() => expect(agent()).toBeNull());
      fireEvent.click(fold);
      expect(session()).toBeTruthy();
      expect(row("host-sessions")?.getAttribute("aria-expanded")).toBe("false");

      const more = within(document.querySelector<HTMLElement>(".sb-proj-head")!).getByRole("button", {
        name: "更多操作",
      });
      fireEvent.click(more);
      fireEvent.click(await screen.findByRole("menuitem", { name: "收起所有项目" }));
      expect(row("p:p-ramulus")?.getAttribute("aria-expanded")).toBe("false");
      await waitFor(() => expect(agent()).toBeNull());
      fireEvent.click(more);
      fireEvent.click(await screen.findByRole("menuitem", { name: "全部展开" }));
      expect(agent().getAttribute("aria-expanded")).toBe("true");
      expect(row("host-sessions")?.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(filters.getByRole("button", { name: "全部" }));
      expect(agent().getAttribute("aria-expanded")).toBe("false");
      expect(row("host-sessions")?.getAttribute("aria-expanded")).toBe("true");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("reveals new search and status matches and restores the saved project after clearing", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      const project = () => screen.getByRole("treeitem", { name: "Ramulus" });
      const search = await screen.findByRole("textbox", { name: "筛选 Agent 或工作区" });
      const filters = within(screen.getByRole("group", { name: "按状态筛选" }));
      await screen.findByRole("treeitem", { name: "Ramulus" });
      fireEvent.click(project());
      fireEvent.change(search, { target: { value: "复核主题预设对比度" } });
      expect(project().getAttribute("aria-expanded")).toBe("true");
      fireEvent.keyDown(project(), { key: "ArrowLeft" });
      expect(project().getAttribute("aria-expanded")).toBe("false");
      fireEvent.change(search, { target: { value: "完善仓库 Wiki 工作台" } });
      expect(project().getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(project());
      fireEvent.click(filters.getByRole("button", { name: "需要你" }));
      expect(project().getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(filters.getByRole("button", { name: "进行中" }));
      expect(screen.getByRole("button", { name: "收拢项目树" }).hasAttribute("disabled")).toBe(true);
      fireEvent.change(search, { target: { value: "" } });
      expect(project().getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(filters.getByRole("button", { name: "全部" }));
      expect(project().getAttribute("aria-expanded")).toBe("false");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("keeps active roots visible while folding their child conversations and tasks", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0, streamIntervalMs: 1 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      const row = (node: string) => document.querySelector<HTMLElement>(`.sb-wb-tree [data-node="${node}"]`);
      await waitFor(() => expect(row("a:a-theme")).toBeTruthy());
      fireEvent.click(row("a:a-theme")!);
      await waitFor(() => expect(row("a:a-theme")?.hasAttribute("aria-current")).toBe(true));
      fireEvent.click(screen.getByRole("button", { name: "收拢项目树" }));
      await waitFor(() => {
        expect(row("a:a-composer")).toBeTruthy();
        expect(row("a:a-sub2")).toBeNull();
        expect(document.querySelector(".sb-wb-tree .sb-sess-row")).toBeNull();
        expect(row("a:a-ch3")).toBeTruthy();
      });
      expect(row("a:a-scroll")).toBeTruthy();
      expect(row("a:a-review")?.getAttribute("aria-expanded")).toBe("false");
      expect(row("a:a-scroll")?.getAttribute("aria-expanded")).toBe("false");
      expect(row("sess:w-main")?.getAttribute("aria-expanded")).toBe("false");
      expect(row("host-sessions")?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(row("a:a-review")!.querySelector(".row-chev")!);
      expect(row("a:a-sub2")).toBeTruthy();
      expect(row("a:a-sub3")).toBeNull();
      fireEvent.click(row("sess:w-main")!);
      const sessions = Array.from(document.querySelectorAll(".sb-wb-tree .sb-sess-row"), (row) => row.textContent);
      expect(sessions.filter((text) => text?.includes("vitest"))).toHaveLength(1);
      expect(sessions.some((text) => text?.includes("dev-server"))).toBe(true);
      expect(row("w:w-main")?.getAttribute("aria-expanded")).toBe("false");
      expect(row("a:a-theme")?.hasAttribute("aria-current")).toBe(true);
      expect(row("w:w-renderer")?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(row("w:w-renderer")!);
      expect(row("a:a-composer")).toBeTruthy();
      expect(row("w:w-main")?.getAttribute("aria-expanded")).toBe("false");

      expect(row("a:a-fork")).toBeTruthy();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await act(async () => {
        const receipt = store.command("agent.send", {
          agentId: "a-fork",
          text: "Check folded activity",
          mentions: [],
          mode: "queue",
        });
        await vi.advanceTimersByTimeAsync(1);
        expect((await receipt).status).toBe("accepted");
      });
      expect(row("a:a-fork")).toBeTruthy();
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(row("a:a-fork")).toBeTruthy();
      expect(row("a:a-theme")?.hasAttribute("aria-current")).toBe(true);
    } finally {
      vi.useRealTimers();
      store.stop();
      client.dispose();
    }
  });

  it("keeps a linked Agent's deep active path and can reverse a fold before the exit settles", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      const row = (node: string) => document.querySelector<HTMLElement>(`.sb-wb-tree [data-node="${node}"]`);
      await waitFor(() => expect(row("a:a-sub3")).toBeTruthy());
      expect(row("a:a-sub3")!.querySelector(".sb-agent-location")).toBeNull();
      fireEvent.click(row("a:a-sub3")!);
      await waitFor(() => expect(row("a:a-sub3")?.hasAttribute("aria-current")).toBe(true));
      const button = screen.getByRole("button", { name: "收拢项目树" });
      fireEvent.click(button);
      fireEvent.click(button);
      expect(row("a:a-sub2b")).toBeTruthy();
      fireEvent.click(button);
      await waitFor(() => {
        expect(row("a:a-sub2b")).toBeNull();
        expect(document.querySelector(".sb-wb-tree .sb-sess-row")).toBeNull();
      });
      expect(row("w:w-renderer")).toBeTruthy();
      expect(row("a:a-review")).toBeTruthy();
      expect(row("a:a-sub2")).toBeTruthy();
      expect(row("a:a-sub3")?.hasAttribute("aria-current")).toBe(true);
      fireEvent.click(button);
      expect(row("a:a-sub2b")).toBeTruthy();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it.each(["a-review", null, "missing"])(
    "shows only the recorded creator beside a populated worktree (creator %s)",
    async (createdByAgentId) => {
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const snapshot = await client.snapshot();
      const workspaces = snapshot.workspaces.map((ws) => (ws.id === "w-renderer" ? { ...ws, createdByAgentId } : ws));
      vi.spyOn(client, "snapshot").mockResolvedValue({ ...snapshot, workspaces });
      const store = createHostStore(client, { reconnectDelayMs: 50 });
      try {
        render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
        await selectWorktrees();
        const row = await screen.findByRole("treeitem", { name: /^渲染器实验/ });
        const mainRow = screen.getByRole("treeitem", { name: /^主检出，Ramulus/ });
        expect(mainRow.hasAttribute("data-tip")).toBe(false);
        const group = row.closest(".sb-ws-group")!;
        expect(group.querySelector('[data-node="a:a-scroll"]')).toBeTruthy();
        expect(group.querySelector('[data-node="a:a-composer"]')).toBeTruthy();
        const shortcuts = row.querySelectorAll("button.ws-wt-owner-dot");
        if (createdByAgentId === "a-review") {
          expect(shortcuts).toHaveLength(1);
          expect(shortcuts[0]?.getAttribute("aria-label")).toBe("由 审阅渲染器订阅清理 创建 · 打开对话");
          fireEvent.click(shortcuts[0]!);
          await waitFor(() =>
            expect(document.querySelector('.tab[data-key="agent:a-review"][aria-selected="true"]')).toBeTruthy(),
          );
          expect(row.getAttribute("aria-expanded")).toBe("true");
        } else {
          expect(shortcuts).toHaveLength(0);
        }
      } finally {
        store.stop();
        client.dispose();
      }
    },
  );

  it("matches the attention indicator to searched top-level rows, excludes level-2+ subagents from filters, and puts approval ahead of running", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      await screen.findByRole("treeitem", { name: /^完善仓库 Wiki 工作台，Codex/ });
      const filters = within(screen.getByRole("group", { name: "按状态筛选" }));
      const needs = filters.getByRole("button", { name: "需要你" });
      const progress = filters.getByRole("button", { name: "进行中" });
      const done = filters.getByRole("button", { name: "已完成" });
      const all = filters.getByRole("button", { name: "全部" });
      const search = screen.getByRole("textbox", { name: "筛选 Agent 或工作区" });

      // Status filters show only level-1 Agents — never level-2 or level-3 child Agents.
      fireEvent.click(needs);
      expect(screen.getByRole("treeitem", { name: /^完善仓库 Wiki 工作台，Codex/ })).toBeTruthy();
      expect(screen.getByRole("treeitem", { name: /^审阅渲染器订阅清理/ })).toBeTruthy();
      expect(screen.queryByRole("treeitem", { name: /源码引用校验/ })).toBeNull();

      fireEvent.click(progress);
      expect(screen.getByRole("treeitem", { name: /^验证虚拟列表滚动修复/ })).toBeTruthy();
      expect(screen.queryByRole("treeitem", { name: /检查清理路径/ })).toBeNull();

      fireEvent.click(done);
      expect(screen.getByRole("treeitem", { name: /^复核主题预设对比度/ })).toBeTruthy();
      expect(screen.queryByRole("treeitem", { name: /双语链接对齐/ })).toBeNull();
      expect(screen.queryByRole("treeitem", { name: /审计事件退订测试/ })).toBeNull();
      expect(screen.queryByRole("treeitem", { name: /核对 StrictMode 双挂载/ })).toBeNull();

      fireEvent.click(all);

      // Workspace search shows matching level-1 rows without flattening level-2/level-3 subagents.
      fireEvent.change(search, { target: { value: "渲染器实验" } });
      expect(needs.querySelector(".sb-seg-dot")).toBeTruthy();
      expect(screen.getByRole("treeitem", { name: /^审阅渲染器订阅清理/ })).toBeTruthy();
      expect(screen.queryByRole("treeitem", { name: /检查清理路径/ })).toBeNull();
      expect(screen.queryByRole("treeitem", { name: /核对 StrictMode 双挂载/ })).toBeNull();

      // Searching a level-2 or level-3 subagent title does not surface child rows.
      fireEvent.change(search, { target: { value: "双语链接对齐" } });
      expect(needs.querySelector(".sb-seg-dot")).toBeNull();
      expect(screen.queryByRole("treeitem", { name: /双语链接对齐/ })).toBeNull();

      // Searching a non-needs level-1 Agent clears the attention dot and keeps workspace/project counts accurate.
      fireEvent.change(search, { target: { value: "复核主题预设对比度" } });
      expect(needs.querySelector(".sb-seg-dot")).toBeNull();
      const projectRow = screen.getByRole("treeitem", { name: "Ramulus" });
      const workspaceRow = screen.getByRole("treeitem", { name: "主检出，Ramulus" });
      expect(projectRow.querySelector(".ws-count")?.textContent).toBe("1");
      expect(workspaceRow.querySelector(".ws-count")?.textContent).toBe("1");

      fireEvent.change(search, { target: { value: "完善仓库 Wiki 工作台" } });
      expect(needs.querySelector(".sb-seg-dot")).toBeTruthy();

      fireEvent.click(progress);
      expect(screen.queryByRole("treeitem", { name: /^完善仓库 Wiki 工作台，Codex/ })).toBeNull();
      fireEvent.click(needs);
      const row = screen.getByRole("treeitem", { name: /^完善仓库 Wiki 工作台，Codex/ });
      expect(row.querySelector('.amark[data-state="waiting"]')).toBeTruthy();
      expect(screen.queryByRole("treeitem", { name: /源码引用校验/ })).toBeNull();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("supports Workbench sort order switching, search clear, status filter reset and gutter-separated pills", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ });

      // Rows wrap content inside `.row-pill` separate from SVG cubic-Bézier connector rails
      const agentRow = screen.getByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ });
      expect(agentRow.querySelector(":scope > .row-pill")).toBeTruthy();
      expect(agentRow.querySelector(":scope > svg.elbow")).toBeTruthy();

      // Collapsing a parent agent shows compact child-count badge
      const collapseBtn = agentRow.querySelector<HTMLButtonElement>(".row-chev");
      expect(collapseBtn).toBeTruthy();
      fireEvent.click(collapseBtn as HTMLButtonElement);
      expect(agentRow.querySelector(".kid-count")?.textContent).toBe("2");
      fireEvent.click(collapseBtn as HTMLButtonElement);

      // Default sort is created time ("创建时间"), listed first in the sort menu;
      // switching to another sort does not keep the trigger highlighted
      const sortBtn = screen.getByRole("button", { name: /排序方式/ });
      expect(sortBtn.getAttribute("aria-label")).toBe("排序方式 · 创建时间");
      fireEvent.click(sortBtn);
      const sortRadios = await screen.findAllByRole("menuitemradio");
      expect(sortRadios[0]?.textContent).toContain("创建时间");
      expect(sortRadios[0]?.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "按名称" }));
      expect(sortBtn.getAttribute("aria-label")).toBe("排序方式 · 按名称");
      expect(sortBtn.classList.contains("is-active")).toBe(false);
      fireEvent.click(sortBtn);
      expect((await screen.findByRole("menuitemradio", { name: "按名称" })).getAttribute("aria-checked")).toBe("true");
      fireEvent.keyDown(document, { key: "Escape" });

      // Filter with no match renders empty card with one-click clear button
      const search = screen.getByRole("textbox", { name: "筛选 Agent 或工作区" });
      fireEvent.change(search, { target: { value: "zzzz-no-such-agent" } });
      expect(await screen.findByText(/没有匹配「zzzz-no-such-agent」/)).toBeTruthy();
      const clearBtns = screen.getAllByRole("button", { name: "清除筛选" });
      fireEvent.click(clearBtns[clearBtns.length - 1] as HTMLButtonElement);
      await waitFor(() => expect((search as HTMLInputElement).value).toBe(""));
      expect(await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ })).toBeTruthy();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders upgraded Spec, Library and Extensions sidebars with working filters and empty cards", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Spec sidebar: renders seeded Specs
      chooseDestinationMenuItem(/^Spec/);
      const sidebar = document.getElementById("destination-sidebar") as HTMLElement;
      expect(await within(sidebar).findByText("Unified Token Refresh & Session Continuity")).toBeTruthy();
      expect(within(sidebar).getByText("Workbench Generous-Radius Design System")).toBeTruthy();

      // Library sidebar groups capabilities and orchestration cleanly.
      chooseDestinationMenuItem(/^Library/);
      await act(async () => {
        await import("../destinations/LibraryViews.tsx");
      });
      const librarySidebar = await waitFor(() => {
        const current = within(screen.getByRole("complementary", { name: "目的地侧栏" }));
        expect(current.getByText("编排与分工")).toBeTruthy();
        return current;
      });
      expect(librarySidebar.getByText("能力与工具")).toBeTruthy();
      expect(librarySidebar.getByText("技能 Skills")).toBeTruthy();
      expect(librarySidebar.getByText("连接器")).toBeTruthy();
      expect(librarySidebar.getByText("市场")).toBeTruthy();
      expect(librarySidebar.getByText("指令")).toBeTruthy();
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("archives failed and waiting agents from the sidebar directly (auto-stopping active work) with undo", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Failed agent row (state: "failed", attention: "failure") is directly archivable
      const failedRow = await screen.findByRole("treeitem", { name: /跑一遍组件测试/ });
      const failedArchBtn = failedRow.querySelector<HTMLButtonElement>('button[aria-label="归档"]');
      expect(failedArchBtn).toBeTruthy();
      expect(failedArchBtn?.getAttribute("aria-disabled")).toBeNull();

      // Waiting question agent is also directly archivable (archive automatically stops/cancels active work)
      const waitingRow = screen.getByRole("treeitem", { name: /审阅渲染器订阅清理/ });
      const waitingArchBtn = waitingRow.querySelector<HTMLButtonElement>('button[aria-label="归档"]');
      expect(waitingArchBtn).toBeTruthy();
      expect(waitingArchBtn?.getAttribute("aria-disabled")).toBeNull();

      // Click archive on the waiting agent -> stops active wait and archives immediately
      fireEvent.click(waitingArchBtn as HTMLButtonElement);
      await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-review")?.archived).toBe(true));
      expect(store.getState().agents.find((a) => a.id === "a-review")?.state).not.toBe("waiting_question");

      // Click archive on the failed agent -> hides it and shows toast with Undo
      fireEvent.click(failedArchBtn as HTMLButtonElement);
      await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-test")?.archived).toBe(true));
      const failedToastMsg = await screen.findByText("已归档「跑一遍组件测试」");
      const failedToast = failedToastMsg.closest(".toast-item") ?? failedToastMsg.parentElement;
      expect(failedToast).toBeTruthy();

      // Undo restores it cleanly
      fireEvent.click(within(failedToast as HTMLElement).getByRole("button", { name: "撤销" }));
      await waitFor(() => expect(store.getState().agents.find((a) => a.id === "a-test")?.archived).toBe(false));
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("supports drag-and-drop and keyboard reordering of Projects, Workspaces, and Agents while preserving Stage drag", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });

    const makeDataTransfer = () => {
      const data = new Map<string, string>();
      return {
        data,
        effectAllowed: "none",
        dropEffect: "none",
        types: [] as string[],
        setData(type: string, val: string) {
          data.set(type, val);
          if (!this.types.includes(type)) this.types.push(type);
        },
        getData(type: string) {
          return data.get(type) ?? "";
        },
      };
    };

    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ });

      const sidebar = document.getElementById("destination-sidebar") as HTMLElement;
      const projectNodes = () =>
        [...sidebar.querySelectorAll<HTMLElement>(".sb-proj-group > .row.proj")].map((el) => el.dataset.node);
      const workspaceNodesOf = (projNode: string) => {
        const group = sidebar
          .querySelector<HTMLElement>(`.row.proj[data-node="${projNode}"]`)
          ?.closest(".sb-proj-group");
        return [...(group?.querySelectorAll<HTMLElement>(".sb-ws-group > .row.ws") ?? [])].map((el) => el.dataset.node);
      };
      const rootAgentNodesOf = (wsNode: string) => {
        const group = sidebar.querySelector<HTMLElement>(`.row.ws[data-node="${wsNode}"]`)?.closest(".sb-ws-group");
        return [
          ...(group?.querySelectorAll<HTMLElement>(
            ":scope > .sb-collapse > .sb-collapse-inner > .sb-flip > .sb-agent-node > .row.agent",
          ) ?? []),
        ].map((el) => el.dataset.node);
      };

      // 1. Reorder Projects via drag-and-drop (move second project above first)
      const initialProjects = projectNodes();
      expect(initialProjects.length).toBeGreaterThanOrEqual(2);
      const p0 = initialProjects[0] as string;
      const p1 = initialProjects[1] as string;
      const p0Group = sidebar
        .querySelector<HTMLElement>(`.row.proj[data-node="${p0}"]`)
        ?.closest(".sb-proj-group") as HTMLElement;
      const p1Row = sidebar.querySelector<HTMLElement>(`.row.proj[data-node="${p1}"]`) as HTMLElement;
      const dtProj = makeDataTransfer();
      fireEvent.dragStart(p1Row, { dataTransfer: dtProj });
      fireEvent.dragOver(p0Group, { dataTransfer: dtProj, clientX: 20, clientY: 0 });
      expect(p0Group.querySelector(".sb-drop-line")).toBeTruthy();
      fireEvent.drop(p0Group, { dataTransfer: dtProj, clientX: 20, clientY: 0 });
      fireEvent.dragEnd(p1Row, { dataTransfer: dtProj });
      expect(projectNodes().slice(0, 2)).toEqual([p1, p0]);

      // 2. Reorder Workspaces inside Personal project via drag-and-drop
      const personalWs = workspaceNodesOf("p:p-personal");
      expect(personalWs.length).toBeGreaterThanOrEqual(2);
      const w0 = personalWs[0] as string;
      const w1 = personalWs[1] as string;
      const w0Group = sidebar
        .querySelector<HTMLElement>(`.row.ws[data-node="${w0}"]`)
        ?.closest(".sb-ws-group") as HTMLElement;
      const w1Row = sidebar.querySelector<HTMLElement>(`.row.ws[data-node="${w1}"]`) as HTMLElement;
      const dtWs = makeDataTransfer();
      fireEvent.dragStart(w1Row, { dataTransfer: dtWs });
      fireEvent.dragOver(w0Group, { dataTransfer: dtWs, clientX: 20, clientY: 0 });
      expect(w0Group.querySelector(".sb-drop-line")).toBeTruthy();
      fireEvent.drop(w0Group, { dataTransfer: dtWs, clientX: 20, clientY: 0 });
      fireEvent.dragEnd(w1Row, { dataTransfer: dtWs });
      expect(workspaceNodesOf("p:p-personal").slice(0, 2)).toEqual([w1, w0]);

      // 3. Reorder unpinned root Agents inside the primary workspace (preserving pinned boundary and TAB_DRAG_TYPE)
      const wsWithAgents =
        [...sidebar.querySelectorAll<HTMLElement>(".row.ws")]
          .map((el) => el.dataset.node as string)
          .find((node) => {
            const unpinned = rootAgentNodesOf(node).filter(
              (n) => n && !store.getState().agents.find((a) => a.id === n.slice(2))?.pinned,
            );
            return unpinned.length >= 2;
          }) ?? "";
      expect(wsWithAgents).toBeTruthy();
      const beforeAgents = rootAgentNodesOf(wsWithAgents);
      const pinnedNodes = beforeAgents.filter(
        (n): n is string =>
          typeof n === "string" && Boolean(store.getState().agents.find((a) => a.id === n.slice(2))?.pinned),
      );
      const unpinnedNodes = beforeAgents.filter(
        (n): n is string => typeof n === "string" && !store.getState().agents.find((a) => a.id === n.slice(2))?.pinned,
      );
      const a0 = unpinnedNodes[0] as string;
      const a1 = unpinnedNodes[1] as string;
      const firstUnpinnedIdx = pinnedNodes.length;

      // Dragging an unpinned agent onto a pinned agent must not cross the pinned boundary
      if (pinnedNodes[0]) {
        const pinnedNodeEl = sidebar
          .querySelector<HTMLElement>(`.row.agent[data-node="${pinnedNodes[0]}"]`)
          ?.closest(".sb-agent-node") as HTMLElement;
        const a0Row = sidebar.querySelector<HTMLElement>(`.row.agent[data-node="${a0}"]`) as HTMLElement;
        const dtCross = makeDataTransfer();
        fireEvent.dragStart(a0Row, { dataTransfer: dtCross });
        fireEvent.dragOver(pinnedNodeEl, { dataTransfer: dtCross, clientX: 20, clientY: 0 });
        expect(pinnedNodeEl.querySelector(".sb-drop-line")).toBeNull();
        fireEvent.dragEnd(a0Row, { dataTransfer: dtCross });
      }

      const a0Node = sidebar
        .querySelector<HTMLElement>(`.row.agent[data-node="${a0}"]`)
        ?.closest(".sb-agent-node") as HTMLElement;
      const a1Row = sidebar.querySelector<HTMLElement>(`.row.agent[data-node="${a1}"]`) as HTMLElement;
      const dtAgent = makeDataTransfer();
      fireEvent.dragStart(a1Row, { dataTransfer: dtAgent });
      expect(dtAgent.getData("application/x-ramulus-tab")).toBe(`agent:${a1.slice(2)}`);
      fireEvent.dragOver(a0Node, { dataTransfer: dtAgent, clientX: 20, clientY: 0 });
      expect(a0Node.querySelector(".sb-drop-line")).toBeTruthy();
      fireEvent.drop(a0Node, { dataTransfer: dtAgent, clientX: 20, clientY: 0 });
      fireEvent.dragEnd(a1Row, { dataTransfer: dtAgent });
      expect(rootAgentNodesOf(wsWithAgents).slice(firstUnpinnedIdx, firstUnpinnedIdx + 2)).toEqual([a1, a0]);
      if (pinnedNodes[0]) expect(rootAgentNodesOf(wsWithAgents)[0]).toBe(pinnedNodes[0]);
      expect(await screen.findByText("已切换为手动排序")).toBeTruthy();

      // 4. Keyboard Alt+ArrowDown moves the first unpinned agent back down
      const movedRow = sidebar.querySelector<HTMLElement>(`.row.agent[data-node="${a1}"]`) as HTMLElement;
      fireEvent.keyDown(movedRow, { key: "ArrowDown", altKey: true });
      expect(rootAgentNodesOf(wsWithAgents).slice(firstUnpinnedIdx, firstUnpinnedIdx + 2)).toEqual([a0, a1]);

      // 5. Reset custom order from Sort menu restores default created sort and original order
      const sortBtn = screen.getByRole("button", { name: /排序方式/ });
      fireEvent.click(sortBtn);
      fireEvent.click(await screen.findByRole("menuitem", { name: "重置自定义顺序" }));
      expect(sortBtn.getAttribute("aria-label")).toBe("排序方式 · 创建时间");
      expect(projectNodes().slice(0, 2)).toEqual([p0, p1]);
      expect(workspaceNodesOf("p:p-personal").slice(0, 2)).toEqual([w0, w1]);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("holds recent-activity sidebar order steady across live updates and flushes on demand when re-selecting recent", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ });

      const sidebar = document.getElementById("destination-sidebar") as HTMLElement;
      const rootAgentIds = () => {
        const group = sidebar.querySelector<HTMLElement>('.row.ws[data-node="w:w-main"]')?.closest(".sb-ws-group");
        return [
          ...(group?.querySelectorAll<HTMLElement>(
            ":scope > .sb-collapse > .sb-collapse-inner > .sb-flip > .sb-agent-node > .row.agent",
          ) ?? []),
        ].map((el) => el.dataset.node?.slice(2));
      };

      // Switch to "最近活跃" ("recent")
      const sortBtn = screen.getByRole("button", { name: /排序方式/ });
      fireEvent.click(sortBtn);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "最近活跃" }));
      expect(sortBtn.getAttribute("aria-label")).toBe("排序方式 · 最近活跃");

      const initialOrder = rootAgentIds();
      const unpinned = initialOrder.filter(
        (id): id is string => Boolean(id) && !store.getState().agents.find((a) => a.id === id)?.pinned,
      );
      expect(unpinned.length).toBeGreaterThanOrEqual(2);
      const firstId = unpinned[0] as string;
      const targetId =
        unpinned.slice(1).find((id) => {
          const ag = store.getState().agents.find((a) => a.id === id);
          return ag && ag.state !== "running" && ag.state !== "waiting";
        }) ?? (unpinned[1] as string);
      const initialTargetIdx = unpinned.indexOf(targetId);
      const unpinnedIds = () =>
        rootAgentIds().filter(
          (id): id is string => Boolean(id) && !store.getState().agents.find((a) => a.id === id)?.pinned,
        );

      // Trigger real activity on a non-first unpinned agent: its updatedAt advances, but sidebar MUST NOT jump immediately
      await act(async () => {
        await store.command("agent.send", {
          agentId: targetId,
          text: "promote activity check",
          mentions: [],
          mode: "queue",
        });
      });
      await waitFor(() => {
        const a1 = store.getState().agents.find((a) => a.id === firstId);
        const a2 = store.getState().agents.find((a) => a.id === targetId);
        expect((a2?.updatedAt ?? 0) > (a1?.updatedAt ?? 0)).toBe(true);
      });
      expect(unpinnedIds()[0]).toBe(firstId);
      expect(unpinnedIds().indexOf(targetId)).toBe(initialTargetIdx);

      // Re-selecting "最近活跃" flushes the settled order immediately on demand
      fireEvent.click(sortBtn);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "最近活跃" }));
      expect(unpinnedIds().slice(0, 2)).toEqual([targetId, firstId]);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders hover actions and replaceable meta counts in fluid in-flow grid slots without hiding chevrons or masking inline pills", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await selectWorktrees();
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await screen.findByRole("treeitem", { name: /完善仓库 Wiki 工作台，Codex/ });

      const sidebar = document.getElementById("destination-sidebar") as HTMLElement;
      const wsRow = sidebar.querySelector<HTMLElement>('.row.ws[data-node="w:w-main"]') as HTMLElement;
      expect(wsRow).toBeTruthy();

      // Hover actions live inside `.hov > .hov-in`, replaceable counts inside `.row-meta-slot > .row-meta-in`,
      // and `.row-chev` sits at the trailing edge AFTER `.hov` so hover expansion never shifts the chevron sideways.
      const pill = wsRow.querySelector<HTMLElement>(":scope > .row-pill") as HTMLElement;
      const pillKids = [...pill.children];
      const metaSlot = wsRow.querySelector(":scope > .row-pill > .row-meta-slot");
      expect(metaSlot?.querySelector(":scope > .row-meta-in > .meta.ws-count.h")).toBeTruthy();
      const hov = wsRow.querySelector(":scope > .row-pill > .hov");
      const hovInner = hov?.querySelector(":scope > .hov-in");
      const chev = wsRow.querySelector(":scope > .row-pill > .row-chev");
      expect(hovInner).toBeTruthy();
      expect(hovInner?.querySelectorAll("button").length).toBeGreaterThanOrEqual(2);
      expect(chev).toBeTruthy();
      expect(pillKids.at(-1)).toBe(chev);
      expect(pillKids.indexOf(hov as Element)).toBeLessThan(pillKids.indexOf(chev as Element));

      // Clicking anywhere on the workspace row body (e.g. name, tag, branch) toggles expand/collapse directly,
      // never rendering standalone floating `.ws-sig` dots and tinting `.ws-count.is-att` only when collapsed with attention.
      const wsName = wsRow.querySelector<HTMLElement>(".ws-two .n")!;
      expect(wsRow.getAttribute("aria-expanded")).toBe("true");
      expect(wsRow.querySelector(".ws-sig")).toBeNull();
      expect(wsRow.querySelector(".ws-count")?.classList.contains("is-att")).toBe(false);
      fireEvent.click(wsName);
      expect(wsRow.getAttribute("aria-expanded")).toBe("false");
      expect(wsRow.querySelector(".ws-sig")).toBeNull();
      expect(wsRow.querySelector(".ws-count")?.classList.contains("is-att")).toBe(true);
      fireEvent.click(wsName);
      expect(wsRow.getAttribute("aria-expanded")).toBe("true");
      expect(wsRow.querySelector(".ws-sig")).toBeNull();
      expect(wsRow.querySelector(".ws-count")?.classList.contains("is-att")).toBe(false);

      // CSS contract: in-flow CSS Grid drawer (zero absolute overlay), trailing chevron with full hit pad, no label mask occlusion
      const sidebarCss = readFileSync(resolve(import.meta.dirname, "../styles/sidebar.css"), "utf8");
      const touchCss = readFileSync(resolve(import.meta.dirname, "../styles/touch.css"), "utf8");
      expect(sidebarCss).toMatch(
        /\.sbb\[data-tree\]\s+\.row\s*>\s*\.row-pill\s*>\s*\.hov\s*\{[\s\S]*?position:\s*static;[\s\S]*?display:\s*grid;[\s\S]*?grid-template-columns:\s*0fr;/,
      );
      expect(sidebarCss).toMatch(
        /\.sbb\[data-tree\]\s+\.row\s*>\s*\.row-pill\s*>\s*\.row-meta-slot\s*\{[\s\S]*?display:\s*grid;[\s\S]*?grid-template-columns:\s*1fr;/,
      );
      expect(sidebarCss).toMatch(/\.sbb\[data-tree\]\s+\.row-chev::after\s*\{/);
      expect(sidebarCss).not.toMatch(/\.row\[data-has-hov\](?::hover|\.menu-open)[^>]*>\s*\.row-pill\s*>\s*\.row-chev/);
      expect(sidebarCss).not.toMatch(
        /\.row\[data-has-hov\](?::hover|\.menu-open)[^>]*>\s*\.row-pill\s*>\s*:is\(\.lbl,\s*\.ws-two\)\s*\{[^}]*mask-image/,
      );
      expect(touchCss).toMatch(/\.hov\s*>\s*\.hov-in\s*>\s*:not\(:last-child\)/);
      expect(touchCss).toMatch(/\.sbb\[data-tree\]\s+\.row-chev::after\s*\{/);
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("labels multi-Host groups by name only and keeps a single targeted retry for an offline Host", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const baseStore = createHostStore(client, { reconnectDelayMs: 50 });
    const refreshCapacity = vi.fn(async () => ({}));
    const localSource: HostSourceSummary = {
      key: "local",
      reference: "local",
      host: { id: "h-local", name: "This Mac", kind: "local", status: "online", version: "0.0.1" },
      name: "This Mac",
      local: true,
      enabled: true,
      path: null,
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read", "operate", "admin"],
      authorization: null,
      paths: [],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 3,
    };
    const remoteSource: HostSourceSummary = {
      key: "peer-1",
      reference: "ref:peer-1",
      host: { id: "h-remote", name: "Lab Linux", kind: "remote", status: "online", version: "0.0.1" },
      name: "Lab Linux",
      alias: "Studio Linux",
      local: false,
      enabled: true,
      path: "tailscale",
      observations: [],
      observedAt: Date.now(),
      capabilities: ["read", "operate"],
      authorization: null,
      paths: ["tailscale"],
      mode: "auto",
      connection: "live",
      error: null,
      rttMs: 24,
    };
    const offlineSource: HostSourceSummary = {
      ...remoteSource,
      key: "peer-2",
      name: "Studio",
      alias: undefined,
      connection: "reconnecting",
      error: "Connection lost",
      rttMs: null,
    };
    const revokedSource: HostSourceSummary = {
      ...offlineSource,
      key: "peer-3",
      name: "Laptop",
      connection: "unauthorized",
      error: "Device authorization is invalid, expired, or revoked",
    };
    const capacityByHost: Record<string, HostCapacitySnapshot> = {
      "h-local": {
        hostId: "h-local",
        observedAt: Date.now(),
        slots: { hostUsed: 0, hostLimit: 10, queueUsed: 0, queueLimit: 32 },
        executors: [],
        platform: { os: "darwin", arch: "arm64", tags: ["local"] },
      },
      "h-remote": {
        hostId: "h-remote",
        observedAt: Date.now(),
        slots: { hostUsed: 2, hostLimit: 8, queueUsed: 0, queueLimit: 32 },
        executors: [],
        platform: { os: "linux", arch: "arm64", tags: ["linux"] },
      },
    };
    const emptyExecutors: never[] = [];
    const directory: HostDirectory = {
      add: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      connect: vi.fn(async () => {}),
      setMode: vi.fn(async () => {}),
      setAlias: vi.fn(async () => {}),
      recheck: vi.fn(async () => {}),
      refreshCapacity,
      commandOn: vi.fn() as unknown as HostDirectory["commandOn"],
      recoverOn: vi.fn(async () => null),
      executors: () => emptyExecutors,
      clientForHost: () => undefined,
      sourceForProject: (id) => (id === "p-essay" ? remoteSource : localSource),
      sourceForWorkspace: (id) => (id === "w-book" ? remoteSource : localSource),
    };
    const origGetState = baseStore.getState.bind(baseStore);
    let lastBase: ReturnType<typeof baseStore.getState> | null = null;
    let lastWrapped: ReturnType<typeof baseStore.getState> | null = null;
    const store = {
      ...baseStore,
      directory,
      getState: () => {
        const cur = origGetState();
        if (cur === lastBase && lastWrapped) return lastWrapped;
        lastBase = cur;
        lastWrapped = {
          ...cur,
          projects: cur.projects.map((p) =>
            p.id === "p-essay" || p.id === "p-ramulus" ? { ...p, groupKey: "shared" } : p,
          ),
          hostSources: [localSource, remoteSource, offlineSource, revokedSource],
          capacityByHost,
        };
        return lastWrapped;
      },
    };

    try {
      const platform = webPlatform();
      platform.remoteHosts = {
        inspect: vi.fn(),
        pair: vi.fn(),
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(),
        discardPending: vi.fn(),
        rotate: vi.fn(),
      };
      render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
      await waitFor(() => expect(baseStore.getState().connection).toBe("live"));
      const sidebar = document.getElementById("destination-sidebar") as HTMLElement;

      // The same project on two machines needs a label for each workspace group.
      await waitFor(() => expect(sidebar.querySelectorAll(".sb-comp-member .sb-host-head")).toHaveLength(2));
      expect(sidebar.querySelector(".host-chip, .host-chip-dot")).toBeNull();
      const composite = sidebar.querySelector('[data-node="cp:group:shared"]')!;
      const fold = within(sidebar).getByRole("button", { name: "收起所有项目" });
      fireEvent.click(fold);
      expect(composite.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(fold);
      expect(composite.getAttribute("aria-expanded")).toBe("true");
      const offlineGroup = sidebar.querySelector<HTMLElement>('.sb-host-group[data-host-key="peer-2"]')!;
      const retry = within(offlineGroup).getByRole("button", { name: /Studio/ });
      expect(offlineGroup.querySelectorAll("button")).toHaveLength(1);
      fireEvent.click(retry);
      expect(directory.recheck).toHaveBeenCalledWith("peer-2", { reason: "manual" });

      expect(sidebar.querySelectorAll(".sb-seg")).toHaveLength(1);
      fireEvent.click(within(sidebar).getByRole("button", { name: "工作台视图 · 对话" }));
      expect((await screen.findByRole("menuitemradio", { name: "按项目" })).getAttribute("aria-checked")).toBe("true");
      const byHostBtn = await screen.findByRole("menuitemradio", { name: "按 Host" });
      fireEvent.click(byHostBtn);

      await waitFor(() => {
        expect(sidebar.querySelectorAll(".sb-host-group > .sb-host-head")).toHaveLength(4);
      });
      const headers = [...sidebar.querySelectorAll('.sb-host-head[data-conn="live"]')];
      expect(headers.map((h) => h.textContent)).toEqual(["This Mac", "Studio Linux"]);
      expect(sidebar.querySelector(".host-chip, .host-chip-dot, .sb-host-load")).toBeNull();
      expect(refreshCapacity).not.toHaveBeenCalled();
      const revoked = sidebar.querySelector<HTMLElement>('.sb-host-group[data-host-key="peer-3"]')!;
      expect(revoked.textContent).toContain("授权已失效");
      expect(revoked.textContent).not.toContain("Device authorization");
      fireEvent.click(within(revoked).getByRole("button", { name: "重新配对 · Laptop" }));
      expect(await screen.findByRole("dialog", { name: "重新配对" })).toBeTruthy();
      expect(directory.recheck).toHaveBeenCalledTimes(1);
    } finally {
      baseStore.stop();
      client.dispose();
    }
  });
});
