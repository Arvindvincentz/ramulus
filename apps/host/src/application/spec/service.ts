// Host SpecService: ultra-minimal authority backed by 1 SQLite `specs` table with disk Markdown
// as single source of truth. Files are edited through the unified workspace/specfs file layer.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type Agent,
  type CommandOf,
  type ExecutorId,
  formatAssignmentPrompt,
  normalizeRelativePath,
  permissionModeAvailable,
  type Schedule,
  type Spec,
  type SpecFileInfo,
  type SpecFilesResponse,
  type SpecScope,
  type SpecSearchHit,
  type SpecValidationReport,
  type SpecWorkingCopy,
  specFsWorkspaceId,
  type Workspace,
} from "@ramulus/core";
import { type ProfileCatalog, resolveAgentAdoption } from "@ramulus/profile";
import {
  buildSpecImplementBundle,
  buildSpecRevisePrompt,
  buildSpecScaffold,
  buildSpecVerifyPrompt,
  classifySpecFileRole,
  parseSpecMarkdown,
  slugifySpecName,
  sortSpecFiles,
  toggleSpecTask,
  updateFrontmatter,
  validateSpec,
} from "@ramulus/spec";
import { newId } from "../../util/ids.ts";
import type { AgentAccessService, AgentPrincipal } from "../agents/access.ts";
import { collectWorkspaceEnvContext } from "../agents/env-context.ts";
import type { Executors } from "../agents/executors.ts";
import type { AgentRuntime } from "../agents/runtime.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { WorktreeService } from "../worktree.ts";

export type SpecCommand = CommandOf<
  "spec.create" | "spec.update" | "spec.delete" | "spec.task.toggle" | "spec.dispatch" | "spec.verify.record"
>;

export interface SpecServiceOptions {
  repo: CommandStore;
  hostName?: string;
  dataDir: string;
  executors: Executors;
  runtime: AgentRuntime;
  agentAccess: AgentAccessService;
  profileCatalog: ProfileCatalog;
  worktrees?: WorktreeService;
  cliVersion: string;
  schedules?: () => Schedule[];
  envReadiness?: () => {
    terminals?: readonly import("@ramulus/core").TerminalInfo[];
    browserReady?: boolean;
    computerReady?: boolean;
  };
  now?: () => number;
}

type CommandResult = Record<string, string> | null;
export type SpecCommandOutcome = CommandResult | (() => Promise<CommandResult>);

const MAX_SCAN_DEPTH = 5;
const MAX_SCAN_FILES = 200;
const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "target"]);
const MD_EXT_RE = /\.(?:md|markdown|mdx)$/i;

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function listMarkdownFilesInDir(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const st = statSync(dir);
  if (st.isFile()) return MD_EXT_RE.test(dir) ? [basename(dir)] : [];
  if (!st.isDirectory()) return [];

  const out: string[] = [];
  const walk = (current: string, prefix: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || out.length >= MAX_SCAN_FILES) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= MAX_SCAN_FILES) break;
      if (ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const abs = join(current, ent.name);
      if (ent.isDirectory()) {
        walk(abs, rel, depth + 1);
      } else if (ent.isFile() && MD_EXT_RE.test(ent.name)) {
        out.push(rel);
      }
    }
  };
  walk(dir, "", 0);
  return out;
}

function createWorkspaceCodeAnchorResolver(workspaceRoot: string | null) {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return undefined;
  const resolvedRoot = resolve(workspaceRoot);
  const cache = new Map<string, { exists: boolean; lineCount?: number }>();
  return (targetPath: string) => {
    const cached = cache.get(targetPath);
    if (cached) return cached;
    const abs = resolve(resolvedRoot, targetPath);
    if (!isInsideRoot(resolvedRoot, abs) || !existsSync(abs)) {
      const res = { exists: false };
      cache.set(targetPath, res);
      return res;
    }
    try {
      const st = statSync(abs);
      if (!st.isFile()) {
        const res = { exists: false };
        cache.set(targetPath, res);
        return res;
      }
      const lineCount = st.size <= 2_000_000 ? readFileSync(abs, "utf8").split(/\r?\n/).length : undefined;
      const res = lineCount !== undefined ? { exists: true, lineCount } : { exists: true };
      cache.set(targetPath, res);
      return res;
    } catch {
      const res = { exists: false };
      cache.set(targetPath, res);
      return res;
    }
  };
}

