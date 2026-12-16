# Multi-Source Project Import, Multi-Level Worktree Transfer & Delivery, and Cross-Host Agent Workflows

[简体中文](../../zh-CN/architecture/project-worktree-workflows.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md) · [Product design](../../../DESIGN.md) · [Work model](../product/work-model.md) · [Skill + CLI & orchestration](skill-cli-system.md) · [Conversation fork and context carry](fork-and-context-carry.md)

This document specifies Ramulus's end-to-end product interaction and engineering architecture spanning **Multi-Source & Cross-Host Projects (local multi-folder / root-folder scan / GitHub clone / `CompositeProject` federation) → Multi-Level Git Worktree Trees (stacked sub-worktrees) → Agent Transfer & Cross-Tree / Cross-Host Orchestration → CLI & Built-in Skills → Worktree Delivery Hub (Sync / Diff / Merge / Push & Create PR / Clean Up)**.

It establishes six core goals:

1. **Make Project a genuine multi-source, cross-Host container**: A single Project natively mixes multiple local folders, scanned umbrella root subdirectories, cloned GitHub / Git repositories, and newly initialized directories—and unifies the same logical Project across multiple Hosts (macOS / Linux / servers) through `CompositeProject`; sibling Workspaces in the same Project on a Host are visible and collaborative for Agents by default.
2. **Support multi-level Worktree trees (sub-worktrees / stacked branches) with "Transfer" as the primary Main → Worktree mental model**: Deriving a worktree from Main or a sub-worktree from another worktree preserves and renders full `originWorkspaceId` lineage end to end; one cohesive flow handles creating the worktree (optionally copying or moving dirty changes), carrying conversation context into the new session, running smooth trusted Bootstrap setup, and safely reparenting child worktrees when an intermediate parent is removed.
3. **Deliver live cross-worktree presence and supervision**: Emit real Host-authored `worktree_op` conversation cards and fold duplicate raw CLI bash rows; retain independent workspace Tab groups while defaulting cross-tree opens to **Open Beside** split panes on wide viewports with clear branch/worktree and Host identity; unify cross-tree lineage, live progress, and inline approval/question escalation.
4. **Make Cross-Host `CompositeProject` organization and cross-Host scheduling first-class across Desktop, Tablet, and Phone**: Fix `HostDirectory` cross-Host routing/scoping bugs and standalone `PeerHost` filtering, complete remote `AgentReport` / approval / stop / retry reverse synchronization, support remote worktree creation during delegation, surface live Host capacity & `scheduling/recommend`, and unify multi-Host navigation across all viewports.
5. **Complete the Worktree Delivery Hub**: Provide a unified UI + CLI closeout loop covering `Sync Base`, `Check Conflicts & Diff` (parent worktree, primary, or arbitrary sibling), `Merge`, `Push & Create PR` (with 3-minute TTL low-frequency background refresh), `Clean Up`, and `Adopt`, reinforced by airtight Host cleanup blockers, PTY terminal teardown, and startup crash recovery.
6. **Treat Agents as first-class CLI users**: Uphold Guidance-First and minimal hard-redline authorization, close real privilege and attenuation bypasses, reconcile every built-in Skill/CLI drift, and upgrade to command-scoped declarative flag validation, compound verbs, and canonical `--quiet` entity IDs.

---

## 1. Locked Product Decisions and Core Invariants

### 1.1 All Locked Owner Decisions

| Dimension | Locked Choice | Concrete Design Constraint |
| :--- | :--- | :--- |
| **Cross-worktree Tab organization** | Keep independent `workbench@<ws>` Tab groups; default cross-tree navigation to **Open Beside** split on wide viewports | Preserve Main Checkout's open tabs; display clear worktree/branch and (when multi-Host) Host identity on `agent:` tabs and split panes. |
| **Main → Worktree primary mental model** | **Transfer / Continue** in the new worktree | Create the worktree and continue conversation context (plus optional dirty changes) as an independent session there while leaving a clickable transfer milestone in Main; retain explicit `delegate --new-worktree` for coordinator fan-out. |
| **Worktree worker write boundary** | **No heavy artificial write fences** (Guidance-First) | Retain repo-family / same-Project visibility and guide focus through L0 + Skill guidance; fix only real security, visibility, and attenuation bugs. |
| **Worktree Delivery scope** | **Local Git closeout + Push & Create PR** together | One delivery surface covers `Sync / Diff / Check Conflicts / Merge / Push & Create PR / Clean Up`; use native `gh pr create` when ready, falling back cleanly to official Compare/Create PR URLs. |
| **PR status refresh cadence** | **On-demand immediate + low-frequency background refresh (3-minute TTL)** | Refresh immediately on Delivery open, `push`, `pr create`, or manual reload; while window is focused & live, coalesce a single batched 3-minute TTL check per repo for worktrees with upstream tracking or active PRs. |
| **Worktree Bootstrap trust boundary** | **Relaxed & smooth (auto-detect + workspace trust)** | Auto-detect local ignored files (`.env*`) and common setup conventions or optional `.ramulus/worktree.json`; support a Project/Workspace "Trust & auto-run bootstrap" setting (re-prompting only when script checksum changes) and let interactive workspace Agents trigger trusted bootstrap with transparent `worktree_op` card visibility. |
| **Multi-level sub-worktrees** | **Full recursive multi-level Worktree trees (stacked worktrees)** | Preserve recursive `originWorkspaceId` lineage; default Diff / Sync / Merge / PR targets to parent worktree (`baseRef`) with 1-click toggle to `main`; safely reparent children when an intermediate parent is merged/removed. |
| **Multi-source & Cross-Host Projects** | **Comprehensive in this Spec**: local multi-folder / root scan / GitHub clone + **Cross-Host `CompositeProject` unification & full cross-Host scheduling UX** | Sidebar supports `By Project (Cross-Host)` / `By Host` toggle; `ProjectDetail`, `Crumb`, pickers, `GraphView`, and Mobile share complete multi-Host clarity and scheduling visibility. |

### 1.2 Core Architectural Invariants

