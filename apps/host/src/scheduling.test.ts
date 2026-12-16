import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandOf, DeviceGrant, Receipt, ScheduleSpec } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { executeCommand } from "./application/commands.ts";
import type { SchedulerOptions } from "./application/scheduling/scheduler.ts";
import type { HostConfig } from "./config.ts";
import { allowsCommand } from "./connections/scope.ts";
import { createHost } from "./host.ts";
import { createControlledAdapter, fullCaps } from "./testing/controlled-adapter.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function config(): HostConfig {
  const home = mkdtempSync(join(tmpdir(), "ramulus-scheduling-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Scheduling fixture",
  };
}

async function open(cfg: HostConfig, scheduling: SchedulerOptions = {}) {
  const adapter = createControlledAdapter();
  const host = createHost(cfg, { adapters: [adapter], scheduling });
  const close = async () => {
    if (host.repo.db.open) await host.close();
  };
  cleanup.push(close);
  await host.executors.refresh();
  const workspaceId = host.repo.workspaces().find((w) => w.role === "home")?.id;
  if (!workspaceId) throw new Error("Personal Workspace missing");
  const create: CommandOf<"agent.create"> = {
    type: "agent.create",
    commandId: "first",
    workspaceId,
    executor: adapter.id,
    model: null,
    effort: null,
    permissionMode: "ask",
    parentId: null,
    text: "First task",
    mentions: [],
  };
  const createSchedule: CommandOf<"schedule.create"> = {
    type: "schedule.create",
    workspaceId,
    commandId: "create-plan",
    enabled: true,
    spec: {
      title: "Test schedule",
      timeZone: "UTC",
      cadence: { kind: "hourly", minute: 0 },
      missedPolicy: "skip",
      target: {
        kind: "new",
        executor: adapter.id,
        model: null,
        effort: null,
        permissionMode: "ask",
        text: "Scheduled task",
      },
    },
  };
  return { host, adapter, close, create, createSchedule };
}

function resultId(receipt: Receipt, field: string): string {
  expect(receipt.status, receipt.error?.message).toBe("accepted");
  const id = receipt.result?.[field];
  if (!id) throw new Error(`Missing ${field}`);
  return id;
}

function recorded<T>(record: T | undefined | null): T {
  if (record == null) throw new Error("Expected a persisted scheduling record");
  return record;
}

it("rejects unsupported schedule permissions before saving or replacing a plan", async () => {
  const { host, createSchedule } = await open(config());
  const restricted = createControlledAdapter("limited", { ...fullCaps, permissionModes: ["read-only", "ask"] });
  host.executors.registerAdapterSync(restricted);
  const target = createSchedule.spec.target;
  if (target.kind !== "new") throw new Error("Expected a new Agent");
  const invalid: ScheduleSpec = {
    ...createSchedule.spec,
    target: { ...target, executor: restricted.id, permissionMode: "auto" },
  };
  const rejected = await executeCommand(host, {
    ...createSchedule,
    commandId: "invalid-permissions",
    enabled: false,
    spec: invalid,
  });
  expect(rejected.error?.code).toBe("invalid_schedule_target");
  expect(host.scheduler.schedules()).toHaveLength(0);
  const scheduleId = resultId(await executeCommand(host, createSchedule), "scheduleId");
  const original = host.scheduler.schedule(scheduleId);
  const update = await executeCommand(host, {
    type: "schedule.update",
    commandId: "invalid-update",
    scheduleId,
    revision: 1,
    spec: invalid,
  });
  expect(update.error?.code).toBe("invalid_schedule_target");
  expect(host.scheduler.schedule(scheduleId)).toEqual(original);
});

