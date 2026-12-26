// Self-contained portable package contracts for Skills, Profiles (role packages),
// Suites (orchestration mode packages), and immutable Agent adoption snapshots.
import { z } from "zod";
import { LibraryMcp } from "./library.ts";
import { LibraryHook } from "./library-hooks.ts";
import { AgentAccessMode, ExecutorId, Id } from "./model.ts";
import { NativeCliDeclarations } from "./native-cli.ts";
import {
  GuidanceScenario,
  RamulusEnvContext,
  RoleArchetype,
  SkillDomain,
  SuiteCategory,
  SuiteStarter,
} from "./skills-meta.ts";

export { GuidanceScenario, RamulusEnvContext, RoleArchetype, SkillDomain, SuiteCategory, SuiteStarter };

export const PackageSlug = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export type PackageSlug = z.infer<typeof PackageSlug>;

/** Safe relative markdown path inside references/ or templates/ (no traversal, symlinks or hidden segments). */
export const SafeRelativeMdPath = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\.md$/i);
export type SafeRelativeMdPath = z.infer<typeof SafeRelativeMdPath>;

export const ContentDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export type ContentDigest = z.infer<typeof ContentDigest>;

export const SkillInjectionMode = z.enum([
  "native-root",
  "native-flag",
  "isolated-home",
  "native-config",
  "acp-meta",
  "prompt-fallback",
  "env-only",
  "builtin",
]);
export type SkillInjectionMode = z.infer<typeof SkillInjectionMode>;

export const DelegationScope = z.enum(["same-workspace", "sibling-worktree", "project-workspace", "cross-host"]);
export type DelegationScope = z.infer<typeof DelegationScope>;

export const OrchestrationMode = z.enum([
  "single",
  "hub-spoke",
  "worktree-fanout",
  "pipeline-dag",
  "council",
  "cross-host-hybrid",
]);
export type OrchestrationMode = z.infer<typeof OrchestrationMode>;

/** Self-contained single capability / workflow Skill package (SKILL.md + references/*.md). */
export const SkillPackage = z.object({
  kind: z.literal("skill"),
  name: PackageSlug,
  source: z.enum(["builtin", "library", "bundled"]),
  version: z.string().min(1).max(64),
  digest: ContentDigest,
  description: z.string().trim().min(1).max(256),
  domain: SkillDomain.default("custom"),
  nativeTools: NativeCliDeclarations.optional(),
  entryMarkdown: z.string().min(1).max(32_768),
  references: z.record(SafeRelativeMdPath, z.string().max(65_536)).default({}),
  readOnly: z.boolean().default(false),
});
export type SkillPackage = z.infer<typeof SkillPackage>;

/** Self-contained single Agent role package (PROFILE.md + references/ + bundled skills/ + mcp). */
export const ProfilePackage = z.object({
  kind: z.literal("profile"),
  name: PackageSlug,
  source: z.enum(["builtin", "library", "suite"]),
  version: z.string().min(1).max(64),
  digest: ContentDigest,
  description: z.string().trim().min(1).max(256),
  category: SuiteCategory.default("delivery"),
  whenToUse: z.string().trim().max(240).optional(),
  starters: z.array(SuiteStarter).max(4).optional(),
  entryMarkdown: z.string().min(1).max(32_768),
  references: z.record(SafeRelativeMdPath, z.string().max(65_536)).default({}),
  bundledSkills: z.array(SkillPackage).max(16).default([]),
  bundledMcp: z
    .array(z.object({ name: PackageSlug, server: LibraryMcp }))
    .max(16)
    .default([]),
  optionalLibrarySkills: z.array(PackageSlug).max(16).default([]),
  optionalLibraryMcp: z.array(PackageSlug).max(16).default([]),
  access: AgentAccessMode.default("workspace"),
  archetype: RoleArchetype.optional(),
  executor: ExecutorId.nullable().optional(),
  model: z.string().trim().min(1).max(160).nullable().optional(),
  effort: z.string().trim().min(1).max(64).nullable().optional(),
  preferHeterogeneousFrom: z.array(PackageSlug).max(8).optional(),
  requiredHostTags: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
  nativeSubagentEligible: z.boolean().default(true),
  readOnly: z.boolean().default(false),
});
export type ProfilePackage = z.infer<typeof ProfilePackage>;

export const SuiteDelegationRule = z.object({
  fromProfile: PackageSlug,
  toProfiles: z.array(PackageSlug).min(1),
  allowedScopes: z.array(DelegationScope).min(1),
  defaultGate: z.enum(["auto", "human", "coordinator"]).default("auto"),
  requireExplicitReport: z.boolean().default(true),
});
export type SuiteDelegationRule = z.infer<typeof SuiteDelegationRule>;

