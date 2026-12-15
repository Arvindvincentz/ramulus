import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createLocalHostControl } from "./client.ts";
import { DESKTOP_HOST_PROTOCOL } from "./index.ts";
import { readMacSession } from "./mac-session.ts";
import {
  type Discovery,
  discoveryPath,
  fileRevision,
  HOST_BUILD_MANIFEST_FILENAME,
  processExists,
  readClosure,
  readJournal,
  readJson,
  writeJson,
} from "./private-state.ts";
import { removeTestDir, stopTestSupervisor } from "./testing/stop-supervisor.ts";

const testHostModuleUrl = new URL("./testing/host.ts", import.meta.url).href;
const supervisorModuleUrl = new URL("./supervisor.ts", import.meta.url).href;

it("recovers an interrupted restart without launching a replacement after loss of the supervisor", {
  timeout: 20_000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-supervisor-recovery-"));
  const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
  const portOwner = createServer();
  portOwner.listen(0, "127.0.0.1");
  await once(portOwner, "listening");
  const endpoint = portOwner.address();
  if (!endpoint || typeof endpoint === "string") throw new Error("Expected an IPv4 listen address");
  await new Promise<void>((resolve) => portOwner.close(() => resolve()));
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${endpoint.port}`,
    npm_node_execpath: process.execPath,
  });
  const closing = join(home, "closing");
  const opens = join(home, "launches");
  const supervisor = () => readJson<Discovery>(discoveryPath(home))?.pid ?? null;

  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 5000 }).toBe("complete");
    const original = await control.status();
    const restart = await control.review("restart");
    const receipt = await control.apply(restart);
    expect(receipt.id).toBe(restart.id);
    await expect.poll(() => existsSync(closing), { timeout: 5_000 }).toBe(true);
    const pid = supervisor();
    if (!pid) throw new Error("Missing owned supervisor");
    process.kill(pid, "SIGKILL");
    await expect.poll(() => !processExists(pid), { timeout: 5_000 }).toBe(true);

    expect(await control.operation(restart.id)).toMatchObject({ outcome: "unknown", settled: false });
    writeFileSync(closing, "allow exit");
    await expect.poll(async () => (await control.operation(restart.id))?.settled, { timeout: 5_000 }).toBe(true);
    const recovered = await control.operation(restart.id);
    expect(recovered).toMatchObject({
      id: restart.id,
      outcome: "failed",
      steps: [{ state: "closed", instanceId: original.instance?.id }, { state: "not_requested" }],
    });
    expect(await control.apply(restart)).toEqual(recovered);
    expect(readFileSync(opens, "utf8").trim()).toBe(original.instance?.id);
    expect(await control.status()).toMatchObject({ state: "closed", startup: "suppressed" });
  } finally {
    await stopTestSupervisor(home);
    removeTestDir(home);
  }
});

it("recovers and bootstraps when a prior managed Host died without a closure record", { timeout: 20_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-stale-managed-"));
  const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
  const portOwner = createServer();
  portOwner.listen(0, "127.0.0.1");
  await once(portOwner, "listening");
  const endpoint = portOwner.address();
  if (!endpoint || typeof endpoint === "string") throw new Error("Expected an IPv4 listen address");
  await new Promise<void>((resolve) => portOwner.close(() => resolve()));
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(home, "host-service"), { recursive: true });
  writeFileSync(
    join(home, "host-service", "journal.json"),
    JSON.stringify({
      suppressed: false,
      latest: "5cbc8931-5848-4f71-87e1-53421615eb2c",
      operations: {
        "5cbc8931-5848-4f71-87e1-53421615eb2c": {
          id: "5cbc8931-5848-4f71-87e1-53421615eb2c",
          action: "start",
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now() - 60_000,
          outcome: "complete",
          settled: true,
          steps: [
            { action: "start", state: "ready", instanceId: "f98ab8bd-41b1-4b56-bf32-ad86138b5aea", message: "ok" },
          ],
        },
      },
      managed: {
        id: "f98ab8bd-41b1-4b56-bf32-ad86138b5aea",
        hostId: "07390a9d-1005-42a0-8687-a92ada573e7a",
        version: "0.0.1",
        pid: 999_999,
        startedAt: Date.now() - 60_000,
        managed: true,
      },
      terminalState: null,
    }),
  );
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${endpoint.port}`,
    npm_node_execpath: process.execPath,
  });
  try {
    const status = await control.status();
    expect(status.state).toBe("closed");
    expect(status.actions).toEqual(["start"]);
    expect(status.instance).toBeNull();

    await control.bootstrap();
    await expect.poll(async () => (await control.status()).state, { timeout: 8000 }).toBe("running");
    const ready = await control.status();
    expect(ready.connection).toBe("connected");
    expect(ready.instance?.managed).toBe(true);
  } finally {
    await stopTestSupervisor(home);
    removeTestDir(home);
  }
});

