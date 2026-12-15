import { z } from "zod";
import { PermissionMode } from "./model.ts";

export const ExtensionManifest = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  kind: z.enum(["agent", "computer"]),
  name: z.string().min(1),
  version: z.string().min(1),
  contractVersion: z.literal(1),
});
export type ExtensionManifest = z.infer<typeof ExtensionManifest>;

export const ExtensionReadiness = z.object({
  status: z.enum(["ready", "not-installed", "permissions-required", "unavailable", "unsupported"]),
  version: z.string().nullable(),
  message: z.string().nullable(),
});
export type ExtensionReadiness = z.infer<typeof ExtensionReadiness>;

export const HostExtensionInfo = z.object({
  manifest: ExtensionManifest,
  /** Agent readiness is reported by the Executor inventory. */
  readiness: ExtensionReadiness.nullable(),
});
export type HostExtensionInfo = z.infer<typeof HostExtensionInfo>;

export const HostExtensionsRoute = "/api/host-extensions";

// ── Optional Enterprise / Managed Host SPI Contracts (zero OSS runtime coupling) ──

export const HostPolicyBaseline = z.object({
  orgId: z.string().min(1).max(128).optional(),
  maxPermissionMode: PermissionMode.optional(),
  disallowedExecutors: z.array(z.string().min(1)).optional(),
  disableComputer: z.boolean().optional(),
  disableBrowser: z.boolean().optional(),
  disablePublicHooks: z.boolean().optional(),
  readOnlyEnforced: z.boolean().optional(),
  revision: z.string().min(1).max(128).optional(),
});
export type HostPolicyBaseline = z.infer<typeof HostPolicyBaseline>;

export const HostAuditRecord = z.object({
  timestamp: z.number().int().nonnegative(),
  actorKind: z.string().min(1).max(64),
  actorId: z.string().min(1).max(256),
  action: z.string().min(1).max(160),
  resourceType: z.string().min(1).max(64).optional(),
  resourceId: z.string().min(1).max(256).optional(),
  outcome: z.enum(["allowed", "denied", "error"]),
  reason: z.string().max(500).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type HostAuditRecord = z.infer<typeof HostAuditRecord>;

export const HostIdleObservation = z.object({
  activeAgents: z.number().int().nonnegative(),
  pendingAgents: z.number().int().nonnegative(),
  busyJobs: z.number().int().nonnegative(),
  activeTerminals: z.number().int().nonnegative(),
  activeBrowsers: z.number().int().nonnegative(),
  activeComputers: z.number().int().nonnegative(),
  activeStreams: z.number().int().nonnegative(),
  nextScheduleAt: z.number().int().nonnegative().nullable(),
});
export type HostIdleObservation = z.infer<typeof HostIdleObservation>;

export type HostExternalAuthResult =
  | {
      ok: true;
      kind: "operator" | "scoped_device";
      authorityId: string;
      orgId?: string;
      readOnly?: boolean;
      allowedWorkspaceIds?: readonly string[];
    }
  | { ok: false }
  | null;

export interface HostExternalAuthHook {
  verifyRequest(req: {
    authorization?: string | undefined;
    headers: Record<string, string | undefined>;
    method: string;
    path: string;
  }): Promise<HostExternalAuthResult>;
}

export interface HostPolicyProvider {
  getBaseline(): HostPolicyBaseline | null;
  checkAction?(ctx: {
    action: string;
    executor?: string;
    permissionMode?: string;
    workspaceId?: string;
  }): { allowed: true } | { allowed: false; code: string; message: string };
}

export interface HostAuditSink {
  record(event: HostAuditRecord): void | Promise<void>;
}
