// Ultra-minimal Spec contracts: 1 durable `specs` record + disk Markdown as source of truth.
// Files are read/edited through Ramulus's unified FileView + `/api/workspaces/:id/file` layer
// (using real `workspaceId` for in-repo specs and virtual `specfs_<specId>` for managed specs).
import { z } from "zod";
import { Id } from "./model.ts";

export const SpecScope = z.enum(["project", "global"]);
export type SpecScope = z.infer<typeof SpecScope>;

export const SpecStorageKind = z.enum(["in_repo", "managed"]);
export type SpecStorageKind = z.infer<typeof SpecStorageKind>;

export const SpecStatus = z.enum(["active", "archived"]);
export type SpecStatus = z.infer<typeof SpecStatus>;

export const SpecTemplate = z.enum(["single", "standard"]);
export type SpecTemplate = z.infer<typeof SpecTemplate>;

export const SpecDispatchMode = z.enum(["revise", "implement", "verify"]);
export type SpecDispatchMode = z.infer<typeof SpecDispatchMode>;

export const SpecImplementTarget = z.enum(["single_agent", "worktree_agent", "suite_dag", "draft"]);
export type SpecImplementTarget = z.infer<typeof SpecImplementTarget>;

export const SpecVerifyOutcome = z.enum(["passed", "issues_found"]);
export type SpecVerifyOutcome = z.infer<typeof SpecVerifyOutcome>;

export const SpecVerifyRecord = z.object({
  outcome: SpecVerifyOutcome,
  summary: z.string().max(4000),
  agentId: Id.nullable().default(null),
  verifiedAt: z.number().int(),
});
export type SpecVerifyRecord = z.infer<typeof SpecVerifyRecord>;

export const Spec = z.object({
  id: Id,
  scope: SpecScope,
  projectId: Id.nullable().default(null),
  workspaceId: Id.nullable().default(null),
  repoKey: z.string().nullable().default(null),
  storageKind: SpecStorageKind,
  rootPath: z.string().min(1),
  slug: z.string().min(1),
  title: z.string().min(1),
  status: SpecStatus.default("active"),
  linkedAgentIds: z.array(Id).default([]),
  coordinationId: Id.nullable().default(null),
  taskTotal: z.number().int().nonnegative().default(0),
  taskDone: z.number().int().nonnegative().default(0),
  lastVerify: SpecVerifyRecord.nullable().default(null),
  updatedAt: z.number().int(),
});
export type Spec = z.infer<typeof Spec>;

export const SpecFileRole = z.enum(["proposal", "design", "spec", "tasks", "other"]);
export type SpecFileRole = z.infer<typeof SpecFileRole>;

export const SpecFileInfo = z.object({
  relPath: z.string().min(1),
  role: SpecFileRole,
  title: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  taskTotal: z.number().int().nonnegative(),
  taskDone: z.number().int().nonnegative(),
});
export type SpecFileInfo = z.infer<typeof SpecFileInfo>;

export const SpecWorkingCopy = z.object({
  workspaceId: Id,
  name: z.string(),
  branch: z.string().nullable(),
  primary: z.boolean(),
});
export type SpecWorkingCopy = z.infer<typeof SpecWorkingCopy>;

export const SpecFilesResponse = z.object({
  spec: Spec,
  /** Virtual `specfs_<specId>` for managed specs, or real `workspaceId` for in-repo specs. */
  fileWorkspaceId: z.string().min(1),
  /** Prefix inside `fileWorkspaceId` (empty for `specfs_`, repo-relative spec dir/file for `in_repo`). */
  basePath: z.string(),
  /** True when `rootPath` points directly to a single legacy `.md` file rather than a folder. */
  singleFile: z.boolean(),
  files: z.array(SpecFileInfo),
  workingCopies: z.array(SpecWorkingCopy).default([]),
});
export type SpecFilesResponse = z.infer<typeof SpecFilesResponse>;

export const SpecValidationIssue = z.object({
  severity: z.enum(["warning", "info"]),
  code: z.enum(["thin_content", "invalid_mermaid", "broken_link", "missing_acceptance", "unchecked_tasks"]),
  relPath: z.string().nullable(),
  line: z.number().int().positive().nullable(),
  message: z.string(),
});
export type SpecValidationIssue = z.infer<typeof SpecValidationIssue>;

export const SpecValidationReport = z.object({
  specId: Id,
  ok: z.boolean(),
  issues: z.array(SpecValidationIssue),
  taskTotal: z.number().int().nonnegative(),
  taskDone: z.number().int().nonnegative(),
});
export type SpecValidationReport = z.infer<typeof SpecValidationReport>;

export const SpecSearchHit = z.object({
  specId: Id,
  specTitle: z.string(),
  scope: SpecScope,
  relPath: z.string(),
  line: z.number().int().positive(),
  snippet: z.string(),
});
export type SpecSearchHit = z.infer<typeof SpecSearchHit>;

/**
 * Virtual workspace ID prefix for Host-managed Spec directories so `FileView`, `FileSessions`,
 * `SelectionHandoffBar`, and `/api/workspaces/:id/file` work transparently (matching `petfs_`).
 */
export const SPEC_FS_WORKSPACE_PREFIX = "specfs_";

export function specFsWorkspaceId(specId: string): string {
  const tilde = specId.indexOf("~");
  if (tilde > 0) {
    const scope = specId.slice(0, tilde + 1);
    const tail = specId.slice(tilde + 1);
    return tail.startsWith(SPEC_FS_WORKSPACE_PREFIX) ? specId : `${scope}${SPEC_FS_WORKSPACE_PREFIX}${tail}`;
  }
  return specId.startsWith(SPEC_FS_WORKSPACE_PREFIX) ? specId : `${SPEC_FS_WORKSPACE_PREFIX}${specId}`;
}

export function parseSpecFsWorkspaceId(workspaceId: string): string | null {
  if (!workspaceId) return null;
  const tilde = workspaceId.indexOf("~");
  if (tilde > 0) {
    const scope = workspaceId.slice(0, tilde + 1);
    const tail = workspaceId.slice(tilde + 1);
    if (!tail.startsWith(SPEC_FS_WORKSPACE_PREFIX)) return null;
    const rest = tail.slice(SPEC_FS_WORKSPACE_PREFIX.length);
    return rest ? `${scope}${rest}` : null;
  }
  if (!workspaceId.startsWith(SPEC_FS_WORKSPACE_PREFIX)) return null;
  const rest = workspaceId.slice(SPEC_FS_WORKSPACE_PREFIX.length);
  return rest || null;
}

export function isSpecFsWorkspaceId(workspaceId: string | null | undefined): boolean {
  return Boolean(workspaceId && parseSpecFsWorkspaceId(workspaceId) !== null);
}

export const SpecRoutes = {
  specs: "/api/specs",
  spec: (id: string) => `/api/specs/${encodeURIComponent(id)}`,
  specFiles: (id: string) => `/api/specs/${encodeURIComponent(id)}/files`,
  specValidate: (id: string) => `/api/specs/${encodeURIComponent(id)}/validate`,
  specSearch: "/api/specs/search",
} as const;
