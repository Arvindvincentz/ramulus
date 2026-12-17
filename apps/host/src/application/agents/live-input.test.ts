import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandOf, ComputerSession, Item } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createControlledAdapter, fullCaps } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";
import { RuntimeError } from "./runtime.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function open(home: string) {
  const adapter = createControlledAdapter("fake", { ...fullCaps, imageInput: true });
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Live recovery test",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      runtime: { shutdownCancelTimeoutMs: 0 },
      autoResume: { mode: "aggressive", graceDelayMs: 60_000 },
    },
  );
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  return { host, adapter };
}

const image = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "ramulus-live-recovery-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const { host, adapter } = await open(home);
  const workspaceId = host.repo.workspaces().find((w) => w.role === "home")!.id;
  const first = await executeCommand(host, {
    type: "agent.create",
    commandId: "first",
    executor: adapter.id,
    workspaceId,
    text: "Ordinary first turn",
    model: null,
    effort: null,
    permissionMode: "ask",
    mentions: [],
    parentId: null,
  });
  const agentId = first.result!.agentId!;
  const session = await adapter.waitForSend(1);
  session.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
  const frame = host.attachments.create(workspaceId, {
    kind: "image",
    name: "image.png",
    mime: "image/png",
    bytes: image,
    width: 1,
    height: 1,
  });
  const request = { text: "Review the first chart", mentions: [], attachments: [frame] };
  return { home, host, adapter, workspaceId, agentId, session, request };
}

function guard(context: string) {
  return { context, verify: vi.fn(), sent: vi.fn(), failed: vi.fn(), responded: vi.fn() };
}