1. **Host single authority and durable receipts**: Every registration, two-phase Worktree op, cross-Host dispatch, Agent transfer/fork, Git remote action, and cleanup goes through `@ramulus/client` → Host transactions and receipts; lost responses always retain `commandId` for recovery/reconciliation.
2. **Native first, honest fallback**: Cross-worktree fork/transfer reuses `ForkResolver` ([fork-and-context-carry.md](fork-and-context-carry.md))—using native cross-directory fork only for verified `cwd`-portable executors, honestly falling back to `context_carry` (`CarriedContextCard`) for `cwd`-bound runtimes (Claude Code, Pi, etc.); PR creation uses `gh` natively when authenticated and falls back transparently to Push + Compare URL otherwise.
3. **Zero silent data loss on dirty-change carry**: `carryChanges: "move"` strictly follows `read-only snapshot → apply & verify in target worktree → clean source tree`; any failure leaves the source tree untouched.
4. **Zero active-work destruction & safe sub-worktree reparenting**: Both `worktree.remove` and `worktree.merge --delete-source` enforce full `getWorkspaceArchiveBlocker` checks; when an intermediate worktree still has unarchived child worktrees, enforce explicit reparenting to the grandparent (never leaving dangling `originWorkspaceId` links); on removal, atomically archive Agents, revoke session tokens, and close all PTY terminals in that directory.
5. **Explicit zero-trust cross-Host boundaries**: Cross-Host dispatch preserves explicit operator-approved `PeerHost` / paired authorization and monotonic `allowedPeerHostIds` attenuation—improving discoverability and automation without introducing transitive trust.
6. **Unified visual craft, fluid motion & responsive parity**: Every wizard, delivery bar, and multi-Host surface honors [DESIGN.md](../../../DESIGN.md) concentric geometry, four-tier translucency, `.dlg.wiz` grammar, and calibrated motion tokens—animating GPU-composited `transform`/`opacity` properties only for jank-free smoothness across Desktop (`1440×900`), Tablet (`820×1180`), and Phone (`390×844`).
7. **Local-first performance & zero redundant round trips**: Every new telemetry and federation view shares deduplicated `@ramulus/client` projections, avoids N+1 subprocesses/requests and unrelated tree re-renders during streaming token deltas, preserves virtualized diffs/lists, and meets measurable latency/request budgets.

### 1.3 UI/UX Craft, Motion Smoothness & Performance Engineering Standards

1. **Calibrated motion & jank prevention**:
   - Reuse Workbench motion tokens (`--motion-feedback: 120ms`, `--motion-surface: 180ms`, `--motion-overlay: 220ms`, `--ease-standard` / `--ease-expo` / `--ease-spring`); never invent ad-hoc timings or abrupt linear jumps;
   - Animate wizard step transitions, worktree subtree collapse/expand, arrival pulses, **Open Beside** pane settles, delivery bar state transitions, and mobile `BottomSheet` gestures exclusively via GPU-composited `transform`/`opacity`, honoring `isShellResizing()` during drags to avoid layout thrash;
   - Degrade cleanly under `prefers-reduced-motion` (instant settles) and `prefers-reduced-transparency` (solid opaque surfaces with zero `backdrop-filter` passes); verify opening, closing, and rapidly interrupted transitions remain flicker-free.
2. **At-a-glance clarity without visual noise**:
   - Keep default density calm and progressive: branch pills, `↳ parentBranch` stacked tags, `↑3 · 2M` telemetry, Host status dots, and load bars use tabular numerals (`.num`) and compact capsules without badge clutter or restless loops;
   - Preserve concentric corner geometry (`outer = inner + inset`) and four-tier glass contrast across all six palettes in both Light and Dark appearances.
3. **Client & Host performance budgets**:
   - **Render isolation**: Memoize `buildWorktreeForest`, `resolveAgentLineage`, and `buildCompositeProjects` over narrow structural slices so high-frequency streaming agent token updates never recompute or re-render Sidebar worktree trees or `ProjectDetail`;
   - **Coalesced requests & bounded subprocesses**: Deduplicate Repo-Family worktree & PR reads in `@ramulus/client` (batched 3-minute TTL `gh pr list` per repo, 30s throttled `refreshCapacity()`), eliminating N+1 Git/`gh` spawns;
   - **Bounded I/O & virtualization**: Keep `POST /api/host/fs/scan` strictly bounded (`maxDepth <= 2`, 300 entries, 3s timeout), keep `RamulusEnvContext` pure `O(1)` in-RAM, and preserve virtualized scrolling across diffs and large lists.

---

## 2. End-to-End Architecture Overview

```mermaid
flowchart TD
    Import["Multi-Source Import Wizard (.dlg.wiz)\nLocal Multi-Pick · Root Scan · GitHub Clone · New Folder · Target Host"] --> CompProj["CompositeProject (Cross-Host Federation)\nOne Logical Project Spanning macOS / Linux / Server"]

    CompProj --> Tree["Multi-Level Workspace & Worktree Tree\nMultiple Git Repos + Stacked Sub-Worktrees (main -> feat -> sub-feat) + Non-Git Folders"]

    Tree --> Start{"Start & Transfer"}
    Start -->|"NewAgent Toggle"| DraftWT["Atomic Create Worktree + Bootstrap + First Turn"]
    Start -->|"Mid-Thread / Changes / CLI"| Transfer["Transfer to New Worktree (worktree.transfer)\nOptional copy/move Dirty Changes + Fork/Carry"]
    Start -->|"Local or Cross-Host Orchestration"| Delegate["Delegate Worker\nLocal delegate --new-worktree\nCross-Host delegate --host peer --new-worktree"]

    DraftWT --> ActiveWT["Target Worktree / Remote Host Session"]
    Transfer --> ActiveWT
    Delegate --> ActiveWT

    ActiveWT --> Presence["Live Presence & Supervision\nHost-Emitted worktree_op Cards · CLI Row Dedup\nDelegationCard Live Stream + Remote Report & Approval Sync\nIndependent Tab Groups + Open Beside + Branch/Host Badges"]

    Presence --> Delivery["Worktree Delivery Hub (Stacked-Base Aware)\nSync Base · Diff & Conflicts · Merge · Push & PR (3m TTL) · Clean Up"]
    Delivery --> Cleanup["Safe Clean Up & Sub-Worktree Reparenting\nBlocker Guard · Reparent Children · Archive Agents · Close PTYs · Reclaim Tabs"]
```

---

## 3. Domain Model, Authorization & Multi-Folder Semantics (`@ramulus/core` · `apps/host` · `@ramulus/client`)

### 3.1 Same-Project Multi-Folder Visibility & Core Auth/Routing Fixes

