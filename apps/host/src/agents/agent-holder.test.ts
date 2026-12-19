import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushRelayedAgentAck, JsonLineItemAckFloor, RelayedAgentAckCursor } from "@ramulus/host-service/agent-relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentHolderClient, type AgentHolderEvent } from "./agent-holder-client.ts";

describe("Phase 2 Agent Process Relay (agent-holder-daemon)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("protects retained replay, then retires an empty connected holder and reconnects", async () => {
    const serviceDir = mkdtempSync(join(tmpdir(), "ramulus-agent-idle-"));
    const onDisconnect = vi.fn();
    const client = new AgentHolderClient({
      serviceDir,
      hostId: "idle",
      dataEpoch: "epoch",
      instanceId: "first",
      idleExitMs: 300,
      onDisconnect,
    });
    cleanups.push(async () => {
      await client.shutdownDaemon();
      rmSync(serviceDir, { recursive: true, force: true });
    });
    const child = {
      id: "child",
      agentId: "agent",
      executor: "claude",
      command: process.execPath,
      args: ["-e", "console.log('retained')"],
      cwd: serviceDir,
      env: {},
    };
    const [alreadyRunning] = await Promise.all([client.connectIfRunning(), client.spawn(child)]);
    expect(alreadyRunning).toBe(false);
    const pid = (await client.ping()).holderPid;
    await vi.waitFor(async () => expect((await client.list())[0]?.running).toBe(false), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await client.ping()).totalCount).toBe(1);
    await client.kill("child");
    await vi.waitFor(() => expect(client.isConnected()).toBe(false), { timeout: 5_000 });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
    expect(onDisconnect).not.toHaveBeenCalled();
    await client.spawn({ ...child, id: "next" });
    expect((await client.ping()).holderPid).not.toBe(pid);
  }, 15_000);

  it("keeps a live NDJSON agent child process alive across Host detach/reattach and replays open items whole from keepFrom", async () => {
    const serviceDir = mkdtempSync(join(tmpdir(), "ramulus-agent-holder-"));
    cleanups.push(() => rmSync(serviceDir, { recursive: true, force: true }));

    const events1: AgentHolderEvent[] = [];
    const client1 = new AgentHolderClient({
      serviceDir,
      hostId: "host-phase2",
      dataEpoch: "epoch-1",
      instanceId: "inst-1",
      idleExitMs: 5_000,
      onEvent: (ev) => events1.push(ev),
    });

    await client1.ensureConnected();
    const holderPid1 = client1.holderPid;
    expect(holderPid1).toBeGreaterThan(0);

    // Spawn a scripted NDJSON agent child that emits:
    // - item m1 (start + end) -> fully committable
    // - tool t1 (start + delta1) -> stays OPEN while Host 1 detaches!
    // - then reads a line from stdin, emits delta2 + tool_result, and exits cleanly.
    const script = `
      const readline = require("node:readline");
      console.log(JSON.stringify({ type: "item_start", itemId: "m1" }));
      console.log(JSON.stringify({ type: "item_end", itemId: "m1" }));
      console.log(JSON.stringify({ type: "tool_start", toolUseId: "t1" }));
      console.log(JSON.stringify({ type: "tool_delta", toolUseId: "t1", chunk: "first-half" }));
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (cmd) => {
        if (cmd.trim() === "FINISH") {
          console.log(JSON.stringify({ type: "tool_delta", toolUseId: "t1", chunk: "second-half" }));
          console.log(JSON.stringify({ type: "tool_result", toolUseId: "t1", ok: true }));
          rl.close();
          process.exit(0);
        }
      });
    `;

    const spawned = await client1.spawn({
      id: "relayed-1",
      agentId: "agent-1",
      executor: "claude",
      command: process.execPath,
      args: ["-e", script],
      cwd: serviceDir,
      env: { ...process.env } as Record<string, string>,
    });
    expect(spawned.running).toBe(true);
    expect(spawned.pid).toBeGreaterThan(0);
    const childPid = spawned.pid!;

    // Wait for all 4 initial NDJSON lines to arrive on Host 1.
    await vi.waitFor(() => expect(events1.filter((e) => e.event === "line").length).toBeGreaterThanOrEqual(4), {
      timeout: 5_000,
    });

    // Run RelayedAgentAckCursor with open-item floor: m1 (seq 1..2) releases, t1 (seq 3..4) stays held!
    const floor = new JsonLineItemAckFloor();
    const cursor = new RelayedAgentAckCursor();
    let maxSeq = 0;
    for (const ev of events1) {
      if (ev.event === "line") {
        floor.observe(ev.seq, ev.line);
        maxSeq = Math.max(maxSeq, ev.seq);
      }
    }
    const plan = await flushRelayedAgentAck(cursor, maxSeq, {
      ackFloor: floor,
      durable: async () => true,
      ack: (seq, keepFrom, flags) => client1.ack({ id: "relayed-1", seq, keepFrom, flags }),
    });
    expect(plan?.keepFrom).toBe(3);

    // Detach Host 1 (simulates Host restart) — child process and Holder daemon MUST survive!
    client1.detach();

    // Reattach Host 2 to the exact same Holder daemon.
    const events2: AgentHolderEvent[] = [];
    const client2 = new AgentHolderClient({
      serviceDir,
      hostId: "host-phase2",
      dataEpoch: "epoch-1",
      instanceId: "inst-2",
      idleExitMs: 5_000,
      onEvent: (ev) => events2.push(ev),
    });
    cleanups.push(() => client2.shutdownDaemon(true));

    expect(await client2.connectIfRunning()).toBe(true);
    expect(client2.holderPid).toBe(holderPid1);

    const listed = await client2.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.pid).toBe(childPid);
    expect(listed[0]!.running).toBe(true);
    expect(listed[0]!.keepFromSeq).toBe(3);

    // Replay returns ONLY the held open item t1 (seq 3 and 4) whole — m1 (seq 1..2) was cleanly released!
    const replayed = await client2.replay("relayed-1");
    expect(replayed).not.toBeNull();
    expect(replayed!.lines.map((l) => l.seq)).toEqual([3, 4]);
    expect(replayed!.lines[0]!.line).toContain("tool_start");
    expect(replayed!.lines[1]!.line).toContain("first-half");

    // Drive the surviving child process over stdin to finish t1 and exit cleanly!
    expect(await client2.writeStdin("relayed-1", "FINISH\n")).toBe(true);
    await vi.waitFor(() => expect(events2.some((e) => e.event === "exit" && e.exitCode === 0)).toBe(true), {
      timeout: 5_000,
    });
    const liveLines = events2.filter((e) => e.event === "line");
    expect(liveLines.map((l) => l.line).join("\n")).toContain("second-half");
    expect(liveLines.map((l) => l.line).join("\n")).toContain("tool_result");
  }, 15_000);

  it("absorbs child stdin EPIPE on fast-exiting children without crashing sibling held agents", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-agent-holder-epipe-"));
    const serviceDir = join(root, "host-service");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const client = new AgentHolderClient({
      serviceDir,
      hostId: "host-epipe",
      dataEpoch: "epoch-epipe",
      instanceId: "inst-epipe",
      idleExitMs: 5_000,
    });
    cleanups.push(() => client.shutdownDaemon(true));
    await client.ensureConnected();
    const daemonPid = client.holderPid;

    // 1. Spawn a sibling long-lived agent.
    const keeper = await client.spawn({
      id: "keeper-1",
      agentId: "agent-keeper",
      executor: "claude",
      command: process.execPath,
      args: ["-e", 'setInterval(() => {}, 5000); console.log("ALIVE");'],
      cwd: serviceDir,
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(keeper.running).toBe(true);

    // 2. Spawn a child that exits immediately while writing large stdin (triggers EPIPE on child.stdin).
    await client.spawn({
      id: "fast-exit",
      agentId: "agent-fast",
      executor: "claude",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      cwd: serviceDir,
      env: { PATH: process.env.PATH ?? "" },
      initialStdin: "x".repeat(256 * 1024),
    });
    await new Promise((r) => setTimeout(r, 150));
    await client.writeStdin("fast-exit", "late-write\n");

    // 3. Daemon and sibling keeper MUST remain healthy and responsive!
    const ping = await client.ping();
    expect(ping.holderPid).toBe(daemonPid);
    const listed = await client.list();
    expect(listed.find((s) => s.id === "keeper-1")?.running).toBe(true);
  }, 15_000);
});
