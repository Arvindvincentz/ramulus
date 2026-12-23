// Git Worktree Auto-Discovery contracts & pure helper logic (unified Host-level configuration).
// Pure module — zero filesystem or subprocess I/O so Core, Host, Client SDK, CLI, and Workbench share identical semantics.
import { z } from "zod";
import { Id } from "./model.ts";

export const WorktreeDiscoveryMode = z.enum(["off", "suggest", "auto"]);
export type WorktreeDiscoveryMode = z.infer<typeof WorktreeDiscoveryMode>;

export const MAX_WORKTREE_DISCOVERY_IGNORED = 500;
export const WORKTREE_AUTO_ADOPT_BATCH_LIMIT = 20;

export const HostWorktreeDiscoverySettings = z.object({
  mode: WorktreeDiscoveryMode.default("auto"),
  watchLive: z.boolean().default(true),
  includeDetached: z.boolean().default(true),
  ignoredPaths: z.array(z.string()).default([]),
});
export type HostWorktreeDiscoverySettings = z.infer<typeof HostWorktreeDiscoverySettings>;

/** Update payload accepted by `PUT /api/host/worktree-discovery`. */
export const HostWorktreeDiscoverySettingsUpdate = HostWorktreeDiscoverySettings.extend({
  /** When switching to `auto`, set `false` to move existing unmatched candidates to `ignoredPaths` instead of bulk-adopting. */
  adoptExisting: z.boolean().optional(),
});
export type HostWorktreeDiscoverySettingsUpdate = z.infer<typeof HostWorktreeDiscoverySettingsUpdate>;

export const DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS: HostWorktreeDiscoverySettings =
  HostWorktreeDiscoverySettings.parse({});

export const DiscoveredWorktree = z.object({
  path: z.string(),
  branch: z.string().nullable(),
  headCommit: z.string().nullable(),
  primary: z.boolean(),
  detached: z.boolean(),
  locked: z.boolean(),
  repoKey: z.string(),
  sourceWorkspaceId: Id,
  sourceWorkspaceName: z.string(),
  suggestedName: z.string(),
  updatedAt: z.number().int().nonnegative().nullable(),
});
export type DiscoveredWorktree = z.infer<typeof DiscoveredWorktree>;

export const ProjectWorktreeDiscovery = z.object({
  projectId: Id,
  hostId: z.string(),
  candidates: z.array(DiscoveredWorktree),
  ignored: z.array(DiscoveredWorktree),
  prunableCount: z.number().int().nonnegative(),
  repoCount: z.number().int().nonnegative(),
  watchingCount: z.number().int().nonnegative(),
  autoAdoptedCount: z.number().int().nonnegative(),
  autoAdoptCapped: z.boolean(),
  scannedAt: z.number().int().nonnegative(),
  scanDurationMs: z.number().nonnegative(),
});
export type ProjectWorktreeDiscovery = z.infer<typeof ProjectWorktreeDiscovery>;

export const WorktreeDiscoverySnapshot = z.object({
  settings: HostWorktreeDiscoverySettings,
  projects: z.array(ProjectWorktreeDiscovery),
  scannedAt: z.number().int().nonnegative(),
  scanDurationMs: z.number().nonnegative(),
});
export type WorktreeDiscoverySnapshot = z.infer<typeof WorktreeDiscoverySnapshot>;

// ── Path Normalization ──────────────────────────────────────────────────────

/** Normalize path separators to POSIX `/` and trim trailing slashes (preserving root `/` or `C:/`). */
export function normalizeDiscoveryPath(raw: string): string {
  let out = raw.trim().replaceAll("\\", "/");
  if (!out) return "";
  // Keep the authority of a UNC share distinct from a local /server/share directory.
  const unc = /^\/\/[^/]+\/+[^/]/.test(out);
  out = out.replace(/\/+/g, "/");
  if (unc) out = `/${out}`;
  if (out.length > 1 && !/^[A-Za-z]:\/$/.test(out)) {
    out = out.replace(/\/+$/, "");
  }
  return out;
}

/** Canonical comparison key for exact path equality (case-insensitive on macOS/Windows). */
export function normalizePathComparisonKey(raw: string, caseInsensitive = false): string {
  const norm = normalizeDiscoveryPath(raw);
  return caseInsensitive ? norm.toLowerCase() : norm;
}

function dedupeStrings(values: readonly string[] | undefined, limit: number): string[] {
  if (!values || values.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

export function sanitizeHostWorktreeDiscoverySettings(raw: unknown): HostWorktreeDiscoverySettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS };
  const obj = raw as Record<string, unknown>;
  // Backward-compatible unwrap if an earlier `{ defaults: ... }` shape was stored in host_kv.
  const source =
    obj.defaults && typeof obj.defaults === "object" && !("mode" in obj)
      ? (obj.defaults as Record<string, unknown>)
      : obj;
  const mode = WorktreeDiscoveryMode.safeParse(source.mode).success
    ? (source.mode as WorktreeDiscoveryMode)
    : DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS.mode;
  return {
    mode,
    watchLive:
      typeof source.watchLive === "boolean" ? source.watchLive : DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS.watchLive,
    includeDetached:
      typeof source.includeDetached === "boolean"
        ? source.includeDetached
        : DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS.includeDetached,
    ignoredPaths: dedupeStrings(
      Array.isArray(source.ignoredPaths) ? (source.ignoredPaths as string[]) : undefined,
      MAX_WORKTREE_DISCOVERY_IGNORED,
    ),
  };
}

/** Derive a friendly default Workspace name from a discovered worktree's branch or directory basename. */
export function suggestWorktreeDisplayName(branch: string | null, worktreePath: string): string {
  const b = branch?.trim();
  if (b) return b;
  const norm = normalizeDiscoveryPath(worktreePath);
  const base = norm.split("/").filter(Boolean).pop();
  return base || "worktree";
}

export interface WorktreeClassificationResult {
  candidates: DiscoveredWorktree[];
  ignored: DiscoveredWorktree[];
}

/**
 * Partition unmanaged disk worktrees into `candidates` vs `ignored` under the unified Host settings.
 * Detached worktrees are silently skipped unless `settings.includeDetached` is enabled.
 */
export function classifyDiscoveredWorktrees(
  unmanaged: readonly DiscoveredWorktree[],
  settings: HostWorktreeDiscoverySettings,
  opts: { caseInsensitive?: boolean } = {},
): WorktreeClassificationResult {
  const ci = Boolean(opts.caseInsensitive);
  const ignoredKeys = new Set(settings.ignoredPaths.map((p) => normalizePathComparisonKey(p, ci)));

  const candidates: DiscoveredWorktree[] = [];
  const ignored: DiscoveredWorktree[] = [];

  for (const item of unmanaged) {
    const key = normalizePathComparisonKey(item.path, ci);
    if (ignoredKeys.has(key)) {
      ignored.push(item);
      continue;
    }
    if (item.detached && !settings.includeDetached) {
      continue;
    }
    candidates.push(item);
  }

  return { candidates, ignored };
}