it("reaps a managed Host that stalls in process.exit after recording a clean closure and allows restarting", {
  timeout: 20_000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-clean-closure-hang-"));
  const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
  const portOwner = createServer();
  portOwner.listen(0, "127.0.0.1");
  await once(portOwner, "listening");
  const endpoint = portOwner.address();
  if (!endpoint || typeof endpoint === "string") throw new Error("Expected an IPv4 listen address");
  await new Promise<void>((resolve) => portOwner.close(() => resolve()));
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${endpoint.port}`,
    npm_node_execpath: process.execPath,
  });
  const closing = join(home, "closing");

  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 5000 }).toBe("complete");
    const running = await control.status();
    const hostPid = running.instance?.pid;
    expect(hostPid).toBeTruthy();

    const stop = await control.review("stop");
    await control.apply(stop);
    await expect.poll(() => existsSync(closing), { timeout: 5000 }).toBe(true);
    writeFileSync(closing, "hang-after-closure");

    await expect.poll(async () => (await control.operation(stop.id))?.outcome, { timeout: 8000 }).toBe("complete");
    if (hostPid) expect(processExists(hostPid)).toBe(false);
    const stopped = await control.status();
    expect(stopped).toMatchObject({ state: "closed", startup: "suppressed", actions: ["start"] });

    // And a 1-click Start immediately recovers cleanly!
    rmSync(closing, { force: true });
    const restartStart = await control.review("start");
    await control.apply(restartStart);
    await expect
      .poll(async () => (await control.operation(restartStart.id))?.outcome, { timeout: 5000 })
      .toBe("complete");
    expect(await control.status()).toMatchObject({ state: "running", connection: "connected" });
  } finally {
    await stopTestSupervisor(home);
    removeTestDir(home);
  }
});

it("defers restart while Agents are active and restarts automatically once idle (and supports cancellation)", {
  timeout: 25_000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-defer-restart-"));
  const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
  const portOwner = createServer();
  portOwner.listen(0, "127.0.0.1");
  await once(portOwner, "listening");
  const endpoint = portOwner.address();
  if (!endpoint || typeof endpoint === "string") throw new Error("Expected an IPv4 listen address");
  await new Promise<void>((resolve) => portOwner.close(() => resolve()));
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${endpoint.port}`,
    RAMULUS_HOST_DEFER_POLL_MS: "80",
    npm_node_execpath: process.execPath,
  });
  const closing = join(home, "closing");
  const activityPath = join(home, "active-agents.json");
  const releaseGate = setInterval(() => {
    if (existsSync(closing)) writeFileSync(closing, "allow exit");
  }, 30);

  try {
    writeFileSync(join(home, "supports-reservation"), "1");
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 5000 }).toBe("complete");
    const original = await control.status();
    const originalId = original.instance?.id;
    expect(originalId).toBeTruthy();

    // Mark 1 active agy session.
    writeFileSync(
      activityPath,
      JSON.stringify({
        activeAgents: 1,
        pendingAgents: 0,
        activeAgentSummaries: [
          { id: "a-agy-1", title: "Ramulus Codex Issue Troubleshooting", executor: "agy", state: "running" },
        ],
      }),
    );

    const review = await control.review("restart");
    expect(review.impact.activeAgents).toBe(1);
    expect(review.impact.activeAgentSummaries).toEqual([
      { id: "a-agy-1", title: "Ramulus Codex Issue Troubleshooting", executor: "agy", state: "running" },
    ]);

    // 1. Arm deferred restart, then cancel it -> clearing activity must NOT restart Host.
    const firstDefer = await control.deferRestart({ reason: "operator" });
    expect(firstDefer.mode).toBe("deferred");
    expect(firstDefer.deferred?.activeAgents).toBe(1);
    expect(firstDefer.deferred?.activeAgentSummaries?.[0]?.title).toBe("Ramulus Codex Issue Troubleshooting");

    const cancelled = await control.cancelDeferredRestart();
    expect(cancelled.deferredRestart).toBeNull();
    writeFileSync(activityPath, JSON.stringify({ activeAgents: 0, pendingAgents: 0, activeAgentSummaries: [] }));
    await new Promise((r) => setTimeout(r, 200));
    expect((await control.status()).instance?.id).toBe(originalId);

    // 2. Arm deferred restart while busy again -> stays on original instance until idle, then restarts automatically!
    writeFileSync(
      activityPath,
      JSON.stringify({
        activeAgents: 1,
        pendingAgents: 0,
        activeAgentSummaries: [{ id: "a-agy-1", title: "Long Turn", executor: "agy", state: "running" }],
      }),
    );
    const secondDefer = await control.deferRestart({ reason: "build_outdated" });
    expect(secondDefer.mode).toBe("deferred");
    const deferredId = secondDefer.deferred?.id;
    expect(deferredId).toBeTruthy();
    expect((await control.status()).deferredRestart?.reason).toBe("build_outdated");
    expect((await control.status()).instance?.id).toBe(originalId);

    // A write arrived between the last idle poll and the IPC reservation.
    writeFileSync(join(home, "write-arrived"), "1");
    writeFileSync(activityPath, JSON.stringify({ activeAgents: 0, pendingAgents: 0, activeAgentSummaries: [] }));
    await expect.poll(() => existsSync(join(home, "reservation-denied")), { timeout: 8000 }).toBe(true);
    expect((await control.status()).instance?.id).toBe(originalId);
    expect((await control.status()).deferredRestart?.id).toBe(deferredId);
    rmSync(join(home, "write-arrived"));
    await expect
      .poll(async () => (deferredId ? (await control.operation(deferredId))?.outcome : null), { timeout: 10_000 })
      .toBe("complete");

    const after = await control.status();
    expect(after.state).toBe("running");
    expect(after.deferredRestart).toBeNull();
    expect(after.instance?.id).toBeTruthy();
    expect(after.instance?.id).not.toBe(originalId);
  } finally {
    await stopTestSupervisor(home);
    clearInterval(releaseGate);
    removeTestDir(home);
  }
});