export class SpecService {
  private readonly repo: CommandStore;
  private readonly hostName: string | undefined;
  private readonly specsRoot: string;
  private readonly legacyKnowledgeRoot: string;
  private readonly executors: Executors;
  private readonly runtime: AgentRuntime;
  private readonly agentAccess: AgentAccessService;
  private readonly profileCatalog: ProfileCatalog;
  private readonly worktrees: WorktreeService | undefined;
  private readonly cliVersion: string;
  private readonly schedules: (() => Schedule[]) | undefined;
  private readonly envReadiness: SpecServiceOptions["envReadiness"];
  private readonly now: () => number;

  constructor(options: SpecServiceOptions) {
    this.repo = options.repo;
    this.hostName = options.hostName;
    this.specsRoot = resolve(join(options.dataDir, "specs"));
    this.legacyKnowledgeRoot = resolve(join(options.dataDir, "knowledge"));
    this.executors = options.executors;
    this.runtime = options.runtime;
    this.agentAccess = options.agentAccess;
    this.profileCatalog = options.profileCatalog;
    this.worktrees = options.worktrees;
    this.cliVersion = options.cliVersion;
    this.schedules = options.schedules;
    this.envReadiness = options.envReadiness;
    this.now = options.now ?? Date.now;
  }

  // ── Visibility & resolution helpers ─────────────────────────────────────────

  requireSpec(id: string): Spec {
    const spec = this.repo.spec(id);
    if (!spec) throw new CommandError("not_found", `Spec not found: ${id}`);
    return spec;
  }

  specVisibleToAgent(principal: AgentPrincipal, spec: Spec): boolean {
    if (principal.scopeFence?.kind === "spec" && principal.scopeFence.specId) {
      return principal.scopeFence.specId === spec.id;
    }
    if (spec.scope === "global") return true;
    if (spec.workspaceId) return this.agentAccess.workspaceVisible(principal, spec.workspaceId);
    if (spec.repoKey) {
      const ws = this.repo.workspaces().find((w) => !w.archived && w.git?.repoKey === spec.repoKey);
      if (ws) return this.agentAccess.workspaceVisible(principal, ws.id);
    }
    if (spec.projectId) {
      return spec.projectId === principal.projectId || this.agentAccess.projectVisible(principal, spec.projectId);
    }
    return true;
  }

  private resolveWorkspaceForSpec(spec: Spec): Workspace | null {
    if (spec.workspaceId) {
      const ws = this.repo.workspace(spec.workspaceId);
      if (ws) return ws;
    }
    if (spec.repoKey) {
      const primary = this.repo.workspaces().find((w) => !w.archived && w.git?.repoKey === spec.repoKey && w.primary);
      if (primary) return primary;
      return this.repo.workspaces().find((w) => !w.archived && w.git?.repoKey === spec.repoKey) ?? null;
    }
    if (spec.projectId) {
      return this.repo.workspaces().find((w) => !w.archived && w.projectId === spec.projectId) ?? null;
    }
    return null;
  }

  private workingCopiesForSpec(spec: Spec): Workspace[] {
    if (spec.storageKind !== "in_repo") return [];
    const primaryWs = this.resolveWorkspaceForSpec(spec);
    if (!primaryWs) return [];
    const repoKey = spec.repoKey ?? primaryWs.git?.repoKey;
    if (!repoKey) return [primaryWs];
    return this.repo
      .workspaces()
      .filter((w) => !w.archived && w.git?.repoKey === repoKey)
      .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
  }

  /** Resolves the effective root directory/file on disk (supporting sibling worktree copy for in-repo specs). */
  private resolveDiskPath(
    spec: Spec,
    workingCopyWorkspaceId?: string | null,
  ): {
    diskPath: string;
    singleFile: boolean;
    fileWorkspaceId: string;
    basePath: string;
  } {
    const primaryWs = this.resolveWorkspaceForSpec(spec);
    if (spec.storageKind === "in_repo" && primaryWs) {
      const relFromPrimary = relative(resolve(primaryWs.path), resolve(spec.rootPath)).split(sep).join("/");
      if (relFromPrimary && !relFromPrimary.startsWith("..") && !isAbsolute(relFromPrimary)) {
        const targetWs =
          (workingCopyWorkspaceId
            ? this.workingCopiesForSpec(spec).find((w) => w.id === workingCopyWorkspaceId)
            : null) ?? primaryWs;
        const diskPath = resolve(targetWs.path, relFromPrimary);
        const singleFile = existsSync(diskPath) ? statSync(diskPath).isFile() : MD_EXT_RE.test(diskPath);
        const basePath = singleFile ? dirname(relFromPrimary).replace(/^\.$/, "") : relFromPrimary;
        return {
          diskPath,
          singleFile,
          fileWorkspaceId: targetWs.id,
          basePath: basePath === "." ? "" : basePath,
        };
      }
    }

    const diskPath = resolve(spec.rootPath);
    const singleFile = existsSync(diskPath) ? statSync(diskPath).isFile() : MD_EXT_RE.test(diskPath);
    return {
      diskPath,
      singleFile,
      fileWorkspaceId: specFsWorkspaceId(spec.id),
      basePath: "",
    };
  }

