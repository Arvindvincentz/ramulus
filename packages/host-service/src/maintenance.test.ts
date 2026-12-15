import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostMaintenanceCommand, HostMaintenanceOperation } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { Maintenance } from "./maintenance.ts";
import {
  type ActivityLimit,
  connectMaintenance,
  type MaintenanceConfirmation,
  withinLimit,
} from "./maintenance-ipc.ts";
import { candidateBuild, fileRevision, type Observation, readJournal } from "./private-state.ts";
import { serviceStatus } from "./status.ts";

const homes: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "managed-host-"));
  homes.push(home);
  const entry = join(home, "entry.ts");
  const supervisor = join(home, "supervisor.ts");
  writeFileSync(entry, "start");
  writeFileSync(supervisor, "control");
  const config = { home, baseUrl: "http://127.0.0.1:1", entry, node: process.execPath };
  const journal = readJournal(home);
  const build = candidateBuild(config);
  if (!build) throw new Error("No build");
  const instance = {
    id: randomUUID(),
    hostId: randomUUID(),
    version: "1.0.0",
    managed: true,
    entryRevision: build.revision,
    pid: 123,
    startedAt: Date.now(),
  };
  journal.managed = instance;
  const observation: Extract<Observation, { kind: "connected" }> = {
    kind: "connected",
    activeAgents: 0,
    pendingAgents: 0,
    busyJobs: 0,
    instance,
  };
  const dispatch = vi.fn();
  const preflight = vi.fn(async () => ({ releaseVersion: "1.1.0", maintenanceProtocol: 1 }));
  const service = {
    config,
    supervisor,
    supervisorRevision: fileRevision(supervisor),
    journal,
    persist: vi.fn(),
    current: (id: string) => id === instance.id,
    available: () => true,
    observe: async () => ({ status: serviceStatus(config, journal, observation, instance), observation }),
    preflight,
    dispatch,
    cancel: vi.fn(async () => {}),
  };
  const maintenance = new Maintenance(service);
  const verify = vi.fn(
    async (limit?: ActivityLimit): Promise<MaintenanceConfirmation> =>
      !limit || withinLimit(limit, observation) ? "approved" : "changed",
  );
  const release = vi.fn();
  const run = (command: HostMaintenanceCommand, actor = "owner") =>
    maintenance.request(
      { type: "maintenance.request", instanceId: instance.id, requestId: randomUUID(), command, actor },
      verify,
      release,
    );
  const review = async (mode: "idle" | "now" = "now") => {
    const res = await run({ type: "review", action: "restart", mode, version: instance.version });
    if (!("status" in res) || !res.status.review) throw new Error("No review");
    return res.status.review;
  };
  return { ...service, observation, maintenance, verify, release, run, review };
}

it("does not offer a control endpoint for an unmanaged process or grandfathered supervisor", async () => {
  const prevManagedMaintenance = process.env.RAMULUS_MANAGED_MAINTENANCE;
  delete process.env.RAMULUS_MANAGED_MAINTENANCE;
  try {
    for (const [instance, state] of [
      [null, "external"],
      ["managed", "supervisor_outdated"],
    ] as const) {
      const request = connectMaintenance(instance, "1.0.0");
      expect(await request({ type: "status" }, "", () => true)).toMatchObject({ status: { state } });
      expect(await request({ type: "check" }, "", () => true)).toEqual({ error: "unsupported" });
    }
  } finally {
    if (prevManagedMaintenance === undefined) delete process.env.RAMULUS_MANAGED_MAINTENANCE;
    else process.env.RAMULUS_MANAGED_MAINTENANCE = prevManagedMaintenance;
  }
});

it("binds a review to its actor, instance, version, files and expiration", async () => {
  const { review, run, supervisor, dispatch } = fixture();
  vi.useFakeTimers();
  expect(await run({ type: "review", action: "update", mode: "now", version: "9.0.0" })).toEqual({ error: "changed" });
  const first = await review();
  expect(await run({ type: "apply", id: first.id }, "other")).toEqual({ error: "changed" });
  vi.setSystemTime(first.expiresAt);
  expect(await run({ type: "apply", id: first.id })).toEqual({ error: "changed" });
  const second = await review();
  writeFileSync(supervisor, "changed supervisor");
  expect(await run({ type: "apply", id: second.id })).toEqual({ error: "changed" });
  expect(dispatch).not.toHaveBeenCalled();
});