async function allocFreePort(): Promise<number> {
  const portOwner = createServer();
  portOwner.listen(0, "127.0.0.1");
  await once(portOwner, "listening");
  const endpoint = portOwner.address();
  if (!endpoint || typeof endpoint === "string") throw new Error("Expected an IPv4 listen address");
  await new Promise<void>((resolve) => portOwner.close(() => resolve()));
  return endpoint.port;
}

it("leaves the running Desktop Host untouched if the candidate supervisor reports a different release", {
  timeout: 20_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-desktop-preflight-"));
  const home = join(root, "home");
  const env = {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: undefined,
    RAMULUS_HOST_URL: `http://127.0.0.1:${await allocFreePort()}`,
    npm_node_execpath: process.execPath,
  };
  function desktop(releaseVersion: string) {
    const dir = join(root, releaseVersion, "host");
    mkdirSync(dir, { recursive: true });
    const entry = join(dir, "main.mjs");
    const supervisor = join(dir, "supervisor.mjs");
    const metadata = { releaseVersion, desktopHostProtocol: DESKTOP_HOST_PROTOCOL };
    const check = { ...metadata, maintenanceProtocol: 1, version: 30, target: 30 };
    writeFileSync(
      entry,
      `if (process.argv[2] === "--preflight-host-db") console.log('${JSON.stringify(check)}');
      else await import(${JSON.stringify(new URL("./testing/host.ts", import.meta.url).href)});`,
    );
    // Both distributions contain an intact supervisor, but the second still has the old stamp.
    writeFileSync(
      supervisor,
      `process.env.RAMULUS_RELEASE_VERSION = "0.0.1";
      await import(${JSON.stringify(new URL("./supervisor.ts", import.meta.url).href)});`,
    );
    writeJson(join(dir, HOST_BUILD_MANIFEST_FILENAME), {
      schemaVersion: 1,
      distribution: "desktop",
      ...metadata,
      hostEntry: fileRevision(entry),
      supervisor: fileRevision(supervisor),
    });
    return createLocalHostControl(entry, env);
  }
  const current = desktop("0.0.1");
  const candidate = desktop("0.0.2");
  const discovery = () => readJson<Discovery>(discoveryPath(home));
  const closing = join(home, "closing");
  try {
    const start = await current.review("start");
    await current.apply(start);
    await expect.poll(async () => (await current.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");
    const before = (await current.status()).instance;
    const supervisor = discovery()?.pid;
    const result = await candidate.reconcileBuild();
    expect(result?.operation).toMatchObject({ outcome: "failed", steps: [{ state: "failed", message: "integrity" }] });
    expect((await current.status()).instance?.id).toBe(before?.id);
    expect(discovery()?.pid).toBe(supervisor);
    expect(existsSync(closing)).toBe(false);
  } finally {
    await stopTestSupervisor(home);
    removeTestDir(root);
  }
});

it("auto-upgrades via reconcileBuild with busyJobs gating, dismissal memory, idle dwell, and build-manifest changes", {
  timeout: 30_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-auto-upgrade-"));
  const home = join(root, "home");
  const buildDir = join(root, "host-build");
  mkdirSync(home, { recursive: true });
  mkdirSync(buildDir, { recursive: true });
  const entry = join(buildDir, "main.ts");
  writeFileSync(entry, `import ${JSON.stringify(testHostModuleUrl)};\n`);
  const manifestPath = join(buildDir, HOST_BUILD_MANIFEST_FILENAME);
  writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, build: "v1" }));

  const port = await allocFreePort();
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    RAMULUS_HOST_DEFER_POLL_MS: "60",
    RAMULUS_HOST_DEFER_IDLE_TICKS: "3",
    npm_node_execpath: process.execPath,
  });
  const closing = join(home, "closing");
  const activityPath = join(home, "active-agents.json");
  const releaseGate = setInterval(() => {
    if (existsSync(closing)) writeFileSync(closing, "allow exit");
  }, 25);

  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");
    const first = await control.status();
    const firstId = first.instance?.id;
    expect(firstId).toBeTruthy();
    expect(first.diagnostics?.buildOutdated ?? false).toBe(false);
    expect(await control.reconcileBuild()).toBeNull();

    // Update build-manifest.json (v2) while a non-Agent background job (busyJobs=1) is running.
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, build: "v2" }));
    writeFileSync(activityPath, JSON.stringify({ activeAgents: 0, pendingAgents: 0, busyJobs: 1 }));

    const outdated = await control.status();
    expect(outdated.diagnostics?.issue).toBe("build_outdated");
    expect(outdated.diagnostics?.buildOutdated).toBe(true);

    const armed = await control.reconcileBuild();
    expect(armed?.mode).toBe("deferred");
    expect(armed?.deferred?.reason).toBe("build_outdated");
    expect(armed?.deferred?.trigger).toBe("auto");
    expect(armed?.deferred?.busyJobs).toBe(1);

    // Cancelling wait remembers dismissedRevision for v2 so reconcileBuild won't re-arm v2.
    const cancelled = await control.cancelDeferredRestart();
    expect(cancelled.deferredRestart).toBeNull();
    expect(cancelled.autoUpgrade?.dismissedRevision).toBeTruthy();

    const skippedDismissed = await control.reconcileBuild();
    expect(skippedDismissed?.mode).toBe("skipped");
    expect(skippedDismissed?.skipReason).toBe("dismissed");

    // A newer build (v3) automatically unlocks auto-upgrade!
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, build: "v3-next" }));
    const armedV3 = await control.reconcileBuild();
    expect(armedV3?.mode).toBe("deferred");
    const deferredV3Id = armedV3?.deferred?.id;
    expect(deferredV3Id).toBeTruthy();

    // Clear busyJobs -> Host stays on original instance briefly while dwelling, then upgrades automatically.
    writeFileSync(activityPath, JSON.stringify({ activeAgents: 0, pendingAgents: 0, busyJobs: 0 }));
    await expect
      .poll(async () => (deferredV3Id ? (await control.operation(deferredV3Id))?.outcome : null), { timeout: 10_000 })
      .toBe("complete");

    const upgraded = await control.status();
    expect(upgraded.state).toBe("running");
    expect(upgraded.instance?.id).not.toBe(firstId);
    expect(upgraded.diagnostics?.buildOutdated ?? false).toBe(false);
  } finally {
    await stopTestSupervisor(home);
    clearInterval(releaseGate);
    removeTestDir(root);
  }
});

