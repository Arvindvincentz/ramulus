# @ramulus/profile

[简体中文](README.zh-CN.md)

The `accountAdditions` snapshot freezes additional Library resources for each targeted launch profile. The Host selects the active account after resolving authentication, then strips the private map before starting the adapter. Existing snapshots without this field remain valid.

Self-contained Skill, Profile (role package), Suite (orchestration mode package), and offline L3 Help Topic loader, registry, validator, and L0–L3 adoption resolver backed by the unified root [`builtins/`](../../builtins/README.md) catalog.

## Package model

- **Skill (`SKILL.md` + `references/*.md`):** Single reusable capability or workflow with YAML frontmatter, deterministic `sha256` content digest, `domain` metadata, and L2 reference files.
- **Profile (`PROFILE.md` + `references/` + bundled `skills/` + optional `mcp.json`):** Self-contained single Agent role specifying `access` (`workspace` | `read-only`), `nativeSubagentEligible`, and Capability Routing metadata:
  - `archetype?: RoleArchetype` (`planner | scout | builder | critic | chronicler`)
  - `executor?: ExecutorId | null` (and optional `model`, `effort`; built-in Profiles leave these omitted/`null`)
  - `preferHeterogeneousFrom?: PackageSlug[]` (up to 8 upstream profile slugs to avoid running on the same executor)
  - `requiredHostTags?: string[]` (up to 8 host capability/platform tags such as `"computer:ready"` or `"peer:ready"`)
  - `category?: SuiteCategory`, `whenToUse?: string`, `starters?: SuiteStarter[]`
- **Suite (`SUITE.md` + `orchestration.yaml` + optional `profiles/` + shared `skills/` + `references/` + read-only `templates/`):** Generalized collaboration paradigm defining delegation topology, `worktreePolicy`, acceptance gates, reference-first composition metadata (`requiresProfiles`, `requiresSkills`), and discovery metadata:
  - `category: SuiteCategory` (`delivery | quality | knowledge | multi-host`, default `"delivery"`)
  - `whenToUse?: string` (concise usage guidance shown in `SuitePopover` and `SuiteGallery`)
  - `starters?: SuiteStarter[]` (up to 4 `{ label, prompt }` draft starters)
  - `requiresProfiles?: PackageSlug[]` & `requiresSkills?: PackageSlug[]` (explicit portable dependencies; `exportSuitePackage` supports optional `{ bundleProfiles, bundleSkills }` / `--bundle` for zero-dependency offline sharing)
- **Help Topics (`topics/*.md`):** Curated offline L3 guides powering `ramulus help <topic>`.

The `@ramulus/profile/topics` entry loads the help catalog independently of the Skill, Profile and Suite loaders.

## Frontmatter round-trip, validation & `unknown_profile_ref` warnings

Validation warns above 2,400 estimated tokens for a Skill body and 4,000 for each reference file. The Agent reads these on demand. Active Profile and Suite bodies enter the session instructions directly and retain a 900-token recommendation each. These counts exclude YAML frontmatter on entry files. Warnings preserve the full text. Built-in packages must pass validation without warnings.

- **Deterministic YAML subset (`src/frontmatter.ts`):** `parseFrontmatter`, `parseYaml`, and `renderFrontmatter` parse and serialize scalars, arrays, and nested object arrays (such as `starters: [{ label, prompt }]`) without external YAML dependencies.
- **Canonical digest round-trip (`src/loader.ts`):** `canonicalProfileFiles` writes `archetype`, `executor`, `model`, `effort`, `preferHeterogeneousFrom`, `requiredHostTags`, `category` (when non-default), `whenToUse`, and `starters` when defined/non-empty, and `canonicalSuiteFiles` writes `category`, `whenToUse`, `starters`, `requiresProfiles`, and `requiresSkills`, so `exportProfilePackage` / `exportSuitePackage` → `validatePackageDirectory` → `loadProfileDirectory` / `loadSuiteDirectory` round-trips with identical `sha256` `digest`.
- **Library conversion (`src/resolver.ts`):** `libraryProfileToPackage` and `librarySuiteToPackage` preserve all Profile routing fields (`archetype`, `executor`, `model`, `effort`, `preferHeterogeneousFrom`, `requiredHostTags`) and Suite metadata (`category ?? "delivery"`, `whenToUse`, `starters`, `requiresProfiles`, `requiresSkills`).
- **Dynamic Profile reference validation (`loadSuiteFromMap` vs. built-in strictness):**
  - Known standalone built-in Profiles are discovered dynamically from `builtins/profiles/` (`discoverBuiltinStandaloneProfileNames()`, or passed via `options.knownProfileNames`).
  - `entryProfile` resolves against `suite.profiles`, `knownProfileNames`, or `requiresProfiles`. An undeclared, unbundled `entryProfile` emits an **`error`** (`missing_entry_profile`); an external `entryProfile` declared in `requiresProfiles` emits an informative **`warning`** (`external_profile_ref`) so shared community Suites validate cleanly offline.
  - Built-in package tests (`src/profile.test.ts`) enforce **zero errors and zero warnings** across all 5 standalone built-in Profiles and 7 paradigm Suites and verify every referenced profile resolves across `suite.profiles` + `ProfileCatalog`, with zero hardcoded `executor`/`model`/`effort`.

