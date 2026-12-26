# Ramulus Built-in Capability Catalog

[简体中文](README.zh-CN.md)

Single source of truth for all product-shipped Skills, Profiles, Suites, L3 CLI Help Topics, and compiled-in native skill packs.

```text
builtins/
├── skills/                         # 19 self-contained built-in Skills (16 general `ramulus-env` Skills + 3 role-disjoint `ramulus-companion-*` Skills)
├── profiles/                       # 5 reusable standalone built-in Role Profiles (PROFILE.md, 1:1 across all 5 RoleArchetypes & everyday + engineering work)
├── suites/                         # 7 generalized paradigm built-in Orchestration Suites (SUITE.md + orchestration.yaml + reference-first `requiresProfiles`/`requiresSkills` + optional local overrides/templates)
├── topics/                         # 9 offline L3 CLI Help Topics (`ramulus help <topic>`)
└── native/
    └── ramulus-computer-mcp/       # Compiled-in MCP skill pack embedded by `ramulus-computer-core` via `include_str!`
```

## 3-Tier Package & Capability Routing Model

Ramulus organizes agent capabilities into three composable package tiers paired with a host-level routing layer (**Skill · Profile · Suite · Capability Routing**):

1. **Skill (`SKILL.md`):** A single reusable capability or workflow (plus optional `references/*.md` L2 guides).
2. **Profile (`PROFILE.md`):** A reusable, self-contained Agent role defining `access` (`workspace` | `read-only`), `archetype`, `category`, `whenToUse`, `starters`, `preferHeterogeneousFrom`, `requiredHostTags`, bundled skills/MCP, and `nativeSubagentEligible`. Usable standalone in single-Agent chats and composed by reference across Suites.
3. **Suite (`SUITE.md` + `orchestration.yaml`):** A generalized collaboration paradigm and team topology defining `requiresProfiles`, optional `requiresSkills`, optional suite-local `profiles/` overrides, `delegationRules`, `worktreePolicy`, `acceptanceGates`, `category`, `whenToUse`, `starters`, optional `sharedSkills/`, and read-only `templates/`. Exportable either reference-first (portable with `requiresProfiles` in `manifest.json`) or self-contained (`--bundle` embedding referenced Profiles & Skills).
4. **Capability Routing (`LibrarySettings.capabilityRouting`):** Operator-configured executor bindings per `RoleArchetype` (plus optional per-Suite role overrides) resolved deterministically at runtime by the Host.

### User-Preference-First Rule (Zero Hidden Overrides)

Built-in Suites and built-in Profiles **never** hardcode `executor`, `model`, or `effort`. Every built-in `SUITE.md`, `orchestration.yaml`, and `PROFILE.md` leaves `executor`, `model`, and `effort` omitted (`null`), so:

- Single-Agent environments (`<= 1` ready executor) keep all 7 paradigm Suites usable and preserve the user's selected `executor`, `model`, `effort`, `fast`, and `authBindingOverride` verbatim.
- Multi-Agent environments can route roles by `RoleArchetype` or per-Suite override without overriding the user's model or effort defaults unless the operator explicitly sets them.

### 5 Role Archetypes (`RoleArchetype`)

| Archetype | Purpose | Standalone Built-in Profile |
| --- | --- | --- |
| **`planner`** | Decompose objectives, manage DAG/worktree/cross-Host coordination, verify gates & synthesize | `coordinator` (`workspace`) |
| **`scout`** | Read-only research, codebase/data/history analysis, trade-off planning, and Planning-Boundary Specs | `researcher` (`read-only`) |
| **`builder`** | Scoped implementation, test-first debugging, rendered UI checks, and local/peer-Host build & test runs | `builder` (`workspace`) |
| **`critic`** | Independent code/draft review, fact-checking, adversarial risk/security auditing, and gate sign-off | `reviewer` (`read-only`) |
| **`chronicler`** | Everyday and technical writing, editing, summaries, proposals, and translations | `writer` (`workspace`) |

### 4 Suite Categories (`SuiteCategory`)

| Category | Focus | Built-in Paradigm Suites |
| --- | --- | --- |
| **`delivery`** | Goal-driven convergence loops, Spec-driven delivery (`ramulus spec`), parallel fan-out, and staged sequential pipelines | `goal-driven`, `spec-driven`, `parallel-fanout`, `pipeline` |
| **`quality`** | Competitive multi-option bakeoffs with heterogeneous benchmarking and human selection | `bakeoff` |
| **`knowledge`** | Multi-angle parallel research, decision synthesis, and adversarial risk/security councils | `council` |
| **`multi-host`** | Hybrid local development with peer-Host remote test/build offloading | `cross-host` |