it("dispatches unlimited concurrent interactive runs across the same and multiple Workspaces synchronously with idempotent receipts", async () => {
  const cfg = config();
  const { host, adapter, create } = await open(cfg);
  const secondPath = join(cfg.home, "second");
  mkdirSync(secondPath);
  const added = await executeCommand(host, {
    type: "workspace.add",
    commandId: "add-second",
    path: secondPath,
    projectId: null,
    name: "Second",
  });
  const secondWorkspaceId = resultId(added, "workspaceId");

  // Launch 6 concurrent tasks in the SAME workspace and 4 in a second workspace (10 total — previously capped at 2/workspace, 4/executor, 8/host).
  const commands: CommandOf<"agent.create">[] = [
    ...Array.from({ length: 6 }, (_, i) => ({
      ...create,
      commandId: `same-ws-${i}`,
      text: `Same workspace task ${i}`,
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      ...create,
      workspaceId: secondWorkspaceId,
      commandId: `other-ws-${i}`,
      text: `Second workspace task ${i}`,
    })),
  ];

  const receipts = await Promise.all(commands.map((cmd) => executeCommand(host, cmd)));
  for (const receipt of receipts) {
    expect(receipt.status, receipt.error?.message).toBe("accepted");
    expect(receipt.result?.runId).toBeTruthy();
    expect(receipt.result?.agentId).toBeTruthy();
    expect(receipt.result?.turnId).toBeTruthy();
  }
  // Idempotent replay returns the exact same receipt; conflicting payload rejects cleanly.
  expect(await executeCommand(host, commands[0]!)).toEqual(receipts[0]);
  expect((await executeCommand(host, { ...commands[0]!, text: "Different" })).error?.code).toBe("command_conflict");
  expect(host.repo.agents()).toHaveLength(10);

  // Every concurrent session receives its turn and finishes cleanly.
  const sessions = await Promise.all(commands.map((_, idx) => adapter.waitForSend(idx + 1)));
  for (const session of sessions) {
    session.emit({ type: "turn.done", status: "completed", message: null });
  }
  await expect
    .poll(() => receipts.every((r) => host.scheduler.getRun(resultId(r, "runId"))?.status === "completed"))
    .toBe(true);
});

it("reopens the SQLite queue with held and unknown states and never replays a sent turn", async () => {
  const cfg = config();
  const first = await open(cfg);
  const launched = await executeCommand(first.host, first.create);
  const launchedSession = await first.adapter.waitForSend(1);
  const followerCreate = { ...first.create, commandId: "follower-agent", text: "First turn on follower" };
  const follower = await executeCommand(first.host, followerCreate);
  const followerAgentId = resultId(follower, "agentId");
  const followerSession = await first.adapter.waitForSend(2);

  // Queue a follow-up on followerAgent while its turn is active, then simulate a Host crash right between
  // endTurn committing the queued continuation and scheduler.tick() claiming it.
  const followUp = await executeCommand(first.host, {
    type: "agent.send",
    commandId: "follow-up-before-restart",
    agentId: followerAgentId,
    text: "Held across restart",
    mentions: [],
    mode: "queue",
  });
  expect(followUp.status).toBe("accepted");
  vi.spyOn(first.host.scheduler, "tick").mockImplementation(() => {});
  followerSession.emit({ type: "turn.done", status: "completed", message: null });
  await expect
    .poll(() => first.host.scheduler.liveRuns().find((r) => r.agentId === followerAgentId && r.status === "queued"))
    .toBeTruthy();
  const queuedRun = first.host.scheduler.liveRuns().find((r) => r.agentId === followerAgentId && r.status === "queued");
  const uncertainId = resultId(launched, "runId");
  const queuedId = recorded(queuedRun).id;
  await first.close();
  void launchedSession;

  const reopened = await open(cfg);
  const { host, adapter } = reopened;
  expect(host.scheduler.getRun(uncertainId)?.status).toBe("unknown");
  const held = host.scheduler.getRun(queuedId);
  expect(held?.status).toBe("held");
  expect(adapter.sessions).toHaveLength(0);

  const sameAgent: CommandOf<"agent.send"> = {
    type: "agent.send",
    commandId: "same-agent",
    agentId: resultId(launched, "agentId"),
    text: "Do not repeat",
    mentions: [],
    mode: "queue",
  };
  expect((await executeCommand(host, sameAgent)).error?.code).toBe("run_conflict");
  expect(held).not.toBeNull();
  const resumed = await executeCommand(host, {
    type: "workRun.resume",
    commandId: "resume-held",
    runId: queuedId,
    revision: recorded(held).revision,
  });
  expect(resumed.status).toBe("accepted");
  expect((await adapter.waitForSend(1)).sent[0]?.text).toBe("Held across restart");
  const uncertain = host.scheduler.getRun(uncertainId);
  await executeCommand(host, {
    type: "workRun.release",
    commandId: "reviewed-original",
    runId: uncertainId,
    revision: recorded(uncertain).revision,
  });
  expect(host.scheduler.getRun(uncertainId)).toMatchObject({
    status: "unknown",
    releasedAt: expect.any(Number),
    turnId: launched.result?.turnId,
  });
});