## Unified built-in catalog (`builtins/`)

`resolveBuiltinsDir()` locates the unified catalog via `RAMULUS_BUILTINS_DIR` override → packaged app sibling/parent (`Contents/Resources/builtins`) → repository root `builtins/`:

- **17 built-in Skills** under `builtins/skills/`: 14 general built-in Skills (`ramulus-browser`, `ramulus-computer`, `ramulus-computer-live` when available, `ramulus-video-studio`, `ramulus-core`, `ramulus-genui`, `ramulus-help`, `ramulus-history`, `ramulus-library`, `ramulus-orchestration`, `ramulus-plans`, `ramulus-spec`, `ramulus-workspace-ops`, `ramulus-worktree`) plus 3 role-disjoint Companion Skills (`ramulus-companion-main`, `ramulus-companion-worker`, `ramulus-companion-delegate`).
- **5 standalone built-in Profiles** under `builtins/profiles/` mapped 1:1 across all 5 `RoleArchetype`s and both everyday knowledge work and software engineering: `coordinator`, `researcher`, `builder`, `reviewer`, `writer`.
- **7 generalized paradigm built-in Suites** under `builtins/suites/` (reference-first composition of 3–4 roles from the 5 standalone Profiles, zero suite-local profile clones):
  - `delivery`: `goal-driven` (`hub-spoke`), `spec-driven` (`pipeline-dag`, `requiresSkills: [ramulus-spec]`), `parallel-fanout` (`worktree-fanout`), `pipeline` (`pipeline-dag`)
  - `knowledge`: `council` (`council`)
  - `quality`: `bakeoff` (`worktree-fanout`)
  - `multi-host`: `cross-host` (`cross-host-hybrid`)
- **9 L3 Help Topics** under `builtins/topics/`: `work-model`, `agent-grants`, `worktrees`, `orchestration`, `multi-host`, `recovery`, `exit-codes`, `skills`, `spec`.

## Guidance-first adoption, L0 team summary & `ramulus-env`

`resolveAgentAdoption()` assembles a compact, scenario-tailored **L0 Environment Guidance** header (`buildL0Bootstrap()`, capped at 350 estimated tokens by default and 700 for Companion Main via `estimateTokens`, parameterized by `GuidanceScenario` — `default`, `spec`, `orchestration`, `browser`, `computer`, or `companion` — plus live zero-I/O `RamulusEnvContext` workspace/repo/asset facts) and mounts all enabled general built-in Ramulus Skills (honoring `builtinSkillsPolicy` and retaining the required skill for dedicated Browser, Computer, and Spec workflows) into `adoption.skills` for automatic zero-install staging behind the `ramulus-env` System Skill Router inside Host-private directories (never modifying user homes or repositories). Disabling a built-in Skill removes it from `adoption.skills` and suppresses its matching L0 guidance lines (and omits `ramulus-env` completely when all general built-in Skills are turned off).

When a Suite is active, `ResolveAdoptionInput.resolvedRosterSummary` (`{ role, archetype?, executor }[]`) lets `buildL0Bootstrap()` append:

- A compact team summary (`Team (<suite>): role[archetype]=executor, ...`), and
- The delegation directive instructing the Agent to pass `--profile <role>` and omit `--executor`/`--model`/`--effort` when calling `"$RAMULUS_CLI_BIN" assignment apply` or `agent delegate` so Host Capability Routing and user defaults govern child dispatch.
- For Suites declaring `requiresSkills: [ramulus-spec]` (such as `spec-driven`), L0 orchestration guidance also highlights `ramulus-spec`, the Planning Boundary before human approval, and `ramulus spec task check`.

Companion Main’s L0 guidance targets a first reply in 3–5 seconds. For work beyond one quick lookup, Main publishes a short update, dispatches work asynchronously through Companion Workers and confirms each accepted Worker ID before returning to chat. When dispatch is blocked, Main explains the reason and next step without polling or interrupting other work. Workers aim to report early evidence within 30 seconds. Main aims to deliver a verified finding or a concrete blocker within the first minute. These are behavioral targets. Timing depends on the executor and available capacity.

Deterministic trimming (`withoutCustom` → `withConciseDelegation` → `withoutRoster` → `withoutEnv` → minimal) keeps the header within its scenario budget even for large rosters. Companion-turn-internal `ramulus-companion-{main,worker,delegate}` Skills are excluded from non-Companion sessions and kept strictly disjoint by `companionRole`. User Workspace Library, Profile, and Suite skills merge ahead of built-ins with override precedence; `summary` reports `guidanceScenario` and `systemRouter`.

- Entry: `src/index.ts` (and `@ramulus/profile/topics` → `src/topics.ts`)
- Workspace dependencies: `@ramulus/core`

[Built-ins catalog](../../builtins/README.md) · [Skill + CLI architecture](../../docs/en/architecture/skill-cli-system.md) · [Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
