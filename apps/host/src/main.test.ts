import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalHostControl } from "@ramulus/host-service/client";
import { expect, it } from "vitest";

// Each fresh process loads the full Host before reporting a bind or identity error.
// Match the managed startup poll, including on cold Intel macOS runners.
const startupTimeout = 25_000;

it("leaves Host state untouched when the listen port is already in use", {
  timeout: startupTimeout + 5_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-host-start-"));
  const home = join(dir, "home");
  const workspace = join(dir, "workspace");
  const occupied = createServer();
  try {
    occupied.listen(0, "127.0.0.1");
    await once(occupied, "listening");
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("Expected an IPv4 listen address");

    const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
    const child = spawnSync(process.execPath, [entry, "--listen", "127.0.0.1", "--port", String(address.port)], {
      env: { ...process.env, RAMULUS_HOME: home, RAMULUS_PERSONAL_DIR: workspace },
      encoding: "utf8",
      timeout: startupTimeout,
    });

    expect(child.error).toBeUndefined();
    expect(child.status).toBe(1);
    expect(child.stderr).toContain("EADDRINUSE");
    expect(existsSync(home)).toBe(false);
    expect(existsSync(workspace)).toBe(false);
  } finally {
    occupied.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

it("recovers reviewed operations against a real managed Host and verifies instance handover", {
  // Three operation polls, two identity checks in separate processes and supervisor teardown
  // have independent deadlines. Allow the full sequence to finish under cold-start load.
  timeout: 160_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-host-managed-"));
  const root = join(dir, "home");
  const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
  const portOwner = createServer();
  portOwner.listen(0, "127.0.0.1");
  await once(portOwner, "listening");
  const address = portOwner.address();
  if (!address || typeof address === "string") throw new Error("Expected an IPv4 listen address");
  const port = address.port;
  await new Promise<void>((resolve) => portOwner.close(() => resolve()));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    npm_node_execpath: process.execPath,
    RAMULUS_HOST_ENTRY: entry,
    RAMULUS_HOME: root,
    RAMULUS_PERSONAL_DIR: join(dir, "workspace"),
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    RAMULUS_HOST_LISTEN: "0.0.0.0",
    RAMULUS_RELAY_URL: undefined,
    RAMULUS_RELAY_REGISTRATION_TOKEN: undefined,
    RAMULUS_RELAY_ACCESS_TOKEN: undefined,
  };
  const control = createLocalHostControl(entry, env);
  let supervisorPid: number | undefined;
  const journal = () => JSON.parse(readFileSync(join(root, "host-service", "journal.json"), "utf8")) as unknown;
  // Allow the supervisor its 20s startup and 12s shutdown deadlines plus IPC.
  const waitForOperation = async (id: string, timeout: number) => {
    await expect.poll(async () => (await control.operation(id))?.outcome, { timeout }).toBe("complete");
    return await control.operation(id);
  };
  try {
    expect(await control.status()).toMatchObject({ state: "absent", startup: "allowed" });
    expect(existsSync(root)).toBe(false);
    const preview = await control.review("start");
    expect(preview.target.actions).toEqual(["start"]);
    expect(await control.operation(preview.id)).toBeNull();
    const discovery = JSON.parse(readFileSync(join(root, "host-service", "control.json"), "utf8")) as { pid: number };
    supervisorPid = discovery.pid;

    const admitted = await control.apply(preview);
    expect(admitted.id).toBe(preview.id);
    const started = await waitForOperation(admitted.id, startupTimeout);
    const first = await control.status();
    expect(started?.steps[0]?.instanceId).toBe(first.instance?.id);
    expect(first).toMatchObject({ state: "running", instance: { managed: true } });
    expect(first.instance?.hostId).toBeTruthy();
    expect(readFileSync(join(root, "host-service", "host.log"), "utf8")).toContain(
      `listening on http://0.0.0.0:${port}`,
    );
    const duplicate = spawnSync(process.execPath, [entry, "--listen", "127.0.0.1", "--port", "0"], {
      env,
      encoding: "utf8",
      timeout: startupTimeout,
    });
    expect(duplicate.status).toBe(1);
    expect(duplicate.stderr).toContain("Host data directory already has an active instance");

    const stale = await control.review("stop");
    const restart = await control.review("restart");
    await control.apply(restart);
    const restarted = await waitForOperation(restart.id, 40_000);
    const second = await control.status();
    expect(restarted?.steps.map((step) => step.state)).toEqual(["closed", "ready"]);
    expect(second.instance?.hostId).toBe(first.instance?.hostId);
    expect(second.instance?.id).not.toBe(first.instance?.id);
    await expect(control.apply(stale)).rejects.toThrow("Review the operation again");
    expect(await control.apply(restart)).toEqual(restarted);

    const stop = await control.review("stop");
    await control.apply(stop);
    await waitForOperation(stop.id, 15_000);
    const stopped = await control.status();
    expect(stopped).toMatchObject({ state: "closed", startup: "suppressed", instance: null });
    const saved = journal();
    const reopened = createLocalHostControl(entry, env);
    await reopened.bootstrap();
    expect(journal()).toEqual(saved);
    expect(await reopened.status()).toMatchObject({ state: "closed", startup: "suppressed" });
    expect(await reopened.operation(stop.id)).toEqual(stopped.operation);

    const wrongHome = join(dir, "replacement-home");
    const wrongWorkspace = join(dir, "replacement-workspace");
    const replacement = spawn(process.execPath, [entry, "--listen", "127.0.0.1", "--port", String(port)], {
      env: {
        ...env,
        RAMULUS_HOME: wrongHome,
        RAMULUS_PERSONAL_DIR: wrongWorkspace,
        RAMULUS_MANAGED_INSTANCE_ID: randomUUID(),
        RAMULUS_MANAGED_HOST_ID: first.instance?.hostId,
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      timeout: startupTimeout,
    });
    let startupError = "";
    replacement.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      startupError += chunk;
    });
    const [exitCode] = await once(replacement, "close");
    expect(exitCode).toBe(1);
    expect(startupError).toContain("Host identity does not match the reviewed local service");
    expect(existsSync(join(wrongHome, "host", "host.db"))).toBe(false);
    expect(existsSync(join(wrongHome, "host", "token"))).toBe(false);
    expect(existsSync(wrongWorkspace)).toBe(false);
  } finally {
    if (supervisorPid) {
      process.kill(supervisorPid, "SIGTERM");
      await expect
        .poll(
          () => {
            try {
              process.kill(supervisorPid as number, 0);
              return false;
            } catch (error) {
              return (error as NodeJS.ErrnoException).code === "ESRCH";
            }
          },
          { timeout: 15_000 },
        )
        .toBe(true);
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