it("resumes the same Agent when switching between scheduled and interactive launch requirements", async () => {
  const { host, adapter, create, createSchedule } = await open(config());
  const first = await executeCommand(host, create);
  const agentId = resultId(first, "agentId");
  const interactive = await adapter.waitForSend(1);
  const ref = interactive.nativeRef();
  interactive.needsResumeForTurn = (origin) => origin === "schedule";
  interactive.configureModel = vi.fn(async () => true);
  interactive.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.scheduler.getRun(resultId(first, "runId"))?.status).toBe("completed");
  const scheduleId = resultId(
    await executeCommand(host, {
      ...createSchedule,
      spec: { ...createSchedule.spec, target: { kind: "agent", agentId, text: "Scheduled" } },
    }),
    "scheduleId",
  );
  const scheduled = await executeCommand(host, { type: "schedule.run", scheduleId, revision: 1, commandId: "manual" });
  const triggered = await adapter.waitForSend(2);
  expect(interactive.configureModel).not.toHaveBeenCalled();
  expect(triggered.resumedFrom).toEqual(ref);
  expect(triggered.options.turnOrigin).toBe("schedule");
  expect(host.repo.turn(resultId(scheduled, "turnId"))?.origin).toBe("schedule");
  triggered.needsResumeForTurn = (origin) => origin !== "schedule";
  triggered.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.scheduler.getRun(resultId(scheduled, "runId"))?.status).toBe("completed");
  await executeCommand(host, {
    type: "agent.send",
    agentId,
    text: "Interactive",
    mode: "queue",
    mentions: [],
    commandId: "again",
  });
  const resumed = await adapter.waitForSend(3);
  expect(resumed.resumedFrom).toEqual(ref);
  expect(resumed.options.turnOrigin).not.toBe("schedule");
  resumed.emit({ type: "turn.done", status: "completed", message: null });
});

it("uses the durable calendar watermark to compact missed time and dispatches at most one catch-up", async () => {
  const cfg = config();
  let time = Date.UTC(2026, 10, 30, 8, 1);
  const options = { now: () => time };
  const first = await open(cfg, options);
  const spec: ScheduleSpec = { ...first.createSchedule.spec, missedPolicy: "catchup" };
  const command = { ...first.createSchedule, spec };
  const original = await executeCommand(first.host, command);
  const id = resultId(original, "scheduleId");
  expect(first.host.scheduler.schedule(id)?.nextAt).toBe(Date.UTC(2026, 10, 30, 9));
  await first.close();

  time = Date.UTC(2026, 10, 30, 12, 8);
  const { host, adapter } = await open(cfg, options);
  const session = await adapter.waitForSend(1);
  expect(session.options.turnOrigin).toBe("schedule");
  host.scheduler.tick();
  expect(await executeCommand(host, command)).toEqual(original);
  const runs = () => host.scheduler.recentRuns().filter((run) => run.scheduleId === id);
  expect(runs()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        status: "skipped",
        scheduledAt: Date.UTC(2026, 10, 30, 9),
        missedThroughAt: Date.UTC(2026, 10, 30, 11),
      }),
      expect.objectContaining({ scheduledAt: Date.UTC(2026, 10, 30, 12), turnId: expect.any(String) }),
    ]),
  );
  expect(runs()).toHaveLength(2);
  expect(session.sent).toHaveLength(1);
  expect(host.scheduler.schedule(id)?.nextAt).toBe(Date.UTC(2026, 10, 30, 13));
  const specPlan = host.scheduler.schedule(id);
  expect(
    (
      await executeCommand(host, {
        type: "schedule.enable",
        commandId: "stale-edit",
        scheduleId: id,
        revision: 90,
        enabled: false,
      })
    ).error?.code,
  ).toBe("revision_conflict");
  await executeCommand(host, {
    type: "schedule.enable",
    commandId: "pause",
    scheduleId: id,
    revision: recorded(specPlan).revision,
    enabled: false,
  });
  time = Date.UTC(2026, 10, 30, 18, 12);
  host.scheduler.tick();
  const revision = recorded(host.scheduler.schedule(id)).revision;
  expect(
    (
      await executeCommand(host, {
        type: "schedule.run",
        commandId: "run-while-paused",
        scheduleId: id,
        revision,
      })
    ).error?.code,
  ).toBe("schedule_disabled");
  await executeCommand(host, { type: "schedule.enable", commandId: "enable", scheduleId: id, revision, enabled: true });
  expect(host.scheduler.schedule(id)?.nextAt).toBe(Date.UTC(2026, 10, 30, 19));
  expect(runs()).toHaveLength(2);
  await vi.waitFor(() => expect(runs().find((run) => run.turnId)?.status).toBe("running"));
});

