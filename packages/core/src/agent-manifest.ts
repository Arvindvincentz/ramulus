// Declarative Agent Manifest, canonical executor display order, installation provenance,
// native environment inspection, and local service discovery.
import { z } from "zod";
import { ExecutorId } from "./model.ts";

/** Canonical display order shared across Host executor lists, manifests, and Workbench pickers. */
export const EXECUTOR_DISPLAY_ORDER = [
  "codex",
  "claude",
  "agy",
  "pi",
  "opencode",
  "gemini",
  "grok",
  "copilot",
  "kiro",
  "kimi",
  "codebuddy",
  "hermes",
  "cline",
  "omp",
  "goose",
  "devin",
  "qoder",
  "deepseek-harness",
  "kilo",
  "factory-droid",
  "minimax-code",
] as const;

const EXECUTOR_ORDER_RANK = new Map<string, number>(EXECUTOR_DISPLAY_ORDER.map((id, index) => [id, index]));

function rawExecutorId(id: string): string {
  const sep = id.indexOf("~");
  if (sep < 0) return id;
  try {
    return decodeURIComponent(id.slice(sep + 1));
  } catch {
    return id.slice(sep + 1);
  }
}

/** Returns the canonical display rank for an executor id (unknown/custom executors sort after known ones). */
export function executorDisplayRank(id: string): number {
  return EXECUTOR_ORDER_RANK.get(rawExecutorId(id)) ?? EXECUTOR_DISPLAY_ORDER.length;
}

/** Stable sort by canonical executor display order, preserving relative order for unknown or custom ids. */
export function sortByExecutorOrder<T extends { id: string }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index, rank: executorDisplayRank(item.id) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.item);
}

export const AgentCategory = z.enum(["flagship", "multi-provider", "ide-cloud", "builtin", "custom"]);
export type AgentCategory = z.infer<typeof AgentCategory>;

export const AgentTier = z.enum(["tier1", "tier2", "builtin", "custom"]);
export type AgentTier = z.infer<typeof AgentTier>;

export const InstallStrategy = z.enum(["native_default", "homebrew", "npm_global", "ramulus_managed"]);
export type InstallStrategy = z.infer<typeof InstallStrategy>;

export const InstallProvenance = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("native_self_managed"), root: z.string(), label: z.string() }),
  z.object({ kind: z.literal("homebrew"), formula: z.string(), isCask: z.boolean(), label: z.string() }),
  z.object({
    kind: z.literal("package_manager"),
    manager: z.enum(["npm", "pnpm", "bun", "yarn", "uv", "cargo"]),
    packageName: z.string(),
    prefix: z.string().nullable(),
    scope: z.enum(["global", "local"]).default("global"),
    label: z.string(),
  }),
  z.object({ kind: z.literal("standalone_binary"), path: z.string(), label: z.string() }),
  z.object({ kind: z.literal("ramulus_managed"), version: z.string(), root: z.string(), label: z.string() }),
  z.object({ kind: z.literal("custom_override"), path: z.string(), envVar: z.string().nullable(), label: z.string() }),
]);
export type InstallProvenance = z.infer<typeof InstallProvenance>;

export const NativeConfigFile = z.object({
  path: z.string(),
  exists: z.boolean(),
  label: z.string(),
});
export type NativeConfigFile = z.infer<typeof NativeConfigFile>;

export const NativeEnvironmentInfo = z.object({
  configFiles: z.array(NativeConfigFile),
  detectedGateway: z.string().nullable(),
  detectedCloudAuth: z.string().nullable(),
  nativeMcpCount: z.number().int().nonnegative().nullable(),
  nativeSkillCount: z.number().int().nonnegative().nullable(),
});
export type NativeEnvironmentInfo = z.infer<typeof NativeEnvironmentInfo>;

export const AgentManifestSummary = z.object({
  id: ExecutorId,
  name: z.string(),
  tagline: z.string(),
  category: AgentCategory,
  homepage: z.string().url().nullable(),
  docsUrl: z.string().url().nullable(),
  tier: AgentTier,
  authTopology: z.enum(["single-account", "multi-provider"]),
  supportsIsolatedProfiles: z.boolean(),
  nativeConfigPaths: z.array(z.string()),
  tags: z.array(z.string()),
  icon: z.string().nullable().optional(),
  registryId: z.string().nullable().optional(),
  registryVersion: z.string().nullable().optional(),
  distributionKind: z.enum(["local", "npx", "uvx", "binary"]).nullable().optional(),
});
export type AgentManifestSummary = z.infer<typeof AgentManifestSummary>;

export const DiscoveredLocalService = z.object({
  id: z.string(),
  kind: z.enum(["magpie", "ollama", "lmstudio", "openai-compatible"]),
  name: z.string(),
  baseUrl: z.string().url(),
  models: z.array(z.string()),
  healthy: z.boolean(),
  requiresAuth: z.boolean().optional(),
  detail: z.string().nullable(),
});
export type DiscoveredLocalService = z.infer<typeof DiscoveredLocalService>;