| Area | Current Gap | Target Specification |
| :--- | :--- | :--- |
| **Project & cross-project visibility** | `workspaceVisible()` in `apps/host/src/application/agents/access.ts` originally checked only the own workspace and `gitCommonDir` sibling worktrees, hiding sibling repos inside the same Project and blocking cross-project management/spawning. | Derive live `AgentPrincipal` visibility from the single-source `isAgentWorkspaceVisibleInScope()` helper shared by `AgentAccessService`, `BrowserCoordinator`, and `ComputerCoordinator`: allow the own workspace, sibling worktrees sharing `gitCommonDir`, and non-archived workspaces in permitted non-personal Projects governed by Host `PermissionPrefs.agentProjectScope` (`"all_projects"` default / `smooth` / `unrestricted`, or `"current_project"` / `safe`). Empty visible Projects appear in snapshots, `ActorContext`, and worktree discovery immediately; `Personal` Projects, `scopeFence` (`spec` without `allowCodeWrite`), and Companion grants remain explicitly scoped. |
| **Cross-folder delegation scope** | `DelegationScope` (`packages/core/src/skills.ts`) lacks a same-Project cross-folder scope. | Extend to `"same-workspace" \| "sibling-worktree" \| "project-workspace" \| "cross-host"`: shared `gitCommonDir` yields `sibling-worktree`; distinct folders/repos in the same Project yield `project-workspace`. |
| **L0 `RamulusEnvContext` enrichment** | `skills-meta.ts` / `env-context.ts` expose only `siblingWorktreeCount`. | Add zero-I/O in-RAM `projectName`, `projectWorkspaceCount`, `originWorkspaceName`, `worktreeDepth`, and `baseRef`; render compactly in `buildL0Bootstrap()` within the strict `<= 350` token cap. |
| **`agent.create` attenuation bypass fix** | `dispatch.ts` attenuated only when `command.parentId` was set; cross-workspace `agent.create` with `parentId: null` spawned an unattenuated depth-0 session. | Pass `callerPrincipal` into `dispatchWork`; any Agent-token `agent.create` always attenuates monotonically from `callerPrincipal` (`permissionMode` non-escalation and `allowedPeerHostIds` intersection) even when `parentId` is `null`. |
| **`agent.handoff` / `worktree.adopt` / `reconcile` guards** | Missing `workspaceVisible` / `agentVisible` / spawn & control checks. | Require `!readOnly` + non-domain-fenced spawn permission (`canSpawnChild`) + `workspaceVisible` when `agent.handoff` spawns a new Agent, and `canControlAgent` + `agentVisible` when targeting an existing Agent; enforce `workspaceVisible(sourceWorkspaceId)` on `worktree.adopt` and operation workspace ownership on `worktree.reconcile`. |
| **HTTP route regex fix** | End-anchored route matching in `access.ts` rejected `POST /files/create\|rename` and `/changes/stage\|unstage\|discard\|commit` with `403`. | Explicitly match `files(/create\|/rename)?`, `changes(/stage\|/unstage\|/discard\|/commit)?`, and `git/(branches\|fetch\|push\|pr\|pr-status)` with matching read/write `permissionMode` checks. |
| **All 4 `HostDirectory` cross-Host routing & scoping bugs** | `packages/client/src/host-directory.ts`: (1) `project()` omits `<source>~` scoping on `ws.originWorkspaceId`, `agent.coordinationId`, and `agent.assignmentId`; (2) `ownerKeys` puts `targetWorkspaceId` before `fromAgentId`, misrouting cross-Host `agent.delegate` to the remote Host with `400 cross_host_resource`; (3) `assignment.apply` ignores per-node `nodes[i].targetHostId`, always throwing `400 cross_host_resource` on cross-Host DAGs; (4) `scopeReceipt()` prefixes `agentId` with the originating source instead of `targetHostId`, and unpaired standalone `PeerHost` refs silently fall back to the local source prefix. | (1) Route all projections uniformly through `scopeWorkspace()` and `scopeAgent()`; (2) place `fromAgentId` ahead of `targetWorkspaceId` in `ownerKeys`, detect top-level AND per-node `targetHostId` for `agent.delegate` / `assignment.apply`, route to the originating Host, and unscope remote target IDs cleanly without `cross_host_resource`; (3) scope `scopeReceipt()` results via `targetHostId`; (4) represent Agents on unpaired `PeerHost`s with explicit read-only `peer:<hostId>~<agentId>` refs rather than fabricating local prefixes. |

### 3.2 Nested Folders and Monorepo Subpackage Semantics

1. **Co-existing parent & child Workspaces**: Keep `UNIQUE(host_id, path)` so umbrella root folders and nested sub-repos (or monorepo roots and subpackages) may coexist.
2. **Fix `WorktreeService.locate()`**: Prefer `!archived` matches during longest-prefix resolution so archived children never shadow active parents; when matching a non-Git parent folder, still probe enclosing `.git` inward to discover `unregisteredWorktree`.
3. **Monorepo subpackage Git awareness**: Extend `WorkspaceGitTopology` with optional `enclosingRepoRoot?: string | null` and `repoSubpath?: string | null`; when direct `.git` is absent, `readWorkspaceDetailsProbe()` performs a bounded upward `statSync` walk (up to 8 levels, zero subprocesses) to surface read-only branch and GitHub metadata while keeping `primary: false, worktree: false`.

---

## 4. Module 1: Multi-Source Project Import & Multi-Repo Hierarchy

### 4.1 Platform & Host Contracts

1. **Desktop Multi-Folder Picker IPC**: Retain `pickFolder()` and add `ramulus:pick-folders` (`openDirectory`, `createDirectory`, `multiSelections`, optional `defaultPath`), exposed as `platform.pickFolders`.
2. **Host Root-Folder Scan `POST /api/host/fs/scan`**: Operator-only (denied for Agent tokens), accepts `maxDepth: 1 | 2` and `includeHidden`, skips `node_modules`/`.git`/build dirs (capped at 300 entries, 3s timeout), returning `rootKind`, `rootBranch`, `rootGithub`, and classified `HostFsScanEntry[]` (`git-primary | git-worktree | folder` + branch + GitHub + registration state).
3. **Batch Registration `workspace.addBatch`**: Single-transaction batch add (up to 50 items) with optional inline Project creation (`groupKey` + `avatar`), returning `{ projectId, createdWorkspaceIds, skippedAlreadyRegistered }` with durable receipt recovery; reject `p.personal` uniformly across `workspace.add` and `workspace.move`.
4. **GitHub Repository Listing `GET /api/github/repos?query=<q>&limit=30`**: Backed by authenticated `gh` CLI when ready; returns `{ available: false, reason }` otherwise so UI seamlessly falls back to URL / `owner/repo` paste.

### 4.2 Unified Multi-Source Creation & Import Wizard (`.dlg.wiz`)

Unify `CreateProjectDialog` and `AddWorkspaceDialog` with **full target-Host selection** (lifting the hard block on Mobile / `remoteOnly` whenever any live `register`-capable Host is connected):

1. **Step 1 · Target Host & Source Mode (four `WizardOptionCard` tiles in a 2×2 grid)**:
   - **Add local folders**: Multi-select native picker on Desktop (`pickFolders`) or multi-check `RemoteDirBrowser` on remote Hosts, with editable staged rows submitting via `workspace.addBatch`.
   - **Scan a root folder**: Picks root → runs `/api/host/fs/scan` → groups `Git repositories`, `Unmanaged worktrees`, and `Subfolders`, offering 3 strategy cards (*Import selected sub-items* | *Import root only* | *Import root + selected sub-items*).
   - **Clone from GitHub / Git URL**: Paste `owner/repo` / HTTPS / SSH (plus searchable repo list when `gh` is ready), choose destination parent folder, optional branch/shallow depth, calling two-phase `workspace.create (clone)` with `outcome_unknown` recovery.
   - **Create new folder / Git repo**: Calls `workspace.create (empty)` with `initGit` switch and optional default branch.
