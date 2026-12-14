# Spec Architecture

[简体中文](../../zh-CN/architecture/spec.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md) · [Product design](../../../DESIGN.md)

**Spec** is the engineering specification workspace under the Docs group on Ramulus's destination rail. Rather than a standalone Markdown viewer or rigid process form, it forms an Agent-native planning and delivery loop built on **plain-text files as the source of truth, Host indexing and authorization as the authority boundary, and native multi-Agent orchestration plus Git Worktrees as the execution engine**.

- **Generic + enhanced, lightweight, and non-dogmatic:** Mounts any plain Markdown proposal, RFC, or ADR with zero ceremony, while progressively unlocking structured change contracts, inline review comments, a hard Planning Boundary, task-to-Worktree/DAG links, and visual archive merging on demand.
- **Global & Project dual-mode storage:** Natively supports **project in-repo storage** and **global Host-managed storage** (bound to a repo with zero repository mutation, or shared across projects), unified under one index and one UX.

## Engineering loop and boundaries

```mermaid
flowchart LR
    Code["Codebase & Git History"] -->|"Source Anchors & Context"| Spec["Spec (Lightweight Generic + Enhanced Contract)"]
    Spec -->|"Planning Boundary Review -> Approve & Implement"| Exec["Workbench / Orchestration / Worktree"]
    Exec -->|"Commits, Evidence & Agent Reports"| Code
    Exec -->|"Spec Archive & Change Summary"| Archive["Spec Archive & Main Specs"]
```

To avoid overlap with existing Ramulus capabilities, boundaries are explicit:

| Module | Responsibility | Source of truth | Consumers |
| --- | --- | --- | --- |
| **Library › Instructions** | Mandatory behavioral rules and engineering constraints (e.g., `AGENTS.md`) | Library entries / explicit adoption snapshots | Injected into running Agents by configuration |
| **Companion Memory** | Lightweight personal memory of **user preferences, habits, and cross-project notes** | Companion workspace `MEMORY.md` & `memory/*.md` | Companion and user |
| **Spec** | Lifecycle-managed **proposals, behavioral contracts, designs, and task breakdowns** for concrete changes | Project folder or global managed store (Markdown) | Human review/annotation + Agent planning/execution |
| **Plans** | Scheduled recurring and one-shot automations | Host SQLite | Runtime scheduling |

---

## Global & Project dual-mode storage and identity

Every Spec source uses one `KnowledgeSource` model (`domain: "spec"`) where plain-text Markdown/YAML files on disk are always the durable truth.

### Three scopes (`scope`)

| Scope | Physical storage | Binding | Primary use cases |
| --- | --- | --- | --- |
| **`project` (in-repo)** | An explicit subdirectory inside a target `Workspace` (e.g., `docs/specs`, `openspec`, `ramulspec`) | Bound to `workspaceId` (and linked across sibling Worktrees via `repoKey`) | Versioned with code, reviewed in PRs, and shared with a team |
| **`global_bound` (global, repo-bound)** | Host global knowledge root `<dataDir>/knowledge/spec/repos/<repoKey>/<slug>/` (or a user-configured external Git Store) | Weakly bound to `projectId` / `repoKey` / primary `workspaceId` | Author personal Specs for open-source, third-party, or restricted company repos with **100% zero mutation of the target repo** |
| **`global_shared` (global, cross-project)** | Host global knowledge root `<dataDir>/knowledge/spec/global/<slug>/` (or external Git Store) | Independent of any single repo; may explicitly reference multiple `projectIds` / `workspaceIds` | Cross-repo architectural Specs and system-wide engineering RFCs |

### Core storage rules

1. **Git Worktree topology deduplication & working-copy switching:**
   - Reuses `WorkspaceGitTopology` (`repoKey` and `gitCommonDir` in [model.ts](../../../packages/core/src/model.ts)). Multiple Agent Worktrees created from the same Git repository are aggregated under one repository node in the Spec sidebar rather than duplicated.
   - When a Spec change is actively edited or implemented on a specific Worktree branch, a lightweight **Working Copy Switcher** lets the user inspect that Worktree's live files on demand.
