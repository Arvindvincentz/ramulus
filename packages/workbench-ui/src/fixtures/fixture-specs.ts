// Synthetic Spec fixtures for offline Workbench UI previews & Vitest suites.
// Uses the minimal 1-table `Spec` model and serves Markdown files through `specfs_<specId>`.
import type { SpecsClient } from "@ramulus/client";
import {
  type Agent,
  type Command,
  type HostEvent,
  type Spec,
  type SpecFileInfo,
  type SpecFileRole,
  type SpecFilesResponse,
  type SpecSearchHit,
  type SpecValidationIssue,
  type SpecValidationReport,
  specFsWorkspaceId,
  type Workspace,
} from "@ramulus/core";

import type { FixtureFile } from "./fixture-data.ts";

function markdownFile({ path, text }: Pick<FixtureFile, "path" | "text">): FixtureFile {
  return { path, text, size: new TextEncoder().encode(text ?? "").byteLength };
}

interface SpecHostStateRef {
  workspaces: Workspace[];
  agents: Agent[];
}

function countTasks(text: string): { total: number; done: number } {
  let total = 0;
  let done = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*[-*+]\s+\[([ xX])\]\s+/.exec(line);
    if (m) {
      total++;
      if ((m[1] ?? "").toLowerCase() === "x") done++;
    }
  }
  return { total, done };
}

function classifyRole(relPath: string): SpecFileRole {
  const base = relPath.split("/").pop()?.toLowerCase() ?? "";
  if (base === "proposal.md") return "proposal";
  if (base === "design.md") return "design";
  if (base === "spec.md" || base === "readme.md") return "spec";
  if (base === "tasks.md") return "tasks";
  return "other";
}

function extractTitle(text: string, fallback: string): string {
  const fm = /^---\r?\n[\s\S]*?title:\s*["']?([^"'\r\n]+)["']?[\s\S]*?\r?\n---/.exec(text);
  if (fm?.[1]?.trim()) return fm[1].trim();
  const h1 = /^#\s+(.+)$/m.exec(text);
  return h1?.[1]?.trim() || fallback;
}

function slugify(input: string): string {
  return (
    input
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\s_-]+/g, "")
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 64) || "spec"
  );
}

type FixtureEmitEvent = HostEvent extends infer E ? (E extends { seq: number } ? Omit<E, "seq"> : never) : never;

