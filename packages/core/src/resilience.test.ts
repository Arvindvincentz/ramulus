import { describe, expect, it } from "vitest";
import {
  Agent,
  AssignmentBlockerDetail,
  CompanionStreamPhase,
  ComputerTarget,
  clampText,
  defaultPermissionPrefs,
  NotificationRecord,
  normalizeAssignmentBlockerDetail,
  parseConversationResilient,
  parseHostEventResilient,
  parseSnapshotResilient,
} from "./index.ts";

const VALID_HOST = {
  id: "host-1",
  name: "Test Host",
  kind: "local" as const,
  status: "online" as const,
  version: "0.1.0",
  dataEpoch: "epoch-1",
  instanceId: "inst-1",
};

const VALID_ASSIGNMENT = {
  id: "asgn-1",
  coordinationId: "coord-1",
  suiteName: null,
  suiteDigest: null,
  rootAgent: { hostId: "host-1", dataEpoch: "epoch-1", agentId: "a-root", workspaceId: "ws-1" },
  parentAssignmentId: null,
  fromAgent: { hostId: "host-1", dataEpoch: "epoch-1", agentId: "a-root", workspaceId: "ws-1" },
  toAgent: { hostId: "host-1", dataEpoch: "epoch-1", agentId: "a-child", workspaceId: "ws-1" },
  targetHostId: "host-1",
  targetWorkspaceId: "ws-1",
  scope: "same-workspace" as const,
  depth: 1,
  title: "Run verification suite",
  profile: null,
  executor: "claude",
  model: null,
  effort: null,
  dependsOn: [],
  gate: "auto" as const,
  context: {
    objective: "Verify everything",
    background: "",
    decisions: [],
    constraints: [],
    acceptanceCriteria: [],
    refs: [],
  },
  status: "blocked" as const,
  runId: null,
  latestReportId: null,
  hasExplicitReport: false,
  dispatchCommandId: null,
  reason: "Awaiting permission approval",
  blockerDetail: null,
  createdAt: 1000,
  updatedAt: 1000,
  completedAt: null,
};