2. **Step 2 · Project Organization & Cross-Host Linking**:
   - Select an existing Project / `CompositeProject` or create a new Project inline (name, avatar, optional `groupKey`);
   - When a newly added or cloned repo shares a GitHub `owner/repo` with a Project on another connected Host, surface a gentle suggestion card: *"Found matching repository on `<Host>` — link under one cross-Host Project?"*.
3. **Fix `MoveWorkspaceDialog`**: Filter out other Hosts' Projects and `p.personal`.

---

## 5. Module 2: Multi-Level Worktree Trees, Transfer & Relaxed Bootstrap

### 5.1 Recursive Multi-Level Worktree Tree Model & Safe Reparenting

Git links worktrees flatly under `gitCommonDir`, while Ramulus persists true derivation lineage (`originWorkspaceId` + `baseRef`). This spec upgrades the entire stack to **recursive multi-level Worktree trees**:

1. **Shared Recursive Builder `buildWorktreeForest(workspaces, order)` (replacing 3 flat duplicates)**:
   - Consolidates duplicated 1-level `isFamilyChild: boolean` loops in `model/tree.ts`, `ProjectDetail.tsx`, and `DraftTargetPickers.tsx`;
   - Within each `(hostId, git.repoKey)` family, recursively constructs a cycle-safe tree from `ws.originWorkspaceId` (falling back cleanly to `primary`, or family root if no primary is registered);
   - Emits `{ ws, depth, parentWsId, parentBranch, childCount, isFamilyHead }`;
   - Upgrades [sidebar-order.ts](../../../packages/workbench-ui/src/workbench/model/sidebar-order.ts) `WorkspaceFamilyBlock` to preserve recursive subtrees across drag/drop and keyboard nudging.
2. **Graceful Visual Depth Clamping**:
   - Unlimited logical nesting; visual indentation clamps gracefully by viewport—Desktop `ProjectDetail` up to `depth <= 4` (`18px` rounded L-connectors), Desktop `Sidebar` up to `depth <= 3` (`10px` subtle rails), Phone `390×844` up to `depth <= 2`;
   - Worktrees at `depth >= 2` always show a compact stacked lineage badge `↳ <parentBranch>` (e.g., `↳ feat/auth`) so hierarchy remains legible even at clamped depth; intermediate worktrees can collapse/expand their child subtrees.
3. **Stacked Default Semantics (Diff / Sync / Merge / PR)**:
   - `findWorktreeParent(ws, family)` resolves `originWorkspaceId` first, falling back to `primary`;
   - **Compare Diff / Check Conflicts**: defaults to `parent → current` (`feat/auth → feat/auth-oauth`) showing only incremental changes; `WorktreeDiffView` header adds **Base / Target dropdown switchers** and a lineage breadcrumb (`main › feat/auth › feat/auth-oauth`) to switch instantly to `main` or any sibling;
   - **Sync Base / Merge / Stacked PR**: defaults to `ws.baseRef ?? parent.branch` with a 1-click toggle to `primary` (`main`).
4. **Intermediate Parent Removal / Reparenting Guard**:
   - Add `childWorktreePolicy: z.enum(["block", "reparent"]).default("reparent")` to `worktree.remove` and `worktree.merge`;
   - Under `reparent`, when intermediate worktree `A` (`feat/auth`) is removed or merged-and-deleted while child worktrees `A1` remain unarchived, Host atomically updates each child's `originWorkspaceId` to `A.originWorkspaceId ?? primary.id` (and updates `A1.baseRef` to the merge target branch when `A` was merged), returning `reparentedWorkspaceIds` so UI displays a clear toast (*"Reparented 2 child worktrees onto `main` — run Sync to rebase"*);
   - Removal confirmations explicitly list affected child worktrees, guaranteeing zero dangling `originWorkspaceId` links.

### 5.2 Dirty-Change Carry Engine (`worktree.create` Extension)

Extend `worktree.create` ([packages/core/src/commands.ts](../../../packages/core/src/commands.ts)) with `carryChanges: "none" | "copy" | "move"`, `includeUntracked: boolean` (default `true`), and `runBootstrap: boolean` (default `true`):
- With `GIT_*` env vars stripped: capture read-only staged binary patch + unstaged binary patch + non-ignored untracked file list (rejecting single files > 50 MB or total > 200 MB with `carry_changes_too_large`) → run `git worktree add` (fixing silent `--from` ignore: when `createBranch: true`, branch already exists, and `baseRef` is set, reject with `branch_already_exists`) → apply & verify in new worktree → clean source tree **only** on `"move"` after verified apply (preserving source untouched on any failure; returning `sourceCleanupWarning` if partial cleanup fails).

### 5.3 Cross-Worktree Fork, Fixed `agent.handoff` & Atomic `worktree.transfer`

1. **`agent.fork` adds `targetWorkspaceId?: Id | null`**: clears `parentId: null` when crossing workspaces; checks `capabilities.portableCwdFork` (**Built-in Engine** and **Codex** = `true`, native cross-directory fork with refreshed session token, live `AgentPrincipal`, and `libraryAdoption`; **Claude Code, Pi, unverified ACP** = `false`, honest `context_carry` fallback with `CarriedContextCard`).
2. **Fix `agent.handoff`**: wire `resolveAgentAdoption` + `repo.saveLibraryAdoption`, honor `targetProfile` `permissionMode` (non-escalating from caller), and add `CarriedContextBundle` support and `title`.
3. **Add Atomic `worktree.transfer`**: one-step `{ sourceAgentId, targetWorkspaceId?, createWorktree?, fromTurnId?, mode?, contextPreset?, targetExecutor?, targetModel?, summary?, initialPrompt? }` that creates/validates the worktree (supporting sub-worktree derivation, `carryChanges`, and `runBootstrap`), forks/carries conversation context via `ForkResolver`, emits a `kind: "worktree_op"` (`opKind: "transfer"`) card in the source thread, and optionally launches `initialPrompt`.

### 5.4 Relaxed & Transparent Worktree Bootstrap

1. **Three-tier discovery** (highest precedence first):
   - Project/Workspace `worktreeBootstrap` setting (`copyIgnoredFiles`, `symlinkPaths`, `setupCommand`, `autoRun`);
   - Optional repo-declared `.ramulus/worktree.json` (`copyFiles`, `setup`);
   - Zero-config heuristic detection (`.env`, `.env.local`, `.env.development.local` in source workspace + common package-manager install commands such as `pnpm install --frozen-lockfile`, `bun install`, `uv sync`).
2. **Smooth Trust & Transparency**:
   - Static ignored-file copying (path-traversal guarded inside source workspace) runs automatically on creation and lists copied files on the `worktree_op` card;
   - `setupCommand`: once an operator trusts a Project/Workspace's bootstrap (recording the script's `sha256` checksum), subsequent creations—whether UI- or Agent-CLI-initiated—auto-run in a managed terminal with live progress/status reflected on the `worktree_op` card, re-confirming only if the script checksum changes.

