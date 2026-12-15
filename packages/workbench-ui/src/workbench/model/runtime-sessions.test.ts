import type { BrowserSession, ComputerSession, TerminalInfo } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import type { T } from "../../i18n.tsx";
import {
  collectAgentRuntimeSessions,
  collectAllRuntimeSessions,
  collectUnboundRuntimeSessions,
  collectWorkspaceRuntimeSessions,
  formatRuntimeOwnerTag,
  sessionMatchesQuery,
  toTerminalSessionView,
} from "./runtime-sessions.ts";

const mockT = ((key: string, params?: Record<string, string | number>) =>
  params ? `${key}:${JSON.stringify(params)}` : key) as unknown as T;

const SAMPLE_TERMINALS: TerminalInfo[] = [
  {
    id: "term-1",
    workspaceId: "ws-1",
    title: "zsh",
    name: "dev",
    ownerKind: "user",
    agentId: null,
    running: true,
    exitCode: null,
    updatedAt: 100,
  },
  {
    id: "term-2",
    workspaceId: "ws-1",
    title: "vitest",
    name: "tests",
    ownerKind: "agent",
    agentId: "ag-1",
    running: false,
    exitCode: 1,
    updatedAt: 200,
  },
];

const SAMPLE_BROWSERS: BrowserSession[] = [
  {
    id: "bs-1",
    workspaceId: "ws-1",
    agentId: "ag-1",
    ownerKind: "agent",
    name: "login",
    customTitle: null,
    lifecycle: "task",
    url: "https://example.com/login",
    title: "Sign in",
    favicon: null,
    profileId: "default",
    viewport: "desktop",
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
    consoleErrorCount: 2,
    networkErrorCount: 0,
    lastError: null,
    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
    handoff: {
      handoffId: "bh-1",
      agentId: "ag-1",
      kind: "login",
      reason: "Enter 2FA code",
      status: "waiting",
      requestedAt: 250,
      resolvedAt: null,
      resolutionNote: null,
    },
    createdAt: 100,
    updatedAt: 300,
    lastActivityAt: 300,
  },
  {
    id: "bs-unbound",
    workspaceId: null,
    agentId: null,
    ownerKind: "user",
    name: "docs",
    customTitle: null,
    lifecycle: "workspace",
    url: "https://docs.example.com",
    title: "Docs",
    favicon: null,
    profileId: "default",
    viewport: "responsive",
    customViewport: null,
    rotated: false,
    zoom: 1,
    appearance: "system",
    state: "ready",
    backend: "desktop_bridge",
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
    updatedAt: 150,
    lastActivityAt: 150,
  },
];

const SAMPLE_COMPUTERS: ComputerSession[] = [
  {
    id: "cs-1",
    targetId: "t-1",
    target: {
      id: "t-1",
      kind: "window",
      label: "Safari",
      detail: null,
      appName: "Safari",
      pid: 100,
      windowId: 1,
      displayId: 1,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      spaceId: 1,
      onCurrentSpace: true,
      backgroundCapable: true,
      geometryEpoch: 1,
    },
    workspaceId: "ws-1",
    agentId: "ag-1",
    ownerKind: "agent",
    state: "stopped",
    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
    transport: "local_ws",
    qualityPreset: "auto",
    recordingPath: null,
    handoff: null,
    createdAt: 100,
    updatedAt: 220,
  },
];

