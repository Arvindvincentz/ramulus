import { z } from "zod";

/** The target machine selects every executable. A browser can only confirm a short-lived review. */
export const HOST_MAINTENANCE_PATH = "/api/host/maintenance";
const operationId = z.string().uuid();
const version = z.string().min(1).max(96);
const action = z.enum(["restart", "update", "rollback"]);
const mode = z.enum(["now", "idle"]);
export const HostMaintenanceCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), id: operationId.optional() }).strict(),
  z.object({ type: z.literal("check") }).strict(),
  z.object({ type: z.literal("review"), action, mode, version }).strict(),
  z.object({ type: z.literal("apply"), id: operationId }).strict(),
  z.object({ type: z.literal("cancel"), id: operationId }).strict(),
]);
export type HostMaintenanceCommand = z.infer<typeof HostMaintenanceCommand>;

const count = z.number().int().nonnegative();
const activity = z.object({
  activeAgents: count,
  pendingAgents: count,
  busyJobs: count,
  agents: z.array(
    z.object({
      title: z.string(),
      state: z.enum(["running", "waiting", "pending"]),
    }),
  ),
});
const target = z.object({ id: operationId, action, mode, version });
export const HostMaintenanceReview = target.extend({ expiresAt: count, impact: activity });
export type HostMaintenanceReview = z.infer<typeof HostMaintenanceReview>;

export const HostMaintenanceOperation = target.extend({
  phase: z.enum([
    "downloading",
    "verifying",
    "preflight",
    "waiting",
    "stopping",
    "starting",
    "complete",
    "cancelled",
    "failed",
    "unknown",
  ]),
  updatedAt: count,
  progress: z.object({ completed: count, total: count }).optional(),
  failure: z
    .enum([
      "download",
      "integrity",
      "storage_full",
      "database_check",
      "preflight_timeout",
      "changed",
      "authorization",
      "startup",
      "shutdown",
      "interrupted",
      "restored",
    ])
    .optional(),
});
export type HostMaintenanceOperation = z.infer<typeof HostMaintenanceOperation>;

/** Deliberately excludes paths, logs, process identifiers, raw errors and local control credentials. */
export const HostMaintenanceStatus = z.object({
  protocol: z.literal(1),
  version,
  source: z.enum(["npm", "desktop", "development", "custom", "foreground"]),
  state: z.enum(["running", "busy", "external", "supervisor_outdated", "unconfirmed"]),
  issue: z.enum(["runtime_missing", "build_outdated", "previous_failure", "unresolved_operation"]).nullable(),
  checkedAt: count.nullable(),
  update: z.object({ kind: z.enum(["download", "installed", "desktop"]), version }).nullable(),
  previousVersion: version.nullable(),
  activity: activity.nullable(),
  operation: HostMaintenanceOperation.nullable(),
  review: HostMaintenanceReview.optional(),
});
export type HostMaintenanceStatus = z.infer<typeof HostMaintenanceStatus>;

export function canMaintainHost(grant: {
  scope: string;
  capabilities: readonly string[];
  hostMaintenance?: boolean | undefined;
}): boolean {
  return grant.scope === "full" && grant.capabilities.includes("admin") && grant.hostMaintenance === true;
}
