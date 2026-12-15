// Component & anti-corruption tests for M4 Workbench orchestration cards,
// standalone interactive GraphView, Worktree Family switcher, and full Library activation.

import { createHostDirectoryStore, createHostStore } from "@ramulus/client";
import type { Item, Turn } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { chooseDestinationMenuItem } from "../shell/navigation.test-support.ts";
import { Workbench } from "../Workbench.tsx";
import { buildEntries, sameEntry } from "./model/entries.ts";
import { AgentReportCard, DelegationCard, SubagentCard } from "./OrchestrationCards.tsx";
import type { ThreadActions } from "./Thread.tsx";

afterEach(() => {
  cleanup();
});

describe("M4 orchestration entry projection & anti-corruption", () => {
  it("keeps delegation batches, reports, cross-questions, and worktree ops first-class (never buried in Worked for folds)", () => {
    const turn: Turn = {
      id: "t1",
      agentId: "a1",
      index: 1,
      status: "completed",
      startedAt: 1000,
      endedAt: 5000,
      message: null,
    };
    const items: Item[] = [
      {
        id: "i1",
        agentId: "a1",
        turnId: "t1",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Run DAG",
        mentions: [],
      },
      {
        id: "i2",
        agentId: "a1",
        turnId: "t1",
        order: 1,
        createdAt: 1100,
        kind: "delegation",
        assignmentId: "asgn-1",
        coordinationId: "coord-1",
        targetAgentId: "a2",
        targetWorkspaceId: "w1",
        targetHostId: "local",
        scope: "same-workspace",
        title: "Task 1",
        profile: "worker",
        executor: "codex",
        status: "running",
      },
      {
        id: "i3",
        agentId: "a1",
        turnId: "t1",
        order: 2,
        createdAt: 1200,
        kind: "delegation",
        assignmentId: "asgn-2",
        coordinationId: "coord-1",
        targetAgentId: "a3",
        targetWorkspaceId: "w2",
        targetHostId: "local",
        scope: "sibling-worktree",
        title: "Task 2",
        profile: "reviewer",
        executor: "claude",
        status: "completed",
        branch: "feat/x",
      },
      {
        id: "i4",
        agentId: "a1",
        turnId: "t1",
        order: 3,
        createdAt: 2000,
        kind: "agent_report",
        reportId: "r1",
        assignmentId: "asgn-2",
        status: "done",
        summary: "All checks green",
        findings: [],
        artifacts: [],
        nextAction: null,
      },
      {
        id: "i5",
        agentId: "a1",
        turnId: "t1",
        order: 4,
        createdAt: 2100,
        kind: "cross_question",
        questionId: "q1",
        coordinationId: "coord-1",
        fromAgentId: "a2",
        toAgentId: "a1",
        question: "Keep old flag?",
        options: ["No"],
        status: "open",
        reply: null,
      },
      {
        id: "i6",
        agentId: "a1",
        turnId: "t1",
        order: 5,
        createdAt: 2200,
        kind: "worktree_op",
        operationId: "op1",
        opKind: "create",
        branch: "feat/x",
        sourceWorkspaceId: "w1",
        targetWorkspaceId: "w2",
        targetPath: "/tmp/wt",
        status: "unknown",
        conflictedFiles: [],
        message: null,
      },
      {
        id: "i7",
        agentId: "a1",
        turnId: "t1",
        order: 6,
        createdAt: 4500,
        kind: "agent_message",
        text: "Done.",
        streaming: false,
      },
    ];

    const entries = buildEntries([turn], items);
    // Consecutive delegations in same coordination collapse into one parallel batch entry
    expect(entries.map((e) => e.k)).toEqual([
      "user",
      "delegation",
      "agentReport",
      "crossQuestion",
      "worktreeOp",
      "prose",
    ]);
    const deleg = entries[1];
    expect(deleg?.k).toBe("delegation");
    if (deleg?.k === "delegation") expect(deleg.items).toHaveLength(2);

    // Reference-stable structural equality keeps unchanged entries memoized
    const entries2 = buildEntries([turn], items);
    expect(entries.every((e, i) => sameEntry(e, entries2[i]!))).toBe(true);
  });
});

