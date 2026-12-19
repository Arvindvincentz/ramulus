import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { closurePath, type HostClosure, serviceId, writeJson } from "./private-state.ts";

export { readMacSession } from "./mac-session.ts";
export {
  connectMaintenance,
  idleLimit,
  type MaintenancePort,
  type MaintenanceResult,
  withinLimit,
} from "./maintenance-ipc.ts";
export { previousDesktopWebAssets } from "./maintenance-releases.ts";
export { localObservationPath, localObservationResponse } from "./private-state.ts";
export {
  isSessionEndpoint,
  launchInSession,
  listenForSessionLaunches,
  type SessionLaunchChild,
  type SessionLaunchSpec,
} from "./session-launch.ts";

export const MANAGED_HOST_LIVENESS_VERSION = 1;
export const HOST_SHUTDOWN_DEADLINE_MS = 15_000;

export interface ManagedHostLivenessPing {
  type: "liveness.ping";
  instanceId: string;
  requestId: string;
}

export interface ManagedHostLivenessPong {
  type: "liveness.pong";
  instanceId: string;
  requestId: string;
}

export function managedHostLivenessReply(message: unknown, instanceId: string): ManagedHostLivenessPong | null {
  const request = message as Partial<ManagedHostLivenessPing> | null;
  if (request?.type !== "liveness.ping" || request.instanceId !== instanceId || !serviceId(request.requestId)) {
    return null;
  }
  return { type: "liveness.pong", instanceId, requestId: request.requestId };
}

function isCorruptLeaseError(error: unknown): boolean {
  const errcode = typeof error === "object" && error !== null ? (error as { errcode?: unknown }).errcode : undefined;
  if (errcode === 11 || errcode === 26) return true; // SQLITE_CORRUPT, SQLITE_NOTADB
  const message = error instanceof Error ? error.message : String(error);
  return /database disk image is malformed|file is not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(message);
}

function openLeaseTransaction(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  try {
    database.exec("BEGIN IMMEDIATE");
    return database;
  } catch (error) {
    try {
      database.close();
    } catch {
      // Ignore close failures on an uninitialized/corrupt lease file.
    }
    throw error;
  }
}

export const supervisorLease = "supervisor.lease";

/** Only a successful transaction proves the lease is free. Never repair or unlink it during discovery. */
export function supervisorLeaseIsFree(directory: string): boolean {
  try {
    openLeaseTransaction(join(directory, supervisorLease)).close();
    return true;
  } catch {
    return false;
  }
}

/** Leave this transaction open for the life of the instance. The OS releases it on process loss. */
export function acquireServiceLease(path: string, description: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let database: DatabaseSync;
  try {
    database = openLeaseTransaction(path);
  } catch (error) {
    if (!isCorruptLeaseError(error)) {
      throw new Error(`${description} already has an active instance`, { cause: error });
    }
    // Lease files carry no user data (only an OS-held SQLite write lock). Remove the corrupt file and retry once.
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try {
        rmSync(`${path}${suffix}`, { force: true });
      } catch {
        // Ignore cleanup failures and let the retry decide.
      }
    }
    try {
      database = openLeaseTransaction(path);
    } catch (retryError) {
      throw new Error(`${description} already has an active instance`, { cause: retryError });
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      database.close();
    } catch {
      // Best-effort release on shutdown.
    }
  };
}

export function managedInstanceId(env = process.env): string | null {
  const id = env.RAMULUS_MANAGED_INSTANCE_ID;
  return process.send && serviceId(id) ? id : null;
}

export function recordManagedClosure(home: string, instanceId: string, clean: boolean) {
  const closure: HostClosure = { closedAt: Date.now(), pid: process.pid, clean };
  writeJson(closurePath(home, instanceId), closure);
}
