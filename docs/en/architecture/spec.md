# Spec Architecture

[简体中文](../../zh-CN/architecture/spec.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md) · [Product design](../../../DESIGN.md)

**Spec** is the engineering specification workspace on Ramulus's destination rail. It keeps the model intentionally ultra-minimal: **plain Markdown files on disk as the single source of truth, one SQLite table (`specs`) in the Host, full reuse of the Workbench `FileView` and `SelectionHandoffBar`, and native Agent orchestration plus Git Worktrees for implementation and independent verification**.

- **Zero ceremony, practical structure:** Start from a single `spec.md` or a structured 4-file folder (`proposal.md`, `design.md`, `spec.md`, `tasks.md`) with light YAML frontmatter and `- [ ]` task checklists—no OpenSpec delta ceremony, no synthetic comment/index tables, and no built-in Git snapshot store.
- **Two-state lifecycle:** Every Spec is either `active` or `archived`. Archiving and deleting are strictly human-only operations.
- **Project & Global storage unified under `specfs_`:** Supports both **Host-managed storage** (project-bound zero-mutation or global cross-project) and **in-repo storage** (`specs/<slug>/`), all read and edited through Ramulus's unified Workspace file API.

## Engineering loop and boundaries

```mermaid
flowchart LR
    Code["Codebase & Git"] -->|"Context & Code Anchors"| Spec["Spec (Markdown Files + 1 SQLite Table)"]
    Spec -->|"Selection Handoff / Revise (Planning Boundary)"| Spec
    Spec -->|"Implement (Worktree / Agent / Suite)"| Exec["Workbench / Orchestration / Worktree"]
    Exec -->|"Commits & Test Evidence"| Code
    Spec -->|"Verify (Read-Only Reviewer)"| Verify["Task Check-Off & Last Verdict"]
    Verify -->|"Archive (Human)"| Archived["Archived Spec"]
```

To avoid overlap with existing Ramulus capabilities, boundaries remain explicit:

| Module | Responsibility | Source of truth | Consumers |
| --- | --- | --- | --- |
| **Library › Instructions** | Mandatory behavioral rules and engineering constraints (e.g., `AGENTS.md`) | Library entries / adoption snapshots | Injected into running Agents |
| **Companion Memory** | Personal memory of user preferences, habits, and cross-project notes | Companion workspace `memory/*.md` | Companion and user |
| **Spec** | Concrete engineering proposals, designs, acceptance criteria, and task checklists | Disk Markdown (`specs/<slug>/` or `<dataDir>/specs/...`) | Human editing + Agent planning, implementation, and verification |
| **Plans** | Recurring automations and manual runs | Host SQLite | Runtime scheduling |

---

## Single-table data model & storage

Spec uses a single authoritative SQLite table `specs` (`apps/host/src/storage/db.ts`, schema `v32` `consolidate_spec_model`), caching only lightweight queryable metadata (`title`, `status`, `linkedAgentIds`, `coordinationId`, `taskTotal`, `taskDone`, `lastVerify`, `updatedAt`). Disk Markdown files are always the durable truth.

### Scopes and storage kinds

| `scope` | `storageKind` | Physical path | Typical use |
| --- | --- | --- | --- |
| **`project`** | **`managed`** | `<dataDir>/specs/projects/<projectId>/<slug>/` | Project-bound Specs with zero mutation of the target Git repository |
| **`project`** | **`in_repo`** | `<workspacePath>/specs/<slug>/` | Team-shared Specs committed alongside code and visible across sibling Worktrees (`repoKey`) |
| **`global`** | **`managed`** | `<dataDir>/specs/global/<slug>/` | Cross-project architectural RFCs and system-wide engineering notes |

### Unified file layer (`specfs_<specId>`) & automatic sync