describe("M4 Workbench UI rendering & live interactions over FixtureClient", () => {
  it("renders all 4 orchestration cards, replies to cross-agent question, and opens interactive GraphView with Gate approval", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      // Open the showcase coordinator Agent ("完善仓库 Wiki 工作台") from the sidebar
      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台", undefined, { timeout: 10_000 });
      fireEvent.click(wikiRow);

      // Wait for all 4 orchestration cards to render in the showcase thread
      await waitFor(() => {
        expect(screen.getByText(/并行委派组 · 3 项任务/)).toBeTruthy();
      });
      expect(screen.getAllByText(/已核对中英文文档交叉链接/).length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText(/packages\/legacy-run 已移除/)).toBeTruthy();
      expect(screen.getByText(/rebuild-desktop-renderer（基线 main）/)).toBeTruthy();

      // Reply inline to open CrossAgentQuestion via quick option pill
      fireEvent.click(screen.getByRole("button", { name: "替换为 packages/core" }));
      await waitFor(
        () => {
          expect(screen.getByText("已答复")).toBeTruthy();
        },
        { timeout: 4_000 },
      );

      // Click "查看图谱" on the parallel delegation card to open standalone GraphView tab (defaults to visual graph)
      fireEvent.click(screen.getByRole("button", { name: "查看图谱" }));
      await waitFor(
        () => {
          expect(document.querySelector('.graph-stage[data-mode="canvas"]')).toBeTruthy();
          expect(screen.getByText("parallel-fanout")).toBeTruthy();
        },
        { timeout: 10_000 },
      );

      // Select pending_gate node ("Linux 打包冒烟") and approve gate live inside contextual inspector
      const linuxNode = screen.getByRole("button", { name: /Linux 打包冒烟/ });
      fireEvent.click(linuxNode);
      const approveBtn = await screen.findByRole("button", { name: "批准门控" });
      fireEvent.click(approveBtn);

      await waitFor(() => {
        const updated = store.getState().assignments?.find((a) => a.id === "asgn-linux");
        expect(updated?.status).toBe("running");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("shows all nine Library sections and opens suite details, profiles, skills and native files", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      // Switch to Library destination
      chooseDestinationMenuItem(/^Library|^资料库/);

      const sidebar = await waitFor(() => {
        const el = document.getElementById("destination-sidebar");
        if (!el) throw new Error("expected #destination-sidebar");
        return el;
      });

      // Each current Library section has a visible navigation entry.
      await waitFor(
        () => {
          expect(within(sidebar).getByText("技能 Skills")).toBeTruthy();
          expect(within(sidebar).getByText("MCP 工具")).toBeTruthy();
          expect(within(sidebar).getByText("连接器")).toBeTruthy();
          expect(within(sidebar).getByText("市场")).toBeTruthy();
          expect(within(sidebar).getByText("全局指令")).toBeTruthy();
          expect(within(sidebar).getByText("生命周期 Hooks")).toBeTruthy();
          expect(within(sidebar).getByText("插件包")).toBeTruthy();
          expect(within(sidebar).getByText("协作套件 Suites")).toBeTruthy();
          expect(within(sidebar).getByText("角色 Profiles")).toBeTruthy();
        },
        { timeout: 15_000 },
      );
      expect(screen.queryByText("后续提供")).toBeNull();
      expect(screen.queryByText("Coming later")).toBeNull();

      // Inspect Suites section -> SuiteGallery & SuiteDetailSheet on "parallel-fanout"
      fireEvent.click(within(sidebar).getByText("协作套件 Suites"));
      const codingCard = await waitFor(() => {
        const card = document.querySelector<HTMLElement>('.suite-card[data-suite="parallel-fanout"]');
        if (!card) throw new Error("expected parallel-fanout suite card");
        return card;
      });
      fireEvent.click(within(codingCard).getByRole("button", { name: "查看详情" }));

      const detailSheet = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".suite-detail-sheet");
        if (!el) throw new Error("expected SuiteDetailSheet");
        return el;
      });
      await waitFor(() => {
        expect(within(detailSheet).getByText(/Worktree 并行扇出/)).toBeTruthy();
        expect(within(detailSheet).queryByText(/直接子数|总节点/)).toBeNull();
        expect(within(detailSheet).getByText("templates/AGENTS.md")).toBeTruthy();
        expect(within(detailSheet).getByRole("button", { name: "复制" })).toBeTruthy();
      });
      fireEvent.click(within(detailSheet).getByRole("button", { name: "关闭" }));

      // Inspect Profiles section -> custom release-checker + core built-in profiles (e.g. writer, researcher)
      fireEvent.click(within(sidebar).getByText("角色 Profiles"));
      await waitFor(() => {
        expect(screen.getAllByText("release-checker").length).toBeGreaterThan(0);
        expect(screen.getAllByText("writer").length).toBeGreaterThan(0);
        expect(screen.getAllByText("researcher").length).toBeGreaterThan(0);
      });

      // Inspect Skills section -> built-in system skills (collapsed by default) + workspace skills
      fireEvent.click(within(sidebar).getByText("技能 Skills"));
      const builtinLabel = await screen.findByText(createI18n("zh-CN").t("library.builtinSkills"));
      const builtinDetails = builtinLabel.closest("details");
      expect(builtinDetails).toBeTruthy();
      if (builtinDetails && !builtinDetails.open) {
        const sum = builtinDetails.querySelector("summary");
        fireEvent.click(sum ?? builtinLabel);
      }
      await waitFor(
        () => {
          const builtin = document.querySelector<HTMLElement>('[data-builtin-skill="ramulus-orchestration"]');
          expect(builtin && within(builtin).getByRole("button", { name: /ramulus-orchestration/ })).toBeTruthy();
          expect(screen.getByRole("switch", { name: "release-checklist" })).toBeTruthy();
        },
        { timeout: 10_000 },
      );

      // Agent files lives inside the Instructions section via the segmented tab.
      fireEvent.click(within(sidebar).getByText("全局指令"));
      fireEvent.click(await screen.findByRole("tab", { name: "文件" }));
      const wsFilesTab = await screen.findByRole("tab", { name: "工作区仓库" });
      fireEvent.click(wsFilesTab);
      await waitFor(() => {
        expect(screen.getByText("AGENTS.md")).toBeTruthy();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 20_000);

  it("renders GraphView idle+done nodes as 已完成 (never 状态未知) and includes them under the 已完成 filter", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origGraphDag = client.graphDag!.bind(client);
    client.graphDag = async (coordinationId: string) => {
      const base = await origGraphDag(coordinationId);
      return {
        ...base,
        nodes: [
          {
            id: "node-done-idle",
            kind: "agent",
            agentId: "a-done",
            assignmentId: "asgn-done",
            title: "Finished Worker",
            executor: "codex",
            profile: "worker",
            workspaceId: "w-1",
            workspaceName: "wt-1",
            branch: "feat/done",
            hostId: "local",
            hostName: "Local",
            scope: "sibling-worktree",
            state: "idle",
            attention: null,
            depth: 1,
            gate: null,
            latestReportStatus: "done",
            latestReportSummary: "Committed implementation",
            elapsedMs: 1200,
            offline: false,
          },
          {
            id: "node-plain-idle",
            kind: "agent",
            agentId: "a-idle",
            assignmentId: null,
            title: "Standby Coordinator",
            executor: "codex",
            profile: "coordinator",
            workspaceId: "w-0",
            workspaceName: "main",
            branch: "main",
            hostId: "local",
            hostName: "Local",
            scope: "same-workspace",
            state: "idle",
            attention: null,
            depth: 0,
            gate: null,
            latestReportStatus: null,
            latestReportSummary: null,
            elapsedMs: 800,
            offline: false,
          },
        ],
        edges: [{ from: "node-plain-idle", to: "node-done-idle", kind: "delegates" }],
        criticalPathIds: ["node-plain-idle", "node-done-idle"],
        blockingNodeIds: [],
      };
    };
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台");
      fireEvent.click(wikiRow);
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "查看图谱" })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: "查看图谱" }));

      await waitFor(() => {
        expect(screen.getAllByText("Finished Worker").length).toBeGreaterThan(0);
      });
      expect(screen.queryByText("状态未知")).toBeNull();
      expect(screen.getAllByText("已完成").length).toBeGreaterThan(0);
      expect(screen.getAllByText("空闲").length).toBeGreaterThan(0);

      // Open Filter popover and filter to 已完成 -> Finished Worker remains active (not dimmed), Standby Coordinator is dimmed
      fireEvent.click(screen.getByRole("button", { name: "筛选" }));
      const pop = document.querySelector<HTMLElement>(".graph-pop")!;
      fireEvent.click(within(pop).getByRole("button", { name: "已完成" }));
      const finishedBtn = screen.getByRole("button", { name: /Finished Worker/ });
      const standbyBtn = screen.getByRole("button", { name: /Standby Coordinator/ });
      expect(finishedBtn.className).not.toContain("is-dim");
      expect(standbyBtn.className).toContain("is-dim");
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("shows truthful child attention/failure/unknown states, segmented progress bar, and inline reconcile/retry/cancel actions in DelegationCard", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origSnap = client.snapshot.bind(client);
    client.snapshot = async () => {
      const snap = await origSnap();
      return {
        ...snap,
        assignments: (snap.assignments ?? []).map((a) =>
          a.id === "asgn-scroll" ? { ...a, status: "unknown" as const, reason: "子 Agent 连接中断，结果未确认" } : a,
        ),
        agents: snap.agents.map((ag) => (ag.id === "a-scroll" ? { ...ag, state: "unknown" as const } : ag)),
      };
    };
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台");
      fireEvent.click(wikiRow);

      // Parallel batch renders segmented progress rail, honest attention/unknown reasons, and recovery actions
      await waitFor(() => {
        expect(screen.getByText(/并行委派组 · 3 项任务/)).toBeTruthy();
        expect(screen.getByText("待权限审批")).toBeTruthy();
        expect(screen.getByText("等待审批 git blame 命令")).toBeTruthy();
        expect(screen.getByText("子 Agent 连接中断，结果未确认")).toBeTruthy();
      });
      const delegSection = document.querySelector<HTMLElement>(".orch-deleg");
      if (!delegSection) throw new Error("Expected .orch-deleg section");
      expect(within(delegSection).getByText("待权限审批")).toBeTruthy();
      expect(document.querySelector(".orch-progress-track")).toBeTruthy();

      // Clicking "重试" on the unknown task transitions it back to running cleanly
      const retryBtn = within(delegSection).getByRole("button", { name: "重试" });
      fireEvent.click(retryBtn);
      await waitFor(() => {
        expect(store.getState().assignments?.find((a) => a.id === "asgn-scroll")?.status).toBe("running");
      });

      // Clicking "中止" cancels an active task cleanly
      const cancelBtns = within(delegSection).getAllByRole("button", { name: "中止" });
      const firstCancelBtn = cancelBtns[0];
      if (!firstCancelBtn) throw new Error("Expected at least one cancel button");
      fireEvent.click(firstCancelBtn);
      await waitFor(() => {
        const statuses = store
          .getState()
          .assignments?.filter((a) => a.id === "asgn-cite" || a.id === "asgn-scroll")
          .map((a) => a.status);
        expect(statuses).toContain("cancelled");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("renders SubagentCard 4 states truthfully and AgentReportCard source chip + file:line jump", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    const openFile = vi.fn();
    const openAgent = vi.fn();
    const i18n = createI18n("zh-CN");
    const noop = () => {};
    const actions: ThreadActions = {
      agent: { id: "a-wiki", workspaceId: "w-ramulus", executor: "codex", title: "协调员" },
      openFile,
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
      await waitFor(() => {
        expect(store.getState().assignments?.some((a) => a.toAgent?.agentId)).toBe(true);
      });
      const firstAsgn = store.getState().assignments?.find((a) => a.toAgent?.agentId);
      if (!firstAsgn?.toAgent) throw new Error("Expected fixture assignment with target agent");
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={i18n}>
            <div>
              <SubagentCard
                fresh={false}
                actions={actions}
                items={[
                  {
                    id: "sub-fail",
                    agentId: "a-wiki",
                    turnId: "t1",
                    order: 1,
                    createdAt: 1000,
                    kind: "subagent",
                    subagentId: "s-1",
                    childAgentId: "a-sub-fail",
                    parentToolCallId: null,
                    title: "代码审计子代理",
                    role: "reviewer",
                    status: "failed",
                    summary: "进程异常退出",
                  },
                ]}
              />
              <SubagentCard
                fresh={false}
                actions={actions}
                items={[
                  {
                    id: "sub-int",
                    agentId: "a-wiki",
                    turnId: "t1",
                    order: 2,
                    createdAt: 1001,
                    kind: "subagent",
                    subagentId: "s-2",
                    parentToolCallId: null,
                    title: "测试子代理",
                    status: "interrupted",
                    summary: null,
                  },
                ]}
              />
              <AgentReportCard
                fresh={false}
                item={{
                  id: "rep-1",
                  agentId: "a-wiki",
                  turnId: "t1",
                  order: 3,
                  createdAt: 1002,
                  kind: "agent_report",
                  reportId: "r1",
                  assignmentId: firstAsgn.id,
                  status: "done",
                  summary: "发现一处空指针风险",
                  findings: [{ severity: "error", title: "缺少判空", detail: "", location: "src/app.ts:42" }],
                  artifacts: [],
                  nextAction: null,
                }}
                actions={actions}
              />
            </div>
          </I18nProvider>
        </HostProvider>,
      );

      const subCards = document.querySelectorAll<HTMLElement>(".orch-subagent");
      expect(subCards.length).toBe(2);
      expect(within(subCards[0] as HTMLElement).getByText("子 Agent 失败")).toBeTruthy();
      expect(within(subCards[0] as HTMLElement).queryByText("子 Agent 完成")).toBeNull();
      expect(within(subCards[1] as HTMLElement).getByText("子 Agent 已中断")).toBeTruthy();
      expect(within(subCards[1] as HTMLElement).queryByText("子 Agent 完成")).toBeNull();

      // Clicking source agent chip navigates to reporting subagent
      fireEvent.click(screen.getByRole("button", { name: `来自 ${firstAsgn.title}` }));
      expect(openAgent).toHaveBeenCalledWith(firstAsgn.toAgent.agentId);

      // Clicking file:line routes to the reporting worker's workspace (cross-worktree/cross-workspace safe)
      fireEvent.click(screen.getByRole("button", { name: "src/app.ts:42" }));
      expect(openFile).toHaveBeenCalledWith("src/app.ts", 42, { workspaceId: "w-main" });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("supports GraphView LR/TB layout switch, critical-path spotlight, minimap toggle, and inline CrossAgentQuestion reply inside Inspector", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      const wikiRow = await screen.findByText("完善仓库 Wiki 工作台");
      fireEvent.click(wikiRow);

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "查看图谱" })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: "查看图谱" }));

      await waitFor(() => {
        expect(document.querySelector(".graph-stage")).toBeTruthy();
        expect(document.querySelector(".graph-hud")).toBeTruthy();
      });

      const stage = document.querySelector<HTMLElement>(".graph-stage")!;
      // Starts clean with no inspector open before user clicks a node
      expect(document.querySelector(".graph-inspector")).toBeNull();

      // Switch orientation to Vertical (TB) via compact Camera HUD
      fireEvent.click(screen.getByRole("button", { name: "纵向层级" }));
      expect(stage.dataset.orient).toBe("tb");

      // Toggle Critical Path spotlight -> non-critical node ("源码引用校验") dims
      const critBtn = screen.getByRole("button", { name: "聚焦关键路径" });
      fireEvent.click(critBtn);
      expect(critBtn.getAttribute("aria-pressed")).toBe("true");
      expect(within(stage).getByRole("button", { name: /源码引用校验/ }).className).toContain("is-dim");
      fireEvent.click(critBtn);

      // Select "源码引用校验" (which has open cross-agent question) -> contextual sheet opens directly with question
      fireEvent.click(within(stage).getByRole("button", { name: /源码引用校验/ }));

      await waitFor(() => {
        expect(screen.getByText("待答复提问")).toBeTruthy();
        expect(screen.getByText(/核对 Wiki 中全部源码路径/)).toBeTruthy();
      });

      // Answer the open CrossAgentQuestion right inside the Graph Inspector!
      const insSection = document.querySelector<HTMLElement>(".graph-ins-question")!;
      fireEvent.click(within(insSection).getByRole("button", { name: "替换为 packages/core" }));
      await waitFor(() => {
        expect(store.getState().crossQuestions?.find((q) => q.id === "cq-cite-1")?.status).toBe("answered");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("coalesces non-adjacent same-coordination delegations across tool calls without crossing notes/prose, renders model+effort on batch rows, and supports Stop all", async () => {
    const turn: Turn = {
      id: "t-batch",
      agentId: "a1",
      index: 1,
      status: "running",
      startedAt: 1000,
      endedAt: null,
      message: null,
    };
    const items: Item[] = [
      {
        id: "u1",
        agentId: "a1",
        turnId: "t-batch",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Scan",
        mentions: [],
      },
      {
        id: "tc1",
        agentId: "a1",
        turnId: "t-batch",
        order: 1,
        createdAt: 1100,
        kind: "tool_call",
        callId: "c1",
        toolKind: "execute",
        title: "git status --short",
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "d1",
        agentId: "a1",
        turnId: "t-batch",
        order: 2,
        createdAt: 1200,
        kind: "delegation",
        assignmentId: "asgn-1",
        coordinationId: "coord-x",
        targetAgentId: "a-c1",
        targetWorkspaceId: "w1",
        targetHostId: "local",
        scope: "same-workspace",
        title: "Host audit",
        profile: "researcher",
        executor: "codex",
        model: "gpt-6.2-sol",
        effort: "xhigh",
        status: "running",
      },
      {
        id: "tc2",
        agentId: "a1",
        turnId: "t-batch",
        order: 3,
        createdAt: 1300,
        kind: "tool_call",
        callId: "c2",
        toolKind: "execute",
        title: "git diff --stat",
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "d2",
        agentId: "a1",
        turnId: "t-batch",
        order: 4,
        createdAt: 1400,
        kind: "delegation",
        assignmentId: "asgn-2",
        coordinationId: "coord-x",
        targetAgentId: "a-c2",
        targetWorkspaceId: "w1",
        targetHostId: "local",
        scope: "same-workspace",
        title: "UI audit",
        profile: "researcher",
        executor: "codex",
        model: "gpt-6.2-sol",
        effort: "xhigh",
        status: "running",
      },
      {
        id: "n1",
        agentId: "a1",
        turnId: "t-batch",
        order: 5,
        createdAt: 1500,
        kind: "note",
        text: "Context compacted",
      },
      {
        id: "d3",
        agentId: "a1",
        turnId: "t-batch",
        order: 6,
        createdAt: 1600,
        kind: "delegation",
        assignmentId: "asgn-3",
        coordinationId: "coord-x",
        targetAgentId: "a-c3",
        targetWorkspaceId: "w1",
        targetHostId: "local",
        scope: "same-workspace",
        title: "After stop note",
        profile: "researcher",
        executor: "codex",
        model: "gpt-6.2-sol",
        effort: "xhigh",
        status: "cancelled",
      },
    ];

    const entries = buildEntries([turn], items);
    // tc1 + tc2 merged into one tools entry, d1 + d2 coalesced into one delegation batch BEFORE note, d3 kept separate AFTER note
    const delegEntries = entries.filter((e) => e.k === "delegation");
    expect(delegEntries).toHaveLength(2);
    expect(delegEntries[0]?.k === "delegation" && delegEntries[0].items.map((x) => x.assignmentId)).toEqual([
      "asgn-1",
      "asgn-2",
    ]);
    expect(delegEntries[1]?.k === "delegation" && delegEntries[1].items.map((x) => x.assignmentId)).toEqual(["asgn-3"]);
    const procEntries = entries.filter((e) => e.k === "process");
    expect(procEntries).toHaveLength(1);
    expect(procEntries[0]?.k === "process" && procEntries[0].steps).toHaveLength(2);

    // Render the 2-task batch card: verifies model+effort chips on batch rows AND "全部中止" cancels all running tasks
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    await store.start();
    const cancelAssignment = vi.fn().mockResolvedValue(undefined);
    const openGraph = vi.fn();
    const actions: ThreadActions = {
      agent: store.getState().agents[0]!,
      openFile: vi.fn(),
      openDiff: vi.fn(),
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: true,
      inspectTurn: vi.fn(),
      checkTurn: vi.fn(),
      restoreInput: vi.fn(),
      copy: vi.fn(),
      onLink: vi.fn(),
      cancelAssignment,
      openGraph,
    };

    try {
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={createI18n("zh-CN")}>
            <DelegationCard
              items={delegEntries[0]!.k === "delegation" ? delegEntries[0]!.items : []}
              actions={actions}
              fresh={false}
            />
          </I18nProvider>
        </HostProvider>,
      );

      expect(screen.getAllByText("gpt-6.2-sol · xhigh")).toHaveLength(2);
      const stopAllBtn = screen.getByRole("button", { name: "全部中止" });
      fireEvent.click(stopAllBtn);
      await waitFor(() => {
        expect(cancelAssignment).toHaveBeenCalledTimes(2);
        expect(cancelAssignment).toHaveBeenCalledWith("asgn-1");
        expect(cancelAssignment).toHaveBeenCalledWith("asgn-2");
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders Right Inspector scenario + L0 tokens, collapsible ramulus-env built-ins, peer access, and built-in skills in Library", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      // Open coordinator showcase Agent ("完善仓库 Wiki 工作台") and reveal the Right Inspector Structure tab
      fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
      const toggleRight = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
        if (!el) throw new Error("toggle-right button not ready");
        return el;
      });
      if (toggleRight.getAttribute("aria-pressed") !== "true") {
        fireEvent.click(toggleRight);
      }
      const structTab = await waitFor(() => {
        const el = Array.from(document.querySelectorAll<HTMLButtonElement>('.hd-right [data-act="rtab"]')).find((btn) =>
          /Agent 结构|Structure/i.test(btn.getAttribute("aria-label") ?? btn.textContent ?? ""),
        );
        if (!el) throw new Error("structure rtab not ready");
        return el;
      });
      fireEvent.click(structTab);
      const rightSidebar = document.getElementById("right-sidebar");
      if (!rightSidebar) throw new Error("expected #right-sidebar");

      await waitFor(
        () => {
          expect(within(rightSidebar).getByText("环境与能力")).toBeTruthy();
          expect(within(rightSidebar).getByText("编排")).toBeTruthy();
          expect(within(rightSidebar).getByText("约 248 tokens")).toBeTruthy();
          expect(within(rightSidebar).getByText("release-checklist")).toBeTruthy();
          expect(within(rightSidebar).getByRole("button", { name: /内置环境能力\s*\d+/ })).toBeTruthy();
          const peers = within(rightSidebar).getByText("跨主机派发 · 2");
          expect(peers.closest(".struct-runtime-card")).toBeTruthy();
          expect(within(rightSidebar).queryByText("访问权限与配额")).toBeNull();
        },
        { timeout: 10_000 },
      );

      // Built-in skills start collapsed; expanding reveals clickable built-in skill pills
      expect(within(rightSidebar).queryByRole("button", { name: "ramulus-genui" })).toBeNull();
      const routerBtn = within(rightSidebar).getByRole("button", { name: /内置环境能力\s*\d+/ });
      fireEvent.click(routerBtn);
      expect(routerBtn.getAttribute("aria-expanded")).toBe("true");
      const genuiBtn = within(rightSidebar).getByRole("button", { name: "ramulus-genui" });
      expect(genuiBtn).toBeTruthy();
      expect(within(rightSidebar).getByRole("button", { name: "ramulus-core" })).toBeTruthy();

      // Click a built-in skill pill -> inspect dialog -> "在资源库中查看" jumps directly to Library › Skills
      fireEvent.click(genuiBtn);
      const openInLibBtn = await screen.findByRole("button", { name: "在资源库中查看" }, { timeout: 10_000 });
      fireEvent.click(openInLibBtn);

      await waitFor(
        () => {
          expect(screen.getAllByText("ramulus-genui").length).toBeGreaterThan(0);
          expect(screen.getAllByText("ramulus-companion-main").length).toBeGreaterThan(0);
        },
        { timeout: 10_000 },
      );
      const creativeTab = screen.getByRole("tab", { name: /设计与操控/ });
      fireEvent.click(creativeTab);
      expect(screen.getAllByText("ramulus-genui").length).toBeGreaterThan(0);
      const knowledgeTab = screen.getByRole("tab", { name: /知识与计划/ });
      fireEvent.click(knowledgeTab);
      expect(screen.getAllByText("ramulus-companion-main").length).toBeGreaterThan(0);
    } finally {
      store.stop();
      client.dispose();
    }
  }, 30_000);

  it("shows runtime permissions and full-width current and prior sessions for a standalone Agent", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const origSnap = client.snapshot.bind(client);
    client.snapshot = async (signal) => {
      const snap = await origSnap(signal);
      return {
        ...snap,
        agents: snap.agents.map((ag) =>
          ag.id === "a-theme"
            ? {
                ...ag,
                title: "Single Agent Default Inspection Check",
                permissionMode: "full",
                nativeRef: { executor: "codex", nativeId: "7200eb2a-4699-43a0-9984-66a23eba223f" },
                nativeSessions: [
                  {
                    executor: "codex",
                    nativeId: "7200eb2a-4699-43a0-9984-66a23eba223f",
                    lastSyncedTurnIndex: 3,
                    resumable: true,
                    updatedAt: Date.now(),
                  },
                  {
                    executor: "claude",
                    nativeId: "a91c041e-2211-4433-8899-001122334455",
                    lastSyncedTurnIndex: 1,
                    resumable: true,
                    updatedAt: Date.now() - 60_000,
                  },
                ],
              }
            : ag,
        ),
      };
    };
    const store = createHostDirectoryStore(client, () => fetch);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

      const matches = await screen.findAllByText("Single Agent Default Inspection Check");
      fireEvent.click(matches[0]!);
      const toggleRight = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
        if (!el) throw new Error("toggle-right button not ready");
        return el;
      });
      if (toggleRight.getAttribute("aria-pressed") !== "true") {
        fireEvent.click(toggleRight);
      }
      const structTab = await waitFor(() => {
        const el = Array.from(document.querySelectorAll<HTMLButtonElement>('.hd-right [data-act="rtab"]')).find((btn) =>
          /Agent 结构|Structure/i.test(btn.getAttribute("aria-label") ?? btn.textContent ?? ""),
        );
        if (!el) throw new Error("structure rtab not ready");
        return el;
      });
      fireEvent.click(structTab);
      const rightSidebar = document.getElementById("right-sidebar");
      if (!rightSidebar) throw new Error("expected #right-sidebar");

      await waitFor(() => {
        // Standalone Agent hides the redundant 1-item tree box and promotes identity into the Hero card
        expect(rightSidebar.querySelector(".struct-hero-title")?.textContent).toBe(
          "Single Agent Default Inspection Check",
        );
        expect(rightSidebar.querySelector(".struct-tree-card")).toBeNull();
        expect(within(rightSidebar).getByText("顶层会话")).toBeTruthy();

        // Runtime card renders tonal permission pill and full-width current + prior native session rows
        expect(rightSidebar.querySelector('.struct-perm-pill[data-perm="full"]')).not.toBeNull();
        const sessionRows = rightSidebar.querySelectorAll(".rm-session-badge.is-row");
        expect(sessionRows).toHaveLength(2);
        expect(sessionRows[0]?.querySelector(".rm-session-badge-exec")?.textContent).toBe("Codex");
        expect(within(rightSidebar).getByText("当前")).toBeTruthy();
        expect(within(rightSidebar).getByText("可续接")).toBeTruthy();
        expect(within(rightSidebar).getByText("7200eb2a…223f")).toBeTruthy();
        expect(within(rightSidebar).getByText("a91c041e…4455")).toBeTruthy();

        expect(within(rightSidebar).queryByText("访问权限与配额")).toBeNull();
      });
    } finally {
      store.dispose?.();
      client.dispose();
    }
  }, 30_000);

  it("folds succeeded Ramulus CLI bash calls when matching worktree_op/delegation cards exist, preserves failed/chained calls, and passes targetWorkspaceId on WorktreeOpCard conflict diffs", async () => {
    const turn: Turn = {
      id: "t-wt-fold",
      agentId: "a1",
      index: 1,
      status: "completed",
      startedAt: 1000,
      endedAt: 2000,
      message: null,
    };
    const items: Item[] = [
      {
        id: "tc-ok-wt",
        agentId: "a1",
        turnId: "t-wt-fold",
        order: 0,
        createdAt: 1000,
        kind: "tool_call",
        callId: "c-ok-wt",
        toolKind: "execute",
        title: '"$RAMULUS_CLI_BIN" worktree create feat/ui --from main',
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "tc-fail-wt",
        agentId: "a1",
        turnId: "t-wt-fold",
        order: 1,
        createdAt: 1050,
        kind: "tool_call",
        callId: "c-fail-wt",
        toolKind: "execute",
        title: '"$RAMULUS_CLI_BIN" worktree create feat/dup --from main',
        input: null,
        output: "branch_already_exists",
        status: "completed",
        exitCode: 1,
        locations: [],
        diffs: [],
      },
      {
        id: "tc-chain",
        agentId: "a1",
        turnId: "t-wt-fold",
        order: 2,
        createdAt: 1070,
        kind: "tool_call",
        callId: "c-chain",
        toolKind: "execute",
        title: '"$RAMULUS_CLI_BIN" worktree create feat/ui && ls',
        input: null,
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      },
      {
        id: "wt-op-1",
        agentId: "a1",
        turnId: "t-wt-fold",
        order: 3,
        createdAt: 1100,
        kind: "worktree_op",
        operationId: "wtop-1",
        opKind: "create",
        status: "completed",
        sourceWorkspaceId: "w-main",
        targetPath: "/tmp/wt-ui",
        targetWorkspaceId: "w-wt-ui",
        branch: "feat/ui",
        conflictedFiles: ["src/app.ts"],
        message: "Created",
        targetAgentId: "a-target-1",
        prUrl: "https://github.com/org/repo/pull/42",
        prNumber: 42,
      },
    ];

    const entries = buildEntries([turn], items);
    const procEntries = entries.filter((e) => e.k === "process");
    expect(procEntries).toHaveLength(1);
    const remainingCallIds =
      procEntries[0]?.k === "process"
        ? procEntries[0].steps.flatMap((s) => (s.k === "tool" ? [s.item.callId] : []))
        : [];
    expect(remainingCallIds).toEqual(["c-fail-wt", "c-chain"]);

    // Verify WorktreeOpCard routes conflict diff clicks to item.targetWorkspaceId and renders targetAgent + PR buttons.
    const { WorktreeOpCard } = await import("./OrchestrationCards.tsx");
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client);
    await store.start();
    const openDiff = vi.fn();
    const openAgent = vi.fn();
    const onLink = vi.fn();
    try {
      const wtItem = items[3]!;
      render(
        <HostProvider store={store}>
          <I18nProvider i18n={createI18n("zh-CN")}>
            <WorktreeOpCard
              item={wtItem as Extract<Item, { kind: "worktree_op" }>}
              actions={{
                agent: store.getState().agents[0]!,
                openFile: vi.fn(),
                openDiff,
                openAgent,
                answerPermission: vi.fn(),
                focusQuestion: vi.fn(),
                stop: vi.fn(),
                canStop: true,
                inspectTurn: vi.fn(),
                checkTurn: vi.fn(),
                restoreInput: vi.fn(),
                copy: vi.fn(),
                onLink,
              }}
              fresh={false}
            />
          </I18nProvider>
        </HostProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "src/app.ts" }));
      expect(openDiff).toHaveBeenCalledWith("src/app.ts", "w-wt-ui");
      fireEvent.click(screen.getByRole("button", { name: "打开目标 Agent" }));
      expect(openAgent).toHaveBeenCalledWith("a-target-1");
      fireEvent.click(screen.getByRole("button", { name: "打开 PR #42" }));
      expect(onLink).toHaveBeenCalledWith("https://github.com/org/repo/pull/42");
    } finally {
      store.stop();
      client.dispose();
    }
  });
});