export const SuiteAcceptanceGate = z.object({
  id: PackageSlug,
  description: z.string().min(1).max(240),
  requiredProfile: PackageSlug.optional(),
  requiredReportStatus: z.enum(["done"]).default("done"),
  humanApprovalRequired: z.boolean().default(false),
});
export type SuiteAcceptanceGate = z.infer<typeof SuiteAcceptanceGate>;

export const SuiteOrchestrationSpec = z.object({
  schemaVersion: z.literal(1),
  mode: OrchestrationMode,
  entryProfile: PackageSlug,
  worktreePolicy: z.enum(["none", "optional", "parallel-writes-require-worktree"]).default("optional"),
  delegationRules: z.array(SuiteDelegationRule).max(32).default([]),
  acceptanceGates: z.array(SuiteAcceptanceGate).max(16).default([]),
});
export type SuiteOrchestrationSpec = z.infer<typeof SuiteOrchestrationSpec>;

/** Self-contained working-mode / orchestration-pattern package (SUITE.md + orchestration.yaml + profiles/ + skills/). */
export const SuitePackage = z.object({
  kind: z.literal("suite"),
  name: PackageSlug,
  source: z.enum(["builtin", "library"]),
  version: z.string().min(1).max(64),
  digest: ContentDigest,
  description: z.string().trim().min(1).max(256),
  category: SuiteCategory.default("delivery"),
  whenToUse: z.string().trim().max(240).optional(),
  starters: z.array(SuiteStarter).max(4).optional(),
  entryMarkdown: z.string().min(1).max(32_768),
  orchestration: SuiteOrchestrationSpec,
  /** Suite-local custom/override role profiles (may be empty when composing standalone Profiles). */
  profiles: z.array(ProfilePackage).max(16).default([]),
  /** External standalone or Library Profile slugs referenced by this Suite for portable distribution. */
  requiresProfiles: z.array(PackageSlug).max(16).optional(),
  /** Optional/recommended reusable Skill slugs referenced by this Suite. */
  requiresSkills: z.array(PackageSlug).max(24).optional(),
  sharedSkills: z.array(SkillPackage).max(24).default([]),
  references: z.record(SafeRelativeMdPath, z.string().max(65_536)).default({}),
  /** Read-only workspace suggestion templates; Ramulus NEVER auto-writes these into user repos. */
  templates: z.record(SafeRelativeMdPath, z.string().max(32_768)).default({}),
  readOnly: z.boolean().default(false),
});
export type SuitePackage = z.infer<typeof SuitePackage>;

export const PackageValidationIssue = z.object({
  severity: z.enum(["error", "warning"]),
  code: z.string(),
  path: z.string().optional(),
  message: z.string(),
});
export type PackageValidationIssue = z.infer<typeof PackageValidationIssue>;

export const PackageValidationResult = z.object({
  ok: z.boolean(),
  kind: z.enum(["skill", "profile", "suite"]).nullable(),
  name: z.string().nullable(),
  version: z.string().nullable(),
  digest: ContentDigest.nullable(),
  issues: z.array(PackageValidationIssue),
  stats: z.object({
    fileCount: z.number().int().nonnegative(),
    entryTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
  }),
});
export type PackageValidationResult = z.infer<typeof PackageValidationResult>;

/** Compact adoption metadata summary returned by GET /api/agents/:id/context without leaking large prose. */
export const AgentAdoptionSummary = z.object({
  adoptedAt: z.number().int(),
  cliVersion: z.string(),
  guidanceScenario: GuidanceScenario.default("default"),
  systemRouter: z.boolean().default(true),
  suite: z
    .object({ name: PackageSlug, version: z.string(), digest: ContentDigest, mode: OrchestrationMode })
    .nullable(),
  profile: z.object({ name: PackageSlug, version: z.string(), digest: ContentDigest }).nullable(),
  skills: z.array(
    z.object({
      name: PackageSlug,
      source: z.enum(["builtin", "library", "bundled"]),
      version: z.string(),
      digest: ContentDigest,
      referenceCount: z.number().int().nonnegative(),
    }),
  ),
  instructionBytes: z.number().int().nonnegative(),
  l0Tokens: z.number().int().nonnegative(),
  mcpNames: z.array(z.string()),
  hookNames: z.array(z.string()),
});
export type AgentAdoptionSummary = z.infer<typeof AgentAdoptionSummary>;

export const AdoptedHook = z.object({ id: Id, hook: LibraryHook });

/** Conservative deterministic token estimator (handles ASCII words and CJK characters). */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjk = 0;
  let ascii = 0;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      ascii += 1;
    }
  }
  return Math.ceil(cjk * 1.2 + ascii / 3.8);
}