it("stops scheduling new work when the originating agent is archived", async () => {
  const now = Date.now();
  const { host, adapter, create } = await open(config(), { now: () => now });
  const callerId = resultId(await executeCommand(host, create), "agentId");
  await adapter.waitForSend(1);
  const caller = recorded(host.repo.agent(callerId));
  host.repo.write(() => host.repo.saveAgent({ ...caller, archived: true, archivedAt: now }));
  const agents = host.repo.agents().map((agent) => agent.id);
  expect(() =>
    host.scheduler.admitInteractive({ ...create, commandId: "after-archive" }, `agent:${callerId}`),
  ).toThrowError(expect.objectContaining({ code: "forbidden" }));
  expect(host.repo.agents().map((agent) => agent.id)).toEqual(agents);
  expect(adapter.sessions).toHaveLength(1);
});

it("revokes a schedule while the native session is opening and fences the original send", async () => {
  const { host, adapter, createSchedule } = await open(config());
  const id = resultId(await executeCommand(host, createSchedule), "scheduleId");
  let opening!: () => void;
  const opened = new Promise<void>((resolve) => {
    opening = resolve;
  });
  let proceed!: () => void;
  const canOpen = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  const start = adapter.start;
  adapter.start = async (options) => {
    const result = await start(options);
    opening();
    await canOpen;
    return result;
  };

  const original: CommandOf<"schedule.run"> = {
    type: "schedule.run",
    commandId: "run-before-revoke",
    scheduleId: id,
    revision: 1,
  };
  const receipt = await executeCommand(host, original);
  const runId = resultId(receipt, "runId");
  await opened;
  try {
    const revoke = await executeCommand(host, {
      type: "schedule.setExecution",
      commandId: "revoke-active-plan",
      scheduleId: id,
      revision: 1,
      allowed: false,
    });
    expect(revoke.status).toBe("accepted");
    expect(await executeCommand(host, original)).toEqual(receipt);
    expect(host.scheduler.schedule(id)).toMatchObject({ executionAuthorized: false, nextAt: null, revision: 2 });
    expect((await executeCommand(host, { ...original, commandId: "try-after-revoke", revision: 2 })).error?.code).toBe(
      "schedule_disabled",
    );
  } finally {
    proceed();
  }
  await expect.poll(() => host.scheduler.getRun(runId)?.status).toBe("failed");
  expect(adapter.sessions).toHaveLength(1);
  expect(adapter.sessions[0]?.sent).toEqual([]);
});

it("records overlap without sending a second turn and protects its calendar through clock rollback", async () => {
  let time = Date.UTC(2026, 10, 30, 8, 59, 58);
  const { host, adapter, createSchedule } = await open(config(), { now: () => time });
  const id = resultId(await executeCommand(host, createSchedule), "scheduleId");
  await executeCommand(host, { type: "schedule.run", scheduleId: id, revision: 1, commandId: "runtime-first" });
  const running = await adapter.waitForSend(1);
  const nine = Date.UTC(2026, 10, 30, 9);
  time = nine + 1_000;
  host.scheduler.tick();
  expect(host.scheduler.recentRuns().find((entry) => entry.scheduledAt === nine)).toMatchObject({
    status: "skipped",
    scheduleId: id,
    scheduledLocalTime: "2026-11-30T09:00",
    utcOffsetMinutes: 0,
  });
  time = nine - 1_000;
  await executeCommand(host, {
    type: "schedule.enable",
    scheduleId: id,
    revision: 1,
    commandId: "pause",
    enabled: false,
  });
  await executeCommand(host, {
    type: "schedule.enable",
    scheduleId: id,
    revision: 2,
    commandId: "enable",
    enabled: true,
  });
  time = nine + 1_000;
  host.scheduler.tick();
  expect(host.scheduler.schedule(id)?.nextAt).toBe(Date.UTC(2026, 10, 30, 10));
  expect(host.scheduler.recentRuns().filter((entry) => entry.scheduledAt === nine)).toHaveLength(1);
  expect(running.sent).toHaveLength(1);
});