- **In-repo Specs** pass the owning `workspaceId` (or a selected sibling Worktree working copy) directly to `FileView` and `/api/workspaces/:id/file`, sharing the Workbench's native file sessions, optimistic concurrency (`expectedVersion`), Mermaid/Markdown preview, and `SelectionHandoffBar`.
- **Managed Specs** (and CLI / fenced Agent edits) route through the virtual workspace identifier `specfs_<specId>` (mirroring `companionfs_<companionId>`), enforced by `specFileSystemRoot` in `apps/host/src/server.ts` with `realpath` containment and single-file escape guards.
- Every file write, creation, rename, or deletion under `specfs_<specId>` or an in-repo Spec directory triggers `syncSpecFromDisk` / `syncInRepoSpecsForWorkspace` inside `invalidateWorkspaceFiles`, immediately refreshing `title`, `taskTotal`, and `taskDone` and broadcasting `spec.upserted` with zero background FTS indexer or manual reindex step.

---

## Lightweight 2-layer validation & independent verification

### Layer 1: 4-rule non-blocking static validation (`GET /api/specs/:id/validate`)

Pure checks in `@ramulus/spec` (`validateSpec`) run on demand directly over disk Markdown without blocking editing:

1. **Non-empty content (`thin_content`):** Warns when combined body word count is under 8 words.
2. **Mermaid syntax (`invalid_mermaid`):** Checks fenced `mermaid` blocks for supported diagram headers, balanced quotes, and disallowed HTML tags.
3. **Links & code anchors (`broken_link`):** Verifies relative Markdown links between Spec files and workspace-relative source code links (e.g., `[service.ts](apps/host/src/application/spec/service.ts#L1-L40)`), including file existence and line-count bounds.
4. **Acceptance & checklist completeness (`missing_acceptance` / `unchecked_tasks`):** Notes when neither an acceptance section nor checklist items exist, and warns when an `archived` Spec still has unchecked tasks.

### Layer 2: One-click independent Reviewer (`spec.dispatch` `mode: "verify"`)

- Clicking **Verify** (or running `ramulus spec dispatch <spec-id> --mode verify`) launches an independent read-only Reviewer Agent (`profile: "reviewer"`, `scopeFence: { kind: "spec", specId, allowCodeWrite: false }`).
- The Reviewer inspects the codebase and test evidence without modifying production code, checks off verified tasks via `ramulus spec task check <spec-id> <task-key> --done`, and records a concise verdict via `ramulus spec verify-record <spec-id> --outcome passed|issues|blocked --summary "..."` directly into `specs.data.lastVerify` (zero extra SQLite tables).

---

## Planning Boundary & dispatch governance

- **Hard Planning Boundary (`AgentScopeFence`):** `revise` and `verify` sessions attach `scopeFence: { kind: "spec", specId, allowCodeWrite: false }`. Host authorization permits reading the workspace and reading/writing only inside `specfs_<specId>`, while rejecting production workspace code edits (`403`).
- **Human-only lifecycle operations:** Archiving (`spec.update` with `status: "archived"`) and deleting (`spec.delete`) are always rejected for `Ramulus-Agent` tokens (`403` / CLI exit code `3`).
- **Three implementation dispatch targets (`mode: "implement"`):**
  1. **Worktree Agent (`worktree_agent`):** Creates an isolated sibling Git Worktree and spawns a coding Agent with `allowCodeWrite: true`.
  2. **Current Workspace Agent (`single_agent`):** Runs a coding Agent directly in the selected Workspace.
  3. **Orchestration Suite (`suite`) / Prefilled Draft (`draft`):** Packs Spec objective, checklists, and `ContextRef` (`kind: "spec"`) into a reference-first `ContextBundle` for the built-in `spec-driven` Suite (or returns a prefilled prompt draft).

---

## Full-stack layering & contracts