  /** Used by `server.ts` to map `specfs_<specId>` onto a strictly fenced disk directory (and optional single-file guard). */
  resolveSpecFsRoot(specId: string): { spec: Spec; rootDir: string; allowedSingleFile: string | null } | null {
    const spec = this.repo.spec(specId);
    if (!spec) return null;
    const diskPath = resolve(spec.rootPath);
    if (existsSync(diskPath) && statSync(diskPath).isFile()) {
      return { spec, rootDir: dirname(diskPath), allowedSingleFile: basename(diskPath) };
    }
    return { spec, rootDir: diskPath, allowedSingleFile: null };
  }

  private readSpecDiskFiles(
    diskPath: string,
    singleFile: boolean,
  ): Array<{
    relPath: string;
    absPath: string;
    content: string;
    sizeBytes: number;
  }> {
    if (!existsSync(diskPath)) return [];
    if (singleFile) {
      try {
        const content = readFileSync(diskPath, "utf8");
        const st = statSync(diskPath);
        return [{ relPath: basename(diskPath), absPath: diskPath, content, sizeBytes: st.size }];
      } catch {
        return [];
      }
    }
    const relPaths = listMarkdownFilesInDir(diskPath);
    const files: Array<{ relPath: string; absPath: string; content: string; sizeBytes: number }> = [];
    for (const relPath of relPaths) {
      const absPath = join(diskPath, relPath);
      try {
        const content = readFileSync(absPath, "utf8");
        const st = statSync(absPath);
        files.push({ relPath, absPath, content, sizeBytes: st.size });
      } catch {
        // Skip unreadable files
      }
    }
    return files;
  }

  /** Refreshes lightweight `title`, `taskTotal`, and `taskDone` cache on the single `specs` row from disk. */
  syncSpecFromDisk(specId: string): Spec | null {
    const spec = this.repo.spec(specId);
    if (!spec) return null;
    const { diskPath, singleFile } = this.resolveDiskPath(spec);
    const files = this.readSpecDiskFiles(diskPath, singleFile);
    if (files.length === 0) return spec;

    const sorted = sortSpecFiles(files.map((f) => ({ ...f, role: classifySpecFileRole(f.relPath) })));
    let taskTotal = 0;
    let taskDone = 0;
    let derivedTitle = spec.title;
    for (const [idx, f] of sorted.entries()) {
      const parsed = parseSpecMarkdown(f.content, spec.title);
      taskTotal += parsed.tasks.length;
      taskDone += parsed.tasks.filter((t) => t.checked).length;
      if (idx === 0 && parsed.title && parsed.title !== f.relPath) {
        derivedTitle = parsed.title;
      }
    }

    if (spec.taskTotal === taskTotal && spec.taskDone === taskDone && spec.title === derivedTitle) {
      return spec;
    }
    const next: Spec = {
      ...spec,
      title: derivedTitle,
      taskTotal,
      taskDone,
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.saveSpec(next));
    return next;
  }

  /** Syncs any `in_repo` Specs affected by writes inside `workspaceId`. */
  syncInRepoSpecsForWorkspace(workspaceId: string, changedPaths?: readonly string[]): void {
    const ws = this.repo.workspace(workspaceId);
    if (!ws) return;
    const repoKey = ws.git?.repoKey ?? null;
    const candidates = this.repo
      .specs()
      .filter(
        (s) =>
          s.storageKind === "in_repo" && (s.workspaceId === workspaceId || (repoKey !== null && s.repoKey === repoKey)),
      );
    for (const spec of candidates) {
      if (changedPaths && changedPaths.length > 0) {
        const relRoot = relative(resolve(ws.path), resolve(spec.rootPath)).split(sep).join("/");
        const hit = changedPaths.some((p) => {
          const norm = p.replace(/\\/g, "/").replace(/^\/+/, "");
          return norm === relRoot || norm.startsWith(`${relRoot}/`);
        });
        if (!hit) continue;
      }
      this.syncSpecFromDisk(spec.id);
    }
  }

