import type { Agent, Assignment, BrowserSession, ComputerSession, TerminalInfo, Workspace } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import type { T } from "../../i18n.tsx";
import {
  buildAgentOwnershipIndex,
  formatWorktreeOwnershipTooltip,
  resolveAgentById,
  sidebarAgentWorktrees,
  summarizeOwnedSessions,
} from "./agent-ownership.ts";
import { collectAgentRuntimeSessions } from "./runtime-sessions.ts";

const mockT = ((key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${JSON.stringify(params)}` : key) as unknown as T;

function makeWs(overrides: Partial<Workspace> & Pick<Workspace, "id" | "name">): Workspace {
  return {
    projectId: "p-1",
    hostId: "h-1",
    path: `/repo/${overrides.id}`,
    branch: overrides.name,
    primary: false,
    worktree: false,
    originWorkspaceId: null,
    createdByAgentId: null,
    baseRef: null,
    role: null,
    unavailable: null,
    archived: false,
    createdAt: 100,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> & Pick<Agent, "id" | "title">): Agent {
  return {
    workspaceId: "w-main",
    executor: "claude",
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

describe("agent-ownership index", () => {
  it("shows explicit sibling links without duplicating a conversation or changing its checkout", () => {
    const git = {
      repoKey: "1".repeat(16),
      gitCommonDir: "/repo/.git",
      primaryPath: "/repo",
      headCommit: null,
      detached: false,
    };
    const home = makeWs({ id: "w-main", name: "Home", git, primary: true });
    const agent = makeAgent({ id: "owner", title: "Review" });
    const child = makeAgent({ id: "sub", title: "Child", parentId: agent.id });
    const older = makeWs({ id: "older", name: "One", git, worktree: true, linkedAgentId: agent.id });
    const newer = { ...older, id: "newer", createdAt: 200 };
    const created = { ...older, id: "created", createdAt: 300, linkedAgentId: null, createdByAgentId: agent.id };
    const agents = [child, agent];
    const workspaces = [home, older, newer, created];
    const index = buildAgentOwnershipIndex({ agents, workspaces, t: mockT });
    expect(index.relatedWorktreesByAgent.get(agent.id)).toEqual([older, newer, created]);
    expect(index.worktreeInfo.get(older.id)?.linkedAgent).toBe(agent);
    expect(index.worktreeInfo.get(older.id)?.creatorAgent).toBeNull();
    expect(sidebarAgentWorktrees(agents, workspaces)).toEqual(
      new Map([
        [agent.id, newer.id],
        [child.id, newer.id],
      ]),
    );
    expect(sidebarAgentWorktrees(agents, [home, older, { ...newer, archived: true }]).get(agent.id)).toBe(older.id);
    expect(sidebarAgentWorktrees(agents, [home, { ...older, linkedAgentId: null }]).size).toBe(0);
    const unrelated = { ...older, git: { ...git, repoKey: "2".repeat(16) } };
    expect(sidebarAgentWorktrees(agents, [home, unrelated]).size).toBe(0);
    expect(agent.workspaceId).toBe(home.id);
  });

  it("places the intact conversation tree under its latest worktree and falls back when it disappears", () => {
    const home = makeWs({ id: "home", name: "Main", primary: true });
    const creator = makeAgent({ id: "a", workspaceId: home.id, title: "Creator" });
    const child = makeAgent({ id: "child", workspaceId: home.id, parentId: creator.id, title: "Child" });
    const older = makeWs({ id: "older", name: "A", worktree: true, createdByAgentId: creator.id });
    const newer = { ...older, id: "newer", createdAt: 200 };
    const other = { ...older, id: "other", createdByAgentId: child.id };
    const agents = [child, creator];
    const placements = (workspaces: Workspace[]) => sidebarAgentWorktrees(agents, [home, other, ...workspaces]);
    expect(placements([newer, older])).toEqual(
      new Map([
        [creator.id, newer.id],
        [child.id, newer.id],
      ]),
    );
    expect(placements([older, { ...newer, archived: true }]).get(creator.id)).toBe(older.id);
    expect(placements([]).size).toBe(0);
    expect(placements([{ ...older, projectId: "another-project" }]).size).toBe(0);
    expect(creator.workspaceId).toBe(home.id);
  });

  it("never links to a similarly named Agent on another Host", () => {
    const ws = makeWs({ id: "remote~wt", name: "Topic", worktree: true, createdByAgentId: "remote~a" });
    const agents = [makeAgent({ id: "other~a", title: "Other" })];
    const index = buildAgentOwnershipIndex({ agents, workspaces: [ws], t: mockT });
    expect(index.worktreeInfo.get(ws.id)?.creatorAgent).toBeNull();
  });

  it("groups owned runtime sessions by Agent with multi-Host scoped ID fallback across Worktrees", () => {
    const mainWs = makeWs({ id: "w-main", name: "ramulus", primary: true, branch: "main" });
    const emptyWt = makeWs({
      id: "w-empty",
      name: "wt/oauth-fix",
      worktree: true,
      originWorkspaceId: "w-main",
      createdByAgentId: "a-1",
      branch: "wt/oauth-fix",
    });
    const busyWt = makeWs({
      id: "w-busy",
      name: "wt/sync-v2",
      worktree: true,
      originWorkspaceId: "w-main",
      createdByAgentId: "a-2",
      branch: "wt/sync-v2",
    });
    const archivedCreatorWt = makeWs({
      id: "w-old",
      name: "wt/old",
      worktree: true,
      originWorkspaceId: "w-main",
      createdByAgentId: "a-old",
      branch: "wt/old",
    });

    const a1 = makeAgent({ id: "a-1", title: "Fix OAuth", workspaceId: "w-main", state: "running" });
    const a2 = makeAgent({
      id: "a-2",
      title: "Refactor Sync",
      workspaceId: "w-main",
      state: "waiting",
      attention: "approval",
    });
    const a2Worker = makeAgent({ id: "a-2-w", title: "Migrate Storage", workspaceId: "w-busy", state: "running" });
    const aOld = makeAgent({ id: "a-old", title: "Legacy Cleanup", workspaceId: "w-main", archived: true });

    const assignments: Assignment[] = [
      {
        id: "asgn-1",
        coordinationId: "cord-2",
        suiteName: null,
        suiteDigest: null,
        runId: null,
        hasExplicitReport: false,
        dispatchCommandId: null,
        parentAssignmentId: null,
        scope: "sibling-worktree",
        depth: 1,
        status: "running",
        title: "Migrate storage",
        profile: "worker",
        executor: "claude",
        model: null,
        effort: null,
        permissionMode: "auto",
        rootAgent: { hostId: "h-1", dataEpoch: "e-1", agentId: "a-2", workspaceId: "w-main" },
        fromAgent: { hostId: "h-1", dataEpoch: "e-1", agentId: "a-2", workspaceId: "w-main" },
        toAgent: { hostId: "h-1", dataEpoch: "e-1", agentId: "a-2-w", workspaceId: "w-busy" },
        targetHostId: "h-1",
        targetWorkspaceId: "w-busy",
        dependsOn: [],
        gate: "auto",
        context: {
          objective: "Migrate storage",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
        latestReportId: null,
        reason: null,
        createdAt: 100,
        updatedAt: 100,
        completedAt: null,
      },
    ];

    const terminals: TerminalInfo[] = [
      {
        id: "t-1",
        workspaceId: "w-main",
        title: "pnpm dev",
        ownerKind: "agent",
        agentId: "a-1",
        running: true,
        exitCode: null,
      },
      {
        id: "t-user",
        workspaceId: "w-main",
        title: "zsh",
        ownerKind: "user",
        agentId: null,
        running: true,
        exitCode: null,
      },
    ];
    const browserSessions: BrowserSession[] = [
      {
        id: "b-1",
        workspaceId: "w-main",
        agentId: "remote~a-1",
        ownerKind: "agent",
        name: "preview",
        customTitle: null,
        lifecycle: "task",
        url: "http://localhost:5173",
        title: "App",
        favicon: null,
        profileId: "default",
        viewport: "responsive",
        customViewport: null,
        rotated: false,
        zoom: 1,
        appearance: "system",
        state: "handoff_waiting",
        backend: "headless_cdp",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        audible: false,
        muted: false,
        consoleErrorCount: 0,
        networkErrorCount: 0,
        lastError: null,
        controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
        handoff: null,
        createdAt: 100,
        updatedAt: 100,
        lastActivityAt: 100,
      },
    ];
    const computerSessions: ComputerSession[] = [
      {
        id: "c-1",
        targetId: "display:1",
        target: {
          id: "display:1",
          kind: "display",
          label: "External Display #1",
          appName: null,
          detail: null,
          pid: null,
          windowId: null,
          displayId: 1,
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          pixelScale: 2,
          spaceId: null,
          onCurrentSpace: true,
          backgroundCapable: true,
          geometryEpoch: 1,
        },
        workspaceId: null,
        agentId: "a-2-w",
        ownerKind: "agent",
        state: "observing",
        controller: { kind: "agent", actorId: "a-2-w", leaseId: null, expiresAt: null },
        transport: "local_ws",
        qualityPreset: "auto",
        recordingPath: null,
        handoff: null,
        createdAt: 100,
        updatedAt: 100,
      },
    ];

    const index = buildAgentOwnershipIndex({
      agents: [a1, a2, a2Worker, aOld],
      workspaces: [mainWs, emptyWt, busyWt, archivedCreatorWt],
      assignments,
      terminals,
      browserSessions,
      computerSessions,
      t: mockT,
    });

    // Owned sessions mounted under a-1 (including unscoped fallback) and a-2-w (including unbound workspaceId: null)
    const a1Sessions = index.sessionsByAgent.get("a-1") ?? [];
    expect(a1Sessions.map((s) => s.id)).toEqual(["b-1", "t-1"]);
    const sum = summarizeOwnedSessions(a1Sessions);
    expect(sum).toEqual({ terminals: 1, browsers: 1, computers: 0, attention: true, error: false });
    expect(index.sessionsByAgent.get("a-2-w")?.map((s) => s.id)).toEqual(["c-1"]);

    const emptyInfo = index.worktreeInfo.get("w-empty");
    expect(emptyInfo?.creatorAgent).toBe(a1);
    expect(formatWorktreeOwnershipTooltip(emptyInfo, mockT)).toContain('wt.owner.createdBy:{"name":"Fix OAuth"}');

    const oldInfo = index.worktreeInfo.get("w-old");
    expect(oldInfo?.creatorAgent).toBe(aOld);
    expect(formatWorktreeOwnershipTooltip(oldInfo, mockT)).toContain(
      'wt.owner.createdByArchived:{"name":"Legacy Cleanup"}',
    );

    const busyInfo = index.worktreeInfo.get("w-busy");
    expect(busyInfo?.residentAgents.map((a) => a.id)).toEqual(["a-2-w"]);
    expect(busyInfo?.creatorAgent).toBe(a2);
    expect(formatWorktreeOwnershipTooltip(busyInfo, mockT)).toBe(
      'wt.owner.createdBy:{"name":"Refactor Sync"} · wt.owner.residents:{"names":"Migrate Storage"}',
    );

    // Related worktrees per agent (excluding self workspace)
    expect(index.relatedWorktreesByAgent.get("a-1")?.map((w) => w.id)).toEqual(["w-empty"]);
    expect(index.relatedWorktreesByAgent.get("a-2")?.map((w) => w.id)).toEqual(["w-busy"]);
  });

  it("enforces cross-host ID prefix isolation and skips unavailable worktrees in sidebarAgentWorktrees", () => {
    const remoteB = makeAgent({ id: "hostB~a-1", workspaceId: "hostB~w-1", title: "Remote B" });
    const byId = new Map<string, Agent>([[remoteB.id, remoteB]]);
    const byRawId = new Map<string, Agent[]>([["a-1", [remoteB]]]);

    // Scoped ID for hostA must never cross-match hostB even when hostB is the sole raw-ID candidate.
    expect(resolveAgentById("hostA~a-1", byId, byRawId)).toBeNull();
    expect(resolveAgentById("hostB~a-1", byId, byRawId)).toBe(remoteB);

    const sessions = collectAgentRuntimeSessions(
      {
        terminals: [
          {
            id: "hostB~term-1",
            workspaceId: "hostB~w-1",
            agentId: "hostB~a-1",
            title: "Build",
            cwd: "/tmp",
            cols: 80,
            rows: 24,
            running: true,
            exitCode: null,
            ownerKind: "agent",
            createdAt: 100,
          },
        ],
      },
      "hostA~a-1",
      mockT,
    );
    expect(sessions).toHaveLength(0);

    const homeWs = makeWs({ id: "w-home", name: "home", primary: true, worktree: false });
    const unavailableWt = makeWs({
      id: "w-broken",
      name: "broken",
      primary: false,
      worktree: true,
      unavailable: "Missing worktree directory",
      createdByAgentId: "a-local",
    });
    const localAgent = makeAgent({ id: "a-local", workspaceId: "w-home", title: "Local" });
    expect(sidebarAgentWorktrees([localAgent], [homeWs, unavailableWt]).size).toBe(0);
  });
});