it("allows cancelling held runs and releases unknown runs on agent.archive, while enabled schedules block archiving", async () => {
  const cfg = config();
  const first = await open(cfg);
  const workspaceId = first.create.workspaceId;

  // Create two agents: a1 stays running across restart (becomes unknown), a2 finishes with a queued follow-up (becomes held).
  const a1 = resultId(
    await executeCommand(first.host, {
      ...first.create,
      commandId: "arch-a1",
      text: "agent 1",
    }),
    "agentId",
  );
  await first.adapter.waitForSend(1);

  const a2 = resultId(
    await executeCommand(first.host, {
      ...first.create,
      commandId: "arch-a2",
      text: "agent 2",
    }),
    "agentId",
  );
  const s2 = await first.adapter.waitForSend(2);
  await executeCommand(first.host, {
    type: "agent.send",
    commandId: "arch-follow-a2",
    agentId: a2,
    text: "queued work",
    mentions: [],
    mode: "queue",
  });
  vi.spyOn(first.host.scheduler, "tick").mockImplementation(() => {});
  s2.emit({ type: "turn.done", status: "completed", message: null });
  await expect
    .poll(() => first.host.scheduler.liveRuns().find((r) => r.agentId === a2 && r.status === "queued"))
    .toBeTruthy();
  const queuedRunId = recorded(
    first.host.scheduler.liveRuns().find((r) => r.agentId === a2 && r.status === "queued"),
  ).id;
  await first.close();

  const { host } = await open(cfg);
  expect(host.scheduler.getRun(queuedRunId)?.status).toBe("held");
  expect(host.repo.agent(a1)?.state).toBe("unknown");

  // Cancel held run cleanly
  const hRun = host.scheduler.getRun(queuedRunId);
  const cancelled = await executeCommand(host, {
    type: "workRun.cancel",
    commandId: "arch-cancel-h",
    runId: queuedRunId,
    revision: hRun?.revision ?? 1,
  });
  expect(cancelled.status).toBe("accepted");
  expect(host.scheduler.getRun(queuedRunId)?.status).toBe("cancelled");

  // Agent with unreleased unknown run CAN be archived, and archiving releases the unknown run so it leaves the live queue
  const unknownRunBefore = host.scheduler.liveRuns().find((r) => r.agentId === a1 && r.status === "unknown");
  expect(unknownRunBefore?.releasedAt).toBeNull();
  const archUnknown = await executeCommand(host, {
    type: "agent.archive",
    commandId: "arch-unknown-a1",
    agentId: a1,
    archived: true,
  });
  expect(archUnknown.status).toBe("accepted");
  expect(host.repo.agent(a1)?.archived).toBe(true);
  const releasedRun = host.scheduler.getRun(recorded(unknownRunBefore).id);
  expect(releasedRun?.status).toBe("unknown");
  expect(releasedRun?.releasedAt).toEqual(expect.any(Number));
  expect(host.scheduler.liveRuns().some((r) => r.id === recorded(unknownRunBefore).id)).toBe(false);
  await executeCommand(host, {
    type: "agent.archive",
    commandId: "restore-unknown-a1",
    agentId: a1,
    archived: false,
  });
  const resumedSend = await executeCommand(host, {
    type: "agent.send",
    commandId: "send-unlocked-after-archive-a1",
    agentId: a1,
    text: "unblocked after archive release",
    mentions: [],
    mode: "queue",
  });
  expect(resumedSend.status).toBe("accepted");

  // Enabled schedule targeting a2 blocks archiving; pausing allows archiving and prevents re-enabling
  const schedId = resultId(
    await executeCommand(host, {
      type: "schedule.create",
      commandId: "arch-sched-create",
      workspaceId,
      enabled: true,
      spec: {
        title: "Agent check",
        timeZone: "UTC",
        cadence: { kind: "daily", hour: 9, minute: 0 },
        missedPolicy: "skip",
        target: { kind: "agent", agentId: a2, text: "ping" },
      },
    }),
    "scheduleId",
  );
  const blockedBySched = await executeCommand(host, {
    type: "agent.archive",
    commandId: "arch-block-sched",
    agentId: a2,
    archived: true,
  });
  expect(blockedBySched.status).toBe("rejected");
  expect(blockedBySched.error?.message).toContain("Agent check");

  await executeCommand(host, {
    type: "schedule.enable",
    commandId: "arch-sched-pause",
    scheduleId: schedId,
    revision: 1,
    enabled: false,
  });
  expect(
    (
      await executeCommand(host, {
        type: "agent.archive",
        commandId: "arch-a2-after-pause",
        agentId: a2,
        archived: true,
      })
    ).status,
  ).toBe("accepted");
  const reenable = await executeCommand(host, {
    type: "schedule.enable",
    commandId: "arch-sched-reenable",
    scheduleId: schedId,
    revision: 2,
    enabled: true,
  });
  expect(reenable.status).toBe("rejected");
  expect(reenable.error?.code).toBe("invalid_schedule_target");
});