it("records failedRevision circuit breaker when an auto-upgraded Host crashes on startup", {
  timeout: 25_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-auto-upgrade-breaker-"));
  const home = join(root, "home");
  const buildDir = join(root, "host-build");
  mkdirSync(home, { recursive: true });
  mkdirSync(buildDir, { recursive: true });
  const entry = join(buildDir, "main.ts");
  writeFileSync(entry, `import ${JSON.stringify(testHostModuleUrl)};\n`);
  const manifestPath = join(buildDir, HOST_BUILD_MANIFEST_FILENAME);
  writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, build: "v1" }));

  const port = await allocFreePort();
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    npm_node_execpath: process.execPath,
  });
  const closing = join(home, "closing");
  const releaseGate = setInterval(() => {
    if (existsSync(closing)) writeFileSync(closing, "allow exit");
  }, 25);

  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");

    // Simulate a broken v2 build crashing during startup.
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, build: "v2-broken" }));
    writeFileSync(join(home, "fail-next-start"), "1");

    const upgrade = await control.reconcileBuild();
    expect(upgrade?.mode).toBe("immediate");
    const opId = upgrade?.operation?.id;
    expect(opId).toBeTruthy();

    await expect
      .poll(async () => (opId ? (await control.operation(opId))?.outcome : null), { timeout: 8000 })
      .toBe("failed");

    const afterFail = await control.status();
    expect(afterFail.autoUpgrade?.failedRevision).toBeTruthy();
    expect(afterFail.autoUpgrade?.failedMessage).toContain("simulated upgraded Host startup crash");
  } finally {
    await stopTestSupervisor(home);
    clearInterval(releaseGate);
    removeTestDir(root);
  }
});