## 7 Generalized Paradigm Suites (`builtins/suites/`)

> **Reference-First Composition & Coordinator Capability Coverage:** All 7 built-in paradigm Suites compose strictly from the 5 standalone built-in Profiles via `requiresProfiles` (3–4 roles per Suite, zero suite-local profile clones, plus `requiresSkills` such as `ramulus-spec` for `spec-driven`).

| Category | Slug | Mode | Worktree Policy | Entry Profile | Composed Profiles (`requiresProfiles`) | Key Gates / Skills / Templates |
| --- | --- | --- | --- | --- | --- | --- |
| `delivery` | `goal-driven` | `hub-spoke` | `optional` | `coordinator` *(ref)* | `coordinator`, `researcher`, `builder`, `reviewer` | Budgets `3/5/12`; gate: `goal-achieved` |
| `delivery` | `spec-driven` | `pipeline-dag` | `parallel-writes-require-worktree` | `coordinator` *(ref)* | `coordinator`, `researcher`, `builder`, `reviewer` | `requiresSkills: [ramulus-spec]`; Budgets `3/6/13`; `coordinator -> builder` `defaultGate: human`; gates: `spec-approved` (`requiredProfile: researcher`, `humanApprovalRequired: true`), `spec-verified` (`requiredProfile: reviewer`) |
| `delivery` | `parallel-fanout` | `worktree-fanout` | `parallel-writes-require-worktree` | `coordinator` *(ref)* | `coordinator`, `researcher`, `builder`, `reviewer` | Budgets `3/6/12`; gates: `tracks-delivered`, `review-signoff`; template: `AGENTS.md` |
| `delivery` | `pipeline` | `pipeline-dag` | `optional` | `coordinator` *(ref)* | `coordinator`, `researcher`, `builder`, `reviewer` | Budgets `2/4/8`; gate: `verification-passed` |
| `knowledge` | `council` | `council` | `none` | `coordinator` *(ref)* | `coordinator`, `researcher`, `reviewer`, `writer` | Budgets `2/6/10`; `coordinator -> writer` `defaultGate: human`; gate: `council-verified` |
| `quality` | `bakeoff` | `worktree-fanout` | `parallel-writes-require-worktree` | `coordinator` *(ref)* | `coordinator`, `builder`, `writer`, `reviewer` | Budgets `2/5/8`; gate: `benchmark-verdict` (`requiredProfile: reviewer`, `humanApprovalRequired: true`) |
| `multi-host` | `cross-host` | `cross-host-hybrid` | `optional` | `coordinator` *(ref)* | `coordinator`, `builder`, `reviewer` | Budgets `2/5/8`; `coordinator -> builder/reviewer` `allowedScopes: [cross-host, ...]`; gate: `remote-verification-reported` |

## 5 Standalone Built-in Profiles (`builtins/profiles/`)

Every built-in Profile ships with `category`, `whenToUse`, and clickable `starters`, maps 1:1 to a `RoleArchetype`, works directly in standalone 1-Agent conversations across both everyday knowledge work and software engineering, and can be reused across Suites or distributed via Git/folder packages.

| Slug | `archetype` | `access` | `category` | Routing / Tags | Role Summary |
| --- | --- | --- | --- | --- | --- |
| `coordinator` | `planner` | `workspace` | `delivery` | — | Universal team lead: decomposes goals, delegates across worktrees or peer Hosts, verifies reports & gates |
| `researcher` | `scout` | `read-only` | `knowledge` | — | Read-only researcher, analyst & planner: codebases, docs, data, trade-offs, plans & Planning-Boundary Specs |
| `builder` | `builder` | `workspace` | `delivery` | — | Scoped builder & executor: features, test-first bug fixes, rendered UI checks & local/peer-Host test runs |
| `reviewer` | `critic` | `read-only` | `quality` | `preferHeterogeneousFrom: [builder, writer]` | Independent reviewer & auditor: diffs, tests, security/risk boundaries, drafts & factual claims |
| `writer` | `chronicler` | `workspace` | `knowledge` | — | Writer & editor: drafts, polishes, summarizes & translates articles, docs, memos, emails & proposals |

## 19 Built-in Skills (`builtins/skills/`)

### 16 General `ramulus-env` System Skills

Enabled general Skills are staged privately under `<skillsRoot>/ramulus-env/.skills/` and exposed individually where native discovery is supported.