it("detects substitution of an active Agent without exposing its ID or executor", async () => {
  const { run, review, observation, dispatch } = fixture();
  observation.activeAgents = 1;
  const agent = { id: "private", title: "Task", executor: "custom", state: "running" as const };
  observation.activeAgentSummaries = [agent];
  const first = await review();
  expect(first.impact.agents).toEqual([{ title: "Task", state: "running" }]);
  observation.activeAgentSummaries = [{ ...agent, id: "different" }];
  expect(await run({ type: "apply", id: first.id })).toEqual({ error: "changed" });
  expect(dispatch).not.toHaveBeenCalled();
});

it("rechecks the installed target and rejects a changed candidate or metadata before shutdown", async () => {
  const { config, run, preflight, dispatch, journal } = fixture();
  writeFileSync(config.entry, "updated entry");
  preflight.mockRejectedValueOnce(Object.assign(new Error("private path"), { code: "ETIMEDOUT" }));
  expect(await run({ type: "check" })).toEqual({ error: "preflight_timeout" });
  expect(await run({ type: "check" })).toMatchObject({ status: { update: { kind: "installed", version: "1.1.0" } } });
  const result = await run({ type: "review", action: "update", version: "1.1.0", mode: "now" });
  if (!("status" in result) || !result.status.review) throw new Error("Missing review");
  preflight.mockResolvedValueOnce({ releaseVersion: "1.1.1", maintenanceProtocol: 1 });
  await run({ type: "apply", id: result.status.review.id });
  await expect.poll(() => journal.maintenance?.[0]?.failure).toBe("changed");
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(["authorization", "database_check", "preflight_timeout", "changed"])(
  "keeps the current service on %s",
  async (failure) => {
    const { run, review, dispatch, verify, preflight, journal, release } = fixture();
    if (failure === "authorization") verify.mockResolvedValueOnce("approved").mockResolvedValue("denied");
    if (failure === "database_check") preflight.mockRejectedValueOnce(new Error("private path"));
    if (failure === "preflight_timeout")
      preflight.mockRejectedValueOnce(Object.assign(new Error("preflight"), { killed: true }));
    if (failure === "changed") verify.mockResolvedValueOnce("approved").mockResolvedValue("changed");
    const { id } = await review();
    await run({ type: "apply", id });
    await expect.poll(() => journal.maintenance?.[0]?.failure).toBe(failure);
    expect(release).toHaveBeenCalledOnce();
    expect(await run({ type: "apply", id })).toMatchObject({ status: { operation: { id, phase: "failed", failure } } });
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it("requires the child to reserve the reviewed activity even when work is already running", async () => {
  const { observation, run, review, dispatch, verify, journal } = fixture();
  observation.busyJobs = 1;
  const { id } = await review();
  verify.mockResolvedValueOnce("approved").mockImplementationOnce(async (limit) => {
    observation.busyJobs = 2;
    return limit && !withinLimit(limit, observation) ? "changed" : "approved";
  });
  await run({ type: "apply", id });
  await expect.poll(() => journal.maintenance?.[0]?.failure).toBe("changed");
  expect(verify.mock.calls.at(-1)?.[0]?.busyJobs).toBe(1);
  expect(dispatch).not.toHaveBeenCalled();
});

it("requires a new check when the candidate expires during review", async () => {
  const { config, run, dispatch } = fixture();
  vi.useFakeTimers();
  writeFileSync(config.entry, "new version");
  await run({ type: "check" });
  vi.advanceTimersByTime(15 * 60_000 - 1000);
  const result = await run({ type: "review", action: "update", version: "1.1.0", mode: "now" });
  if (!("status" in result) || !result.status.review) throw new Error("Missing review");
  vi.advanceTimersByTime(1000);
  expect(await run({ type: "apply", id: result.status.review.id })).toEqual({ error: "changed" });
  expect(dispatch).not.toHaveBeenCalled();
});

it("retains a settled outcome after local operation pruning and never resumes an orphaned authorization", async () => {
  const service = fixture();
  const { journal, maintenance, run, review } = service;
  const { id } = await review("idle");
  await run({ type: "apply", id });
  await expect.poll(() => service.dispatch.mock.calls.length).toBe(1);
  maintenance.admitted(id);
  maintenance.settled({
    id,
    action: "restart",
    createdAt: 1,
    updatedAt: 2,
    steps: [],
    outcome: "complete",
    settled: true,
  });
  const waiting: HostMaintenanceOperation = {
    id: randomUUID(),
    phase: "waiting",
    mode: "idle",
    action: "restart",
    version: "1.0.0",
    updatedAt: 3,
  };
  journal.maintenance?.unshift(waiting);
  const next = new Maintenance(service);
  expect(next.pending).toBe(false);
  expect(waiting).toMatchObject({ phase: "failed", failure: "interrupted" });
  expect(await run({ type: "status", id })).toMatchObject({ status: { operation: { id, phase: "complete" } } });
});