it("auto-cancels held/queued runs on agent.archive and agent.stop", async () => {
  const cfg = config();
  const first = await open(cfg);

  const a1 = resultId(
    await executeCommand(first.host, {
      ...first.create,
      commandId: "held-arch-a1",
      text: "agent 1",
    }),
    "agentId",
  );
  const s1 = await first.adapter.waitForSend(1);
  await executeCommand(first.host, {
    type: "agent.send",
    commandId: "held-arch-follow-a1",
    agentId: a1,
    text: "queued follow-up 1",
    mentions: [],
    mode: "queue",
  });

  const a2 = resultId(
    await executeCommand(first.host, {
      ...first.create,
      commandId: "held-stop-a2",
      text: "agent 2",
    }),
    "agentId",
  );
  const s2 = await first.adapter.waitForSend(2);
  await executeCommand(first.host, {
    type: "agent.send",
    commandId: "held-stop-follow-a2",
    agentId: a2,
    text: "queued follow-up 2",
    mentions: [],
    mode: "queue",
  });

  vi.spyOn(first.host.scheduler, "tick").mockImplementation(() => {});
  s1.emit({ type: "turn.done", status: "completed", message: null });
  s2.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => first.host.scheduler.liveRuns().filter((r) => r.status === "queued").length).toBe(2);
  const run1Id = recorded(first.host.scheduler.liveRuns().find((r) => r.agentId === a1 && r.status === "queued")).id;
  const run2Id = recorded(first.host.scheduler.liveRuns().find((r) => r.agentId === a2 && r.status === "queued")).id;
  await first.close();

  const { host } = await open(cfg);
  expect(host.scheduler.getRun(run1Id)?.status).toBe("held");
  expect(host.scheduler.getRun(run2Id)?.status).toBe("held");

  // Archiving a1 automatically cancels its held run and archives it without blocking
  const archived = await executeCommand(host, {
    type: "agent.archive",
    commandId: "arch-cancels-held-a1",
    agentId: a1,
    archived: true,
  });
  expect(archived.status).toBe("accepted");
  expect(host.repo.agent(a1)?.archived).toBe(true);
  expect(host.scheduler.getRun(run1Id)?.status).toBe("cancelled");

  // Stopping a2 cancels its held run instead of rejecting with not_running
  const stopped = await executeCommand(host, {
    type: "agent.stop",
    commandId: "stop-cancels-held-a2",
    agentId: a2,
  });
  expect(stopped.status).toBe("accepted");
  expect(stopped.result?.cancelledRuns).toBe("1");
  expect(host.scheduler.getRun(run2Id)?.status).toBe("cancelled");
});

it("auto-releases stale unreleased unknown runs for already-archived Agents on Host startup recovery", async () => {
  const cfg = config();
  const first = await open(cfg);
  const launched = await executeCommand(first.host, {
    ...first.create,
    commandId: "stale-arch-create",
    text: "In-flight before restart",
  });
  const agentId = resultId(launched, "agentId");
  const runId = resultId(launched, "runId");
  await first.adapter.waitForSend(1);
  await first.close();

  // First restart marks the in-flight run as unknown (releasedAt = null)
  const second = await open(cfg);
  expect(second.host.scheduler.getRun(runId)).toMatchObject({ status: "unknown", releasedAt: null });

  // Simulate legacy pre-fix state where the Agent was archived without releasing its unknown WorkRun
  const existingAgent = recorded(second.host.repo.agent(agentId));
  second.host.repo.write(() => {
    second.host.repo.saveAgent({
      ...existingAgent,
      archived: true,
      archivedAt: Date.now(),
    });
  });
  expect(second.host.scheduler.liveRuns().some((r) => r.id === runId)).toBe(true);
  await second.close();

  // Next boot self-heals: releases the archived Agent's stale unknown run while preserving audit status
  const third = await open(cfg);
  const healed = third.host.scheduler.getRun(runId);
  expect(healed).toMatchObject({
    status: "unknown",
    releasedAt: expect.any(Number),
  });
  expect(third.host.scheduler.liveRuns().some((r) => r.id === runId)).toBe(false);
});

