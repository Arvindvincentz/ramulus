// Shared contracts for user-registered Custom ACP Agents and the official ACP Registry catalog.
import { z } from "zod";
import { AuthMethodDescriptor } from "./accounts.ts";
import { AgentCapabilities } from "./agent-protocol.ts";
import { ExecutorId, PermissionMode } from "./model.ts";

/** Safe slug matching Host ExtensionManifest.id constraints (`a-z`, `0-9`, `-`; 2–48 chars). */
export const CustomAcpAgentId = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{1,47}$/, "ID must be 2–48 lowercase letters, digits, or hyphens starting with a letter");
export type CustomAcpAgentId = z.infer<typeof CustomAcpAgentId>;

const SafeEnvKey = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Environment variable names must match [A-Za-z_][A-Za-z0-9_]*");

const SafeCommandToken = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((v) => !/[\0\r\n]/.test(v), "Command cannot contain null bytes or newlines");

const SafeArgToken = z
  .string()
  .max(512)
  .refine((v) => !/[\0\r\n]/.test(v), "Arguments cannot contain null bytes or newlines");

export const CustomAcpPermissionConfig = z.object({
  /** Optional native ACP `session/set_mode` IDs per Ramulus permission mode. */
  modes: z
    .object({
      "read-only": z.string().trim().min(1).max(64).optional(),
      ask: z.string().trim().min(1).max(64).optional(),
      auto: z.string().trim().min(1).max(64).optional(),
      full: z.string().trim().min(1).max(64).optional(),
    })
    .optional(),
  /** Optional launch-time CLI args appended per Ramulus permission mode. */
  launchArgs: z
    .object({
      "read-only": z.array(SafeArgToken).max(16).optional(),
      ask: z.array(SafeArgToken).max(16).optional(),
      auto: z.array(SafeArgToken).max(16).optional(),
      full: z.array(SafeArgToken).max(16).optional(),
    })
    .optional(),
  /** Permission modes natively supported without a mode switch or launch override (default `["auto"]`). */
  nativeModes: z.array(PermissionMode).min(1).max(4).optional(),
});
export type CustomAcpPermissionConfig = z.infer<typeof CustomAcpPermissionConfig>;

export const CustomAcpDistribution = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local") }),
  z.object({
    kind: z.literal("npx"),
    package: z.string().min(1).max(256),
    args: z.array(SafeArgToken).max(32).default([]),
  }),
  z.object({
    kind: z.literal("uvx"),
    package: z.string().min(1).max(256),
    args: z.array(SafeArgToken).max(32).default([]),
  }),
  z.object({
    kind: z.literal("binary"),
    platform: z.string().min(1).max(64),
    archive: z.string().url(),
    sha256: z.string().max(128).nullable().default(null),
    cmd: z.string().min(1).max(256),
    installedDir: z.string().min(1).max(1024),
  }),
]);
export type CustomAcpDistribution = z.infer<typeof CustomAcpDistribution>;

export const CustomAcpAgent = z.object({
  id: CustomAcpAgentId,
  name: z.string().trim().min(1).max(80),
  tagline: z.string().trim().max(240).default(""),
  command: SafeCommandToken,
  args: z.array(SafeArgToken).max(64).default([]),
  env: z.record(SafeEnvKey, z.string().max(4096)).default({}),
  /** Optional icon: bundled agent logo slug, Workbench icon name, or verified HTTPS SVG/PNG URL. */
  icon: z.string().trim().max(512).nullable().default(null),
  homepage: z.string().url().nullable().default(null),
  docsUrl: z.string().url().nullable().default(null),
  /** Optional safe argv tokens for terminal login (executed without a shell). */
  loginArgs: z.array(SafeArgToken).max(16).nullable().default(null),
  /** Optional environment variable name holding an API key (for Vault / API-key auth hints). */
  apiKeyEnvVar: SafeEnvKey.nullable().default(null),
  authTopology: z.enum(["single-account", "multi-provider"]).default("multi-provider"),
  modelCatalog: z.boolean().default(true),
  /** Operator confirms that this CLI stores its account under HOME or the XDG directories. */
  isolateHome: z.boolean().optional(),
  permissions: CustomAcpPermissionConfig.optional(),
  registryId: z.string().trim().min(1).max(128).nullable().default(null),
  registryVersion: z.string().trim().max(64).nullable().default(null),
  distribution: CustomAcpDistribution.default({ kind: "local" }),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).default(["ACP", "Custom"]),
  enabled: z.boolean().default(true),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type CustomAcpAgent = z.infer<typeof CustomAcpAgent>;

export const CustomAcpAgentCreateInput = z.object({
  id: CustomAcpAgentId,
  name: z.string().trim().min(1).max(80),
  tagline: z.string().trim().max(240).optional(),
  command: SafeCommandToken,
  args: z.array(SafeArgToken).max(64).optional(),
  env: z.record(SafeEnvKey, z.string().max(4096)).optional(),
  icon: z.string().trim().max(512).nullable().optional(),
  homepage: z.string().url().nullable().optional(),
  docsUrl: z.string().url().nullable().optional(),
  loginArgs: z.array(SafeArgToken).max(16).nullable().optional(),
  apiKeyEnvVar: SafeEnvKey.nullable().optional(),
  authTopology: z.enum(["single-account", "multi-provider"]).optional(),
  modelCatalog: z.boolean().optional(),
  isolateHome: z.boolean().optional(),
  permissions: CustomAcpPermissionConfig.optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).optional(),
  enabled: z.boolean().optional(),
});
export type CustomAcpAgentCreateInput = z.infer<typeof CustomAcpAgentCreateInput>;

