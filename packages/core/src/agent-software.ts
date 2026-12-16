import { z } from "zod";
import { InstallProvenance, InstallStrategy } from "./agent-manifest.ts";
import { ExecutorId } from "./model.ts";

export const AgentVersion = z
  .string()
  .max(128)
  .regex(/^\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i);

/** Narrow enum of executors backed by Ramulus's private npm fallback staging. */
export const ManagedNpmExecutor = z.enum(["codex", "claude", "opencode", "gemini", "pi", "kilo", "factory-droid"]);
export type ManagedNpmExecutor = z.infer<typeof ManagedNpmExecutor>;

export const AgentSoftwareExecutor = ExecutorId;
export type AgentSoftwareExecutor = z.infer<typeof AgentSoftwareExecutor>;

export const AgentSoftwareChannel = z.enum(["stable", "prerelease", "canary"]);
export type AgentSoftwareChannel = z.infer<typeof AgentSoftwareChannel>;

export const AgentSoftwareRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("check") }),
  z.strictObject({
    action: z.literal("install"),
    strategy: InstallStrategy.optional(),
    version: AgentVersion.optional(),
    channel: AgentSoftwareChannel.optional(),
    confirmedExternalInstaller: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("update"),
    version: AgentVersion.optional(),
    channel: AgentSoftwareChannel.optional(),
    whenIdle: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("rollback"),
    version: AgentVersion.optional(),
  }),
  z.strictObject({ action: z.literal("uninstall") }),
  z.strictObject({ action: z.literal("cancel"), operationId: z.uuid() }),
]);
export type AgentSoftwareRequest = z.input<typeof AgentSoftwareRequest>;
export type ParsedAgentSoftwareRequest = z.infer<typeof AgentSoftwareRequest>;

export const AgentSoftwarePhase = z.enum([
  "idle",
  "queued_until_idle",
  "checking",
  "resolving",
  "downloading",
  "installing",
  "verifying",
  "activating",
  "complete",
  "cancelling",
  "cancelled",
  "failed",
]);
export type AgentSoftwarePhase = z.infer<typeof AgentSoftwarePhase>;

export const AgentSoftwareOperation = z.enum(["check", "install", "update", "rollback", "uninstall"]);
export type AgentSoftwareOperation = z.infer<typeof AgentSoftwareOperation>;

export const AgentSoftwareStatus = z.object({
  executor: ExecutorId,
  source: z.enum(["missing", "external", "managed"]),
  provenance: InstallProvenance.nullable().default(null),
  available: z.boolean(),
  canInstall: z.boolean().default(false),
  canUpdate: z.boolean().default(false),
  canRollback: z.boolean().default(false),
  canUninstall: z.boolean().default(false),
  requiresInstallConfirmation: z.boolean().default(false),
  installSummary: z.string().nullable().default(null),
  updateStrategyLabel: z.string().nullable().default(null),
  availableStrategies: z.array(InstallStrategy).default([]),
  installedVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
  comparison: z.enum(["missing", "behind", "current", "ahead", "unknown"]),
  updateAvailable: z.boolean().default(false),
  activeRunCount: z.number().int().nonnegative().default(0),
  phase: AgentSoftwarePhase,
  operation: AgentSoftwareOperation.nullable(),
  operationId: z.uuid().nullable(),
  progress: z.number().min(0).max(100).nullable().default(null),
  downloadedBytes: z.number().nonnegative().nullable().default(null),
  totalBytes: z.number().nonnegative().nullable().default(null),
  bytesPerSecond: z.number().nonnegative().nullable().default(null),
  stepLabel: z.string().nullable().default(null),
  logTail: z.array(z.string()).max(200).default([]),
  checkedAt: z.number().nullable(),
  error: z.string().nullable(),
});
export type AgentSoftwareStatus = z.infer<typeof AgentSoftwareStatus>;

export const AgentSoftwareRoutes = {
  list: "/api/agent-software",
  checkAll: "/api/agent-software/check-all",
  updateAll: "/api/agent-software/update-all",
  request: (executor: string) => `/api/agent-software/${encodeURIComponent(executor)}`,
} as const;