### 5.5 Draft & Transfer UI Entry Points

- **`NewAgent` Worktree Toggle**: beside `DraftTargetBar` (works for both primary repos and existing worktrees to spawn sub-worktrees directly), add `Current workspace | New worktree` with optional auto-slug branch, base ref selector, and conditional `Clean start | Copy changes | Move changes` control; add `+ New Worktree` to `WorkspacePickerPopover`'s footer.
- **Mid-Thread & `ChangesPanel` Transfer**: accessible from conversation right-click, top-bar `...`, Agent tab menu, `⌘K`, `/worktree`, and `ChangesPanel` header; add reverse `Source → Transfers / Forks` pills to `.conv-lineage` and `Right → Structure`.

---

## 6. Module 3: Cross-Worktree Presence, Open-Beside Split & Inline Escalation

### 6.1 Host-Emitted `worktree_op` Cards & CLI Deduplication

- Extend `WorktreeOperationKind` with `"transfer" | "push" | "pr"` and `ItemOf<"worktree_op">` with optional `targetAgentId`, `prUrl`, `prNumber`, `carryChanges`, `bootstrapStatus`, and `sourceCommandId`;
- Host emits real `kind: "worktree_op"` items into the caller Agent's active turn on every Agent-initiated worktree/push/PR op;
- [entries.ts](../../../packages/workbench-ui/src/workbench/model/entries.ts) folds duplicate raw `ramulus worktree ...` / `agent delegate` / `assignment apply` `execute` rows into an expandable CLI-detail drawer on the rich card.

### 6.2 `DelegationCard` Upgrades & Card Fixes

- Add `DelegationLiveWhisper` (live child activity parity with `SubagentCard`), render `latestReport.summary`, display branch & Host chips (with offline warning + retry CTA when target peer is offline), and add `Open beside`, `Compare Diff`, and `Deliver` actions;
- Fix `WorktreeOpCard` conflict pills to pass `targetWorkspaceId` into `openDiff`; fix `AgentReportCard` `branch` (resolve sibling workspace ID) and `command` (copy/focus instead of no-op).

### 6.3 Independent Tab Groups, Default Open Beside & Full Identity Badges

- Keep `workbench@<ws>` independent Tab groups; clicking cross-worktree/cross-Project children from parent cards, `jumpNextAttention`, or Sidebar `.sb-orch-pill` defaults to **Open Beside** on `wide` viewports;
- Add branch/worktree (and remote Host) micro-badges + tooltips to `agent:` tabs, dynamic titles to `graph:` tabs, an interactive `<HostChip>` + multi-level Worktree/Project switcher on `Crumb`, and cross-tree / cross-Project Agent picking + Worktree/Transfer/Diff/Graph/Fork/Delivery commands in `⌘K` (`Palette.tsx`).

### 6.4 Unified Lineage, Attention Propagation & Inline Escalation

- Introduce shared `resolveAgentLineage(agentId, agents, assignments)` (`parentId ∪ assignments`) fixing cross-tree `.conv-lineage` / `Open parent`, `descendantAttention()`, active-only/status-colored `sb-orch-pill`, and Mobile single-workspace missing / all-workspaces duplicate card bugs;
- Propagate concrete blocker payloads (`tool/command/question` preview + `attention: "approval" | "question"`) into `Assignment.blockerDetail`, `GraphNodeSummary`, and `NotificationRecord.body`; cover `pending_gate` and human `CrossAgentQuestion` in notifications and `jumpNextAttention()`;
- Render **inline Approve / Deny / Answer** controls in `DelegationCard`, a desktop sticky worker-attention strip (wired to `needsAttentionJump`), and `GraphInspector` (invoking operator `agent.answer`);
- Replace disabled `Delegate` (`phase.later`) with a `.dlg.wiz` **Delegate to Agent** wizard, and add CLI `agent delegate --new-worktree --ref` + declarative DAG node `worktree` spec.

---

## 7. Module 4: Cross-Host `CompositeProject` Organization & Cross-Host Scheduling UX

### 7.1 Cross-Host `CompositeProject` Aggregation & Organization UI

1. **Upgrade `buildCompositeProjects()` (`packages/client/src/host-directory.ts`)**:
   - Derive `hostIds` from `sourceForProject(p.id)` in addition to workspaces so empty Projects retain Host attribution;
   - Keep explicit `Project.groupKey` as the durable cross-Host merge key, and add `suggestCompositeProjectLinks(projects, workspaces)` to suggest 1-click linking when unlinked Projects on different Hosts share a GitHub `owner/repo` (persisting a shared `groupKey` only upon explicit confirmation);
   - Add a `.dlg.wiz` **"Link across Hosts"** editor in `ProjectDetail` header menu and `CreateProjectDialog` (exposing `project.setGroupKey` in UI for the first time).
2. **Dual Sidebar View Modes (Project-First Default + Host-Grouped Toggle)**:
   - Unchanged when only 1 Host exists; when `>= 2` enabled Hosts exist, show a compact segmented toggle at the Sidebar top (device-local preference):
     - **`By Project` (default)**: consumes `compositeProjects` directly—merging identically linked Projects across macOS + Linux/Server under **one unified Project header** (showing compact per-Host online dots, e.g., `● Mac · ● Linux`), expanding into cleanly grouped per-Host repo/worktree sub-sections with crisp `<HostChip>` headers (eliminating noisy per-row `<hostName> ·` repetition);
     - **`By Host`**: refines `.sb-host-group` with live Host load capsules (`2 active`), route/RTT, and targeted per-Host `recheck(source.key)` (fixing the current bug where Retry triggers a global `recheck(undefined)`).
3. **Cross-Host `ProjectDetail`**:
   - Accepts a `CompositeProject` (gracefully degenerating for single-Host Projects):
     - Hero renders all member Host chips with filter pills (`All Hosts | Mac | Linux`), aggregate counts (`2 hosts · 3 repos · 4 worktrees`), and `Link across Hosts` action;
     - `+ Add Workspace` lets users pick any connected member Host directly;
     - Offline/reconnecting member Hosts render their cached workspaces calmly as read-only with a targeted `Retry` CTA without disrupting online sibling Hosts in the same Project.
4. **End Multi-Host Ambiguity Across All Surfaces**:
   - Add compact `<HostChip>` to Desktop/Tablet `Crumb` (when multi-Host), `DraftTargetPickers` (merging duplicate names via `CompositeProject` and labeling local rows too), `MobileScopeSheet` headers, and `MobileTopBar`; upgrade `MobileRemoteHostChip` with tap-to-retry & connection details.

### 7.2 Full-Chain Cross-Host Scheduling & Reverse Synchronization