  private pickExecutor(preferred?: ExecutorId | null): ExecutorId {
    if (preferred && this.executors.info(preferred)) return preferred;
    const list = this.executors.list();
    return list.find((e) => e.readiness.status === "ready")?.id ?? list[0]?.id ?? "claude";
  }

  // ── Queries ─────────────────────────────────────────────────────────────────

  listSpecs(principal?: AgentPrincipal | null): Spec[] {
    const all = this.repo.specs();
    return principal ? all.filter((s) => this.specVisibleToAgent(principal, s)) : all;
  }

  getSpecFiles(specId: string, workingCopyWorkspaceId?: string | null): SpecFilesResponse {
    let spec = this.requireSpec(specId);
    const { diskPath, singleFile, fileWorkspaceId, basePath } = this.resolveDiskPath(spec, workingCopyWorkspaceId);
    const rawFiles = this.readSpecDiskFiles(diskPath, singleFile);

    let taskTotal = 0;
    let taskDone = 0;
    const infos: SpecFileInfo[] = sortSpecFiles(
      rawFiles.map((f) => {
        const parsed = parseSpecMarkdown(f.content, f.relPath);
        const fDone = parsed.tasks.filter((t) => t.checked).length;
        taskTotal += parsed.tasks.length;
        taskDone += fDone;
        return {
          relPath: f.relPath,
          role: classifySpecFileRole(f.relPath),
          title: parsed.title,
          sizeBytes: f.sizeBytes,
          taskTotal: parsed.tasks.length,
          taskDone: fDone,
        };
      }),
    );

    if (!workingCopyWorkspaceId && (spec.taskTotal !== taskTotal || spec.taskDone !== taskDone)) {
      spec = { ...spec, taskTotal, taskDone, updatedAt: this.now() };
      this.repo.write(() => this.repo.saveSpec(spec));
    }

    const workingCopies: SpecWorkingCopy[] = this.workingCopiesForSpec(spec).map((w) => ({
      workspaceId: w.id,
      name: w.name,
      branch: w.branch ?? null,
      primary: w.primary,
    }));

    return {
      spec,
      fileWorkspaceId,
      basePath,
      singleFile,
      files: infos,
      workingCopies,
    };
  }

  validateSpecById(specId: string): SpecValidationReport {
    const spec = this.requireSpec(specId);
    const { diskPath, singleFile } = this.resolveDiskPath(spec);
    const files = this.readSpecDiskFiles(diskPath, singleFile);
    const ws = this.resolveWorkspaceForSpec(spec);
    return validateSpec({
      spec,
      files: files.map((f) => ({ relPath: f.relPath, content: f.content })),
      resolveCodeAnchor: createWorkspaceCodeAnchorResolver(ws?.path ?? null),
    });
  }