2. **Built-in Git snapshots & external Git Store:**
   - The Host-managed global root `<dataDir>/knowledge/` is initialized as a **built-in local Git repository** by default (all Git invocations run with stripped `GIT_*` environment variables).
   - **Safe two-commit boundary (never clobber human edits):** Before any AI-driven write (batch Spec revision or archive), if the target directory contains uncommitted human edits, the Host first creates a local `human checkpoint` commit, then records a structured AI commit after writing (with `Ramulus-Action`, `Ramulus-Source`, and `Ramulus-Agent` trailers). Every AI change gets atomic diff inspection and one-click lossless rollback without fragmenting history on routine human saves.
   - Users may also point the global root to an external local Git repository or attach a standard Git `remote` to the built-in repo for private cloud backup and multi-machine sync.
3. **Multi-Host authority (single-origin authority, zero split-brain):**
   - Strictly follows Ramulus's **Originating Host Authority** and client-side `HostDirectory` aggregation model:
     - **`project` and `global_bound`:** Authoritative Host is always the **target `Workspace`'s Host**, keeping file operations next to the codebase with zero cross-network overhead and zero mutation of the target repo.
     - **`global_shared`:** Authoritative Host is the **Host selected at creation** (Local Host by default on Desktop/local CLI; primary connected Host on Mobile/Web).
   - **Unified client view & scoped cross-Host read-only access:** `HostDirectory` aggregates Spec sources across all connected Hosts using source-qualified identity (`hostId + dataEpoch + id`) with IndexedDB offline caching.
4. **Promote to Project:**
   - Once a `global_bound` Spec draft matures, the user can explicitly promote it into a chosen repository path after previewing the target tree and conflict diff.
5. **Path fencing and optimistic concurrency:**
   - Every file read/write runs through `normalizeRelativePath` and `realpath` containment checks, rejecting `.git`, symlink escapes, and out-of-root paths.
   - Write commands accept an optional `expectedDigest` (`sha256` of the current file). If a human editor and a background Agent edit the same file concurrently, the Host rejects silent overwrites with `conflict` plus the latest digest so the UI can present a mergeable diff.

---

## Shared document foundation: `@ramulus/documents` and rebuildable indexing

Markdown parsing, link extraction, annotation anchoring, and semantic chunking live in `@ramulus/documents` (`@ramulus/spec -> @ramulus/core, @ramulus/documents`).

### Pure capabilities in `@ramulus/documents`

`@ramulus/documents` never touches the filesystem, SQLite, or React:

1. **Lossless frontmatter codec:** Tolerant YAML frontmatter parsing and targeted updates that preserve untouched keys, comments, and body formatting.
2. **Single-source Markdown structure parser:** Emits:
   - Stable heading outline `DocHeading[]` (level, line spans, deterministic slugs);
   - Interactive tasks `DocTask[]` (line number, checked state, title, optional explicit ID such as `[#T1]`);
   - Mermaid fence metadata for static validation and rendering;
   - Accurate CJK/Latin word counts.
3. **Link and source-anchor extraction:**
   - Relative Markdown links (`./foo.md#section`, `../bar.md`) and `[[doc]]` references;
   - **Source evidence anchors (`DocCodeAnchor`):** Recognizes workspace-relative source links with optional line ranges (e.g., `[service.ts#L12-L48](apps/host/src/application/knowledge/service.ts#L12-L48)`) for split-pane code jumps and line verification.
4. **Resilient inline annotation anchoring:**
   - Each comment anchor stores `lineStart`/`lineEnd`, exact selected `quote`, and `prefix`/`suffix` context windows (48 chars each).
   - After minor edits, reattachment runs exact line match → fuzzy quote+context relocation → explicit `orphaned` marking, never silently dropping comments or misattaching them.
5. **Semantic heading chunking:** Splits documents into sections for accurate FTS5 snippets and section-scoped Agent reads (saving tokens).