1. **Fix Standalone `PeerHost` Selection & Cross-Host Suite Wiring**:
   - Fix [NewAgent.tsx](../../../packages/workbench-ui/src/workbench/NewAgent.tsx) `dispatchPeers` filter so standalone `PeerHost`s (which lack `delegationWorkspaceIds`) are no longer silently excluded, and lift the `isLocalWorkspace(ws.id)` restriction so remote Coordinators can delegate onward when authorized;
   - Upgrade `AgentPeerPermissions` to rich `WizardToggleList` cards displaying alias, connection state, route + RTT, live slot load, OS/arch tags, and authorized workspace count;
   - Surface matching/missing Host tags and inline `allowedPeerHostIds` enablement in `DraftOrchPickers` whenever a `cross-host-hybrid` Suite or tag-constrained Profile is selected.
2. **Complete Host-to-Host Reverse Sync (`PeerHostManager` + `OrchestrationService`)**:
   - **Remote `AgentReport` sync**: observe `report.upserted` (and fetch `GET /api/agents/:id/reports` on convergence) to mirror remote reports back onto parent `Assignment.latestReportId` and emit parent `agent_report` cards;
   - **Remote approval propagation**: mirror remote `attention` (`approval | question | failure`) + blocker summary onto parent `Assignment` and `GraphNodeSummary`; if the peer is also paired in Client `HostDirectory`, allow inline approval or **Open Beside** directly; if Host-only (`peer:<hostId>~<agentId>`), display clear remote-approval context + a 1-click **"Pair this Host to approve locally"** CTA instead of a broken button;
   - **Remote cancel / retry / live reconcile**: forward `assignment.cancel` as remote `agent.stop` (marking `remoteCancelPending` if unreachable), enable cross-Host `assignment.retry` with a fresh `dispatchCommandId`, poll `readRemoteAssignmentAgent` during `assignment.reconcile` even when `toAgent` is already linked, and bridge cross-Host `agent.ask`/`agent.reply` via shared `coordinationId`.
3. **Cross-Host Remote Worktree Creation**:
   - Allow `agent.delegate` / `assignment.apply` targeting a peer Host (`targetHostId`) with `createWorktree`: parent Host invokes remote `worktree.create` on the peer (governed by the peer grant's `dispatch` capability, automatically covering all workspaces in the grant's scope or optionally narrowed via `agentDispatchWorkspaceIds` and derived worktrees sharing `gitCommonDir`) before dispatching `agent.create`, returning diagnostic `peer_worktree_dispatch_forbidden` if unauthorized.

### 7.3 Host Capacity Telemetry & Interactive Scheduling Recommendations

1. **Real Capacity Limits & Throttled Refresh**:
   - Derive non-null `hostLimit` and `queueLimit` from Host scheduler configuration (configurable per Host) in `GET /api/capacity`;
   - Wire `HostDirectory.refreshCapacity()` with 30s throttling on window focus and when opening `ConnectionPopover`, `GraphView`, or `Delegate` / `NewAgent` peer pickers.
2. **Surface Capacity & `scheduling/recommend` in UI**:
   - Show live slot load, ready executors, and OS/arch tags inside `ConnectionPopover` and Sidebar Host headers;
   - Fix `POST /api/scheduling/recommend` to filter by `allowedPeerHostIds` and workspace presence and return a ranked candidate list (not only a single winner), wired to an **"Auto-pick best Host"** helper in `Delegate` and cross-Host Suite preview;
   - Add **Host filter pills**, optional **Host swimlane grouping**, and inline **Peer Reconnect** actions to `GraphView` / `GraphInspector`, and fix `Right.tsx` (`AgentStructure`) so unpaired cross-Host children are rendered with their Host chip instead of silently dropped.

---

## 8. Module 5: Worktree Delivery Hub (Sync · Diff · Merge · Push & Create PR · Clean Up)

### 8.1 Live Telemetry, Git Remote/PR Layer & 3-Minute TTL PR Refresh

1. **Real `WorktreeEntry` Telemetry**: compute real `ahead` / `behind` (vs `baseRef` / parent worktree) and `upstreamAhead` / `upstreamBehind`, plus cached `pr?: { number, title, state, url, baseRefName } | null`, shared via one deduplicated `@ramulus/client` Repo-Family projection.
2. **Low-Frequency PR Refresh (Locked Decision 5)**:
   - Fetch immediately on Delivery Hub / `WorktreeDiffView` open, post-`git.push`, post-`git.pr.create`, or manual reload;
   - While window is focused and Host is `live`, run a coalesced **3-minute TTL** background refresh per repo for worktrees with upstream tracking or active PRs (Host caches `(repoKey, branch)` for 3 minutes and coalesces into one batched `gh pr list --json ...` per repo to prevent N+1 calls and rate limits).
3. **Git Remote & PR Contracts**:
   - Read: `GET /api/workspaces/:id/git/branches`, `GET /api/workspaces/:id/git/pr-status` (`ghStatus: "ready" | "not_installed" | "not_authenticated"`, active PR, universal Compare URL);
   - Commands: `git.fetch`, `git.push` (`setUpstream`, `forceWithLease`; never raw `--force`), `git.pr.create` (defaulting `baseBranch` to `ws.baseRef` for stacked PRs; runs `gh pr create` when ready or pushes and returns `fallbackCompareUrl`).

### 8.2 Delivery Hub UI & `WorktreeWizard` Fixes

Consistent closeout controls across `WorktreeDiffView` header, `ChangesPanel` header (replacing plain `"Working tree clean"` whenever unmerged commits exist), `DelegationCard`, and Sidebar menus:
- **Sync Base**: preview behind count & dry-run conflicts → `Rebase` / `Merge` → `--leave-conflicts` hand-to-Agent option;
- **Diff & Conflicts**: Base/Target worktree pickers + stacked lineage breadcrumb + persistent conflicted-file list;
- **Merge Wizard (`.dlg.wiz`)**: defaults target to `originWorkspaceId` (1-click toggle to `primary`), `Squash / Merge / Fast-forward`, commit message seeding, post-merge cleanup + child reparent notice;
- **Push & Create PR (`.dlg.wiz`)**: shows `upstreamAhead`, stacked `baseBranch`, auto-seeded title/body from commits or `AgentReport`, Draft PR switch, live PR badge or 1-click `Open GitHub Compare`;
- **Clean Up (`.dlg.confirm`)**: lists unmerged commits, dirty files, child worktree reparent impact, active sessions, and open terminals;
- **`WorktreeWizard` & Adopt Fixes**:
  1. Fix [WorktreeWizard.tsx](../../../packages/workbench-ui/src/workbench/WorktreeWizard.tsx) non-Git filter (`w.git !== null && w.git !== undefined`) and remove `.slice(0, 4)` silent truncation;
  2. Add Host badges and multi-level worktree indentation to source cards, and reset `baseRef` cleanly on detached HEAD;
  3. Align default path preview with Host `<worktreesRoot>/<repoKey>/<slug>`;
  4. Add `New branch | Existing branch` mode with branch picker and `outcome_unknown` recovery;
  5. Add 1-click `Adopt` for unmanaged worktrees, and stop hiding `Right.tsx`'s switcher on detached HEAD.