it("hands off seamlessly to a newer supervisor script across supervisor.lease while preserving the same restart operation and hostId", {
  timeout: 30_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-supervisor-handoff-"));
  const home = join(root, "home");
  const v1Dir = join(root, "v1");
  const v2Dir = join(root, "v2");
  mkdirSync(home, { recursive: true });
  mkdirSync(v1Dir, { recursive: true });
  mkdirSync(v2Dir, { recursive: true });
  const hostV1 = join(v1Dir, "main.ts");
  const hostV2 = join(v2Dir, "main.ts");
  const supV1 = join(v1Dir, "supervisor.ts");
  const supV2 = join(v2Dir, "supervisor.ts");
  const envDumpPath = join(root, "v2-env.json");
  writeFileSync(hostV1, `// host v1\nimport ${JSON.stringify(testHostModuleUrl)};\n`);
  writeFileSync(
    hostV2,
    `// host v2\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify({ bridgeUrl: process.env.RAMULUS_DESKTOP_BROWSER_BRIDGE_URL ?? null, bridgeToken: process.env.RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN ?? null, ownerPid: process.env.RAMULUS_COMPUTER_OWNER_PID ?? null }));\nimport ${JSON.stringify(testHostModuleUrl)};\n`,
  );
  writeFileSync(supV1, `// supervisor v1\nimport ${JSON.stringify(supervisorModuleUrl)};\n`);
  writeFileSync(supV2, `// supervisor v2\nimport ${JSON.stringify(supervisorModuleUrl)};\n`);

  const port = await allocFreePort();
  const baseEnv = {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    npm_node_execpath: process.execPath,
  };
  const controlV1 = createLocalHostControl(
    hostV1,
    {
      ...baseEnv,
      RAMULUS_HOST_ENTRY: hostV1,
      RAMULUS_DESKTOP_BROWSER_BRIDGE_URL: "http://127.0.0.1:49155",
      RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN: "stale-bridge-token",
      RAMULUS_COMPUTER_OWNER_PID: "99999",
    },
    { supervisorEntry: supV1 },
  );
  const controlV2 = createLocalHostControl(
    hostV2,
    { ...baseEnv, RAMULUS_HOST_ENTRY: hostV2 },
    { supervisorEntry: supV2 },
  );
  const closing = join(home, "closing");
  const readDisc = () => readJson<Discovery>(discoveryPath(home));
  const releaseGate = setInterval(() => {
    if (existsSync(closing)) writeFileSync(closing, "allow exit");
  }, 25);

  try {
    const start = await controlV1.review("start");
    await controlV1.apply(start);
    await expect.poll(async () => (await controlV1.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");

    const discBefore = readDisc();
    const statusBefore = await controlV1.status();
    expect(discBefore?.pid).toBeTruthy();
    expect(discBefore?.supervisorEntry).toContain("v1");
    expect(statusBefore.instance?.hostId).toBeTruthy();

    // v2 Desktop inspects status -> detects supervisorOutdated + buildOutdated.
    const statusSeenByV2 = await controlV2.status();
    expect(statusSeenByV2.diagnostics?.buildOutdated).toBe(true);
    expect(statusSeenByV2.diagnostics?.supervisorOutdated).toBe(true);

    // v2 triggers reconcileBuild -> hands off cleanly across supervisor.lease to supV2 + hostV2!
    const handoff = await controlV2.reconcileBuild();
    expect(handoff?.mode).toBe("immediate");
    const opId = handoff?.operation?.id;
    expect(opId).toBeTruthy();

    await expect
      .poll(async () => (opId ? (await controlV2.operation(opId))?.outcome : null), { timeout: 12_000 })
      .toBe("complete");

    const op = opId ? await controlV2.operation(opId) : null;
    expect(op?.steps.map((s) => s.state)).toEqual(["closed", "ready"]);

    const discAfter = readDisc();
    expect(discAfter?.pid).toBeTruthy();
    expect(discAfter?.pid).not.toBe(discBefore?.pid);
    expect(discAfter?.supervisorEntry).toContain("v2");
    expect(discAfter?.supervisorRevision).not.toBe(discBefore?.supervisorRevision);
    if (discBefore?.pid) {
      await expect.poll(() => !processExists(discBefore.pid), { timeout: 5000 }).toBe(true);
    }

    const statusAfter = await controlV2.status();
    expect(statusAfter.state).toBe("running");
    expect(statusAfter.connection).toBe("connected");
    expect(statusAfter.instance?.hostId).toBe(statusBefore.instance?.hostId);
    expect(statusAfter.instance?.id).not.toBe(statusBefore.instance?.id);
    expect(statusAfter.diagnostics?.buildOutdated ?? false).toBe(false);
    expect(
      readJson<{ bridgeUrl: string | null; bridgeToken: string | null; ownerPid: string | null }>(envDumpPath),
    ).toEqual({
      bridgeUrl: null,
      bridgeToken: null,
      ownerPid: null,
    });
  } finally {
    await stopTestSupervisor(home);
    clearInterval(releaseGate);
    removeTestDir(root);
  }
});

it("automatically watches and upgrades when autoUpgradeWatch is enabled on packaged supervisor", {
  timeout: 25_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-auto-watch-"));
  const home = join(root, "home");
  const buildDir = join(root, "host-build");
  mkdirSync(home, { recursive: true });
  mkdirSync(buildDir, { recursive: true });
  const entry = join(buildDir, "main.ts");
  writeFileSync(entry, `import ${JSON.stringify(testHostModuleUrl)};\n`);
  const manifestPath = join(buildDir, HOST_BUILD_MANIFEST_FILENAME);
  writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, build: "watch-v1" }));

  const port = await allocFreePort();
  const control = createLocalHostControl(
    entry,
    {
      ...process.env,
      RAMULUS_HOME: home,
      RAMULUS_HOST_ENTRY: entry,
      RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
      RAMULUS_HOST_BUILD_WATCH_MS: "120",
      RAMULUS_HOST_DEFER_POLL_MS: "60",
      RAMULUS_HOST_DEFER_IDLE_TICKS: "2",
      npm_node_execpath: process.execPath,
    },
    { autoUpgradeWatch: true },
  );
  const closing = join(home, "closing");
  const releaseGate = setInterval(() => {
    if (existsSync(closing)) writeFileSync(closing, "allow exit");
  }, 25);

  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");
    const originalId = (await control.status()).instance?.id;
    expect(originalId).toBeTruthy();

    // Update manifest on disk without calling reconcileBuild() — background watch must auto-upgrade!
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, build: "watch-v2" }));

    await expect
      .poll(
        async () => {
          const s = await control.status();
          return s.state === "running" && s.instance?.id && s.instance.id !== originalId ? s.instance.id : null;
        },
        { timeout: 10_000 },
      )
      .toBeTruthy();
  } finally {
    await stopTestSupervisor(home);
    clearInterval(releaseGate);
    removeTestDir(root);
  }
});

it("extends readiness timeout and reports progress when Host emits migrating IPC heartbeats", {
  timeout: 30_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-mig-ipc-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
  const port = await allocFreePort();
  // Allow a cold child to send its first heartbeat. Each 6 s gap exceeds the 5 s startup
  // deadline, and the full 12 s migration requires progress to renew the 10 s deadline.
  writeFileSync(join(home, "slow-migration-ms"), "12000");

  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    RAMULUS_HOST_START_TIMEOUT_MS: "5000",
    RAMULUS_HOST_MIGRATION_TIMEOUT_MS: "10000",
    npm_node_execpath: process.execPath,
  });
  const closing = join(home, "closing");
  const releaseGate = setInterval(() => {
    if (existsSync(closing)) writeFileSync(closing, "allow exit");
  }, 25);

  try {
    const start = await control.review("start");
    await control.apply(start);
    const observedMessages = new Set<string>();
    const observedSteps = new Set<string>();
    await expect
      .poll(
        async () => {
          const op = await control.operation(start.id);
          const msg = op?.steps[0]?.message;
          if (msg) observedMessages.add(msg);
          const migration = op?.steps[0]?.migration;
          if (migration) observedSteps.add(`${migration.phase} ${migration.completed}/${migration.total}`);
          return op?.outcome;
        },
        { timeout: 22_000, interval: 40 },
      )
      .toBe("complete");

    expect(observedSteps.has("step 0/1")).toBe(true);
    expect([...observedMessages].some((m) => /Backing up database|Migrating database|Database migrated/i.test(m))).toBe(
      true,
    );
    const status = await control.status();
    expect(status.state).toBe("running");
    expect(status.connection).toBe("connected");
  } finally {
    await stopTestSupervisor(home);
    clearInterval(releaseGate);
    removeTestDir(root);
  }
});