export const CustomAcpAgentUpdateInput = CustomAcpAgentCreateInput.omit({ id: true }).partial();
export type CustomAcpAgentUpdateInput = z.infer<typeof CustomAcpAgentUpdateInput>;

export const CustomAcpTestRequest = z.object({
  command: SafeCommandToken,
  args: z.array(SafeArgToken).max(64).default([]),
  env: z.record(SafeEnvKey, z.string().max(4096)).default({}),
  cwd: z.string().max(1024).optional(),
});
export type CustomAcpTestRequest = z.infer<typeof CustomAcpTestRequest>;

export const CustomAcpProbeResult = z.object({
  ok: z.boolean(),
  resolvedBinary: z.string().nullable(),
  agentName: z.string().nullable(),
  agentTitle: z.string().nullable(),
  version: z.string().nullable(),
  protocolVersion: z.number().int().nullable(),
  capabilities: AgentCapabilities.nullable(),
  authMethods: z.array(AuthMethodDescriptor).default([]),
  error: z.string().nullable(),
  stderrTail: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative(),
});
export type CustomAcpProbeResult = z.infer<typeof CustomAcpProbeResult>;

// ── Official ACP Registry (https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) ──

export const AcpRegistryChannel = z.enum(["binary", "npx", "uvx"]);
export type AcpRegistryChannel = z.infer<typeof AcpRegistryChannel>;

export const AcpRegistryBinaryTarget = z.object({
  archive: z.string().url(),
  cmd: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  sha256: z.string().optional(),
});
export type AcpRegistryBinaryTarget = z.infer<typeof AcpRegistryBinaryTarget>;

export const AcpRegistryPackageTarget = z.object({
  package: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});
export type AcpRegistryPackageTarget = z.infer<typeof AcpRegistryPackageTarget>;

export const AcpRegistryDistribution = z.object({
  binary: z.record(z.string(), AcpRegistryBinaryTarget).optional(),
  npx: AcpRegistryPackageTarget.optional(),
  uvx: AcpRegistryPackageTarget.optional(),
});
export type AcpRegistryDistribution = z.infer<typeof AcpRegistryDistribution>;

export const AcpRegistryAgent = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().default(""),
  repository: z.string().url().optional(),
  website: z.string().url().optional(),
  authors: z.array(z.string()).default([]),
  license: z.string().optional(),
  licenseUrl: z.string().url().optional(),
  icon: z.string().url().optional(),
  distribution: AcpRegistryDistribution,
  // Host-annotated fields for the current machine and installation state:
  builtinExecutorId: ExecutorId.nullable().optional(),
  installedCustomId: ExecutorId.nullable().optional(),
  installedVersion: z.string().nullable().optional(),
  updateAvailable: z.boolean().optional(),
  supportedChannels: z.array(AcpRegistryChannel).optional(),
  preferredChannel: AcpRegistryChannel.nullable().optional(),
  /** Host-platform archive has a trusted comparison digest in the upstream catalog. */
  binaryDigestAvailable: z.boolean().optional(),
});
export type AcpRegistryAgent = z.infer<typeof AcpRegistryAgent>;

export const AcpRegistryCatalogResponse = z.object({
  version: z.string(),
  fetchedAt: z.number().int(),
  source: z.enum(["live", "cache", "stale_cache"]),
  registryUrl: z.string().url(),
  agents: z.array(AcpRegistryAgent),
  warning: z.string().nullable().optional(),
});
export type AcpRegistryCatalogResponse = z.infer<typeof AcpRegistryCatalogResponse>;

export const AcpRegistryInstallRequest = z.object({
  registryId: z.string().trim().min(1).max(128),
  channel: AcpRegistryChannel.optional(),
  customId: CustomAcpAgentId.optional(),
  name: z.string().trim().min(1).max(80).optional(),
  env: z.record(SafeEnvKey, z.string().max(4096)).optional(),
  /** Allow updating an already-installed custom agent from the same registry entry. */
  overwrite: z.boolean().optional(),
});
export type AcpRegistryInstallRequest = z.infer<typeof AcpRegistryInstallRequest>;

export const CustomAcpRoutes = {
  list: "/api/custom-agents",
  item: (id: string) => `/api/custom-agents/${encodeURIComponent(id)}`,
  test: "/api/custom-agents/test",
  registry: "/api/acp-registry",
  registryInstall: "/api/acp-registry/install",
} as const;