### Host rebuildable SQLite index

- Uses `better-sqlite3` with **SQLite FTS5 `trigram`** tokenization for instant substring, CJK, and code-identifier search ranked by BM25 across path, title, headings, and body.
- File watchers (`fs.watch` with 250 ms debounce) skip unchanged files via `content_sha256`; the entire index can be deleted and cleanly rebuilt from disk at any time.

---

## Spec architecture: lightweight generic + enhanced workflow

Spec follows one guiding principle: **zero ceremony to start, progressive structure when complexity earns it, never dogmatic templates.**

### Two-tier progressive compatibility

| Tier | Applies to | Minimum file shape | Capabilities |
| --- | --- | --- | --- |
| **L1 · Generic Mode** | Any plain `.md` file inside a mounted directory (RFCs, ADRs, design notes, task briefs) | Any `.md` file | Read, edit, FTS5 search, code jumps, inline comments, Agent revision, direct Agent handoff, Worktree/session linking |
| **L2 · Enhanced Change Mode** | Wizard-created changes or auto-detected structured layouts (`changes/<slug>/`, `specs/<domain>/`, `archive/`, including `openspec/` compatibility) | **Quick Change:** single `changes/<slug>/spec.md`<br>**Structured Change:** optional split into `proposal.md`, `design.md`, delta `specs/<domain>/spec.md`, `tasks.md` | 3-segment view (Changes / Specs / Archive), lightweight lifecycle, task-to-DAG tracking, soft validation lint, visual delta merge on archive |

- **Zero-friction upgrade:** Any generic Markdown file or Quick Change can expand into a Structured Change with one action, creating only the requested companion files.
- **Soft lint, never a creative blocker:** `validate` surfaces actionable suggestions (missing acceptance criteria, unchecked tasks, delta heading mismatches) as a calm checklist without blocking freeform editing.

### Lightweight lifecycle

```mermaid
stateDiagram-v2
    [*] --> draft: Create draft / mount doc
    draft --> review: Request review / add inline comments
    review --> draft: Return for major rewrite
    review --> approved: Explicit human approval
    approved --> implementing: Dispatch Agent / Worktree / Suite
    implementing --> verifying: Tasks completed / reports received
    verifying --> implementing: Changes requested
    verifying --> archived: Merge delta & archive
    draft --> archived: Quick archive (optional)
    draft --> abandoned: Abandon
    review --> abandoned: Abandon
```

- Only `approved` and `archived` require explicit human confirmation; other transitions can be inferred as suggestions from task completion and linked Runs or toggled directly by the user.

### Inline review comments and batch revision loop

1. **Clean repository boundary:** `SpecCommentThread` records live in Host SQLite (keyed by `sourceId + relativePath`), keeping user Markdown files completely free of synthetic HTML comment clutter.
2. **PR-style review:** Selecting any prose, table, or code block in reading mode opens a compact pill to leave an inline comment (`question` / `change_request` / `decision`).
3. **Batch Agent revision:**
   - Click **Revise with Agent (N open comments)**;
   - The Host bundles all open comments with surrounding section context and dispatches a collaborating Agent under the **Planning Boundary**;
   - The Agent updates the target Spec files and posts per-thread resolution notes via `ramulus spec comment reply`;
   - The user inspects the **Revision Diff** and resolves threads individually or in one click.

### Planning Boundary (hard Host authorization fence)

To prevent planning Agents from prematurely editing production code:

- Under Ramulus's unified `permissionMode` authorization model, planning sessions attach an optional `Agent.scopeFence` (`kind: "spec"`):
  - `allowedSourceIds` and `allowedRelativePrefixes` restrict writes strictly to the target Spec or Change folder;
  - `allowCodeWrite: false` pairs with `permissionMode` (and each external executor's native read-only/restricted permission mode) plus Host file-write enforcement so the Agent can **read code and edit the Spec, never mutate source code**.
- Production code changes begin only when a human explicitly triggers **Approve & Implement** (on Desktop, Tablet, or Phone), spawning or binding an implementation Agent or Worktree with execution capabilities.

### Tasks ↔ Agent / Worktree / Orchestration DAG

- **Durable task links:** Spec checklist items bind via `spec_task_links` to concrete `agentId`, `workspaceId` (Worktree), and `coordinationId`/`assignmentId` records.
- **Three dispatch paths** (selected in a `.dlg.wiz` wizard):
  1. **Single Agent:** Run in the current Workspace or an auto-created isolated Git Worktree.
  2. **Orchestration Suite DAG:** Pack the Spec's objective, decisions, constraints, acceptance criteria, and document refs into a reference-first `ContextBundle` (`ContextRef` with `kind: "spec"`), and dispatch to built-in Suites—defaulting to **`spec-driven`** (also supporting `parallel-fanout`, `goal-driven`, and `pipeline`).
  3. **Prefilled NewAgent Draft:** Open a Workbench NewAgent Draft pre-populated with Spec refs for manual tuning before sending.
- **Built-in `spec-driven` Suite (`builtins/suites/spec-driven/`):** Connects ordinary Workbench conversations and Spec implementation dispatches to the same contract-first workflow (`requiresSkills: [ramulus-spec]`). When started from a general conversation, `coordinator` pairs with `researcher` to author and validate a grounded Spec (`ramulus spec create/save/validate/comments`) under the Planning Boundary and pauses at the human approval gate (`spec-approved`, `defaultGate: human` on `builder`) before production edits begin. When launched from an approved Spec via **Approve & Implement → Orchestration Suite DAG**, the Host injects `allowCodeWrite: true` plus approval context so implementation proceeds immediately across isolated sibling worktrees (`parallel-writes-require-worktree`), followed by independent verification (`spec-verified`) and verified task check-off (`ramulus spec task check`).
- **Delta merge and archive:**
  - Before archiving, the Host computes a structured preview diff merging Delta Specs into main Specs alongside linked commits, Worktrees, and Agent reports.
  - On confirmation, archiving runs atomically under idempotent `commandId` semantics.

---

## Full-stack layering, persistence, and contracts

### Package responsibilities

| Package / App | Responsibility |
| --- | --- |
| **`@ramulus/core`** | Schemas for `KnowledgeSource`, `SpecChange`, `SpecCommentThread`, `SpecTaskLink`, `ContextRef` (`spec`), `AgentScopeFence` (`spec`), plus all Command/Event Zod contracts |
| **`@ramulus/documents`** | Pure Markdown/frontmatter/TOC/task/link/CodeAnchor parsing, fuzzy comment reattachment, semantic chunking, and broken-link diagnostics |
| **`@ramulus/spec`** | Spec source discovery (generic + structured), Quick/Structured Change rules, lifecycle inference, soft lint validation, delta merge, and `ContextBundle` assembly |
| **`apps/host`** | Filesystem fencing and watching, SQLite persistence + FTS5 indexing, `KnowledgeService`, HTTP/SSE routes, authorization |
| **`packages/client`** | Typed Query/Command methods, `ResourceCache` + IndexedDB offline projections, incremental SSE patching, optimistic rollback |
| **`apps/cli`** | `ramulus spec` command family via `@ramulus/client` honoring Pinned Agent Mode and exit codes `0–6` |
| **`builtins/` & `packages/profile`** | Unified catalog & loader for built-in Skill (`ramulus-spec`), Profile (`researcher`), Suite (`spec-driven`), and L3 Help Topic (`spec`) |
| **`packages/workbench-ui`** | Full responsive implementation of `destinations/spec.tsx`, building on `KnowledgeMarkdownView`, `SourcePreview`, and `Wizard.tsx` |

### SQLite tables (`apps/host/src/storage/db.ts`)

Separates **authoritative metadata tables** from **rebuildable index tables**:

#### Authoritative metadata tables

- `knowledge_sources (id, domain, scope, host_id, project_id, workspace_id, repo_key, root_path, label, created_at, updated_at, data)`
- `spec_changes (id, source_id, slug, mode, status, segment, rel_path, updated_at, data)`
- `spec_comments (id, source_id, rel_path, change_id, status, created_at, updated_at, data)`
- `spec_task_links (id, source_id, change_id, task_key, updated_at, data)`

#### Rebuildable index tables (derived from disk)

- `doc_entries (id, source_id, rel_path, title, content_sha256, size_bytes, mtime_ms, word_count, indexed_at, data)`
- `doc_links (source_id, from_path, to_raw, to_resolved_path, kind, line, label, broken)`
- `doc_code_anchors (source_id, from_path, target_workspace_id, target_path, line_start, line_end, source_line, label, broken, reason)`
- `doc_fts` (`USING fts5(entry_id UNINDEXED, source_id UNINDEXED, domain UNINDEXED, rel_path, title, headings, body, tokenize='trigram')`)

### Host Commands, Queries, and SSE Events

All writes use idempotent `Command`s carrying client-generated `commandId`s and durable receipt recovery:

| Group | Commands (writes) | Queries (reads) | SSE events |
| --- | --- | --- | --- |
| **Source** | `knowledge.source.mount`, `knowledge.source.update`, `knowledge.source.unmount`, `knowledge.source.promote`, `knowledge.source.reindex`, `knowledge.history.rollback` | `GET /api/knowledge/sources`, `GET /api/knowledge/search`, `GET /api/knowledge/sources/:id/history`, `GET /api/knowledge/sources/:id/promote-preview` | `knowledge.source.upserted`, `knowledge.source.removed`, `doc.index.updated` |
| **Spec** | `spec.change.create`, `spec.change.updateStatus`, `spec.change.upgradeMode`, `spec.doc.save`, `spec.comment.add`, `spec.comment.reply`, `spec.comment.resolve`, `spec.reviseWithAgent`, `spec.task.toggle`, `spec.task.dispatch`, `spec.change.archive` | `GET /api/spec/sources/:id/tree`, `GET /api/spec/changes/:id`, `GET /api/spec/sources/:id/doc`, `GET /api/spec/changes/:id/validate`, `GET /api/spec/changes/:id/archive-preview`, `GET /api/spec/comments` | `spec.change.upserted`, `spec.change.removed`, `spec.comment.upserted`, `spec.task.upserted` |

---

## CLI command family and on-demand Skill

Following [skill-cli-system.md](skill-cli-system.md) and [apps/cli](../../../apps/cli), every CLI command routes through `@ramulus/client` (zero raw `fetch`), registers on the declarative `CommandRegistry`, emits consistent `--json` envelopes, obeys Pinned Agent Mode and exit codes `0–6`, and participates in **Guidance-First Environment Injection** (compact L0 guidance carrying live `activeSpecChangeCount` facts and `O(1)` zero-install discovery via `ramulus-env`, plus `guidanceScenario: "spec"` and hard `spec` `scopeFence` on dedicated Spec review sessions).

- **Session context environment variables:** When dispatching Spec sessions, the Host injects `RAMULUS_SPEC_SOURCE_ID` and `RAMULUS_SPEC_CHANGE_ID` so Agents can omit repetitive ID flags.
- **Operator vs. Agent authority fence:** High-impact commands (`mount`, `unmount`, `promote`, `rollback`, `archive`) are rejected in Pinned Agent Mode (exit code `3`) and reserved for explicit human invocation.

### `ramulus spec` family (`apps/cli/src/commands/spec.ts`)

- **Sources & history:** `sources`, `mount`, `unmount`, `promote`, `history <source-id>`, `rollback <source-id> <commit>`
- **Browse & search:** `list [--source <id>] [--seg changes|specs|archive]`, `show <change-or-path> [--section <slug>]`, `search <query> [--source <id>]`
- **Author & validate:** `create <title-or-slug> [--mode generic|quick|structured] [--source <id>]`, `save <path> --file|- [--expected-digest <sha>]`, `status <change-id> [--set <state>]`, `upgrade <change-id>`, `validate <change-id>`
- **Review & revision:** `comments <change-or-path> [--open]`, `comment add`, `comment reply <thread-id>`, `comment resolve <thread-id>`, `revise <change-id>`
- **Tasks & archive:** `task check <change-id> <task-key> [--done|--undone]`, `task dispatch <change-id>`, `archive-preview <change-id>`, `archive <change-id>`

### Built-in Skill, H3 topic, and Profile integration

- **`ramulus-spec` Skill (`builtins/skills/ramulus-spec/`):** Always available via `ramulus-env` inside Host-private `RAMULUS_SKILLS_DIR`; dedicated Spec inline-revision sessions additionally inject `guidanceScenario: "spec"` + `spec` `scopeFence` Planning Boundary enforcement (`allowCodeWrite: false`).
- **H3 help topic (`builtins/topics/spec.md`):** Powers `ramulus help spec` for on-demand L3 introspection.
- **Built-in Profile (`researcher`):** Read-only code inspection + `spec`-fenced Spec authoring/revision under the Planning Boundary (`nativeSubagentEligible: true`).

---

## Workbench UI/UX and responsive design

All surfaces adhere strictly to [DESIGN.md](../../../DESIGN.md): generous concentric geometry, four-tier translucency, full six-palette light/dark support, calibrated motion tokens, and workflow-matched interaction surfaces.

### Surface selection

| Flow | Surface | Key UX details |
| --- | --- | --- |
| **Mount / create Spec source** | `.dlg.wiz` multi-step wizard (`WizardOptionCard`) | Step 1 chooses between Project in-repo vs Global managed (repo-bound zero-mutation or cross-project shared); Step 2 picks folder or auto-detects structure |
| **Approve & dispatch Spec** | `.dlg.wiz` choice wizard | Visual `WizardOptionCard` options for Single Agent + Worktree, Suite Orchestration DAG, or Prefilled Draft, previewing the exact `ContextBundle` refs |
| **New single page / rename** | `formDialog` | Fast keyboard-first single-field prompt |
| **Archive merge / promote to repo** | Confirmation dialog with Diff preview (`.dlg.wiz`) | Explicit target paths and diff preview before writing to disk |

### Spec three-pane workbench

- **Left sidebar:** Filter bar + **Scope pill (`All` / `Global` / `Project`)** + `Changes | Specs | Archive` segment; grouped into **Global Specs** and **Projects** (`Project → Repo [Worktree-deduplicated] → Items`) with compact task-progress rings and status dots.
- **Center stage (Tier 2 opaque reading surface):** Breadcrumb, scope badge + Working Copy Switcher, status transition pill, `Read | Source | Revision Diff` toggle, and clear primary actions (**Revise with Agent** during review; **Approve & Implement** once approved). Body enhances [KnowledgeMarkdownView.tsx](../../../packages/workbench-ui/src/destinations/knowledge/KnowledgeMarkdownView.tsx) with text-selection annotation pills, soft highlights on commented passages, click-to-split source anchor jumps, and inline Agent/Worktree jump pills beside checklist tasks.
- **Right inspector:** `Files` (change file inventory & soft lint hints), `Comments` (inline thread list + batch handoff to Agent), and `Runs` (linked Agents, Worktrees, Orchestration Graph entry, and archive history).

### Responsive layout and offline resilience

- **Desktop (`1440×900`):** Full dual-docking plus arbitrary splits with Workbench tabs (e.g., Spec beside source code or Agent conversation).
- **Tablet (`820×1180`):** Mutual-exclusion single-docking or frosted slide-over sheets keeping generous reading measure and touch-friendly annotation controls.
- **Phone (`390×844`):** Native Master–Detail stack, capsule toolbar, and draggable `BottomSheet` for files and comments—optimized for reviewing Spec proposals, leaving inline comments, and approving remote Host execution on the go.
- **Weak-network & offline:** Client SDK caches recently opened Spec docs and change metadata in IndexedDB so reading and drafting comments stay responsive offline and reconcile cleanly via `commandId` and `expectedDigest` on reconnect.