it("does not strand startup as suppressed when a restart fails after clean stop, allowing bootstrap convergence", {
  timeout: 25_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-restart-recover-"));
  const home = join(root, "home");
  const buildDir = join(root, "host-build");
  mkdirSync(home, { recursive: true });
  mkdirSync(buildDir, { recursive: true });
  const entry = join(buildDir, "main.ts");
  writeFileSync(entry, `import ${JSON.stringify(testHostModuleUrl)};\n`);
  const manifestPath = join(buildDir, HOST_BUILD_MANIFEST_FILENAME);
  writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, build: "v1" }));

  const port = await allocFreePort();
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    npm_node_execpath: process.execPath,
  });
  const closing = join(home, "closing");
  const releaseGate = setInterval(() => {
    if (existsSync(closing)) writeFileSync(closing, "allow exit");
  }, 25);

  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");

    // Simulate a one-shot startup failure during an auto-upgrade restart.
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, build: "v2" }));
    writeFileSync(join(home, "fail-next-start"), "1");

    const upgrade = await control.reconcileBuild();
    expect(upgrade?.mode).toBe("immediate");
    const restartOpId = upgrade?.operation?.id;
    expect(restartOpId).toBeTruthy();
    await expect
      .poll(async () => (restartOpId ? (await control.operation(restartOpId))?.outcome : null), { timeout: 8000 })
      .toBe("failed");

    // Stop succeeded before start failed, so startup must remain allowed (not suppressed).
    const afterFail = await control.status();
    expect(["absent", "closed"]).toContain(afterFail.state);
    expect(afterFail.startup).toBe("allowed");
    expect(afterFail.actions).toContain("start");

    // A follow-up bootstrap() must immediately recover and converge the Host back to running.
    const recovery = await control.bootstrap();
    expect(recovery).toBeTruthy();
    await expect
      .poll(async () => (recovery ? (await control.operation(recovery.id))?.outcome : null), { timeout: 8000 })
      .toBe("complete");

    const recovered = await control.status();
    expect(recovered.state).toBe("running");
    expect(recovered.connection).toBe("connected");
  } finally {
    await stopTestSupervisor(home);
    clearInterval(releaseGate);
    removeTestDir(root);
  }
});

it("shuts down the supervisor and drains its managed Host cleanly via authenticated POST /shutdown", {
  timeout: 20_000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-control-shutdown-"));
  const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
  const port = await allocFreePort();
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    npm_node_execpath: process.execPath,
  });
  const closing = join(home, "closing");
  const releaseGate = setInterval(() => {
    if (existsSync(closing)) writeFileSync(closing, "allow exit");
  }, 25);

  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");

    const before = await control.status();
    const instance = before.instance;
    const disc = readJson<Discovery>(discoveryPath(home));
    expect(instance?.pid).toBeTruthy();
    expect(disc?.pid).toBeTruthy();
    if (!instance || !disc) throw new Error("Expected running Host and supervisor discovery");

    const unauth = await fetch(`${disc.baseUrl}/shutdown`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pid: disc.pid }),
    });
    expect(unauth.status).toBe(401);

    const wrongPid = await fetch(`${disc.baseUrl}/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${disc.token}`, "content-type": "application/json" },
      body: JSON.stringify({ pid: disc.pid + 999_999 }),
    });
    expect(wrongPid.status).toBe(409);
    expect(processExists(disc.pid)).toBe(true);
    expect(processExists(instance.pid!)).toBe(true);

    const res = await fetch(`${disc.baseUrl}/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${disc.token}`, "content-type": "application/json" },
      body: JSON.stringify({ pid: disc.pid }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ shuttingDown: true, pid: disc.pid });

    await expect.poll(() => !processExists(disc.pid) && !processExists(instance.pid!), { timeout: 6000 }).toBe(true);
    expect(readClosure(home, instance)?.clean).toBe(true);
    expect(readJournal(home)).toMatchObject({ managed: null, terminalState: "closed" });
  } finally {
    await stopTestSupervisor(home);
    clearInterval(releaseGate);
    removeTestDir(home);
  }
});