- `ramulus-browser` (`browser`): built-in browser inspection, navigation, DOM/console/network reads, and capture
- `ramulus-computer` (`computer`): background-first window control, AX inspection, batched GUI actions, QuickJS scripts, waits, human handoff, MP4 recording with macOS HiDPI display or window selection up to 120 FPS
- `ramulus-computer-live` (when available) for live guidance and collaboration at the user’s explicit request
- `ramulus-video-studio` handles requested video edits, captions, tutorials and exports. Skip it for ordinary development work, screenshots and raw capture. An edit request never authorizes recording.
- `ramulus-core` (`core`): identity, `context --json`, CLI introspection, canonical exit codes, exit-code-6 receipt recovery
- `ramulus-genui` (`genui`): interactive native Ramulus-themed inline HTML surfaces (`::genui{...}`)
- `ramulus-help` (`help`): read-only product concept guides (work model, native vs. Ramulus boundaries, multi-Host)
- `ramulus-history` (`orchestration`): read-only search and inspection of past Ramulus Agent conversations
- `ramulus-library` (`library`): inspect, validate, export, and import Skills, Profiles, Suites, and Library entries
- `ramulus-native-cli` (`core`) selects GitHub, Android and Xcode tools, explains optional third-party AXe for Simulator gestures and guides setup.
- `ramulus-orchestration` (`orchestration`): recursive delegation, DAGs, reference-first `ContextBundle`, graph queries, reports, SSE wait
- `ramulus-plans` (`plans`): inspect, trigger, and review recurring/one-shot Plans and Run logs
- `ramulus-settings` (`core`) inspects or changes Workbench appearance, editing preferences and Agent session settings.
- `ramulus-spec` (`spec`): inspect, draft, revise under Planning Boundary, validate, and track Specs and Changes
- `ramulus-workspace-ops` (`workspace-ops`): workspace files/changes, directory dispatch, Host-managed terminals with SSE wait
- `ramulus-worktree` (`worktree`): topology discovery, conflict preview, atomic create/merge/reconcile

### 3 Role-Disjoint Companion Skills

Excluded from non-Companion sessions and mounted strictly by active `CompanionTurnRole`:

- `ramulus-companion-main` (`companion`): dual-plane publishing, progress, milestones, workers, delegation, memory gating
- `ramulus-companion-worker` (`companion`): asynchronous worker execution and `scratch/<task>/<worker>/` write isolation
- `ramulus-companion-delegate` (`companion`): isolated inter-Companion delegation execution and structured delegate reporting

## Adding a New Ramulus Capability (2-Step Contract)

Native discovery lists each enabled general Skill. The model can load its full guide and references directly and use `ramulus-env` as a fallback index. Each short description adds context. Same-name user Library Skills take precedence and the optional `ramulus-skills` router stays independent. Built-in guides require no installation or changes to user homes or repositories.

To expose a new Ramulus capability or workflow to Agents:

1. **Author a self-contained Skill under `builtins/skills/<feature>/SKILL.md`** (plus optional `references/*.md` L2 guides) with a crisp trigger `description` and exact CLI/API contract, validated by `@ramulus/profile`.
2. **Optionally add 2–3 lines of scenario guidance** in `packages/profile/src/resolver.ts` (and pass `guidanceScenario` + `envContext` at the Host launch site) *only* if the capability has a dedicated UI entry point.

Never add capability-hiding gates, `ELEVATED_CAPS` switches, or user-side Skill install steps merely to make an Agent aware of a built-in feature.

## Loading & Packaging

- **Runtime loader:** `@ramulus/profile` (`ProfileCatalog` and `topics.ts`) resolves this directory via `RAMULUS_BUILTINS_DIR` override → packaged app sibling/parent (`Contents/Resources/builtins`) → repository root (`builtins/`).
- **Desktop & CLI packaging:** `apps/desktop/scripts/bundle-computer.ts` stages `skills/`, `profiles/`, `suites/`, and `topics/` into `Contents/Resources/builtins/` alongside the bundled `host/main.mjs` and `cli/main.mjs`.
- **Native Rust driver:** `native/computer/crates/ramulus-computer-core/src/mcp_skills.rs` embeds `native/ramulus-computer-mcp/{SKILL,README}.md` at compile time via `include_str!`.
- **Validation:** Every package under `skills/`, `profiles/`, and `suites/` is verified by `@ramulus/profile` tests (`validatePackageDirectory`) for YAML frontmatter, `sha256` content digests, L1/L2 token budgets, zero warnings/errors across all 5 Profiles and 7 paradigm Suites (including zero hardcoded `executor`/`model`/`effort`), and zero executable scripts/symlinks.

> Note: Repository-development Agent skills live separately under `.agents/skills/` (symlinked into `.claude/skills/`) as required by external coding Agent conventions and are not shipped inside the Ramulus product catalog.

[Skill + CLI architecture](../docs/en/architecture/skill-cli-system.md) · [Source organization](../docs/en/architecture/source-organization.md)
