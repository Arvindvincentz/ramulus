// Controlled process for reproducing supervisor loss at the shutdown boundary.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { localObservationPath, localObservationResponse, readJson, writeJson } from "../private-state.ts";
import {
  isSessionEndpoint,
  launchInSession,
  MANAGED_HOST_LIVENESS_VERSION,
  managedHostLivenessReply,
  managedInstanceId,
  recordManagedClosure,
} from "../runtime.ts";

const home = process.env.RAMULUS_HOME;
const id = managedInstanceId();
const port = Number(process.argv.at(-1));
if (!home || !port || !id) throw new Error("Invalid controlled Host setup");
const data = join(home, "host");
mkdirSync(data, { recursive: true, mode: 0o700 });
const token = randomUUID();
writeFileSync(join(data, "token"), token, { mode: 0o600 });
const identity = join(data, "identity.json");
const hostId = readJson<string>(identity) ?? randomUUID();
writeJson(identity, hostId);
appendFileSync(join(home, "launches"), `${id}\n`);

const failOncePath = join(home, "fail-next-start");
if (existsSync(failOncePath)) {
  rmSync(failOncePath, { force: true });
  process.stderr.write("Error: simulated upgraded Host startup crash\n");
  process.exit(1);
}

const slowMigrationPath = join(home, "slow-migration-ms");
if (existsSync(slowMigrationPath)) {
  const totalMs = Math.max(100, Number(readFileSync(slowMigrationPath, "utf8").trim()) || 1_200);
  rmSync(slowMigrationPath, { force: true });
  process.send?.({
    type: "migrating",
    instanceId: id,
    phase: "backup",
    fromVersion: 17,
    toVersion: 18,
    currentVersion: 17,
  });
  await delay(Math.floor(totalMs / 2));
  process.send?.({
    type: "migrating",
    instanceId: id,
    phase: "step",
    fromVersion: 17,
    toVersion: 18,
    currentVersion: 18,
    stepName: "consolidate_v17_repairs_and_migration_ledger",
  });
  await delay(Math.ceil(totalMs / 2));
  process.send?.({
    type: "migrating",
    instanceId: id,
    phase: "done",
    fromVersion: 17,
    toVersion: 18,
    currentVersion: 18,
  });
}

const targetsThisInstance = (marker: string): boolean => {
  try {
    return readFileSync(join(home, marker), "utf8").trim() === id;
  } catch {
    return false;
  }
};

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/_test/alive") {
    response.end(id);
    return;
  }
  if (url.pathname === localObservationPath && targetsThisInstance("hang-observation")) return;
  if (url.pathname === localObservationPath && targetsThisInstance("exit-on-observation")) process.exit(1);
  const activity = readJson<{
    activeAgents?: number;
    pendingAgents?: number;
    busyJobs?: number;
    activeAgentSummaries?: { id: string; title: string; executor: string; state: "running" | "waiting" | "pending" }[];
  }>(join(home, "active-agents.json"));
  const hello = localObservationResponse(url.searchParams.get("nonce"), token, {
    hostId,
    instanceId: id,
    version: "0.0.1",
    activeAgents: activity?.activeAgents ?? 0,
    pendingAgents: activity?.pendingAgents ?? 0,
    ...(activity?.busyJobs !== undefined ? { busyJobs: activity.busyJobs } : {}),
    ...(activity?.activeAgentSummaries ? { activeAgentSummaries: activity.activeAgentSummaries } : {}),
  });
  response.writeHead(hello.status, Object.fromEntries(hello.headers));
  void hello.text().then((text) => response.end(text));
});
server.listen(port, "127.0.0.1");
await once(server, "listening");
let closing = false;

async function close(home: string, id: string) {
  if (closing) return;
  closing = true;
  writeFileSync(join(home, "closing"), id);
  // The test opens this gate after confirming supervisor exit.
  while (readFileSync(join(home, "closing"), "utf8") === id) await delay(30);
  const mode = readFileSync(join(home, "closing"), "utf8").trim();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  recordManagedClosure(home, id, true);
  if (mode === "hang-after-closure") {
    // Simulates Node's process.exit() stalling in libuv threadpool cleanup after clean resource closure.
    setInterval(() => {}, 1000);
    return;
  }
  process.exit(0);
}

if (existsSync(join(home, "ignore-sigterm"))) {
  process.on("SIGTERM", () => {
    // Simulates a Host ignoring SIGTERM during an unresolved stop boundary.
  });
}
process.on(
  "message",
  (message: { type?: unknown; instanceId?: unknown; endpoint?: unknown; requestId?: unknown } | null) => {
    if (message?.type === "reserveIdle" && message.instanceId === id) {
      const idle = !existsSync(join(home, "write-arrived"));
      if (!idle) writeFileSync(join(home, "reservation-denied"), id);
      process.send?.({ type: "idleReserved", instanceId: id, requestId: message.requestId, idle });
      return;
    }
    if (message?.type === "agent.session" && message.instanceId === id && isSessionEndpoint(message.endpoint)) {
      const child = launchInSession(message.endpoint, {
        binary: "/bin/launchctl",
        args: ["managername"],
        cwd: home,
        env: {},
        input: false,
        background: false,
      });
      child.stdout.on("data", (chunk) => appendFileSync(join(home, "manager"), chunk));
      child.once("error", () => appendFileSync(join(home, "manager"), "error"));
      return;
    }
    if (message?.type === "shutdown" && message.instanceId === id) void close(home, id);
    const reply = managedHostLivenessReply(message, id);
    if (!reply || targetsThisInstance("hang-liveness")) return;
    if (targetsThisInstance("wedge-event-loop")) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
      return;
    }
    if (targetsThisInstance("drop-next-liveness")) {
      rmSync(join(home, "drop-next-liveness"), { force: true });
      return;
    }
    if (!closing && process.connected) process.send?.(reply, () => {});
  },
);
process.on("disconnect", () => void close(home, id));
process.send?.({
  type: "ready",
  instanceId: id,
  idleReservation: existsSync(join(home, "supports-reservation")),
  livenessVersion: MANAGED_HOST_LIVENESS_VERSION,
});