describe("runtime-sessions projection helpers", () => {
  it("prioritizes attention sessions and orders workspace sessions deterministically", () => {
    const items = collectWorkspaceRuntimeSessions(
      { terminals: SAMPLE_TERMINALS, browserSessions: SAMPLE_BROWSERS, computerSessions: SAMPLE_COMPUTERS },
      "ws-1",
      mockT,
    );
    expect(items.map((x) => x.id)).toEqual(["bs-1", "term-2", "cs-1", "term-1"]);
    expect(items[0]?.needsAttention).toBe(true);
    expect(items[0]?.tone).toBe("attention");
    expect(items[1]?.tone).toBe("error");
    expect(items[2]?.tone).toBe("error");
    expect(items[3]?.tone).toBe("running");
  });

  it("isolates unbound Host sessions cleanly", () => {
    const unbound = collectUnboundRuntimeSessions(
      { browserSessions: SAMPLE_BROWSERS, computerSessions: SAMPLE_COMPUTERS },
      mockT,
    );
    expect(unbound.map((x) => x.id)).toEqual(["bs-unbound"]);
  });

  it("collects all runtime sessions owned by a specific Agent", () => {
    const owned = collectAgentRuntimeSessions(
      { terminals: SAMPLE_TERMINALS, browserSessions: SAMPLE_BROWSERS, computerSessions: SAMPLE_COMPUTERS },
      "ag-1",
      mockT,
    );
    expect(owned.map((x) => x.id).sort()).toEqual(["bs-1", "cs-1", "term-2"]);
  });

  it("matches URIs, titles, kinds, and owner labels cleanly", () => {
    const all = collectAllRuntimeSessions(
      { terminals: SAMPLE_TERMINALS, browserSessions: SAMPLE_BROWSERS, computerSessions: SAMPLE_COMPUTERS },
      mockT,
    );
    const login = all.find((x) => x.id === "bs-1");
    expect(login).toBeDefined();
    if (!login) return;
    expect(login.uri).toBe("ramulus://browser/bs-1");
    expect(sessionMatchesQuery(login, "ramulus://browser/bs-1")).toBe(true);
    expect(sessionMatchesQuery(login, "browser")).toBe(true);
    expect(sessionMatchesQuery(login, "nonexistent")).toBe(false);
    expect(formatRuntimeOwnerTag("user", mockT)).toBeNull();
    expect(formatRuntimeOwnerTag("agent", mockT)).toBe("sessions.ownerAgent");
  });

  it("keeps user sessions ahead of agent sessions in ascending creation order across rapid lastActivityAt updates", () => {
    const baseBrowser = SAMPLE_BROWSERS[1] as BrowserSession;
    const u1: BrowserSession = {
      ...baseBrowser,
      id: "bs-user-1",
      workspaceId: "ws-1",
      ownerKind: "user",
      agentId: null,
      name: "Ramulus Main",
      state: "ready",
      createdAt: 500,
      updatedAt: 500,
      lastActivityAt: 500,
    };
    const u2: BrowserSession = {
      ...baseBrowser,
      id: "bs-user-2",
      workspaceId: "ws-1",
      ownerKind: "user",
      agentId: null,
      name: "Ramulus Secondary",
      state: "ready",
      createdAt: 1_500,
      updatedAt: 1_500,
      lastActivityAt: 1_500,
    };
    const a1: BrowserSession = {
      ...baseBrowser,
      id: "bs-a",
      workspaceId: "ws-1",
      ownerKind: "agent",
      agentId: "ag-1",
      name: "accept-companion-ux",
      state: "ready",
      createdAt: 1_000,
      updatedAt: 1_000,
      lastActivityAt: 1_000,
    };
    const a2: BrowserSession = {
      ...baseBrowser,
      id: "bs-b",
      workspaceId: "ws-1",
      ownerKind: "agent",
      agentId: "ag-2",
      name: "accept-agents-ui",
      state: "agent_acting",
      createdAt: 2_000,
      updatedAt: 2_000,
      lastActivityAt: 2_000,
    };
    const a3: BrowserSession = {
      ...baseBrowser,
      id: "bs-c",
      workspaceId: "ws-1",
      ownerKind: "agent",
      agentId: "ag-3",
      name: "lib-audit",
      state: "ready",
      createdAt: 2_000,
      updatedAt: 1_500,
      lastActivityAt: 1_500,
    };

    const initial = collectWorkspaceRuntimeSessions({ browserSessions: [a3, u2, a1, u1, a2] }, "ws-1", mockT);
    // User sessions stay anchored first (createdAt ASC), followed by Agent sessions (createdAt ASC, id tie-break)
    expect(initial.map((x) => x.id)).toEqual(["bs-user-1", "bs-user-2", "bs-a", "bs-b", "bs-c"]);

    // Rapid alternating activity bursts and state transitions must never reshuffle rows
    const afterBurst = collectWorkspaceRuntimeSessions(
      {
        browserSessions: [
          { ...u1, updatedAt: 600, lastActivityAt: 600 },
          { ...u2, updatedAt: 9_500, lastActivityAt: 9_500 },
          { ...a1, state: "agent_acting", updatedAt: 9_999, lastActivityAt: 9_999 },
          { ...a2, state: "ready", updatedAt: 2_100, lastActivityAt: 2_100 },
          { ...a3, state: "agent_acting", updatedAt: 8_888, lastActivityAt: 8_888 },
        ],
      },
      "ws-1",
      mockT,
    );
    expect(afterBurst.map((x) => x.id)).toEqual(["bs-user-1", "bs-user-2", "bs-a", "bs-b", "bs-c"]);
  });

  it("projects opt-in interactive terminal agent activity states into tones, labels, and attention flags", () => {
    const base = SAMPLE_TERMINALS[0];
    if (!base) throw new Error("missing sample terminal");
    const working = toTerminalSessionView(
      {
        ...base,
        activity: {
          state: "running",
          source: "claude",
          summary: "Refactoring watcher.ts",
          updatedAt: 500,
          unread: false,
        },
      },
      mockT,
    );
    expect(working.tone).toBe("acting");
    expect(working.stateLabel).toBe("Refactoring watcher.ts");
    expect(working.needsAttention).toBe(false);

    const workingDefault = toTerminalSessionView(
      {
        ...base,
        activity: { state: "running", source: "claude", summary: null, updatedAt: 500, unread: false },
      },
      mockT,
    );
    expect(workingDefault.tone).toBe("acting");
    expect(workingDefault.stateLabel).toBe("term.agentWorking");

    const attention = toTerminalSessionView(
      {
        ...base,
        activity: { state: "needs-input", source: "codex", summary: null, updatedAt: 600, unread: true },
      },
      mockT,
    );
    expect(attention.tone).toBe("attention");
    expect(attention.stateLabel).toBe("term.agentNeedsInput");
    expect(attention.needsAttention).toBe(true);

    const finishedUnread = toTerminalSessionView(
      {
        ...base,
        activity: { state: "idle", source: "opencode", summary: null, updatedAt: 700, unread: true },
      },
      mockT,
    );
    expect(finishedUnread.tone).toBe("running");
    expect(finishedUnread.stateLabel).toBe("term.agentFinished");
    expect(finishedUnread.needsAttention).toBe(true);

    const finishedRead = toTerminalSessionView(
      {
        ...base,
        activity: { state: "idle", source: "opencode", summary: null, updatedAt: 700, unread: false },
      },
      mockT,
    );
    expect(finishedRead.tone).toBe("running");
    expect(finishedRead.stateLabel).toBe("sessions.state.running");
    expect(finishedRead.needsAttention).toBe(false);
  });
});
