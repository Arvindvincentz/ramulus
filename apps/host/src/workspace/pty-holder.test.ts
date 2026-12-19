import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAdapter } from "@ramulus/agents";
import {
  computePtyHolderClientProof,
  ensurePtyHolderKey,
  PTY_HOLDER_PROTOCOL_VERSION,
  resolvePtyHolderPaths,
} from "@ramulus/host-service/pty-holder";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../host.ts";
import { startPtyHolderDaemon } from "./pty-holder-daemon.ts";
import { Terminals } from "./terminals.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 8_000, stepMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

describe("PTY Execution Holder", () => {
  it("rejects clients with invalid HMAC authentication proofs", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-holder-auth-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const serviceDir = join(root, "host-service");
    const paths = resolvePtyHolderPaths(serviceDir);
    const keyHex = ensurePtyHolderKey(paths.keyPath);
    cleanups.push(() => rmSync(paths.endpoint.path, { force: true }));

    const daemon = await startPtyHolderDaemon({
      endpointPath: paths.endpoint.path,
      keyHex,
      idleExitMs: 0,
    });
    cleanups.push(() => daemon.close({ killAll: true }));

    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const sock = createConnection(paths.endpoint.path);
      let buf = "";
      sock.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg.type === "challenge") {
            const badProof = computePtyHolderClientProof("0".repeat(64), {
              protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
              serverNonce: String(msg.nonce),
              clientNonce: "a".repeat(32),
              hostId: "host-1",
              dataEpoch: "epoch-1",
              instanceId: "inst-1",
            });
            sock.write(
              `${JSON.stringify({
                type: "auth",
                protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
                clientNonce: "a".repeat(32),
                hostId: "host-1",
                dataEpoch: "epoch-1",
                instanceId: "inst-1",
                proof: badProof,
              })}\n`,
            );
          } else if (msg.type === "auth_error") {
            sock.end();
            resolve(msg);
          }
        }
      });
      sock.once("error", reject);
    });

    expect(reply.code).toBe("unauthorized");
  });

  it("keeps live PTY processes and monotonic scrollback alive across Host detach and re-adoption", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-holder-survive-"));
    const serviceDir = join(root, "host-service");
    const wsDir = join(root, "workspace");
    rmSync(wsDir, { recursive: true, force: true });
    const t1 = new Terminals({
      holder: {
        mode: "auto",
        serviceDir,
        hostId: "host-persist-1",
        dataEpoch: "epoch-persist-1",
        instanceId: "inst-1",
        idleExitMs: 30_000,
      },
    });
    let t2: Terminals | null = null;
    cleanups.push(async () => {
      await t2?.closeAll({ killHolder: true }).catch(() => {});
      await t1.closeAll({ killHolder: true }).catch(() => {});
      rmSync(root, { recursive: true, force: true });
    });

    // Lazy start: initHolder must NOT spawn an idle daemon before any terminal exists.
    const initialStatus = await t1.initHolder();
    expect(initialStatus.mode).toBe("holder");
    expect(initialStatus.connected).toBe(false);
    expect(initialStatus.holderPid).toBeNull();

    const created = await t1.create("w-1", root, {
      cols: 100,
      rows: 30,
      name: "dev-shell",
      command:
        process.platform === "win32"
          ? "echo BEFORE_RESTART; echo SHELL_PID=$PID"
          : "echo BEFORE_RESTART; echo SHELL_PID=$$",
    });

    const statusAfterCreate = t1.holderStatus();
    expect(statusAfterCreate.mode).toBe("holder");
    expect(statusAfterCreate.connected).toBe(true);
    expect(statusAfterCreate.holderPid).toBeGreaterThan(0);
    expect(t1.activeCount()).toBe(1);
    expect(t1.nonPersistentActiveCount()).toBe(0);

    const beforeText = await waitFor(() => {
      const buf = t1.readBuffer(created.id, { stripAnsi: true });
      return buf?.text.includes("BEFORE_RESTART") && /SHELL_PID=\d+/.test(buf.text) ? buf : null;
    });
    const pidMatch = /SHELL_PID=(\d+)/.exec(beforeText.text);
    expect(pidMatch).not.toBeNull();
    const shellPid = Number(pidMatch?.[1]);
    expect(isPidAlive(shellPid)).toBe(true);

    const renamed = t1.rename(created.id, { customTitle: "Survivor Tab" });
    expect(renamed?.customTitle).toBe("Survivor Tab");
    const tokenBeforeRestart = t1.getActivityToken(created.id);
    expect(tokenBeforeRestart).toBeTruthy();
    t1.reportActivity(created.id, { state: "running", source: "claude", summary: "Mid-turn across restart" });
    const cursorBeforeDetach = beforeText.cursor ?? 0;

    // Simulate Host restart: detach from Holder without killing the PTY.
    await t1.detachAll();
    expect(isPidAlive(shellPid)).toBe(true);
    expect(isPidAlive(statusAfterCreate.holderPid!)).toBe(true);

    // Second Host instance starts up against the same product home & timeline and adopts the PTY.
    t2 = new Terminals({
      holder: {
        mode: "auto",
        serviceDir,
        hostId: "host-persist-1",
        dataEpoch: "epoch-persist-1",
        instanceId: "inst-2",
        idleExitMs: 30_000,
      },
    });
    const adoptedStatus = await t2.initHolder();
    expect(adoptedStatus.mode).toBe("holder");
    expect(adoptedStatus.connected).toBe(true);
    expect(adoptedStatus.holderPid).toBe(statusAfterCreate.holderPid);
    expect(adoptedStatus.adoptedCount).toBe(1);

    const adoptedInfo = t2.info(created.id);
    expect(adoptedInfo).not.toBeNull();
    expect(adoptedInfo?.running).toBe(true);
    expect(adoptedInfo?.customTitle).toBe("Survivor Tab");
    expect(adoptedInfo?.name).toBe("dev-shell");
    // Per-terminal hook secret & activity badge survive Host restart without invalidating live shells!
    expect(t2.verifyActivityToken(created.id, tokenBeforeRestart ?? "")).toBe(true);
    expect(adoptedInfo?.activity?.state).toBe("running");
    expect(adoptedInfo?.activity?.source).toBe("claude");
    expect(adoptedInfo?.activity?.summary).toBe("Mid-turn across restart");

    const adoptedBuf = t2.readBuffer(created.id, { stripAnsi: true });
    expect(adoptedBuf).not.toBeNull();
    expect(adoptedBuf!.text).toContain("BEFORE_RESTART");
    const adoptedCursor = adoptedBuf!.cursor ?? 0;
    expect(adoptedCursor).toBeGreaterThanOrEqual(cursorBeforeDetach);

    // Live bidirectional I/O continues seamlessly on the exact same shell process.
    let liveStream = "";
    const detachListener = t2.attach(
      created.id,
      (msg) => {
        if (msg.type === "data") liveStream += msg.data;
      },
      { since: adoptedCursor },
    );
    expect(liveStream).toBe("");
    expect(t2.write(created.id, `echo AFTER_RESTART_OK${process.platform === "win32" ? "\r" : "\n"}`)).toBe(true);

    await waitFor(() => liveStream.includes("AFTER_RESTART_OK"));
    detachListener();
    expect(isPidAlive(shellPid)).toBe(true);

    // Explicit close terminates the PTY inside the Holder.
    expect(t2.close(created.id)).toBe(true);
    expect(t2.list()).toHaveLength(0);
  }, 20_000);

  it("refuses adoption and resets stale PTYs when dataEpoch changes (backup rewind guard)", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-holder-epoch-"));
    const serviceDir = join(root, "host-service");
    const t1 = new Terminals({
      holder: {
        mode: "auto",
        serviceDir,
        hostId: "host-epoch-test",
        dataEpoch: "epoch-v1",
        instanceId: "inst-1",
        idleExitMs: 30_000,
      },
    });
    let t2: Terminals | null = null;
    cleanups.push(async () => {
      await t2?.closeAll({ killHolder: true }).catch(() => {});
      await t1.closeAll({ killHolder: true }).catch(() => {});
      rmSync(root, { recursive: true, force: true });
    });

    await t1.create("w-1", root, { cols: 80, rows: 24 });
    expect(t1.activeCount()).toBe(1);
    await t1.detachAll();

    // New Host presents a different dataEpoch -> must NOT adopt old-timeline PTYs.
    t2 = new Terminals({
      holder: {
        mode: "auto",
        serviceDir,
        hostId: "host-epoch-test",
        dataEpoch: "epoch-v2-rewound",
        instanceId: "inst-2",
        idleExitMs: 30_000,
      },
    });
    const status = await t2.initHolder();
    expect(status.connected).toBe(true);
    expect(status.adoptedCount).toBe(0);
    expect(t2.list()).toHaveLength(0);
  }, 15_000);

  it("falls back seamlessly to in-process PTYs when holder is disabled or unavailable", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-holder-fallback-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    // 1. Explicitly disabled (`mode: "off"`)
    const disabled = new Terminals({
      holder: {
        mode: "off",
        serviceDir: join(root, "off-service"),
        hostId: "host-off",
        dataEpoch: "epoch-off",
        instanceId: "inst-off",
      },
    });
    cleanups.push(() => disabled.closeAll());
    expect((await disabled.initHolder()).mode).toBe("in-process");
    expect(disabled.toDoctorCheck().code).toBe("runtime.pty_holder.disabled");
    const offTerm = await disabled.create("w-1", root, { cols: 80, rows: 24 });
    expect(offTerm.running).toBe(true);
    expect(disabled.nonPersistentActiveCount()).toBe(1);

    // 2. Broken/missing holder entry -> automatic fallback to in-process node-pty
    const fallback = new Terminals({
      holder: {
        mode: "auto",
        serviceDir: join(root, "broken-service"),
        hostId: "host-broken",
        dataEpoch: "epoch-broken",
        instanceId: "inst-broken",
        entryPath: join(root, "does-not-exist.mjs"),
      },
    });
    cleanups.push(() => fallback.closeAll());
    const fbTerm = await fallback.create("w-1", root, { cols: 80, rows: 24 });
    expect(fbTerm.running).toBe(true);
    expect(fallback.holderStatus().mode).toBe("in-process");
    expect(fallback.nonPersistentActiveCount()).toBe(1);
    const check = fallback.toDoctorCheck();
    expect(check.status).toBe("warn");
    expect(check.code).toBe("runtime.pty_holder.fallback");
  }, 15_000);

  it("releases an empty attached Holder and starts a new one on the next terminal", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-pty-attached-"));
    const terminals = new Terminals({
      holder: {
        serviceDir: join(root, "host-service"),
        hostId: "host-idle",
        dataEpoch: "epoch-idle",
        instanceId: "inst-idle",
        idleExitMs: 300,
      },
    });
    cleanups.push(async () => {
      await terminals.closeAll({ killHolder: true });
      rmSync(root, { recursive: true, force: true });
    });

    const first = await terminals.create("workspace", root, { cols: 80, rows: 24 });
    const originalPid = terminals.holderStatus().holderPid!;
    expect(originalPid).toBeGreaterThan(1);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(terminals.holderStatus().connected).toBe(true);
    terminals.close(first.id);
    await waitFor(() => !isPidAlive(originalPid));
    expect(terminals.holderStatus()).toMatchObject({ connected: false, mode: "holder", fallbackReason: null });
    await terminals.create("workspace", root, { cols: 80, rows: 24 });
    expect(terminals.holderStatus()).toMatchObject({ connected: true, mode: "holder" });
    expect(terminals.holderStatus().holderPid).not.toBe(originalPid);
  }, 15_000);

  it("exits the detached Holder daemon automatically after idle timeout with zero retained terminals", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-holder-idle-"));
    const serviceDir = join(root, "host-service");
    const t = new Terminals({
      holder: {
        mode: "auto",
        serviceDir,
        hostId: "host-idle",
        dataEpoch: "epoch-idle",
        instanceId: "inst-idle",
        idleExitMs: 250,
      },
    });
    cleanups.push(async () => {
      await t.closeAll({ killHolder: true }).catch(() => {});
      rmSync(root, { recursive: true, force: true });
    });

    const term = await t.create("w-1", root, { cols: 80, rows: 24 });
    const holderPid = t.holderStatus().holderPid!;
    expect(holderPid).toBeGreaterThan(0);
    expect(isPidAlive(holderPid)).toBe(true);

    t.close(term.id);
    await t.detachAll();

    await waitFor(() => !isPidAlive(holderPid), 5_000, 50);
  }, 15_000);

  it("survives full createHost close and reopen against the same RAMULUS_HOME while isolating sibling homes", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-host-reopen-"));
    const homeA = join(root, "home-a");
    const homeB = join(root, "home-b");
    const adapter = createFakeAdapter({ id: "codex", turns: [] });

    const makeHost = (home: string, instanceId: string) =>
      createHost(
        {
          host: "127.0.0.1",
          port: 0,
          hostName: "holder-host",
          home,
          dataDir: join(home, "host"),
          personalDir: join(home, "personal"),
          webDist: null,
        },
        {
          adapters: [adapter],
          probeOnStart: false,
          instanceId,
          ptyHolder: {
            mode: "auto",
            serviceDir: join(home, "host-service"),
            idleExitMs: 30_000,
          },
        },
      );

    const hostA1 = makeHost(homeA, "a-1");
    const hostB = makeHost(homeB, "b-1");
    let hostA2: ReturnType<typeof makeHost> | null = null;
    cleanups.push(async () => {
      await hostA2?.terminals.closeAll({ killHolder: true }).catch(() => {});
      await hostA2?.close().catch(() => {});
      await hostB.terminals.closeAll({ killHolder: true }).catch(() => {});
      await hostB.close().catch(() => {});
      await hostA1.terminals.closeAll({ killHolder: true }).catch(() => {});
      rmSync(root, { recursive: true, force: true });
    });

    await hostA1.waitForPtyHolderReady();
    await hostB.waitForPtyHolderReady();
    const wsA = hostA1.repo.workspaces()[0]!;
    const wsB = hostB.repo.workspaces()[0]!;

    const termA = await hostA1.terminals.create(wsA.id, wsA.path, {
      cols: 90,
      rows: 24,
      command: "echo HOME_A_LIVE",
    });
    const termB = await hostB.terminals.create(wsB.id, wsB.path, {
      cols: 90,
      rows: 24,
      command: "echo HOME_B_LIVE",
    });
    await waitFor(() => hostA1.terminals.readBuffer(termA.id, { stripAnsi: true })?.text.includes("HOME_A_LIVE"));
    await waitFor(() => hostB.terminals.readBuffer(termB.id, { stripAnsi: true })?.text.includes("HOME_B_LIVE"));

    // Persistent holder-backed terminals do not block idle-gated Host restarts.
    expect(hostA1.observeLocalActivity().busyJobs).toBe(0);

    // Close hostA1 (detaches Holder) and boot hostA2 against homeA.
    await hostA1.close();
    hostA2 = makeHost(homeA, "a-2");
    const adopted = await hostA2.waitForPtyHolderReady();
    expect(adopted.mode).toBe("holder");
    expect(adopted.adoptedCount).toBe(1);
    expect(hostA2.terminals.info(termA.id)?.running).toBe(true);
    expect(hostA2.terminals.readBuffer(termA.id, { stripAnsi: true })?.text).toContain("HOME_A_LIVE");

    // Sibling homeB remains completely isolated with its own Holder and terminal.
    expect(hostA2.terminals.holderStatus().holderPid).not.toBe(hostB.terminals.holderStatus().holderPid);
    expect(hostB.terminals.info(termB.id)?.running).toBe(true);
  }, 20_000);
});
