import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { HostMaintenanceCommand, HostMaintenanceStatus } from "@ramulus/core";
import { serviceId } from "./private-state.ts";

/** Bounds for the final activity check in the authorizing Host. Agent IDs stay on the machine. */
export interface ActivityLimit {
  activeAgents: number;
  pendingAgents: number;
  busyJobs: number;
  agents: { id: string; title: string; state: string }[];
}

export const idleLimit: ActivityLimit = { activeAgents: 0, pendingAgents: 0, busyJobs: 0, agents: [] };

export function withinLimit(
  limit: ActivityLimit,
  activity: {
    activeAgents: number;
    pendingAgents: number;
    busyJobs?: number;
    activeAgentSummaries?: ActivityLimit["agents"];
  },
) {
  return (
    activity.activeAgents <= limit.activeAgents &&
    activity.pendingAgents <= limit.pendingAgents &&
    (activity.busyJobs ?? 0) <= limit.busyJobs &&
    (activity.activeAgentSummaries ?? []).every(({ id, title, state }) =>
      limit.agents.some((old) => old.id === id && old.title === title && old.state === state),
    )
  );
}

export type MaintenanceConfirmation = "approved" | "denied" | "changed";

export type MaintenanceResult =
  | { status: HostMaintenanceStatus }
  | {
      error:
        | "unavailable"
        | "changed"
        | "check_failed"
        | "denied"
        | "unsupported"
        | "database_check"
        | "preflight_timeout"
        | "storage_full";
    };

export type MaintenancePort = (
  command: HostMaintenanceCommand,
  actor: string,
  authorized: () => boolean,
) => Promise<MaintenanceResult>;

export interface MaintenanceRequest {
  type: "maintenance.request";
  instanceId: string;
  requestId: string;
  actor: string;
  command: HostMaintenanceCommand;
}

interface MaintenanceReply {
  type: "maintenance.result";
  instanceId: string;
  requestId: string;
  result: MaintenanceResult;
}

export function confirmMaintenance(child: ChildProcess, instanceId: string, proof: string, limit?: ActivityLimit) {
  const requestId = randomUUID();
  const expiresAt = Date.now() + 3000;
  return new Promise<MaintenanceConfirmation>((resolve) => {
    const finish = (result: MaintenanceConfirmation) => {
      clearTimeout(timer);
      child.off("message", reply);
      resolve(result);
    };
    const reply = (
      message: { type?: string; instanceId?: string; requestId?: string; result?: MaintenanceConfirmation } | null,
    ) => {
      if (
        message?.type === "maintenance.verified" &&
        message.instanceId === instanceId &&
        message.requestId === requestId
      )
        finish(
          message.result === "approved" && Date.now() < expiresAt - 500
            ? "approved"
            : message.result === "changed"
              ? "changed"
              : "denied",
        );
    };
    const timer = setTimeout(() => finish("denied"), 2_000);
    child.on("message", reply);
    try {
      child.send({ type: "maintenance.verify", instanceId, requestId, proof, limit, expiresAt }, (error) => {
        if (error) finish("denied");
      });
    } catch {
      finish("denied");
    }
  });
}

/** Kept inside the child. No browser session, operator key or device credential crosses IPC. */
export function connectMaintenance(
  instanceId: string | null,
  version: string,
  reserve?: (limit: ActivityLimit, expiresAt: number) => boolean,
): MaintenancePort {
  if (!instanceId || process.env.RAMULUS_MANAGED_MAINTENANCE !== "1" || !process.send) {
    return async (command) =>
      command.type !== "status"
        ? { error: "unsupported" }
        : {
            status: {
              protocol: 1,
              version,
              source: instanceId ? "custom" : "foreground",
              state: instanceId ? "supervisor_outdated" : "external",
              checkedAt: null,
              issue: null,
              update: null,
              previousVersion: null,
              activity: null,
              operation: null,
            },
          };
  }
  const pending = new Map<string, (result: MaintenanceResult) => void>();
  const checks = new Map<string, () => boolean>();
  process.on(
    "message",
    (
      message:
        | MaintenanceReply
        | {
            type: "maintenance.verify" | "maintenance.release";
            instanceId: string;
            requestId: string;
            proof: string;
            limit?: ActivityLimit;
            expiresAt: number;
          }
        | null,
    ) => {
      if (!message || message.instanceId !== instanceId || !serviceId(message.requestId)) return;
      if (message.type === "maintenance.result") {
        pending.get(message.requestId)?.(message.result);
      } else if (message.type === "maintenance.release") {
        checks.delete(message.proof);
      } else if (message.type === "maintenance.verify") {
        let result: MaintenanceConfirmation = "denied";
        try {
          // No async gap between reading live permissions, comparing affected work and closing admission.
          if (checks.get(message.proof)?.() === true) {
            result = !message.limit || reserve?.(message.limit, message.expiresAt) ? "approved" : "changed";
          }
        } catch {
          // Fail closed on loss of the live authorization store.
        }
        process.send?.({ type: "maintenance.verified", instanceId, requestId: message.requestId, result }, () => {});
      }
    },
  );
  process.once("disconnect", () => {
    for (const complete of pending.values()) complete({ error: "unavailable" });
    checks.clear();
  });
  return (command, actor, authorized) =>
    new Promise((resolve) => {
      if (!process.connected || pending.size >= 32 || !authorized()) {
        resolve({ error: "unavailable" });
        return;
      }
      const requestId = randomUUID();
      if (command.type === "apply") {
        if (checks.size >= 64) {
          resolve({ error: "unavailable" });
          return;
        }
        checks.set(requestId, authorized);
      }
      const complete = (result: MaintenanceResult) => {
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(result);
      };
      const timer = setTimeout(() => complete({ error: "unavailable" }), command.type === "check" ? 22_000 : 8_000);
      pending.set(requestId, complete);
      const message: MaintenanceRequest = { type: "maintenance.request", instanceId, requestId, actor, command };
      process.send?.(message, (error) => {
        if (error) {
          checks.delete(requestId);
          complete({ error: "unavailable" });
        }
      });
    });
}