  searchSpecs(input: {
    query: string;
    scope?: SpecScope | undefined;
    limit?: number | undefined;
    principal?: AgentPrincipal | null | undefined;
  }): SpecSearchHit[] {
    const needle = input.query.trim().toLowerCase();
    if (!needle) return [];
    const limit = Math.max(1, Math.min(100, input.limit ?? 30));
    const hits: SpecSearchHit[] = [];
    const specs = this.listSpecs(input.principal).filter((s) => !input.scope || s.scope === input.scope);

    for (const spec of specs) {
      if (hits.length >= limit) break;
      const { diskPath, singleFile } = this.resolveDiskPath(spec);
      const files = this.readSpecDiskFiles(diskPath, singleFile);
      for (const file of files) {
        if (hits.length >= limit) break;
        const lines = file.content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          if (line.toLowerCase().includes(needle)) {
            hits.push({
              specId: spec.id,
              specTitle: spec.title,
              scope: spec.scope,
              relPath: file.relPath,
              line: i + 1,
              snippet: line.trim().slice(0, 200),
            });
            if (hits.length >= limit) break;
          }
        }
      }
    }
    return hits;
  }

  // ── Commands ────────────────────────────────────────────────────────────────

  applyCommand(
    cmd: SpecCommand,
    actor: { kind: "operator" | "agent"; agentPrincipal?: AgentPrincipal | null },
  ): SpecCommandOutcome {
    const ts = this.now();

    switch (cmd.type) {
      case "spec.create": {
        const ws = cmd.workspaceId ? this.repo.workspace(cmd.workspaceId) : null;
        if (cmd.workspaceId && !ws) {
          throw new CommandError("not_found", `Workspace not found: ${cmd.workspaceId}`);
        }
        const scope: SpecScope = cmd.scope;
        const storageKind = scope === "global" ? "managed" : cmd.storageKind;
        if (storageKind === "in_repo" && !ws) {
          throw new CommandError("invalid_input", "A workspace is required to store a Spec inside a repository");
        }

        const scaffold = buildSpecScaffold({
          title: cmd.title,
          slug: cmd.slug,
          template: cmd.template,
          summary: cmd.summary,
          initialContent: cmd.initialContent,
        });

        let baseDir: string;
        if (storageKind === "in_repo" && ws) {
          const sub = normalizeRelativePath(cmd.inRepoSubPath?.trim() || "specs") || "specs";
          baseDir = resolve(ws.path, sub);
          if (!isInsideRoot(ws.path, baseDir)) {
            throw new CommandError("invalid_path", "Spec in-repo path escapes workspace root");
          }
        } else if (scope === "global") {
          baseDir = join(this.specsRoot, "global");
        } else {
          const bucket = slugifySpecName(ws?.git?.repoKey ?? cmd.projectId ?? ws?.projectId ?? ws?.id ?? "project");
          baseDir = join(this.specsRoot, "projects", bucket);
        }

        let slug = scaffold.slug;
        let rootPath = join(baseDir, slug);
        if (existsSync(rootPath)) {
          slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
          rootPath = join(baseDir, slug);
        }
        mkdirSync(rootPath, { recursive: true });

        let taskTotal = 0;
        let taskDone = 0;
        for (const f of scaffold.files) {
          const abs = resolve(rootPath, f.relPath);
          if (!isInsideRoot(rootPath, abs)) {
            throw new CommandError("invalid_path", `Invalid scaffold file path: ${f.relPath}`);
          }
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, f.content, "utf8");
          const parsed = parseSpecMarkdown(f.content, cmd.title);
          taskTotal += parsed.tasks.length;
          taskDone += parsed.tasks.filter((t) => t.checked).length;
        }

        const spec: Spec = {
          id: newId("spc"),
          scope,
          projectId: scope === "global" ? null : (cmd.projectId ?? ws?.projectId ?? null),
          workspaceId: scope === "global" ? null : (ws?.id ?? null),
          repoKey: scope === "global" ? null : (ws?.git?.repoKey ?? null),
          storageKind,
          rootPath,
          slug,
          title: cmd.title,
          status: "active",
          linkedAgentIds: [],
          coordinationId: null,
          taskTotal,
          taskDone,
          lastVerify: null,
          updatedAt: ts,
        };
        this.repo.saveSpec(spec);
        return {
          specId: spec.id,
          rootPath: spec.rootPath,
          primaryFile: scaffold.files[0]?.relPath ?? "spec.md",
        };
      }

      case "spec.update": {
        const spec = this.requireSpec(cmd.specId);
        if (actor.kind === "agent" && cmd.status === "archived") {
          throw new CommandError("forbidden", "Only human operators can archive a Spec");
        }

        let nextWorkspaceId = spec.workspaceId;
        let nextProjectId = spec.projectId;
        let nextRepoKey = spec.repoKey;
        if (cmd.workspaceId !== undefined) {
          if (cmd.workspaceId === null) {
            nextWorkspaceId = null;
          } else {
            const ws = this.repo.workspace(cmd.workspaceId);
            if (!ws) throw new CommandError("not_found", `Workspace not found: ${cmd.workspaceId}`);
            nextWorkspaceId = ws.id;
            nextProjectId = cmd.projectId ?? ws.projectId ?? nextProjectId;
            nextRepoKey = ws.git?.repoKey ?? nextRepoKey;
          }
        }
        if (cmd.projectId !== undefined) nextProjectId = cmd.projectId;

        const next: Spec = {
          ...spec,
          title: cmd.title ?? spec.title,
          status: cmd.status ?? spec.status,
          workspaceId: nextWorkspaceId,
          projectId: nextProjectId,
          repoKey: nextRepoKey,
          updatedAt: ts,
        };

        // Best-effort frontmatter sync on primary file so disk metadata stays aligned.
        if (cmd.title !== undefined || cmd.status !== undefined) {
          try {
            const { diskPath, singleFile } = this.resolveDiskPath(next);
            const files = sortSpecFiles(
              this.readSpecDiskFiles(diskPath, singleFile).map((f) => ({
                ...f,
                role: classifySpecFileRole(f.relPath),
              })),
            );
            const primary = files[0];
            if (primary) {
              const patch: Record<string, unknown> = {};
              if (cmd.title !== undefined) patch.title = next.title;
              if (cmd.status !== undefined) patch.status = next.status;
              writeFileSync(primary.absPath, updateFrontmatter(primary.content, patch), "utf8");
            }
          } catch {
            // Non-fatal if file is temporarily missing on disk.
          }
        }

        this.repo.saveSpec(next);
        return { specId: next.id, status: next.status };
      }

      case "spec.delete": {
        if (actor.kind === "agent") {
          throw new CommandError("forbidden", "Only human operators can delete a Spec");
        }
        const spec = this.requireSpec(cmd.specId);
        this.repo.deleteSpec(spec.id);
        if (cmd.deleteFiles && spec.storageKind === "managed") {
          const abs = resolve(spec.rootPath);
          if (
            (isInsideRoot(this.specsRoot, abs) && abs !== this.specsRoot) ||
            (isInsideRoot(this.legacyKnowledgeRoot, abs) && abs !== this.legacyKnowledgeRoot)
          ) {
            try {
              rmSync(abs, { recursive: true, force: true });
            } catch {
              // Non-fatal cleanup error.
            }
          }
        }
        return { specId: spec.id };
      }

      case "spec.task.toggle": {
        const spec = this.requireSpec(cmd.specId);
        const { diskPath, singleFile } = this.resolveDiskPath(spec);
        const files = this.readSpecDiskFiles(diskPath, singleFile);

        let toggledRel: string | null = null;
        // Support explicit `relPath:line` target as well as taskKey / [#T1].
        const colonIdx = cmd.taskKey.lastIndexOf(":");
        const fileLineTarget =
          colonIdx > 0 && /^\d+$/.test(cmd.taskKey.slice(colonIdx + 1))
            ? { relPath: cmd.taskKey.slice(0, colonIdx), line: Number.parseInt(cmd.taskKey.slice(colonIdx + 1), 10) }
            : null;

        for (const f of files) {
          if (fileLineTarget && f.relPath !== fileLineTarget.relPath) continue;
          const res = toggleSpecTask(
            f.content,
            fileLineTarget ? { line: fileLineTarget.line } : { taskKey: cmd.taskKey },
            cmd.checked,
          );
          if (res.updated) {
            writeFileSync(f.absPath, res.content, "utf8");
            toggledRel = f.relPath;
            break;
          }
        }
        if (!toggledRel) {
          throw new CommandError("not_found", `Task item not found: ${cmd.taskKey}`);
        }
        this.syncSpecFromDisk(spec.id);
        return { specId: spec.id, relPath: toggledRel, taskKey: cmd.taskKey, checked: String(cmd.checked) };
      }

      case "spec.verify.record": {
        const spec = this.requireSpec(cmd.specId);
        const next: Spec = {
          ...spec,
          lastVerify: {
            outcome: cmd.outcome,
            summary: cmd.summary,
            agentId: actor.agentPrincipal?.agentId ?? null,
            verifiedAt: ts,
          },
          updatedAt: ts,
        };
        this.repo.saveSpec(next);
        return { specId: next.id, outcome: cmd.outcome };
      }

      case "spec.dispatch": {
        const spec = this.requireSpec(cmd.specId);
        if (
          cmd.mode === "implement" &&
          actor.kind === "agent" &&
          actor.agentPrincipal?.scopeFence?.kind === "spec" &&
          !actor.agentPrincipal.scopeFence.allowCodeWrite
        ) {
          throw new CommandError(
            "forbidden",
            "Planning Boundary is active (allowCodeWrite=false); ask the human operator to dispatch implementation",
          );
        }

        const baseWs =
          (cmd.workspaceId ? this.repo.workspace(cmd.workspaceId) : null) ??
          this.resolveWorkspaceForSpec(spec) ??
          this.repo.workspaces().find((w) => !w.archived);
        if (!baseWs) {
          throw new CommandError("not_found", "Link or select a workspace before dispatching a Spec Agent");
        }

        const { diskPath, singleFile } = this.resolveDiskPath(spec);
        const diskFiles = sortSpecFiles(
          this.readSpecDiskFiles(diskPath, singleFile).map((f) => ({
            ...f,
            role: classifySpecFileRole(f.relPath),
          })),
        );
        const handoffFiles = diskFiles.map((f) => ({ relPath: f.relPath, content: f.content }));

        if (cmd.mode === "revise" || cmd.mode === "verify") {
          const isVerify = cmd.mode === "verify";
          const executor = this.pickExecutor(cmd.executor ?? null);
          const info = this.executors.info(executor);
          const readOnlyMode =
            info && permissionModeAvailable(info.capabilities, "read-only")
              ? "read-only"
              : info && permissionModeAvailable(info.capabilities, "ask")
                ? "ask"
                : "auto";
          const settings = this.repo.librarySettings();
          const existingAgent = !isVerify && cmd.agentId ? this.repo.agent(cmd.agentId) : null;
          const profileName = isVerify ? "reviewer" : "researcher";

          const agent: Agent = existingAgent ?? {
            id: newId("a"),
            workspaceId: baseWs.id,
            title: `${isVerify ? "Verify" : "Spec Review"} · ${spec.title}`.slice(0, 80),
            executor,
            model: cmd.model ?? null,
            effort: cmd.effort ?? null,
            ...(cmd.serviceTier ? { serviceTier: cmd.serviceTier } : {}),
            permissionMode: readOnlyMode,
            scopeFence: {
              kind: "spec",
              specId: spec.id,
              allowCodeWrite: false,
            },
            parentId: null,
            forkOf: null,
            profile: profileName,
            builtinSkills: settings.builtinSkills,
            state: "idle",
            attention: null,
            unread: false,
            archived: false,
            pinned: false,
            nativeRef: null,
            createdAt: ts,
            updatedAt: ts,
          };

          if (!existingAgent) {
            this.repo.saveAgent(agent);
            const resolved = resolveAgentAdoption({
              workspaceId: baseWs.id,
              executor: agent.executor,
              cliVersion: this.cliVersion,
              libraryEntries: this.repo.library(),
              readOnly: true,
              guidanceScenario: "spec",
              envContext: collectWorkspaceEnvContext(this.repo, this.hostName, baseWs, {
                schedules: this.schedules?.(),
                ...this.envReadiness?.(),
              }),
              profileName,
              activeInstructionSetId: settings.activeInstructionSetId,
              resolveRevision: (entryId, rev) => this.repo.libraryEntryRevision(entryId, rev),
              ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
              builtinSkillsPolicy: settings.builtinSkills,
              extraInstructions: isVerify
                ? `Active Spec: ${spec.id} (${spec.title})\nINDEPENDENT VERIFICATION ACTIVE: allowCodeWrite=false. Verify acceptance criteria with real evidence, toggle verified tasks via \`ramulus spec task check ${spec.id} <key> --done\`, and record verdict via \`ramulus spec verify-record ${spec.id} --outcome <passed|issues_found> --summary "..."\`.`
                : `Active Spec: ${spec.id} (${spec.title})\nPLANNING BOUNDARY ACTIVE: allowCodeWrite=false. Read code freely, edit only Spec files under ${spec.rootPath}.`,
              catalog: this.profileCatalog,
              now: ts,
            });
            this.repo.saveLibraryAdoption(agent.id, resolved.adoption);
          }

          const prompt = isVerify
            ? buildSpecVerifyPrompt({ spec, files: handoffFiles, instructions: cmd.instructions })
            : buildSpecRevisePrompt({
                spec,
                ...(cmd.relPath ? { relPath: cmd.relPath } : {}),
                instructions: cmd.instructions,
              });

          const linkedAgentIds = [...new Set([...spec.linkedAgentIds, agent.id])];
          this.repo.saveSpec({ ...spec, linkedAgentIds, updatedAt: ts });

          this.runtime.assertOpen();
          const turn = this.runtime.startTurn(agent.id, { text: prompt, mentions: [] });
          return { specId: spec.id, agentId: agent.id, turnId: turn.id, mode: cmd.mode };
        }

        // mode === "implement"
        const bundle = buildSpecImplementBundle({
          spec,
          files: handoffFiles,
          ...(cmd.taskKeys !== undefined ? { taskKeys: cmd.taskKeys } : {}),
          instructions: cmd.instructions,
        });

        if (cmd.target === "draft") {
          return {
            specId: spec.id,
            workspaceId: baseWs.id,
            draftPrompt: formatAssignmentPrompt({
              assignmentId: "draft",
              coordinationId: spec.id,
              fromAgentId: "operator",
              depth: 0,
              profile: null,
              suiteName: cmd.suiteName ?? null,
              context: bundle,
            }),
          };
        }

        const launchOnWorkspace = (targetWs: Workspace): CommandResult => {
          const executor = this.pickExecutor(cmd.executor ?? null);
          const isSuite = cmd.target === "suite_dag";
          const suiteSlug = isSuite ? (cmd.suiteName ?? "spec-driven") : null;
          const coordinationId = isSuite ? newId("coord") : spec.coordinationId;
          const settings = this.repo.librarySettings();

          const agent: Agent = {
            id: newId("a"),
            workspaceId: targetWs.id,
            title: `Implement · ${spec.title}`.slice(0, 80),
            executor,
            model: cmd.model ?? null,
            effort: cmd.effort ?? null,
            ...(cmd.serviceTier ? { serviceTier: cmd.serviceTier } : {}),
            permissionMode: cmd.permissionMode ?? "ask",
            scopeFence: {
              kind: "spec",
              specId: spec.id,
              allowCodeWrite: true,
            },
            parentId: null,
            forkOf: null,
            suite: suiteSlug,
            builtinSkills: settings.builtinSkills,
            coordinationId: coordinationId ?? null,
            state: "idle",
            attention: null,
            unread: false,
            archived: false,
            pinned: false,
            nativeRef: null,
            createdAt: ts,
            updatedAt: ts,
          };
          this.repo.saveAgent(agent);

          const resolved = resolveAgentAdoption({
            workspaceId: targetWs.id,
            executor: agent.executor,
            cliVersion: this.cliVersion,
            libraryEntries: this.repo.library(),
            readOnly: agent.permissionMode === "read-only",
            guidanceScenario: "orchestration",
            requiresSpecSkill: true,
            envContext: collectWorkspaceEnvContext(this.repo, this.hostName, targetWs, {
              schedules: this.schedules?.(),
              ...this.envReadiness?.(),
            }),
            suiteName: suiteSlug,
            activeInstructionSetId: settings.activeInstructionSetId,
            resolveRevision: (entryId, rev) => this.repo.libraryEntryRevision(entryId, rev),
            ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
            builtinSkillsPolicy: settings.builtinSkills,
            extraInstructions: `Active Spec: ${spec.id} (${spec.title})\nIMPLEMENTATION ACTIVE: allowCodeWrite=true. Implement the checklist tasks and mark verified items done via \`ramulus spec task check ${spec.id} <task-key> --done\`.`,
            catalog: this.profileCatalog,
            now: ts,
          });
          this.repo.saveLibraryAdoption(agent.id, resolved.adoption);

          const prompt = formatAssignmentPrompt({
            assignmentId: newId("asg"),
            coordinationId: coordinationId ?? spec.id,
            fromAgentId: actor.agentPrincipal?.agentId ?? "operator",
            depth: 0,
            profile: null,
            suiteName: suiteSlug,
            context: bundle,
          });

          this.repo.saveSpec({
            ...spec,
            status: "active",
            workspaceId: spec.workspaceId ?? targetWs.id,
            linkedAgentIds: [...new Set([...spec.linkedAgentIds, agent.id])],
            coordinationId: coordinationId ?? null,
            updatedAt: ts,
          });

          this.runtime.assertOpen();
          const turn = this.runtime.startTurn(agent.id, { text: prompt, mentions: [] });
          return {
            specId: spec.id,
            agentId: agent.id,
            workspaceId: targetWs.id,
            turnId: turn.id,
            ...(coordinationId ? { coordinationId } : {}),
          };
        };

        if (cmd.target === "worktree_agent" && this.worktrees && baseWs.git) {
          const branch = cmd.branch?.trim() || `spec/${spec.slug}`;
          const runCreate = this.worktrees.prepareWorktreeCreate(
            {
              type: "worktree.create",
              commandId: `${cmd.commandId}:wt`,
              sourceWorkspaceId: baseWs.id,
              branch,
              createBranch: true,
              baseRef: null,
              path: null,
              name: `${baseWs.name} · ${spec.slug}`.slice(0, 64),
              projectId: baseWs.projectId,
              grantToCaller: false,
              carryChanges: "none",
              includeUntracked: false,
              runBootstrap: true,
            },
            actor.agentPrincipal?.agentId ?? null,
          );
          return async () => {
            const wtRes = await runCreate();
            const targetWs = (wtRes.workspaceId ? this.repo.workspace(wtRes.workspaceId) : null) ?? baseWs;
            return this.repo.write(() => launchOnWorkspace(targetWs));
          };
        }

        return launchOnWorkspace(baseWs);
      }
    }
  }
}
