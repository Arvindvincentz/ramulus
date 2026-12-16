---
name: ramulus-dev
description: "Set up, run or change Ramulus from this repository using the tiered local focused verification workflow (L0 edit loop, L1 verify:fast, L1.5 verify:changed, scoped computer:test) while delegating full-matrix verification to online CI."
---

# Develop Ramulus

## Work with contributors

Follow [CONTRIBUTING.md](../../../CONTRIBUTING.md). Ramulus is a public, collaboratively maintained open-source project. Check the issue and related PRs before changing shared contracts. Keep private implementation changes focused. For released APIs, configuration, data and mixed Host and Client versions, cover compatibility, migration and recovery in tests and docs. Keep sensitive reports private.

## Select the working tree and check environment

Read [AGENTS.md](../../../AGENTS.md), [ARCHITECTURE.md](../../../ARCHITECTURE.md), [DESIGN.md](../../../DESIGN.md) and the relevant package README. Check `git status --short --branch` and the staged diff before editing. Keep concurrent work intact. When the checkout contains unrelated changes, verify the intended patch on its actual base in an isolated worktree if those changes can affect the result.

Run `pnpm doctor:dev` to verify pinned Node ([`.node-version`](../../../.node-version)) and pnpm ([package.json](../../../package.json)) versions plus optional surface toolchains (Rust/nextest, Chrome, Android SDK, Xcode simctl). In a fresh checkout or after dependency changes, run `pnpm install --frozen-lockfile` from the root. Investigate a lockfile mismatch before regenerating it.

## Run the relevant surface

Use the [development commands](../../../README.md#develop-locally) for interactive work. `pnpm dev` opens Desktop and can start the local Host. `pnpm dev:all --web` starts Web with the Host or connects to an existing one. Check which Host owns the port before testing. Leave shared services running.

For disposable tests, use [ramulus-acceptance](../ramulus-acceptance/SKILL.md) to start an isolated Host and client (`pnpm accept:env up`). Verify the running source revision and data root. Keep the outer automation tools separate from the inner test CLI.

## Tiered local verification (focused locally, full matrix in online CI)

**Default rule:** Keep local verification strictly layered and focused on what changed. Do **not** run full-workspace `pnpm verify`, full-repo `knip` + type-aware Biome, all client builds, or `cargo test --workspace` on routine edits — online GitHub Actions CI owns formal full-scope regression, cross-OS matrices, bundle budgets, and security audits. See [Local focused vs. online formal verification](../../../docs/en/engineering/verification.md#local-focused-vs-online-formal-verification).

### L0 · Edit loop (< 10s)
- Run the exact test file you are editing: `pnpm --filter @ramulus/host test src/host.test.ts`.
- On large packages, use stratified scripts instead of the whole suite:
  - `@ramulus/host`: `pnpm --filter @ramulus/host test:unit` (fast unit) / `test:integration` (heavy SQLite/CLI/recovery) / `test:related <files...>`
  - `@ramulus/workbench-ui`: `pnpm --filter @ramulus/workbench-ui test:unit` (fast components) / `test:heavy` (perf/audit/large suites) / `test:related <files...>`
- For quick changed-file formatting/lint + architecture boundaries: `pnpm check:fast` (~0.7s).
- For Rust (`native/computer/`): run `pnpm computer:test -p <crate> -- <filter>` (never bare `cargo test` or `--release`).

### L1 · Fast local check (5–20s — default while iterating)
- Run `pnpm verify:fast`.
- It inspects uncommitted + untracked edits against `HEAD` (falling back to the branch diff against `main` when clean), runs `biome.fast.json` on changed files only (~0.3s), checks direct touched packages with `tsrs`, runs file-level `vitest related --run`, and auto-runs matching side-checks (`docs-i18n.test.ts`, CI/release contract tests, `check:licenses`, or direct touched Rust crate tests).
- Append `--dry-run` or `--json` to inspect planned steps.

### L1.5 · Pre-commit / pre-push focused check (30s – 2m — default before pushing)
- Run `pnpm verify:changed`.
- It compares against the merge base with `origin/main` or local `main` (override with `--base <ref>`, `--staged`, or `TURBO_SCM_BASE`), runs incremental fast Biome + `lint:arch` (automatically adding Knip when manifests/configs/deleted files change, or full `pnpm check` when root lint/TS configs change or `--full-check` is passed), runs affected Turbo `typecheck` + `test`, and auto-runs matching side-checks (`docs-i18n`, CI/release/npm contract tests, `check:licenses`, and scoped `pnpm computer:test --changed` when `native/computer/` changed).
- **Wide shared-contract edits (`packages/core`, `packages/client`, `packages/i18n`)**: run `pnpm verify:changed --direct` locally to avoid 16-package local fan-out and let PR CI run the full transitive matrix in parallel.
- Append `--dry-run` or `--dry=json` to inspect task selection.

### L2 · Local product acceptance
- Automated checks are only the baseline. Apply [ramulus-acceptance](../ramulus-acceptance/SKILL.md) for the exact product tiers touched (`T1–T5`), defaulting to isolated `pnpm accept:env`.

### When full local verification IS justified (rare)
- Run `pnpm verify` (add `--force` for uncached) **only** when explicitly requested, when performing workspace-wide tooling/contract refactors without CI access, or when reproducing a full-workspace CI failure locally.
- For Rust cross-crate or toolchain refactors, run `pnpm computer:test --ci` (auto-discovers all host-OS-compatible crates across the 15-crate workspace).
- Never skip reporting what was deferred to online CI (`full type-aware Biome`, `Knip`, transitive consumers, cross-OS/mobile jobs).

Report what changed, the source, local checks run (and what is deferred to online CI), and any remaining limitations. When the request includes committing, pushing or following Actions, continue with [ramulus-ci](../ramulus-ci/SKILL.md).