### 8.3 Host Cleanup Guards, Terminal Teardown & Crash Recovery

- Enforce full `getWorkspaceArchiveBlocker` (live runs, schedules, open requests, pending assignments) + `childWorktreePolicy` on both `worktree.remove` and `worktree.merge --delete-source`;
- Add `Terminals.closeByWorkspace(workspaceId)` invoked prior to removal/archival; atomically archive Agents, revoke session tokens, and clean drafts on removal; decouple post-merge source cleanup failures (`completed` + `cleanupWarning`); watch `workspace.archived` in `observeArchivedAgentTabs`;
- Invoke `worktrees.recover()` during `Host.start()` and render a global Workbench Reconcile banner for unresolved `unknown` fenced operations.

---

## 9. Module 6: CLI Ergonomics & Built-in Skills Alignment

### 9.1 CLI Framework & Command Upgrades

1. **Command-Scoped Declarative Flag Validation**: replace global `VALUE_FLAGS` ([args.ts](../../../apps/cli/src/framework/args.ts)) with per-command `flags[]`; reject unknown flags, missing values, and invalid enums with `EXIT_USAGE (2)`, achieving 100% `ramulus schema` / `--help` fidelity.
2. **Canonical `--quiet` (`-q`) Entity IDs**: `worktree create -q` → `workspaceId`; `worktree transfer -q` → `targetAgentId`; `agent create|delegate|handoff|fork -q` → `agentId`; `git pr create -q` → `prUrl` (or `fallbackCompareUrl`).
3. **Enriched `ramulus context --json`**: embed `workspaceSummary` (`name`, `branch`, `isWorktree`, `worktreeDepth`, `originWorkspaceId`, `baseRef`, `projectName`, `siblingWorktreeCount`, `projectWorkspaceCount`, `peersCount`).
4. **New & Completed Commands**:
   - `ramulus worktree transfer`, `worktree ops [--pending]`, `worktree create --carry-changes none|copy|move [--no-untracked] [--no-bootstrap]`, `worktree diff --mode three-dot|two-dot`, smart default `--from` (`ws.baseRef`) on `worktree sync`, `worktree remove --children block|reparent`;
   - `ramulus agent delegate --new-worktree <branch> [--host <peerId>] [--from <ref>] [--carry-changes ...] --ref <kind:target> [--fast]`, `agent fork --workspace <targetWsId> [--reason ...]`, `agent create --carried-context-from <agentId> [--preset ...] [--fast]`;
   - `ramulus workspace scan <rootPath> --json`, `workspace add-batch`;
   - `ramulus git branches|fetch|push|pr create|pr status`.

### 9.2 Built-in Skills, Suites & Topics Reconciliation + CI Contract Test

Reconcile all 13 verified drifts in Phase 1 and add an automated **Skill-to-CLI contract test** validating every `ramulus ...` example across `builtins/skills/**` and `builtins/suites/**` against `CommandRegistry`:

1. Align exit codes (`4 = not_found`, `5 = conflict / quota / busy / wait_timeout`) across `ramulus-core/SKILL.md`, `builtins/topics/exit-codes.md`, and `envelope.ts`;
2. Fix `ramulus-orchestration/references/reporting-and-escalation.md` (`agent ask --to <id>` without `--wait`; `agent reply --reply`);
3. Fix `ramulus-plans/references/execution-policy.md` (remove invalid `agent ask --to human`);
4. Fix `ramulus-orchestration/references/dag-and-graph-queries.md` (`agent read --tail` or implement `--turns`);
5. Fix `builtins/suites/coding/.../coordinator-handoff-checklist/SKILL.md` (`worktree check-conflicts <sourceWs> --into <targetWs>`);
6. Fix `builtins/suites/coding/profiles/worker/PROFILE.md` (use `--artifact` / `--finding-json`);
7. Fix `ramulus-workspace-ops/references/workspace-inspection.md` (use `workspace add <path>`);
8. Align `ramulus-workspace-ops/SKILL.md` (`workspace diff --path` requirement or full diff support);
9. Align `ramulus-workspace-ops/references/terminal-workflows.md` (remove or formally implement `terminal open --title`);
10. Align `run resume|release|show` and `terminal resize` across `command-groups.ts`, `ramulus-core`, and `ramulus-plans`;
11. Align `ramulus-core/SKILL.md` with the enriched `ramulus context --json` payload;
12. Align `ramulus-core/references/identity-and-grants.md` with the 5 actor types and `--offline` output;
13. Fix `ramulus-worktree/references/worktree-reconcile.md` error code to `worktree_destination_fenced`;
14. Update `ramulus-worktree/SKILL.md`, `ramulus-orchestration/SKILL.md`, and L0 scenario guidance to promote **Transfer (`worktree transfer`)** as the default for working in a worktree, document stacked sub-worktrees, and cover local & cross-Host fan-out (`agent delegate --new-worktree [--host <peer>]`).

---

## 10. Responsive Matrix (`1440×900` · `820×1180` · `390×844`)

| Capability / Surface | Desktop (`1440×900`, `wide`) | Tablet (`820×1180`, `medium-sheet`) | Phone (`390×844`, `mobile`) |
| :--- | :--- | :--- | :--- |
| **Multi-Source & Cross-Host Import** | Centered `.dlg.wiz` + target Host cards + native multi-folder picker / root scan tree | Responsive 1–2 column `.dlg.wiz`, all live Hosts selectable | Full-height / `BottomSheet` step flow; lifts `remoteOnly` Project-creation block |
| **Cross-Host `CompositeProject` Organization** | Sidebar `By Project (Cross-Host) \| By Host` toggle; `ProjectDetail` Host filter pills; `<HostChip>` in `Crumb` | Sidebar Sheet supports same dual view; compact Host + branch badge retained in `Crumb` (fixing `<440px` hide rule) | `MobileScopeSheet` grouped by `CompositeProject` + top `.mob-host-strip`; Host markers on headers/top bar; tappable Retry & details on `MobileRemoteHostChip` |
| **Multi-Level Sub-Worktree Tree** | `ProjectDetail` indents 4 levels (`18px` rounded rails), `Sidebar` indents 3 levels (`10px` rails), `depth >= 2` adds `↳ parentBranch` + subtree collapse | Clamped `depth <= 2` + `↳ parentBranch` badge | `MobileScopeSheet` clamped `depth <= 2` + `↳ parentBranch`; explicit `+ New Worktree` & sibling switcher in footer and single-workspace header |
| **Cross-Tree & Cross-Host Supervision** | Default **Open Beside**; `agent:` tab branch/Host badges; inline Approve/Answer in `DelegationCard` & sticky top strip; `GraphView` Host swimlanes & filters | Sticky strip + inline approval minimizing sheet churn; `GraphView` Host filter pills | Fix single-workspace missing & all-workspaces duplicate cards; `.mob-conv-strip` opens inline approval `BottomSheet`; `MobileTabsSheet` grouped by repo family & Host |
| **Worktree Delivery Hub** | Full bar in `WorktreeDiffView` (with Base/Target switcher & stacked breadcrumb) & `ChangesPanel`; split diff | Primary `Sync / Merge / Push & PR` + overflow menu; unified diff | Compact footer delivery bar + `BottomSheet` wizards; preserve `inspectedWorktreeId` across `MobileInspectorSheet` hide/show |