describe("bounded read-model normalization and resilient protocol decoding", () => {
  it("clamps text safely without splitting UTF-16 surrogate pairs", () => {
    expect(clampText("short", 10)).toBe("short");
    const withEmoji = `${"a".repeat(8)}🚀tail`;
    const clamped = clampText(withEmoji, 10);
    expect(clamped.length).toBeLessThanOrEqual(10);
    // Must not end with an unpaired high surrogate before the ellipsis
    expect(clamped).toBe(`${"a".repeat(8)}…`);
    expect(clampText("abcdef", 1)).toBe("a");
    expect(clampText("abcdef", 0)).toBe("");
  });

  it("normalizes overlong blockerDetail.tool (195 chars) and options instead of rejecting", () => {
    const longCommandTitle = `Run shell command: ${"pnpm --filter @ramulus/host test --run ".repeat(5)}`;
    expect(longCommandTitle.length).toBeGreaterThan(190);
    const longOption = `Allow this long command once (${"x".repeat(240)})`;

    const parsed = AssignmentBlockerDetail.parse({
      kind: "approval",
      requestId: "req-1",
      summary: "s".repeat(1200),
      tool: longCommandTitle,
      command: "c".repeat(1500),
      options: Array.from({ length: 12 }, () => longOption),
    });

    expect(parsed.tool!.length).toBeLessThanOrEqual(160);
    expect(parsed.tool!.endsWith("…")).toBe(true);
    expect(parsed.summary.length).toBeLessThanOrEqual(1000);
    expect(parsed.command!.length).toBeLessThanOrEqual(1000);
    expect(parsed.options!.length).toBe(8);
    expect(parsed.options!.every((opt) => opt.length <= 200)).toBe(true);

    const normalized = normalizeAssignmentBlockerDetail({
      kind: "approval",
      summary: "   ",
      tool: longCommandTitle,
      command: "   ",
      options: [longOption, "   "],
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.summary).toBe("Awaiting permission approval");
    expect(normalized!.tool!.length).toBeLessThanOrEqual(160);
    expect(normalized!.command).toBeNull();
    expect(normalized!.options).toHaveLength(1);
    expect(normalized!.options![0]!.length).toBeLessThanOrEqual(200);

    // Defensive against malformed historical JSON shapes persisted in SQLite
    const malformed = normalizeAssignmentBlockerDetail({
      kind: "unexpected_kind" as never,
      summary: 123 as never,
      tool: longCommandTitle,
      options: [{ label: "Allow once" } as never, 42 as never, "Reject"],
    });
    expect(malformed).not.toBeNull();
    expect(malformed?.kind).toBe("approval");
    expect(malformed?.summary).toBe("Awaiting permission approval");
    expect(malformed?.tool?.length).toBeLessThanOrEqual(160);
    expect(malformed?.options).toEqual(["Allow once", "Reject"]);
  });

  it("clamps overlong display strings on sibling read models (CompanionStreamPhase, ComputerTarget, Agent, NotificationRecord)", () => {
    const phase = CompanionStreamPhase.parse({
      type: "companion.phase",
      companionId: "companion-1",
      turnId: "turn-1",
      phase: "waiting",
      startedAt: 1000,
      toolTitle: "t".repeat(240),
      toolKind: "k".repeat(80),
      detail: "d".repeat(400),
    });
    expect(phase.toolTitle!.length).toBeLessThanOrEqual(160);
    expect(phase.toolKind!.length).toBeLessThanOrEqual(48);
    expect(phase.detail!.length).toBeLessThanOrEqual(240);

    const target = ComputerTarget.parse({
      id: "win-1",
      kind: "window",
      label: "w".repeat(320),
      detail: "d".repeat(320),
      appName: "Chrome",
      pid: 123,
      windowId: 456,
      displayId: 1,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      spaceId: 1,
      onCurrentSpace: true,
      backgroundCapable: true,
      geometryEpoch: 1,
    });
    expect(target.label.length).toBeLessThanOrEqual(250);
    expect(target.detail!.length).toBeLessThanOrEqual(250);

    const agent = Agent.parse({
      id: "a-1",
      workspaceId: "ws-1",
      title: "Agent",
      pendingNativeTitle: "p".repeat(260),
      executor: "claude",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(agent.pendingNativeTitle!.length).toBeLessThanOrEqual(200);

    const notif = NotificationRecord.parse({
      id: "ntf-1",
      kind: "agent.approval",
      priority: "urgent",
      title: "n".repeat(240),
      body: "b".repeat(800),
      hostId: "host-1",
      deepLink: "l".repeat(320),
      groupKey: "g".repeat(240),
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(notif.title.length).toBeLessThanOrEqual(160);
    expect(notif.body.length).toBeLessThanOrEqual(600);
    expect(notif.deepLink!.length).toBeLessThanOrEqual(256);
    expect(notif.groupKey!.length).toBeLessThanOrEqual(160);
  });

  it("isolates malformed records in parseSnapshotResilient without rejecting the whole snapshot", () => {
    const raw = {
      seq: 12,
      host: VALID_HOST,
      executors: [],
      projects: [],
      workspaces: [],
      agents: [],
      library: [],
      librarySettings: "corrupt-settings-object",
      assignments: [
        VALID_ASSIGNMENT,
        // Assignment with invalid blockerDetail.kind -> salvaged by stripping blockerDetail
        {
          ...VALID_ASSIGNMENT,
          id: "asgn-salvage",
          blockerDetail: { kind: "future_unknown_kind", summary: "Something new" },
        },
        // Completely broken assignment record -> quarantined without affecting the other two
        { id: "asgn-broken", status: "not_a_real_status" },
      ],
    };

    const res = parseSnapshotResilient(raw, 5000);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.seq).toBe(12);
    expect(res.snapshot.assignments?.map((a) => a.id)).toEqual(["asgn-1", "asgn-salvage"]);
    expect(res.snapshot.assignments?.[1]?.blockerDetail).toBeNull();
    expect(res.snapshot.librarySettings).toBeUndefined();
    expect(
      res.issues.some((i) => i.slice === "assignments" && i.recordId === "asgn-salvage" && i.action === "sanitized"),
    ).toBe(true);
    expect(
      res.issues.some(
        (i) => i.slice === "assignments" && i.recordId === "asgn-broken" && i.action === "quarantined_record",
      ),
    ).toBe(true);
    expect(res.issues.some((i) => i.slice === "librarySettings" && i.action === "dropped_slice")).toBe(true);
  });

  it("fails closed only when snapshot core (seq or host) is invalid", () => {
    const res = parseSnapshotResilient({ seq: "bad", host: null });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.issues.every((i) => i.action === "fatal_core")).toBe(true);
  });

  it("retains Host permission settings during snapshot hydration", () => {
    const permissionSettings = {
      revision: 3,
      prefs: {
        ...defaultPermissionPrefs(),
        defaultMode: "full",
        confirmedFullWorkspaces: { "ws-1": true },
      },
    };
    const result = parseSnapshotResilient({
      seq: 4,
      host: VALID_HOST,
      executors: [],
      projects: [],
      workspaces: [],
      agents: [],
      library: [],
      permissionSettings,
    });
    expect(result.ok && result.snapshot.permissionSettings).toEqual(permissionSettings);
  });

  it("salvages or skips incompatible durable HostEvents while preserving cursor seq", () => {
    // 1. Unknown future event type with valid seq -> advances cursor cleanly
    const unknownEv = parseHostEventResilient({ seq: 42, type: "future.domain.upserted", payload: { x: 1 } }, 7000);
    expect(unknownEv.ok).toBe(true);
    if (unknownEv.ok) {
      expect(unknownEv.event).toEqual({ seq: 42, type: "host.cursor" });
      expect(unknownEv.skippedType).toBe("future.domain.upserted");
      expect(unknownEv.issues[0]?.action).toBe("skipped_event");
    }

    // 2. assignment.upserted with unknown blockerDetail.kind -> salvaged cleanly
    const salvagedEv = parseHostEventResilient({
      seq: 43,
      type: "assignment.upserted",
      assignment: { ...VALID_ASSIGNMENT, blockerDetail: { kind: "future_kind", summary: "hi" } },
    });
    expect(salvagedEv.ok).toBe(true);
    if (salvagedEv.ok) {
      expect(salvagedEv.event.type).toBe("assignment.upserted");
      expect(salvagedEv.issues[0]?.action).toBe("sanitized");
    }

    // 3. Corrupt framing without valid integer seq -> fatal
    const badSeq = parseHostEventResilient({ type: "agent.upserted" });
    expect(badSeq.ok).toBe(false);
  });

  it("quarantines malformed conversation items without rejecting the whole conversation", () => {
    const res = parseConversationResilient({
      agentId: "a-1",
      turns: [{ id: "t-1", agentId: "a-1", index: 1, status: "completed", startedAt: 1, endedAt: 2, message: null }],
      items: [
        { id: "i-1", agentId: "a-1", turnId: "t-1", order: 1, createdAt: 1, kind: "note", text: "Valid note" },
        { id: "i-bad", agentId: "a-1", turnId: "t-1", order: 2, createdAt: 2, kind: "future_item_kind", raw: 123 },
      ],
      seq: 9,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.conversation.turns).toHaveLength(1);
    expect(res.conversation.items.map((i) => i.id)).toEqual(["i-1"]);
    expect(res.issues).toHaveLength(1);
    expect(res.issues[0]).toMatchObject({
      scope: "conversation",
      slice: "items",
      recordId: "i-bad",
      action: "quarantined_record",
    });
  });

  it("salvages retired Agent scopeFence kinds in snapshots, SSE events, and conversations without quarantining the Agent", () => {
    const legacyAgent = {
      id: "a-legacy-design",
      workspaceId: "ws-1",
      title: "Design Assistant",
      pendingNativeTitle: null,
      executor: "claude",
      model: null,
      effort: null,
      permissionMode: "ask",
      scopeFence: { kind: "design", designWorkId: "dw-1" },
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const healthyAgent = { ...legacyAgent, id: "a-healthy", scopeFence: null };

    const snap = parseSnapshotResilient(
      {
        seq: 5,
        host: VALID_HOST,
        executors: [],
        projects: [],
        workspaces: [],
        agents: [healthyAgent, legacyAgent],
        library: [],
      },
      2000,
    );
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.snapshot.agents.map((a) => a.id)).toEqual(["a-healthy", "a-legacy-design"]);
    expect(snap.snapshot.agents[1]?.scopeFence).toBeNull();
    expect(snap.issues).toHaveLength(1);
    expect(snap.issues[0]).toMatchObject({
      scope: "snapshot",
      slice: "agents",
      recordId: "a-legacy-design",
      action: "sanitized",
    });

    const sse = parseHostEventResilient({ seq: 6, type: "agent.upserted", agent: legacyAgent }, 3000);
    expect(sse.ok).toBe(true);
    if (sse.ok) {
      expect(sse.event.type).toBe("agent.upserted");
      if (sse.event.type === "agent.upserted") {
        expect(sse.event.agent.scopeFence).toBeNull();
      }
      expect(sse.issues[0]?.action).toBe("sanitized");
    }

    const conv = parseConversationResilient(
      {
        agentId: "a-legacy-design",
        agent: legacyAgent,
        turns: [],
        items: [],
        seq: 6,
      },
      4000,
    );
    expect(conv.ok).toBe(true);
    if (conv.ok) {
      expect(conv.conversation.agent?.id).toBe("a-legacy-design");
      expect(conv.conversation.agent?.scopeFence).toBeNull();
      expect(conv.issues[0]).toMatchObject({
        scope: "conversation",
        slice: "agent",
        action: "sanitized",
      });
    }
  });
});
