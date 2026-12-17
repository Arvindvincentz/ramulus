import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalHostControl } from "./client.ts";
import {
  findFreeLoopbackPort,
  inspectPortOccupant,
  parseSupervisorHomeFromArgs,
  redactSensitiveText,
} from "./diagnostics.ts";
import { journalPath, listenConfigPath, localConfig, observe, readListenOverride } from "./private-state.ts";
import { removeTestDir, stopTestSupervisor } from "./testing/stop-supervisor.ts";

const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
const cleanupFns: (() => Promise<void> | void)[] = [];

async function reserveEphemeralPort(): Promise<number> {
  const srv = createNetServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Expected IPv4 address");
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return addr.port;
}

function makeTempHome(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupFns.push(async () => {
    await stopTestSupervisor(dir);
    removeTestDir(dir);
  });
  return dir;
}

async function startForeignHttpServer(): Promise<{ server: HttpServer; port: number }> {
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("not-ramulus");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected IPv4 address");
  cleanupFns.push(
    () =>
      new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      }),
  );
  return { server, port: addr.port };
}

function makeTestEnv(home: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    npm_node_execpath: process.execPath,
  };
  delete env.RAMULUS_HOST_URL;
  delete env.RAMULUS_HOST_PORT;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn();
  }
});

describe("Local Host diagnostics and fast recovery", () => {
  it("redacts secrets in logs and finds free loopback ports", async () => {
    const clean = redactSensitiveText("Bearer abcdef1234567890 token=supersecret123 sk-test1234567890abcdef");
    expect(clean).not.toContain("abcdef1234567890");
    expect(clean).not.toContain("supersecret123");
    expect(clean).not.toContain("sk-test1234567890abcdef");
    expect(clean).toContain("Bearer [REDACTED]");

    const port = await findFreeLoopbackPort("127.0.0.1", 43500, 16);
    expect(port).not.toBeNull();
    expect(port!).toBeGreaterThanOrEqual(1025);

    expect(
      parseSupervisorHomeFromArgs(
        'node /app/packages/host-service/src/supervisor.ts {"home":"/Users/dev/.ramulus","baseUrl":"http://127.0.0.1:4317"}',
      ),
    ).toBe("/Users/dev/.ramulus");
    expect(
      parseSupervisorHomeFromArgs(
        '"C:\\Program Files\\nodejs\\node.exe" D:\\a\\ramulus\\packages\\host-service\\src\\supervisor.ts "{\\"home\\":\\"C:\\\\Users\\\\runner\\\\AppData\\\\Local\\\\Temp\\\\ramulus-home-a\\",\\"baseUrl\\":\\"http://127.0.0.1:4317\\"}"',
      ),
    ).toBe("C:\\Users\\runner\\AppData\\Local\\Temp\\ramulus-home-a");
    expect(
      parseSupervisorHomeFromArgs(
        '"C:\\Program Files\\nodejs\\node.exe" supervisor.mjs "{\\"home\\":\\"C:\\\\\\\\\\"}"',
      ),
    ).toBe("C:\\");
  });

  it("distinguishes foreign services from competing Ramulus Hosts and auto-falls back on bootstrap", {
    timeout: 25_000,
  }, async () => {
    const foreign = await startForeignHttpServer();
    const home = makeTempHome("ramulus-fallback-");
    const env = makeTestEnv(home);
    const defaultUrl = `http://127.0.0.1:${foreign.port}`;

    // Direct observation classifies foreign HTTP server accurately.
    const cfg = localConfig(entry, env, { defaultBaseUrl: defaultUrl });
    const obs = await observe(cfg);
    expect(obs).toMatchObject({ kind: "unconfirmed", reason: "non_ramulus_service" });

    // Read-only occupant probe identifies this process on the foreign port.
    const occupant = await inspectPortOccupant(foreign.port, home, obs);
    if (occupant) {
      expect(occupant.pid).toBe(process.pid);
      expect(occupant.isRamulusHost).toBe(false);
    }

    // diagnose() reports port_conflict_foreign and recommends switch_port ONLY (never takeover_port).
    const control = createLocalHostControl(entry, env, { defaultBaseUrl: defaultUrl });
    const diagStatus = await control.diagnose();
    expect(diagStatus.state).toBe("unconfirmed");
    expect(diagStatus.diagnostics?.issue).toBe("port_conflict_foreign");
    expect(diagStatus.diagnostics?.recoveryOptions.map((o) => o.strategy)).toEqual(["switch_port"]);

    // takeover_port MUST refuse to stop a foreign non-Ramulus server.
    const refused = await control.recover({ strategy: "takeover_port" });
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/non-Ramulus/i);
    expect(foreign.server.listening).toBe(true);

    // bootstrap() on an unpinned home automatically falls back to a free port without touching foreign server!
    const op = await control.bootstrap();
    expect(op).not.toBeNull();
    await expect.poll(async () => (await control.operation(op!.id))?.outcome, { timeout: 10_000 }).toBe("complete");

    const liveStatus = await control.status();
    expect(liveStatus.state).toBe("running");
    expect(liveStatus.connection).toBe("connected");
    expect(liveStatus.baseUrl).not.toBe(defaultUrl);
    expect(liveStatus.diagnostics?.autoFallbackFromPort).toBe(foreign.port);
    expect(existsSync(listenConfigPath(home))).toBe(true);
    expect(readListenOverride(home)?.autoFallbackFrom).toBe(foreign.port);
    expect(foreign.server.listening).toBe(true);
  });

  it("supports switch_port and same-user competing Ramulus Host takeover_port safely", {
    timeout: 30_000,
  }, async () => {
    const sharedPort = await reserveEphemeralPort();
    const sharedUrl = `http://127.0.0.1:${sharedPort}`;

    // Start competing Ramulus Host in homeA on sharedPort.
    const homeA = makeTempHome("ramulus-home-a-");
    const envA = makeTestEnv(homeA, { RAMULUS_HOST_URL: sharedUrl });
    const controlA = createLocalHostControl(entry, envA);
    const startA = await controlA.bootstrap();
    expect(startA).not.toBeNull();
    await expect
      .poll(async () => (await controlA.operation(startA!.id))?.outcome, { timeout: 10_000 })
      .toBe("complete");
    // Release testing/host.ts shutdown gate automatically if homeA receives SIGTERM.
    const releaseGate = setInterval(() => {
      const closingA = join(homeA, "closing");
      if (existsSync(closingA)) writeFileSync(closingA, "allow exit");
    }, 30);
    cleanupFns.push(() => clearInterval(releaseGate));

    const nightControl = createLocalHostControl(
      entry,
      makeTestEnv(makeTempHome("night-recovery-"), {
        RAMULUS_DISTRIBUTION: "nightly",
      }),
      { defaultBaseUrl: sharedUrl },
    );
    const nightDiag = await nightControl.diagnose();
    expect(nightDiag.diagnostics?.issue).toBe("port_conflict_ramulus");
    expect(nightDiag.diagnostics?.recoveryOptions.map((o) => o.strategy)).toEqual(["switch_port"]);
    expect((await nightControl.recover({ strategy: "takeover_port" })).ok).toBe(false);
    expect((await controlA.status()).connection).toBe("connected");

    // Create homeB targeting the same sharedPort (unpinned defaultUrl so switch_port & takeover_port are both available).
    const homeB = makeTempHome("ramulus-home-b-");
    const envB = makeTestEnv(homeB);
    const controlB = createLocalHostControl(entry, envB, { defaultBaseUrl: sharedUrl });

    const diagB = await controlB.diagnose();
    expect(diagB.state).toBe("unconfirmed");
    expect(diagB.diagnostics?.issue).toBe("port_conflict_ramulus");
    expect(diagB.diagnostics?.occupant?.isRamulusHost).toBe(true);
    expect(diagB.diagnostics?.occupant?.sameHome).toBe(false);
    expect(diagB.diagnostics?.occupant?.sameUser).toBe(true);
    expect(diagB.diagnostics?.recoveryOptions.map((o) => o.strategy)).toEqual(["switch_port", "takeover_port"]);

    // 1) Test explicit switch_port recovery first: homeB boots on a free port while homeA stays running!
    const switched = await controlB.recover({ strategy: "switch_port" });
    expect(switched.ok).toBe(true);
    expect(switched.baseUrl).not.toBe(sharedUrl);
    expect((await controlA.status()).connection).toBe("connected");
    expect((await controlB.status()).connection).toBe("connected");

    // 2) Test takeover_port from homeC targeting sharedUrl: gracefully stops homeA and claims sharedPort!
    const homeC = makeTempHome("ramulus-home-c-");
    const envC = makeTestEnv(homeC, { RAMULUS_HOST_URL: sharedUrl });
    const controlC = createLocalHostControl(entry, envC);
    const diagC = await controlC.diagnose();
    expect(diagC.diagnostics?.issue).toBe("port_conflict_ramulus");
    const targetPid = diagC.diagnostics?.occupant?.supervisorPid ?? diagC.diagnostics?.occupant?.pid;
    expect(targetPid).toBeTruthy();
    if (!targetPid) throw new Error("Expected competing Ramulus PID");

    const taken = await controlC.recover({ strategy: "takeover_port", expectedPid: targetPid });
    expect(taken.ok).toBe(true);
    expect(taken.baseUrl).toBe(sharedUrl);
    expect(taken.status.connection).toBe("connected");
    expect(taken.status.state).toBe("running");
  });

  it("keeps the Nightly supervisor running when an official client requests its port", {
    timeout: 30_000,
  }, async () => {
    const url = `http://127.0.0.1:${await reserveEphemeralPort()}`;
    const home = makeTempHome("night-owner-");
    const owner = createLocalHostControl(
      entry,
      makeTestEnv(home, { RAMULUS_HOST_URL: url, RAMULUS_DISTRIBUTION: "nightly" }),
    );
    const op = await owner.bootstrap();
    expect(op).not.toBeNull();
    await expect.poll(async () => (await owner.operation(op!.id))?.outcome, { timeout: 10_000 }).toBe("complete");
    const official = createLocalHostControl(entry, makeTestEnv(makeTempHome("official-recovery-")), {
      defaultBaseUrl: url,
    });
    const { diagnostics } = await official.diagnose();
    expect(diagnostics?.issue).toBe("port_conflict_ramulus");
    expect(diagnostics?.recoveryOptions.map((o) => o.strategy)).toEqual(["switch_port"]);
    const expectedPid = diagnostics?.occupant?.supervisorPid;
    if (!expectedPid) throw new Error("Missing Nightly supervisor PID");
    expect((await official.recover({ strategy: "takeover_port", expectedPid })).ok).toBe(false);
    expect((await owner.status()).connection).toBe("connected");
  });

  it("resets stuck cleanup_failed state via reset_and_start while preserving settled receipts", {
    timeout: 25_000,
  }, async () => {
    const port = await reserveEphemeralPort();
    const url = `http://127.0.0.1:${port}`;
    const home = makeTempHome("ramulus-cleanup-reset-");
    const settledOpId = "5cbc8931-5848-4f71-87e1-53421615eb2c";
    const unsettledOpId = "9d0c8931-5848-4f71-87e1-53421615eb2d";

    mkdirSync(join(home, "host-service"), { recursive: true });
    writeFileSync(
      journalPath(home),
      JSON.stringify({
        suppressed: true,
        latest: unsettledOpId,
        operations: {
          [settledOpId]: {
            id: settledOpId,
            action: "start",
            createdAt: Date.now() - 120_000,
            updatedAt: Date.now() - 120_000,
            outcome: "complete",
            settled: true,
            steps: [
              { action: "start", state: "ready", instanceId: "f98ab8bd-41b1-4b56-bf32-ad86138b5aea", message: "ok" },
            ],
          },
          [unsettledOpId]: {
            id: unsettledOpId,
            action: "stop",
            createdAt: Date.now() - 30_000,
            updatedAt: Date.now() - 30_000,
            outcome: "unknown",
            settled: false,
            steps: [
              {
                action: "stop",
                state: "unresolved",
                instanceId: "f98ab8bd-41b1-4b56-bf32-ad86138b5aea",
                message: "Waiting for exit",
              },
            ],
          },
        },
        managed: {
          id: "f98ab8bd-41b1-4b56-bf32-ad86138b5aea",
          hostId: "07390a9d-1005-42a0-8687-a92ada573e7a",
          version: "0.0.1",
          pid: 999_999,
          startedAt: Date.now() - 120_000,
          managed: true,
        },
        terminalState: "cleanup_failed",
      }),
    );

    const env = makeTestEnv(home, { RAMULUS_HOST_URL: url });
    const control = createLocalHostControl(entry, env);

    const diag = await control.diagnose();
    expect(diag.state).toBe("cleanup_failed");
    expect(diag.diagnostics?.issue).toBe("cleanup_failed");
    expect(diag.diagnostics?.recoveryOptions.map((o) => o.strategy)).toContain("reset_and_start");

    const recovered = await control.recover({ strategy: "reset_and_start" });
    expect(recovered.ok).toBe(true);
    expect(recovered.status.state).toBe("running");
    expect(recovered.status.connection).toBe("connected");
    // Prior settled receipt MUST remain intact.
    expect((await control.operation(settledOpId))?.outcome).toBe("complete");
    // Previously unsettled operation is now settled as failed (never silently replayed).
    expect((await control.operation(unsettledOpId))?.settled).toBe(true);
  });
});