export function createFixtureSpecs(
  state: SpecHostStateRef,
  emit: (event: FixtureEmitEvent) => void,
  uid: (prefix: string) => string,
  wait: (ms?: number) => Promise<void>,
) {
  const now = Date.now();
  const primaryWs = state.workspaces[0] ?? null;

  const specFiles = new Map<string, FixtureFile[]>([
    [
      "spc-auth-refresh",
      [
        {
          path: "proposal.md",
          text: `---
title: "Unified Token Refresh & Session Continuity"
status: active
---

# Unified Token Refresh & Session Continuity

## Problem & Motivation

Device grants and browser sessions should rotate seamlessly without interrupting active Agent streams.

## Scope

- In scope: rolling token rotation, SSE cursor continuity, and multi-device revocation.
- Out of scope: changing initial pairing QR protocol.
`,
        },
        {
          path: "design.md",
          text: `# Design: Unified Token Refresh

## Architecture

\`\`\`mermaid
flowchart LR
  C["Workbench Client"] --> H["Host Auth Gate"]
  H --> DB["SQLite device_grants"]
  H --> SSE["SSE Reconnect"]
\`\`\`

## Key Decisions

- Keep refresh atomic inside SQLite transactions.
- Preserve existing SSE cursors across silent token refreshes.
`,
        },
        {
          path: "spec.md",
          text: `# Specification

## Acceptance Criteria

- Rotating a token preserves active SSE subscriptions without dropping events.
- Revoked devices disconnect immediately with HTTP 401.
`,
        },
        {
          path: "tasks.md",
          text: `# Tasks

- [x] [#T1] Add atomic grant rotation command
- [x] [#T2] Revalidate SSE token on reconnect
- [ ] [#T3] Add integration test for concurrent refresh
`,
        },
      ].map(markdownFile),
    ],
    [
      "spc-design-system",
      [
        {
          path: "spec.md",
          text: `---
title: "Workbench Generous-Radius Design System"
status: active
---

# Workbench Generous-Radius Design System

## Objective

Keep pill controls, round icon buttons, and concentric container radii consistent across Desktop, Tablet, and Phone.

## Acceptance Criteria

- [x] [#T1] Audit all modal and wizard surfaces for concentric radius tokens
- [x] [#T2] Verify landscape tablet touch targets meet coarse-pointer minimums
`,
        },
      ].map(markdownFile),
    ],
  ]);

  const specs: Spec[] = [
    {
      id: "spc-auth-refresh",
      scope: "project",
      projectId: primaryWs?.projectId ?? null,
      workspaceId: primaryWs?.id ?? null,
      repoKey: primaryWs?.git?.repoKey ?? null,
      storageKind: "managed",
      rootPath: "~/.ramulus/specs/projects/ramulus/auth-refresh",
      slug: "auth-refresh",
      title: "Unified Token Refresh & Session Continuity",
      status: "active",
      linkedAgentIds: state.agents[0] ? [state.agents[0].id] : [],
      coordinationId: null,
      taskTotal: 3,
      taskDone: 2,
      lastVerify: null,
      updatedAt: now - 15 * 60_000,
    },
    {
      id: "spc-design-system",
      scope: "global",
      projectId: null,
      workspaceId: null,
      repoKey: null,
      storageKind: "managed",
      rootPath: "~/.ramulus/specs/global/design-system",
      slug: "design-system",
      title: "Workbench Generous-Radius Design System",
      status: "active",
      linkedAgentIds: [],
      coordinationId: null,
      taskTotal: 2,
      taskDone: 2,
      lastVerify: {
        outcome: "passed",
        summary: "Verified concentric tokens and 1024x640 / 390x844 viewports with zero clipping.",
        agentId: state.agents[0]?.id ?? null,
        verifiedAt: now - 5 * 60_000,
      },
      updatedAt: now - 5 * 60_000,
    },
  ];

  const syncCounts = (spec: Spec) => {
    const files = specFiles.get(spec.id) ?? [];
    let total = 0;
    let done = 0;
    for (const f of files) {
      if (f.text) {
        const c = countTasks(f.text);
        total += c.total;
        done += c.done;
      }
    }
    spec.taskTotal = total;
    spec.taskDone = done;
    spec.updatedAt = Date.now();
  };

  const getFilesForSpecId = (specId: string): FixtureFile[] => {
    let list = specFiles.get(specId);
    if (!list) {
      list = [];
      specFiles.set(specId, list);
    }
    return list;
  };

  const setFilesForSpecId = (specId: string, next: FixtureFile[]) => {
    specFiles.set(specId, next);
    const sp = specs.find((s) => s.id === specId);
    if (sp) {
      syncCounts(sp);
      emit({ type: "spec.upserted", spec: structuredClone(sp) });
    }
  };

  const client: SpecsClient = {
    async list() {
      await wait(10);
      return structuredClone(specs);
    },
    async get(specId) {
      await wait(10);
      const sp = specs.find((s) => s.id === specId);
      if (!sp) throw new Error(`Spec not found: ${specId}`);
      return structuredClone(sp);
    },
    async files(specId): Promise<SpecFilesResponse> {
      await wait(15);
      const sp = specs.find((s) => s.id === specId);
      if (!sp) throw new Error(`Spec not found: ${specId}`);
      const list = getFilesForSpecId(specId);
      const infos: SpecFileInfo[] = list
        .filter((f) => f.kind !== "dir")
        .map((f) => {
          const text = f.text ?? "";
          const c = countTasks(text);
          return {
            relPath: f.path,
            role: classifyRole(f.path),
            title: extractTitle(text, f.path),
            sizeBytes: f.size,
            taskTotal: c.total,
            taskDone: c.done,
          };
        });
      return {
        spec: structuredClone(sp),
        fileWorkspaceId: specFsWorkspaceId(sp.id),
        basePath: "",
        singleFile: false,
        files: infos,
        workingCopies: [],
      };
    },
    async validate(specId): Promise<SpecValidationReport> {
      await wait(15);
      const sp = specs.find((s) => s.id === specId);
      if (!sp) throw new Error(`Spec not found: ${specId}`);
      const list = getFilesForSpecId(specId);
      const issues: SpecValidationIssue[] = [];
      let total = 0;
      let done = 0;
      let words = 0;
      for (const f of list) {
        const text = f.text ?? "";
        const c = countTasks(text);
        total += c.total;
        done += c.done;
        words += text.trim().split(/\s+/).filter(Boolean).length;
      }
      if (words < 8) {
        issues.push({
          severity: "warning",
          code: "thin_content",
          relPath: list[0]?.path ?? null,
          line: 1,
          message: "Spec content is very short.",
        });
      }
      if (sp.status === "archived" && total > 0 && done < total) {
        issues.push({
          severity: "warning",
          code: "unchecked_tasks",
          relPath: null,
          line: null,
          message: `${total - done} of ${total} checklist task(s) are still unchecked.`,
        });
      }
      return {
        specId: sp.id,
        ok: issues.every((i) => i.severity !== "warning"),
        issues,
        taskTotal: total,
        taskDone: done,
      };
    },
    async search(query, opts): Promise<SpecSearchHit[]> {
      await wait(15);
      const needle = query.trim().toLowerCase();
      if (!needle) return [];
      const hits: SpecSearchHit[] = [];
      for (const sp of specs) {
        if (opts?.scope && sp.scope !== opts.scope) continue;
        for (const f of getFilesForSpecId(sp.id)) {
          const lines = (f.text ?? "").split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if ((lines[i] ?? "").toLowerCase().includes(needle)) {
              hits.push({
                specId: sp.id,
                specTitle: sp.title,
                scope: sp.scope,
                relPath: f.path,
                line: i + 1,
                snippet: (lines[i] ?? "").trim().slice(0, 180),
              });
              if (hits.length >= (opts?.limit ?? 30)) return hits;
            }
          }
        }
      }
      return hits;
    },
  };

  const handleCommand = (cmd: Command): Record<string, string> | null | undefined => {
    switch (cmd.type) {
      case "spec.create": {
        const id = uid("spc");
        const slug = slugify(cmd.slug || cmd.title);
        const files =
          cmd.template === "single"
            ? [
                {
                  path: "spec.md",
                  text:
                    cmd.initialContent ??
                    `---\ntitle: "${cmd.title}"\nstatus: active\n---\n\n# ${cmd.title}\n\n## Objective\n\n${cmd.summary || "Describe the goal."}\n\n## Acceptance Criteria\n\n- [ ] [#T1] Verify implementation\n`,
                },
              ]
            : [
                {
                  path: "proposal.md",
                  text: `---\ntitle: "${cmd.title}"\nstatus: active\n---\n\n# Proposal: ${cmd.title}\n\n${cmd.summary || "Describe the problem and scope."}\n`,
                },
                { path: "design.md", text: `# Design: ${cmd.title}\n\n## Architecture\n\nOutline the design.\n` },
                {
                  path: "spec.md",
                  text: `# Specification: ${cmd.title}\n\n## Acceptance Criteria\n\n- Define checks.\n`,
                },
                { path: "tasks.md", text: `# Tasks: ${cmd.title}\n\n- [ ] [#T1] Implement & verify\n` },
              ];
        specFiles.set(id, files.map(markdownFile));
        const ws = cmd.workspaceId ? state.workspaces.find((w) => w.id === cmd.workspaceId) : null;
        const spec: Spec = {
          id,
          scope: cmd.scope,
          projectId: cmd.scope === "global" ? null : (cmd.projectId ?? ws?.projectId ?? null),
          workspaceId: cmd.scope === "global" ? null : (ws?.id ?? null),
          repoKey: cmd.scope === "global" ? null : (ws?.git?.repoKey ?? null),
          storageKind: cmd.scope === "global" ? "managed" : cmd.storageKind,
          rootPath:
            cmd.storageKind === "in_repo" && ws
              ? `${ws.path}/${cmd.inRepoSubPath || "specs"}/${slug}`
              : `~/.ramulus/specs/${cmd.scope}/${slug}`,
          slug,
          title: cmd.title,
          status: "active",
          linkedAgentIds: [],
          coordinationId: null,
          taskTotal: 1,
          taskDone: 0,
          lastVerify: null,
          updatedAt: Date.now(),
        };
        syncCounts(spec);
        specs.unshift(spec);
        emit({ type: "spec.upserted", spec: structuredClone(spec) });
        return { specId: id, rootPath: spec.rootPath, primaryFile: files[0]?.path ?? "spec.md" };
      }
      case "spec.update": {
        const sp = specs.find((s) => s.id === cmd.specId);
        if (!sp) return null;
        if (cmd.title !== undefined) sp.title = cmd.title;
        if (cmd.status !== undefined) sp.status = cmd.status;
        if (cmd.workspaceId !== undefined) sp.workspaceId = cmd.workspaceId;
        if (cmd.projectId !== undefined) sp.projectId = cmd.projectId;
        sp.updatedAt = Date.now();
        emit({ type: "spec.upserted", spec: structuredClone(sp) });
        return { specId: sp.id, status: sp.status };
      }
      case "spec.delete": {
        const idx = specs.findIndex((s) => s.id === cmd.specId);
        if (idx >= 0) {
          specs.splice(idx, 1);
          specFiles.delete(cmd.specId);
          emit({ type: "spec.removed", specId: cmd.specId });
        }
        return { specId: cmd.specId };
      }
      case "spec.task.toggle": {
        const sp = specs.find((s) => s.id === cmd.specId);
        if (!sp) return null;
        for (const f of getFilesForSpecId(sp.id)) {
          if (!f.text) continue;
          const lines = f.text.split(/\r?\n/);
          const idx = lines.findIndex((l) => l.includes(`[#${cmd.taskKey}]`));
          if (idx >= 0) {
            lines[idx] = (lines[idx] ?? "").replace(/^(\s*[-*+]\s+\[)[ xX](\])/, `$1${cmd.checked ? "x" : " "}$2`);
            f.text = lines.join("\n");
            break;
          }
        }
        syncCounts(sp);
        emit({ type: "spec.upserted", spec: structuredClone(sp) });
        return { specId: sp.id, taskKey: cmd.taskKey, checked: String(cmd.checked) };
      }
      case "spec.verify.record": {
        const sp = specs.find((s) => s.id === cmd.specId);
        if (!sp) return null;
        sp.lastVerify = {
          outcome: cmd.outcome,
          summary: cmd.summary,
          agentId: state.agents[0]?.id ?? null,
          verifiedAt: Date.now(),
        };
        sp.updatedAt = Date.now();
        emit({ type: "spec.upserted", spec: structuredClone(sp) });
        return { specId: sp.id, outcome: cmd.outcome };
      }
      case "spec.dispatch": {
        const sp = specs.find((s) => s.id === cmd.specId);
        if (!sp) return null;
        if (cmd.mode === "implement" && cmd.target === "draft") {
          return { specId: sp.id, draftPrompt: `Implement Spec: ${sp.title}` };
        }
        const linked = state.agents[0]?.id;
        if (linked && !sp.linkedAgentIds.includes(linked)) {
          sp.linkedAgentIds.push(linked);
          sp.updatedAt = Date.now();
          emit({ type: "spec.upserted", spec: structuredClone(sp) });
        }
        return { specId: sp.id, ...(linked ? { agentId: linked } : {}), mode: cmd.mode };
      }
      default:
        return undefined;
    }
  };

  return {
    specs,
    client,
    handleCommand,
    getFilesForSpecId,
    setFilesForSpecId,
  };
}
