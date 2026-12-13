// Exercise the candidate's actual remote SDK against a previously verified, extracted
// Desktop Resources directory or a standalone Host package. No production accounts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertReviewedDeviceGrant,
  createHostClient,
  createRemoteHostConnection,
  defaultRouteFetch,
  inspectHostInvitation,
  prepareDeviceRedemption,
  redeemHostInvitation,
} from "@ramulus/client";

const root = resolve(process.argv[2]);
const entry = join(root, "host/main.mjs");
assert.ok(existsSync(entry), "Missing packaged Host");
const work = mkdtempSync(join(tmpdir(), "web-host-"));
const home = join(work, "profile");
const workspace = join(work, "project");
const tokenPath = join(home, "host/token");
const listener = createServer().listen(0, "127.0.0.1");
await once(listener, "listening");
const port = listener.address().port;
listener.close();
await once(listener, "close");
const baseUrl = `http://127.0.0.1:${port}`;
let child;

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit");
  child.kill();
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

async function start() {
  child = spawn(process.execPath, [entry], {
    cwd: work,
    stdio: "ignore",
    env: {
      HOME: work,
      CFFIXED_USER_HOME: work,
      TMPDIR: work,
      PATH: process.env.PATH,
      LANG: "en_US.UTF-8",
      RAMULUS_HOME: home,
      RAMULUS_SPACES_DIR: join(work, "spaces"),
      RAMULUS_HOST_LISTEN: "127.0.0.1",
      RAMULUS_HOST_PORT: String(port),
      RAMULUS_HOST_URL: baseUrl,
      RAMULUS_SKIP_SHELL_ENV: "1",
      RAMULUS_BUILTINS_DIR: join(root, "builtins"),
      RAMULUS_WEB_DIST: join(root, "host/web"),
      RAMULUS_COMPUTER_AUTOSTART: "0",
    },
  });
  for (let retry = 0; retry < 120; retry++) {
    if (child.exitCode !== null || child.signalCode !== null) throw Error("Packaged Host exited during startup");
    if (existsSync(tokenPath)) {
      // The packaged listener can answer 503 before storage and routes are ready.
      const client = createHostClient({ baseUrl, token: readFileSync(tokenPath, "utf8").trim(), retryDelaysMs: [] });
      try {
        await client.snapshot(AbortSignal.timeout(3000), { compact: true, deferHeavy: true });
        return client;
      } catch (error) {
        if (error.status !== 503 && error.cause?.code !== "ECONNREFUSED") throw error;
      }
    }
    await delay(200);
  }
  throw Error("Host did not start");
}

async function connect(binding) {
  const connection = createRemoteHostConnection(binding, defaultRouteFetch);
  try {
    return await connection.client.snapshot(AbortSignal.timeout(10000), { compact: true, deferHeavy: true });
  } finally {
    connection.stop();
  }
}

try {
  mkdirSync(workspace);
  const operator = await start();
  const added = await operator.command("workspace.add", { path: workspace, name: "Compatibility", projectId: null });
  const workspaceId = added.result?.workspaceId;
  assert.ok(workspaceId);
  const invite = await operator.deviceAccess.invite({
    scope: "selected_workspaces",
    workspaceIds: [workspaceId],
    capabilities: ["operate"],
    lanOrigin: baseUrl,
  });
  const review = await inspectHostInvitation(invite, defaultRouteFetch);
  const device = await prepareDeviceRedemption(review, "Web release check");
  const binding = await redeemHostInvitation(invite, device, defaultRouteFetch);
  assertReviewedDeviceGrant(binding, review.preview);
  const initial = await connect(binding);
  if (process.argv[3]) assert.equal(initial.host.version, process.argv[3]);
  assert.deepEqual(
    initial.workspaces.map((item) => item.id),
    [workspaceId],
  );
  await stop();
  const restarted = await start();
  const resumed = await connect(binding);
  assert.equal(resumed.host.id, initial.host.id);
  assert.ok(resumed.workspaces.some((item) => item.id === workspaceId));
  await restarted.deviceAccess.revoke(binding.grant.id);
  await assert.rejects(connect(binding), (error) => [401, 403].includes(error.status ?? error.cause?.status));
  console.log("Web SDK verified pairing, snapshot, restart, reconnect and revocation", initial.host.version);
} finally {
  await stop();
  rmSync(work, { recursive: true, force: true });
}