---

## 11. Five-Phase Delivery Roadmap & Verification Plan

| Phase | Core Deliverables | Acceptance Criteria (`ramulus-acceptance`) |
| :--- | :--- | :--- |
| **Phase 1 · Foundation Fixes, Auth/Routing Parity & CLI/Skill Alignment** | (1) Dynamic same-Project visibility (`workspaceVisible` across non-personal Projects, `DelegationScope: "project-workspace"`, enriched `RamulusEnvContext`), `agent.create` `AgentPrincipal` attenuation fix, `agent.handoff` full adoption + `ContextBundle` + auth fix, `worktree.adopt\|reconcile` guards, `access.ts` route regex fix; (2) all 4 `HostDirectory` cross-Host routing/scoping fixes; (3) unified cleanup blockers + `Terminals.closeByWorkspace` + atomic Agent archival + startup `worktrees.recover()`; (4) real Host `worktree_op` emission + CLI row folding + unified `parentId ∪ assignments` fixing Lineage, `descendantAttention`, Mobile bugs & Inspector reset; (5) declarative CLI flag validation, canonical `--quiet`, `context --json`, `worktree ops`, `create --from` / `sync` fixes, all 13 Skill drift fixes + CI contract test. | Package `typecheck` + unit tests + Host transaction/auth/recovery integration tests + real isolated CLI E2E + Skill contract check. |
| **Phase 2 · Multi-Level Worktree Trees & Delivery Hub (with Push & PR)** | (1) Shared recursive `buildWorktreeForest` + recursive `sidebar-order.ts`, clamped nesting + `↳ parentBranch`, safe intermediate `reparent`; (2) Host real `ahead/behind`, branch list, `git.fetch\|push`, `gh` probe & `git.pr.create` (Compare URL fallback) + 3-minute TTL batched refresh; (3) complete Delivery UI (`Sync Base`, persistent conflict list, `WorktreeDiffView` Base/Target switcher & stacked breadcrumb, `Merge Wizard`, `Push & Create PR`, `Clean Up`, `Adopt`), `WorktreeWizard` fixes, `ChangesPanel` delivery bar, detached-HEAD `Right.tsx` fix. | Isolated Git repo (with 3-level stacked sub-worktrees) + bare remote + controlled/real `gh` E2E (including intermediate parent merge & child reparenting); Light & Dark screenshots at `1440×900`, `820×1180`, `390×844`. |
| **Phase 3 · Worktree Transfer, Relaxed Bootstrap & Split Supervision UX** | (1) `worktree.create --carry-changes copy\|move`, `agent.fork --target-workspace` (`portableCwdFork` + `context_carry`), atomic `worktree.transfer`, relaxed checksum-trusted `worktreeBootstrap`, `agent delegate --new-worktree --ref`, declarative DAG `worktree`; (2) `NewAgent` worktree toggle, `ChangesPanel` move-changes, mid-thread Transfer + `/worktree`, reverse fork/transfer lineage; (3) `agent:` tab branch badges, default **Open Beside**, interactive `Crumb`, `⌘K` cross-tree split & commands, `DelegationCard` live progress + `latestReport.summary` + inline Approve/Answer, desktop sticky strip, unlocked manual `Delegate` wizard. | Multi-executor (Built-in / Codex / Claude or ACP) cross-worktree transfer E2E, zero-data-loss dirty-change carry & rollback tests, tri-viewport split & inline-approval visual verification. |
| **Phase 4 · Multi-Source Project Import & Multi-Repo Hierarchy** | (1) Desktop `ramulus:pick-folders` multi-select IPC, Host `POST /api/host/fs/scan`, `workspace.addBatch`, `GET /api/github/repos`, `locate()` archived/nested fixes, monorepo subpackage enclosing-Git detection; (2) unified 4-mode multi-source Create/Import `.dlg.wiz` wizard (with Host picker, multi-pick, 3-strategy root scan, GitHub clone, new folder) + `MoveWorkspaceDialog` fix; (3) multi-repo Sidebar / `ProjectDetail` / dual-section `Right Inspector` refinement. | Isolated E2E covering batch local add, 3-strategy root scan (multi-repo + unmanaged worktree + plain folder), GitHub clone + recovery, and Desktop/Web/Mobile visual checks. |
| **Phase 5 · Cross-Host `CompositeProject` Organization & Full Cross-Host Scheduling UX** | (1) `buildCompositeProjects` empty-project host attribution + GitHub `groupKey` link suggestions, cross-Host `ProjectDetail` + `Link across Hosts` UI, Sidebar `By Project \| By Host` toggle, `<HostChip>` across `Crumb` / `DraftTargetPickers` / `MobileScopeSheet` / `MobileTopBar`, targeted per-Host `recheck(source.key)`; (2) `NewAgent.tsx` standalone `PeerHost` fix & remote Coordinator unlock, rich `AgentPeerPermissions` cards, `DraftOrchPickers` cross-Host Suite guidance; (3) Host-to-Host remote `AgentReport` sync, remote approval propagation, remote cancel/retry/reconcile, cross-Host `agent.ask`/`reply`, remote worktree creation during delegation; (4) real `hostLimit`/`queueLimit`, `ConnectionPopover` load bars, ranked `scheduling/recommend` UI helper, `GraphView` Host swimlanes/filters/peer reconnect, and `Right.tsx` `AgentStructure` cross-Host rendering. | Isolated two-Host (local + standalone/paired remote peer, including real/isolated Linux ARM64 verification where applicable) full-chain E2E (cross-Host linked Project → remote worktree delegation → remote approval & report sync → offline reconnect recovery) + tri-viewport Light & Dark screenshot verification. |

---

## Open questions

All core product and interaction boundaries in this specification have been decided by the project owner; there are no blocking architectural open questions. Only implementation sequencing remains flexible:

- **Default execution order**: `Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5` (stabilizing foundation, authorization, routing, and CLI/Skills first, then closing local delivery and transfer loops, followed by multi-source import and full cross-Host federation). Any of Phases 2–5 (for example, moving Phase 4 multi-source import or Phase 5 cross-Host organization ahead to Phase 2) can be reordered immediately after Phase 1 completes.