it("keeps the original Host serving when a versioned legacy supervisor cannot preflight the replacement", {
  timeout: 20_000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-space-handoff-"));
  const entry = join(home, "main.mjs");
  writeFileSync(entry, `import ${JSON.stringify(testHostModuleUrl)};`);
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${await allocFreePort()}`,
    npm_node_execpath: process.execPath,
  });
  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");
    const before = await control.status();
    const discovery = readJson<Discovery>(discoveryPath(home))!;
    delete discovery.hostDbPreflight;
    writeJson(discoveryPath(home), discovery);
    writeFileSync(
      entry,
      `if(process.argv[2]==="--preflight-host-db") {
      console.error("Insufficient disk space for SQLite migration (need 510 MiB, available 500 MiB).");
      process.exit(1);
    } else await import(${JSON.stringify(testHostModuleUrl)});`,
    );
    await expect(control.reconcileBuild()).rejects.toThrow(/Insufficient disk space/);
    const restart = await control.review("restart");
    await expect(control.apply(restart)).rejects.toThrow(/Insufficient disk space/);
    expect(await control.status()).toMatchObject({
      state: "running",
      connection: "connected",
      instance: { id: before.instance!.id },
      upgradeBlock: { failure: "storage_full", space: { requiredMiB: 510, availableMiB: 500 } },
    });
    expect(existsSync(join(home, "closing"))).toBe(false);
    expect(readJson<Discovery>(discoveryPath(home))?.pid).toBe(discovery.pid);
  } finally {
    await stopTestSupervisor(home);
    removeTestDir(home);
  }
});

it("defers legacy supervisor replacement client-side while busy and replaces it cleanly once idle", {
  timeout: 25_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-legacy-sup-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
  const port = await allocFreePort();
  const control = createLocalHostControl(entry, {
    ...process.env,
    RAMULUS_HOME: home,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    npm_node_execpath: process.execPath,
  });
  const closing = join(home, "closing");
  const readDisc = () => readJson<Discovery>(discoveryPath(home));
  const releaseGate = setInterval(() => {
    if (existsSync(closing)) writeFileSync(closing, "allow exit");
  }, 25);

  try {
    const start = await control.review("start");
    await control.apply(start);
    await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");

    const origDisc = readDisc();
    expect(origDisc?.pid).toBeTruthy();
    if (!origDisc) throw new Error("Missing discovery");

    // Strip supervisorRevision & supervisorEntry to simulate a pre-handoff legacy supervisor.
    const legacyDisc = {
      pid: origDisc.pid,
      baseUrl: origDisc.baseUrl,
      token: origDisc.token,
      target: origDisc.target,
    };
    writeFileSync(discoveryPath(home), JSON.stringify(legacyDisc));
    writeFileSync(join(home, "active-agents.json"), JSON.stringify({ activeAgents: 1, pendingAgents: 0 }));

    const statusWhileLegacy = await control.status();
    expect(statusWhileLegacy.diagnostics?.supervisorOutdated).toBe(true);
    expect(statusWhileLegacy.diagnostics?.buildOutdated).toBe(true);

    // While busy, reconcileBuild must defer client-side without delegating deferRestart to the legacy supervisor.
    const deferred = await control.reconcileBuild();
    expect(deferred?.mode).toBe("deferred");
    expect(deferred?.deferred?.id).toBe(`legacy-handoff-${origDisc.pid}`);
    expect(deferred?.deferred?.handoffSupervisor).toBe(true);
    expect(deferred?.deferred?.activeAgents).toBe(1);
    const statusAfterDefer = await control.status();
    expect(statusAfterDefer.deferredRestart ?? null).toBeNull();
    expect(readDisc()?.pid).toBe(origDisc.pid);

    // Once idle, reconcileBuild replaces the legacy supervisor and bootstraps the Host cleanly.
    writeFileSync(join(home, "active-agents.json"), JSON.stringify({ activeAgents: 0, pendingAgents: 0 }));
    const handedOff = await control.reconcileBuild();
    expect(handedOff?.mode).toBe("immediate");
    expect(handedOff?.operation).toBeTruthy();
    await expect
      .poll(async () => (handedOff?.operation ? (await control.operation(handedOff.operation.id))?.outcome : null), {
        timeout: 10_000,
      })
      .toBe("complete");

    await expect.poll(() => !processExists(origDisc.pid), { timeout: 5000 }).toBe(true);
    const nextDisc = readDisc();
    expect(nextDisc?.pid).toBeTruthy();
    expect(nextDisc?.pid).not.toBe(origDisc.pid);
    expect(nextDisc?.supervisorRevision).toBeTruthy();

    const finalStatus = await control.status();
    expect(finalStatus.state).toBe("running");
    expect(finalStatus.connection).toBe("connected");
    expect(finalStatus.diagnostics?.supervisorOutdated ?? false).toBe(false);
  } finally {
    await stopTestSupervisor(home);
    clearInterval(releaseGate);
    removeTestDir(root);
  }
});

it.runIf(process.platform === "darwin")(
  "replaces a stale macOS supervisor from a live GUI without SECURITYSESSIONID",
  { timeout: 35_000 },
  async (ctx) => {
    const session = await readMacSession();
    expect(session).not.toBeNull();
    if (!session?.localGui) return ctx.skip("Requires a local macOS GUI session");
    const root = mkdtempSync(join(tmpdir(), "ramulus-mac-session-"));
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
    const port = await allocFreePort();
    const baseEnv = {
      ...process.env,
      RAMULUS_HOME: home,
      RAMULUS_HOST_ENTRY: entry,
      RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
      RAMULUS_SKIP_SHELL_ENV: "1",
      npm_node_execpath: process.execPath,
    };
    const control = createLocalHostControl(entry, { ...baseEnv, SECURITYSESSIONID: undefined });
    const closing = join(home, "closing");
    const readDisc = () => readJson<Discovery>(discoveryPath(home));
    let holdShutdown = true;
    const releaseGate = setInterval(() => {
      if (!holdShutdown && existsSync(closing)) writeFileSync(closing, "allow exit");
    }, 25);

    try {
      const start = await control.review("start");
      await control.apply(start);
      await expect.poll(async () => (await control.operation(start.id))?.outcome, { timeout: 6000 }).toBe("complete");

      const oldDisc = readDisc();
      expect(oldDisc?.pid).toBeTruthy();
      if (!oldDisc) throw new Error("Missing discovery");
      expect(oldDisc.securitySessionId).toBe(session.id);
      const staleId = session.id === "18c43" ? "186ba" : "18c43";
      const staleEnv = createLocalHostControl(entry, { ...baseEnv, SECURITYSESSIONID: staleId });
      expect(await staleEnv.reconcileBuild({ sessionOnly: true })).toBeNull();
      // Model the persisted identity of a supervisor that survived logout. Both
      // detached launches still use the real native probe in their own process.
      writeJson(discoveryPath(home), { ...oldDisc, securitySessionId: staleId });
      const mismatchStatus = await control.status();
      expect(mismatchStatus.diagnostics?.supervisorSessionMismatch).toBe(true);
      expect(mismatchStatus.diagnostics?.supervisorOutdated).toBe(true);
      expect(mismatchStatus.diagnostics?.buildOutdated).toBe(true);
      expect(mismatchStatus.diagnostics?.summary).toMatch(/previous macOS login session/i);

      for (const activity of [
        { activeAgents: 1, pendingAgents: 0 },
        { activeAgents: 0, pendingAgents: 1 },
        { activeAgents: 0, pendingAgents: 0, busyJobs: 1 },
      ]) {
        writeFileSync(join(home, "active-agents.json"), JSON.stringify(activity));
        const deferred = await control.reconcileBuild({ sessionOnly: true });
        expect(deferred?.mode).toBe("deferred");
        expect(deferred?.deferred?.id).toBe(`session-handoff-${oldDisc.pid}`);
        expect(deferred?.deferred?.handoffSupervisor).toBe(true);
        expect(readDisc()?.pid).toBe(oldDisc.pid);
      }

      // While busy, each reconciliation must share the same helper. The Host
      // itself can launch in the new GUI session before it becomes idle.
      const manager = join(home, "manager");
      await expect
        .poll(() => existsSync(manager) && readFileSync(manager, "utf8").trim(), { timeout: 5_000 })
        .toBe("Aqua");

      // Only the idle observation permits client-side replacement.
      writeFileSync(join(home, "active-agents.json"), JSON.stringify({ activeAgents: 0, pendingAgents: 0 }));
      const handoff = control.reconcileBuild({ sessionOnly: true });
      await expect.poll(() => existsSync(closing), { timeout: 5000 }).toBe(true);
      await expect(control.status()).resolves.toMatchObject({ state: "stopping", actions: [] });
      expect(await control.reconcileBuild({ sessionOnly: true })).toBeNull();
      holdShutdown = false;
      const replaced = await handoff;
      expect(replaced?.mode).toBe("immediate");
      expect(replaced?.operation).toBeTruthy();
      await expect
        .poll(async () => (replaced?.operation ? (await control.operation(replaced.operation.id))?.outcome : null), {
          timeout: 10_000,
        })
        .toBe("complete");

      await expect.poll(() => !processExists(oldDisc.pid), { timeout: 5000 }).toBe(true);
      const midDisc = readDisc();
      expect(midDisc?.pid).toBeTruthy();
      expect(midDisc?.pid).not.toBe(oldDisc.pid);
      expect(midDisc?.securitySessionId).toBe(session.id);
      const midStatus = await control.status();
      expect(midStatus.state).toBe("running");
      expect(midStatus.diagnostics?.supervisorSessionMismatch ?? false).toBe(false);

      expect(await control.reconcileBuild({ sessionOnly: true })).toBeNull();
      expect(readDisc()?.pid).toBe(midDisc?.pid);
      // Older builds had no identifier at all. Preserve the operator review ID.
      writeJson(discoveryPath(home), { ...midDisc, securitySessionId: undefined });
      expect((await control.status()).diagnostics?.supervisorSessionMismatch).toBe(true);
      const restartReview = await control.review("restart");
      const restartOp = await control.apply(restartReview);
      expect(restartOp.id).toBe(restartReview.id);
      await expect
        .poll(async () => (await control.operation(restartReview.id))?.outcome, { timeout: 10_000 })
        .toBe("complete");

      if (midDisc?.pid) {
        await expect.poll(() => !processExists(midDisc.pid), { timeout: 5000 }).toBe(true);
      }
      const finalDisc = readDisc();
      expect(finalDisc?.pid).toBeTruthy();
      expect(finalDisc?.pid).not.toBe(midDisc?.pid);
      expect(finalDisc?.securitySessionId).toBe(session.id);
      const finalStatus = await control.status();
      expect(finalStatus.state).toBe("running");
      expect(finalStatus.diagnostics?.supervisorSessionMismatch ?? false).toBe(false);

      // Even when a deferred restart is already armed on the supervisor,
      // a subsequent macOS re-login must still attach the live Aqua session launcher.
      const activeAgentsFile = join(home, "active-agents.json");
      const managerFile = join(home, "manager");
      rmSync(managerFile, { force: true });
      writeFileSync(activeAgentsFile, JSON.stringify({ activeAgents: 1, pendingAgents: 0 }));
      const queuedBuild = await control.deferRestart({ reason: "operator", trigger: "operator" });
      expect(queuedBuild.mode).toBe("deferred");
      const postDeferredDisc = readDisc();
      if (!postDeferredDisc) throw new Error("Missing discovery after deferRestart");
      writeJson(discoveryPath(home), { ...postDeferredDisc, securitySessionId: staleId });
      expect(await control.reconcileBuild({ sessionOnly: true })).toBeNull();
      await expect
        .poll(() => existsSync(managerFile) && readFileSync(managerFile, "utf8").trim(), { timeout: 5_000 })
        .toBe("Aqua");
    } finally {
      holdShutdown = false;
      await stopTestSupervisor(home);
      clearInterval(releaseGate);
      removeTestDir(root);
    }
  },
);