| Package / App | Responsibility |
| --- | --- |
| **`@ramulus/core`** | `Spec`, `SpecVerifyRecord`, `SpecFilesResponse`, `SpecValidationReport`, `SpecSearchHit`, `specFsWorkspaceId`, simplified `SpecFence`, 6 `spec.*` commands, and 2 `spec.*` SSE events |
| **`@ramulus/spec`** | Pure Markdown/frontmatter/heading/task/Mermaid/link parser, 2 templates (`standard` / `single`), 4-rule `validateSpec`, and Implement/Verify/Revise prompt builders |
| **`apps/host`** | Single `specs` SQLite table (v31 migration), `SpecService`, 4 read routes (`/api/specs`, `/api/specs/search`, `/api/specs/:id`, `/api/specs/:id/files`, `/api/specs/:id/validate`), and `specfs_<specId>` file fencing + auto-sync |
| **`packages/client`** | `client.specs` typed reads, deferred `specs` snapshot hydration, incremental `spec.upserted`/`spec.removed` SSE reducers, and `specfs_` write gating |
| **`apps/cli`** | Concise `ramulus spec` family (`list`, `show`, `create`, `read`, `save`, `validate`, `task check`, `status`, `dispatch`, `verify-record`, `delete`, `search`) |
| **`builtins/` & `packages/profile`** | Built-in `ramulus-spec` Skill (always discoverable via `ramulus-env`), `spec-driven` Suite, and L0 `activeSpecCount` guidance |
| **`packages/workbench-ui`** | Compact [SpecViews.tsx](../../../packages/workbench-ui/src/destinations/SpecViews.tsx), [spec.tsx](../../../packages/workbench-ui/src/destinations/spec.tsx), and [SpecWizards.tsx](../../../packages/workbench-ui/src/destinations/spec/SpecWizards.tsx) embedding [FileView.tsx](../../../packages/workbench-ui/src/workbench/FileView.tsx) and reusing `SelectionHandoffBar` (with `linkedAgentIds` prioritized) |

### Host Commands, Queries, and SSE Events

| Commands (6) | Queries (5 GET routes) | SSE events (2) |
| --- | --- | --- |
| `spec.create`, `spec.update`, `spec.delete`, `spec.task.toggle`, `spec.dispatch`, `spec.verify.record` | `GET /api/specs`, `GET /api/specs/search`, `GET /api/specs/:id`, `GET /api/specs/:id/files`, `GET /api/specs/:id/validate` | `spec.upserted`, `spec.removed` |

---

## Workbench UI/UX and responsive layout

All surfaces follow [DESIGN.md](../../../DESIGN.md) and align empty states visually with Plans:

- With no Specs, the stage offers **New Spec**. The sidebar keeps a compact shortcut. Once Specs exist, the sidebar groups them by project or global scope, with search, scope and status filters, task counts and verification dots. An empty filter result offers **Clear filter**. A Spec directory without Markdown files offers **Add Markdown file**.
- On phones, the list opens in the stage when no Spec is selected. Tap a title to read the Spec, then tap the title above the document to switch Specs.
- **Center stage:** Single compact Spec header (title, `Active`/`Archived` status badge, Working Copy Switcher for in-repo Worktrees, primary **Implement**, secondary **Verify**, and `⋯` menu for Revise, Archive/Restore, and Delete) directly above embedded `<FileView>` (`embedded.headerLeading` renders the Spec file tabs `proposal.md · design.md · spec.md · tasks.md` + `+` new file inline in the preview/source bar with no duplicate path bar). Selecting any passage opens `SelectionHandoffBar` with linked Spec Agents pinned first.
- **Right inspector:** Two focused tabs — **Checks** (4-rule static validation list + last independent verification verdict + one-click Verify / Run Checks) and **Agents** (linked Revise, Implement, and Verify Agents with direct jump).
- **Responsive across Desktop (`1440×900`), Landscape Tablet (`1024×640` / `860×640`), Portrait Tablet (`820×1180`), and Phone (`390×844`):** Secondary actions fold smoothly into `⋯` on narrow widths while keeping reading, editing, validation, and dispatch reachable.