it("allows paired remote devices with operate access to release unknown runs, while denying read-only devices and Ramulus-Agent tokens", async () => {
  const cfg = config();
  const first = await open(cfg);
  const workspaceId = first.create.workspaceId;
  const launched = await executeCommand(first.host, {
    ...first.create,
    commandId: "remote-rel-create",
    text: "Run across restart for remote release",
  });
  const agentId = resultId(launched, "agentId");
  const runId = resultId(launched, "runId");
  await first.adapter.waitForSend(1);
  await first.close();

  const { host } = await open(cfg);
  const unknownRun = recorded(host.scheduler.getRun(runId));
  expect(unknownRun.status).toBe("unknown");
  expect(unknownRun.releasedAt).toBeNull();

  const baseGrant: Omit<DeviceGrant, "id" | "capabilities"> = {
    name: "Phone",
    expiresAt: Date.now() + 86_400_000,
    scope: "all_workspaces",
    workspaceIds: [],
    devicePublicKey: "pk-phone-test",
    paths: ["tailscale"],
    revokedAt: null,
  };
  const readOnlyGrant: DeviceGrant = { ...baseGrant, id: "dg-readonly", capabilities: ["read"] };
  const operateGrant: DeviceGrant = { ...baseGrant, id: "dg-operate", capabilities: ["read", "operate"] };

  const releaseCmd: CommandOf<"workRun.release"> = {
    type: "workRun.release",
    commandId: "remote-release-ro",
    runId,
    revision: unknownRun.revision,
  };
  expect(allowsCommand(host, readOnlyGrant, releaseCmd)).toBe(false);
  expect(allowsCommand(host, operateGrant, releaseCmd)).toBe(true);

  const rejectedReadOnly = await executeCommand(
    {
      ...host,
      authority: {
        id: readOnlyGrant.id,
        workspaceIds: readOnlyGrant.workspaceIds,
        capabilities: readOnlyGrant.capabilities,
        deviceGrant: readOnlyGrant,
      },
    },
    releaseCmd,
  );
  expect(rejectedReadOnly.status).toBe("rejected");
  expect(rejectedReadOnly.error?.code).toBe("forbidden");

  // Agent tokens remain blocked from workRun.release (human-only boundary)
  const agentToken = recorded(host.agentAccess.issueSessionToken(agentId));
  const agentPrincipal = recorded(host.agentAccess.verifyHeader(`Ramulus-Agent ${agentToken}`));
  expect(host.agentAccess.checkCommand(agentPrincipal, releaseCmd)?.code).toBe("agent_scope_forbidden");

  // Paired remote device with operate succeeds and releases the unknown run
  const acceptedRemote = await executeCommand(
    {
      ...host,
      authority: {
        id: operateGrant.id,
        workspaceIds: operateGrant.workspaceIds,
        capabilities: operateGrant.capabilities,
        deviceGrant: operateGrant,
      },
    },
    { ...releaseCmd, commandId: "remote-release-op" },
  );
  expect(acceptedRemote.status).toBe("accepted");
  expect(host.scheduler.getRun(runId)).toMatchObject({
    status: "unknown",
    releasedAt: expect.any(Number),
  });
  expect(host.scheduler.liveRuns().some((r) => r.id === runId)).toBe(false);

  // Also verify agent.reconcileUnknown returns runId when settling a turn linked to an unknown WorkRun
  const secondLaunch = await executeCommand(host, {
    ...first.create,
    workspaceId,
    commandId: "reconcile-runid-create",
    text: "Run for reconcileUnknown runId check",
  });
  const secondAgentId = resultId(secondLaunch, "agentId");
  const secondRunId = resultId(secondLaunch, "runId");
  await host.close();

  const reopened = await open(cfg);
  const reconciled = await executeCommand(reopened.host, {
    type: "agent.reconcileUnknown",
    commandId: "reconcile-runid-settle",
    agentId: secondAgentId,
    mode: "settle",
  });
  expect(reconciled.status).toBe("accepted");
  expect(reconciled.result?.runId).toBe(secondRunId);
  expect(reopened.host.scheduler.getRun(secondRunId)).toMatchObject({
    status: "interrupted",
    releasedAt: expect.any(Number),
  });
});