describe("Live input isolation", () => {
  it("keeps an unsent image in the conversation but never attaches it to an ordinary follow-up", async () => {
    const { host, agentId, session, request } = await fixture();
    const input = guard("Temporary Live context");
    input.verify.mockImplementation(() => {
      throw new RuntimeError("live_input_cancelled", "Sharing stopped");
    });
    const live = host.runtime.startTurn(agentId, request, { protectedInput: input });
    await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe("failed");
    const items = host.repo.itemsForTurns(agentId, [live.id], false);
    expect(Item.parse(items.find((i) => i.kind === "user_message"))).toMatchObject({
      computerLiveInput: true,
      text: request.text,
      attachments: [{ kind: "image" }],
    });
    expect(JSON.stringify(items)).not.toContain(input.context);
    expect(input.sent).not.toHaveBeenCalled();
    expect(input.failed).toHaveBeenCalledOnce();
    const next = { text: "Only answer this one", mentions: [] };
    host.runtime.startTurn(agentId, next);
    await expect.poll(() => session.sent.length).toBe(2);
    expect(session.sent[1]).toEqual(next);
  });

  it("retains the no-replay boundary in SQLite across a restart before dispatch", async () => {
    const { home, host, agentId, request } = await fixture();
    const live = host.runtime.startTurn(agentId, request, { protectedInput: guard("Private instructions") });
    await host.runtime.closeAll();
    await host.close();
    const reopened = await open(home);
    expect(reopened.host.repo.latestTurn(agentId)).toMatchObject({
      id: live.id,
      status: "interrupted",
      nativeDispatched: false,
    });
    expect(reopened.host.repo.itemsForTurns(agentId, [live.id], false)).toContainEqual(
      expect.objectContaining({ kind: "user_message", computerLiveInput: true }),
    );
    reopened.host.autoResume.onHostStarted();
    expect(reopened.host.repo.agent(agentId)?.autoResumeState ?? null).toBeNull();
    expect(reopened.adapter.sessions).toHaveLength(0);
    const next = { text: "Start a different request", mentions: [] };
    reopened.host.runtime.startTurn(agentId, next);
    expect((await reopened.adapter.waitForSend(1)).sent).toEqual([next]);
  });

  it("associates an in-flight original send and overlapping Live corrections with their own callbacks", async () => {
    const { host, agentId, session, request } = await fixture();
    const first = guard("A");
    let acknowledgeOriginal!: () => void;
    const original = new Promise<void>((resolve) => {
      acknowledgeOriginal = resolve;
    });
    const originalSend = vi.spyOn(session, "send").mockImplementationOnce(() => original);
    const turn = host.runtime.startTurn(agentId, request, { protectedInput: first });
    await expect.poll(() => originalSend.mock.calls.length).toBe(1);
    const older = guard("B");
    const newer = guard("C");
    let rejectCorrection!: (error: Error) => void;
    const correction = new Promise<void>((_, reject) => {
      rejectCorrection = reject;
    });
    const steer = vi.spyOn(session, "steer").mockImplementationOnce(() => correction);
    const pending = host.runtime.steer(agentId, { ...request, text: "First correction" }, { protectedInput: older });
    await expect.poll(() => steer.mock.calls.length).toBe(1);
    const receipt = await host.runtime.steer(
      agentId,
      { ...request, text: "Second correction" },
      { protectedInput: newer },
    );
    expect(receipt).toEqual({ agentId, turnId: turn.id });
    expect(newer.sent).toHaveBeenCalledOnce();
    expect(first.sent).not.toHaveBeenCalled();
    acknowledgeOriginal();
    await expect.poll(() => first.sent.mock.calls.length).toBe(1);
    expect(newer.sent).toHaveBeenCalledOnce();
    rejectCorrection(new RuntimeError("unsupported", "Steer declined"));
    await expect(pending).rejects.toThrow("Steer declined");
    expect(older.failed).toHaveBeenCalledOnce();
    expect(older.sent).not.toHaveBeenCalled();
    session.emit({ type: "text.delta", key: "response", delta: "Done" });
    await expect.poll(() => newer.responded.mock.calls.length).toBe(1);
    expect(first.responded).not.toHaveBeenCalled();
    expect(older.responded).not.toHaveBeenCalled();
    const recorded = host.repo.itemsForTurns(agentId, [turn.id], false).filter((i) => i.kind === "user_message");
    expect(recorded.map((i) => i.computerLiveInput)).toEqual([true, true, true]);
  });

  it("returns the exact active turn in a replayable Live steer receipt without changing normal steer receipts", async () => {
    const { host, agentId, workspaceId, session } = await fixture();
    const turn = host.runtime.startTurn(agentId, { text: "Begin", mentions: [] });
    await expect.poll(() => session.sent.length).toBe(2);
    const screen = ComputerSession.parse({
      id: "screen",
      targetId: "window",
      agentId,
      workspaceId,
      mode: "live",
      liveSubMode: "guide",
      state: "observing",
      target: {
        id: "window",
        kind: "window",
        label: "Chart",
        detail: null,
        appName: "Fixture",
        pid: 123,
        windowId: 100,
        displayId: null,
        bounds: { x: 0, y: 0, width: 20, height: 20 },
        spaceId: 1,
        onCurrentSpace: true,
        backgroundCapable: true,
        geometryEpoch: 1,
      },
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      transport: "none",
      qualityPreset: "auto",
      recordingPath: null,
      handoff: null,
      createdAt: 1,
      updatedAt: 1,
    });
    vi.spyOn(host.computer, "getSession").mockReturnValue(screen);
    const capture = vi.spyOn(host.computer.liveRunner, "prepareAgentFrame").mockResolvedValue({
      frame: {
        frameBase64: image.toString("base64"),
        mimeType: "image/png",
        width: 1,
        height: 1,
        anchor: { captureTsUs: 1, frameSeq: 1, geometryEpoch: 1, displayId: null },
      },
      assertCurrent: vi.fn(),
      instructions: undefined,
      accepted: vi.fn(),
      failed: vi.fn(),
      responded: vi.fn(),
    });
    const cmd: CommandOf<"agent.send"> = {
      type: "agent.send",
      commandId: "live-correction",
      mode: "steer",
      agentId,
      text: "Review this chart",
      mentions: [],
      computerSessionId: screen.id,
      computerLiveRunId: "run",
    };
    const live = await executeCommand(host, cmd);
    expect(live).toMatchObject({ status: "accepted", result: { agentId, turnId: turn.id } });
    expect(await executeCommand(host, cmd)).toEqual(live);
    expect(capture).toHaveBeenCalledOnce();
    expect(session.steered).toHaveLength(1);
    expect(
      await executeCommand(host, {
        type: "agent.send",
        commandId: "ordinary-steer",
        agentId,
        text: "Only text",
        mentions: [],
        mode: "steer",
      }),
    ).toMatchObject({ status: "accepted", result: null });
    expect(session.steered[1]).toEqual({ text: "Only text", mentions: [] });
  });
});
