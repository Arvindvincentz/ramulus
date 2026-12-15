# Verification

[简体中文](../../zh-CN/engineering/verification.md) · [Documentation](../index.md)

Coding agents use [ramulus-dev](../../../.agents/skills/ramulus-dev/SKILL.md) for local tiered development, [ramulus-acceptance](../../../.agents/skills/ramulus-acceptance/SKILL.md) for product acceptance, and [ramulus-ci](../../../.agents/skills/ramulus-ci/SKILL.md) for commits, pushes, and online CI runs.

## Local focused vs. online formal verification

Ramulus separates **fast, focused local verification** from **formal, full-matrix online CI**. During day-to-day local work, test only the files, packages, crates, and product tiers you actually touched — do **not** run full-workspace `pnpm verify`, full-repo `knip` + type-aware Biome, all client builds, or `cargo test --workspace` on routine edits. Leave cross-package fan-out, cross-OS matrices, full packaging, cold regressions, and security audits to GitHub Actions.

| Layer | When | Runs where | Focused scope (what to run) | Explicitly NOT run here (owned by upper layers) | Target time |
| --- | --- | --- | --- | --- | --- |
| **L0 · Edit loop** | While writing/debugging code | Local | Single test file (`pnpm --filter @ramulus/<pkg> test <file>`), big-package fast unit subset (`test:unit` / `test:related`), or single Rust crate (`pnpm computer:test -p <crate> -- <filter>`). | Full package suites, Knip, type-aware whole-repo Biome, builds, cross-OS checks. | `< 10s` |
| **L1 · Fast local check** | Ready to check uncommitted edits | Local | `pnpm verify:fast` — fast Biome (`biome.fast.json`, ~0.3s) on changed files only + direct touched package `typecheck` + file-level `vitest --related` + auto-selected side-checks (`docs-i18n`, CI contracts, licenses, direct Rust crate). | Full-repo type-aware Biome (`noFloatingPromises`), Knip dead-code scan, transitive dependent packages, full `host`/`workbench-ui` suites. | `5 – 20s` |
| **L1.5 · Pre-push / PR check** | Before committing or pushing a task branch | Local | `pnpm verify:changed` (add `--direct` when touching broad shared packages like `packages/core` so PR CI handles the 16-package fan-out) — incremental Biome + `lint:arch` (+ Knip automatically on manifest/delete edits) + affected Turbo `typecheck`/`test` + auto side-checks (docs/CI/licenses/scoped Rust). | Unrelated client builds (`pnpm build`), full workspace `pnpm verify`, full Rust `--workspace`, `--release` builds, unrelated OS runtimes. | `30s – 2m` |
| **L2 · Local product acceptance (`T1–T5`)** | Whenever UI, E2E flow, native shell, Agent turn, or recovery logic changes | Local | Default isolated `pnpm accept:env up` (Host + Dev H5) for changed flows and multi-viewport/theme visual screenshot inspection; escalate to `--mode prod-h5`, `desktop`, `multi-host`, `accept:mobile`, or controlled live Agent turn **only** when those boundaries are touched. | Running Desktop/Mobile/Multi-Host harnesses for unrelated changes; substituting unit/DOM checks for visual or E2E proof. | `2 – 10m` |
| **L3 · PR CI gate** | Opening/updating a PR to `main` or `release/*` | Online CI (`ci.yml`) | Lightweight `plan` → full policy/secrets/type-aware Biome/Knip/licenses/contracts (`check`) + cached affected `typecheck`/`test` + sharded `host` (×3) & `workbench-ui` (×4) with GitHub annotations & JUnit + affected client builds with bundle-size budgets + Linux Xvfb Electron boot smoke + isolated Host/H5/headless browser/tablet CDP/multi-Host smoke + auto-discovered 15-crate `cargo-nextest` + Windows runtime/migrations guard (or macOS via `test-cross-platform` label) + iOS/Android native checks → `CI gate`. | Unrelated OS/mobile jobs not touched by the PR; daily cold-cache full matrix & security audits. | `5 – 12m` |
| **L4 · Main / release integration** | Pushing/merging to `main` or `release/*` | Online CI (`ci.yml`) | Full-history secret scan, full workspace regression (writing back shared Turbo cache), all 3 client builds + budgets + Electron Xvfb smoke, full Host/H5/tablet/multi-Host smoke, producing release-eligible `CI gate` evidence. | Daily cold-cache cross-OS & security audit sweeps. | `10 – 15m` |
| **L5 · Nightly & release qualification** | Daily `Nightly` (19:23 UTC) or manual dispatch | Online CI (`nightly.yml`) | Change-aware: when `main` advances, runs cold uncached full workspace tests, all builds + budgets + Electron Xvfb smoke, full Dev-H5 + **Prod-H5 `/pair#<code>` cookie auth & reload** + tablet CDP + multi-Host smoke + media pipeline benchmark summary, Linux/macOS/Windows all-crate `cargo-nextest`, Win+Mac runtime/migrations/Desktop staging, Android APK + iOS Simulator launch, and npm + RustSec/OSV security audits (auto-opening/closing failure alerts). | Never blocks routine PR merges. | `25 – 40m` |

### Quick decision cheatsheet ("I changed X → what should I run locally?")

| Touched area | Run locally (L0 / L1 / L1.5) | Escalate locally (L2)? | Handled automatically by online CI (L3–L5) |
| --- | --- | --- | --- |
| Single UI component / CSS (`packages/workbench-ui`) | `pnpm verify:fast` (or `pnpm --filter @ramulus/workbench-ui test:unit`) → `pnpm verify:changed` | `T1`: `pnpm accept:env` + `pnpm accept:tablet` / screenshots | 4-shard full UI suite, Web/Desktop/Mobile builds + budgets, tablet CDP sweep, Electron Xvfb smoke |
| Host logic / route / SQLite (`apps/host`) | `pnpm --filter @ramulus/host test <file>` or `test:unit` → `pnpm verify:fast` → `pnpm verify:changed` | `T2`/`T5`: `pnpm accept:env` (add `restart-host` / `--mode multi-host` if durable/peer) | 3-shard full Host suite, Windows/macOS SQLite WAL & migration guard, Host/H5/multi-Host smoke |
| Broad shared contract (`packages/core`, `client`, `i18n`) | `pnpm verify:fast` → `pnpm verify:changed --direct` (skip 16-package local fan-out unless validating a specific consumer) | Only affected product surfaces | Full transitive fan-out across all 19 packages, shards, and client builds |
| Relay / transport (`apps/relay`, `packages/relay-transport`) | `pnpm --filter @ramulus/relay-transport test` + `pnpm --filter @ramulus/relay test` → `pnpm verify:changed` | `T5`: `--mode multi-host --relay` if protocol/routing changed | `relay-transport` Rust golden parity + isolated multi-Host/Relay CI smoke |
| Docs / README / i18n copy (`docs/`, `README*.md`) | `pnpm verify:fast` (auto-runs `docs-i18n.test.ts`) | None (`T0`) | Policy `check` + `docs-i18n.test.ts` only (no builds or shards scheduled) |
| CI / release / verify scripts (`scripts/`, `.github/`) | `pnpm verify:fast` (auto-runs `node --test scripts/ci/*.test.mjs ...`) | Dry-run modified script | Full policy & contract suite + targeted workflow jobs |
| Rust driver / media / relay (`native/computer/`) | `pnpm computer:test --changed --direct` (or `-p <crate>`) → `pnpm computer:test --changed` | `T3` debug `pnpm computer:build` + isolated check only if daemon/IPC/OS backend changed | All 15 workspace crates auto-discovered via `cargo-nextest` across Linux/macOS/Windows + fmt/clippy/licenses |
| Electron / Mobile native shell (`apps/desktop`, `apps/mobile`) | `pnpm verify:fast` → `pnpm verify:changed` | `T3`: `--mode desktop` or `pnpm accept:mobile` | Linux Xvfb Electron boot smoke, Win/Mac Desktop staging, Android APK + iOS Simulator launch |

## Daily workflow

1. **Check local readiness once.** Run `pnpm doctor:dev` to confirm pinned Node/pnpm versions and optional toolchains (Rust, Chrome, Android SDK, Xcode simctl). Follow [local setup](../../../README.md#develop-locally) to run interactive dev surfaces.
2. **Iterate in L0/L1 (fast & focused).** Run single test files (`pnpm --filter @ramulus/host test src/host.test.ts`) or `pnpm verify:fast` while editing. Avoid running full workspace checks on every edit.
3. **Run L1.5 + L2 before pushing.** Run `pnpm verify:changed` (use `--direct` on wide shared-contract edits and let PR CI run the transitive fan-out; pass `--full-check` only if you specifically want local full-repo Knip + type-aware Biome). Complete the [acceptance tiers](#acceptance-tiers) for the layers you actually touched. Reserve full local `pnpm verify` for broad refactors when CI is unavailable.
4. **Review the commit.** Check `git status --short`, stage only intended paths, then run `git diff --cached` and `git diff --cached --check`. Keep local sessions, logs, and credentials out of the commit.
5. **Push a short-lived task branch and open a PR to `main` (or `release/*` for hotfixes).** Opening or updating the PR starts [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml). Record the run link, outstanding acceptance work, and scrubbed visual evidence where applicable (see [UI verification](#ui-verification) — prefer a short video for animations, complex interactions, multi-step flows, or dynamic visual effects; screenshots for frontend/styling changes; and supporting images whenever they aid understanding). After merging, verify the commit's `CI gate` before following the [release guide](releases.md).

### What CI covers

Use one branch per task and a separate worktree for each concurrent writer. Branch pushes without an open PR rely on local checks. The author supplies local acceptance evidence (visual craft, real Agent turns, native ergonomics) while online CI enforces formal full-scope verification.

| Event | Work and evidence |
| --- | --- |
| [PR to `main` or `release/*`](../../../.github/workflows/ci.yml) | Run a lightweight manifest-only `plan` job first so policy checks (`check`: incremental PR diff gitleaks scan, full zero-warning type-aware Biome, architecture boundaries, Knip dead-code/dependency audit, licenses, CI/release/verify/runtime-pin contracts and bilingual links) fan out in parallel with affected package verification (with read-only Turbo cache restore), Host (×3) and Workbench (×4) test shards (with GitHub Actions annotations and failure JUnit artifacts), affected Linux bundles with enforced size budgets, Linux Xvfb Electron boot & preload smoke (when Desktop is affected), isolated Host/H5 recovery + headless browser mount + standalone CDP tablet geometry sweep + multi-Host/Relay smoke (uploading logs on failure), auto-discovered 15-crate Rust `cargo-nextest` checks, applicable mobile native checks, and an automatic [Windows runtime & migration guard](../../../.github/workflows/ci-platform.yml) when platform-sensitive Host, CLI, Desktop main/packaging, `host-service`, launcher, or lockfile paths change (add the `test-cross-platform` PR label to opt into both Windows and macOS on demand). A newer PR revision supersedes the previous one. |
| Push to `main` or `release/*` | Run full-history secret scan, full workspace regression (updating the shared Turbo cache), all 3 client bundles with budgets + Linux Xvfb Electron boot smoke, full Host/H5/tablet/multi-Host smoke, and applicable Rust/mobile native checks on the merged commit. Each commit that passes `CI gate` on `main` or `release/*` is eligible for `release.yml` even if newer commits land later. |
| [Nightly](../../../.github/workflows/nightly.yml) at 19:23 UTC (or manual dispatch) | Standalone scheduled workflow with change detection (`scripts/ci/nightly-plan.mjs`): when `main` has not advanced since the last green Nightly, runs only time-sensitive npm + RustSec/OSV dependency security audits (with Markdown step summaries); when `main` advances (or `force=true`), runs cold uncached full workspace tests, all 3 bundles + enforced budgets + Linux Xvfb Electron boot smoke, full isolated Dev-H5 + **Prod-H5 `/pair#<code>` cookie auth & reload** + tablet CDP + multi-Host/Relay smoke + media pipeline benchmark summary, Linux/macOS/Windows full-crate `cargo-nextest` Rust checks, [Windows and macOS runtime, SQLite migration, and Desktop bundle staging checks](../../../.github/workflows/ci-platform.yml), and both mobile native jobs with macOS-hosted jobs staggered (`rust` → `platform_macos` → `ios`) to prevent hosted runner queue starvation. [Nightly failure alerts](../../../.github/workflows/ci-nightly-alert.yml) listen solely to `Nightly` on `main`, separate runner-capacity abandonment from code failures, and auto-close the tracking issue on recovery. Weekly [CodeQL](../../../.github/workflows/codeql.yml) and [Dependabot](../../../.github/dependabot.yml) (7-day version cooldown) cover static analysis and grouped dependency updates. |

The [planner](../../../scripts/ci/plan.mjs) compares a PR to its base SHA and a main push to the previous tip without needing `pnpm install`. It includes both ends of renames and resolves transitive workspace consumers directly from `package.json` manifests (mirroring Turbo's `transit` test/README boundary). Shared Core, package manifests, fixtures, built-ins and unclassified root inputs expand workspace coverage. An unknown diff runs all checks. Documentation and CI/local-verify tooling tests alone need only the plan, policy checks and gate. A Web-only change runs Web tests, the Web build, and Host/H5 + tablet CDP smoke. A Workbench change also rebuilds its consuming shells and runs Electron Xvfb smoke. Relay or relay-transport edits trigger multi-Host + Relay smoke automatically. Run `pnpm verify:changed --dry=json` to inspect local task selection.

[Host/H5 smoke](../../../scripts/accept-env.ts) uses a disposable home, tests WebSocket origin handling, an offline/recovery cycle, a Host restart with retained workspace data, a headless Chromium mount check (`--browser-smoke`), optional standalone CDP tablet geometry checks (`--tablet-cdp`), optional multi-Host + loopback Relay restart checks (`--multi-host`), and optional built Prod-H5 `/pair#<code>` + cookie reload persistence (`--prod-h5`). [Electron smoke](../../../scripts/ci/smoke-electron.mjs) launches the built Desktop binary under headless Xvfb against an isolated Host and asserts `window.ramulusDesktop` preload exposure, `#root` mount, and zero console/page errors. [Rust CI](../../../.github/workflows/ci-rust.yml) checks licenses, formatting (`cargo fmt --check`), Clippy (`-D warnings`), daemon compilation, Linux driver source archive integrity, and runs `node scripts/computer-test.mjs --ci --locked --runner nextest --profile ci` so every host-compatible crate across all 15 workspace crates (including `ramulus-computer`, `ramulus-computer-linux`, `ramulus-computer-runtime`, `ramulus-media-*`, and `ramulus-relay-core`) is auto-discovered and tested on Linux, macOS, and Windows.

Platform changes select the [iOS Simulator launch](../../../.github/workflows/ci-ios.yml) or the [Android debug APK check](../../../.github/workflows/ci-android.yml) independently. Shared mobile tooling and Capacitor configuration select both in parallel using the same mobile bundle. The iOS job allows six minutes for cold boot and uses the returned Simulator ID for installation, launch and shutdown. Keep signing keys, personal runners and live model credentials out of PR tests. Run the [acceptance tiers](#acceptance-tiers) locally for rendered UI, native ergonomics, external Agents, upgrades and durable recovery.

Rust, runtime and iOS Simulator checks default to Apple silicon (`macos-15`). The [runner selector](../../../.github/workflows/ci-macos-runner.yml) checks the latest ten failed runs for CI and Nightly failures in this repository. It looks back two hours for the same branch to cover follow-up pushes during long builds, and one hour for other branches. If a cancelled macOS job received no runner and executed no steps, the next check uses the other hosted pool (Intel uses `macos-15-intel`). If history is unavailable, the default applies. Intel runs the same checks and verifies only x86_64. Test failures still block merging. Release workflows are unchanged.

If a job receives no runner, re-run its **Select macOS runner** job and dependents to evaluate the previous attempt. Re-running just the failed macOS job reuses the original selection.

### Merge policy and recovery

The [main ruleset](../../../.github/rulesets/main-ci.json) and [release-branch ruleset](../../../.github/rulesets/release-branches.json) require a PR up to date with the target branch, resolved review threads and one GitHub Actions check, `CI gate`, while the [release-tag ruleset](../../../.github/rulesets/release-tags.json) prevents deleting or mutating published `v*` tags. The gate compares job outcomes with the plan. Missing evidence, cancellation, failure or an unplanned skip blocks the merge. The default approval count is zero. Request review from maintainers familiar with authorization, storage migrations, workflows and distribution when touching those areas. First-time fork contributors may need a maintainer to review workflow and build scripts before read-only CI can run. Signing and publication follow the separate [release procedure](releases.md).

Review the PR revision and required checks under the [active main rule](https://github.com/ramulus-ai/ramulus/rules/29388277). If main advances, update the branch through GitHub or merge main locally and push again. Review the new head and wait for fresh checks. For an authorized squash merge, set `PR` to the PR number and `SHA` to the full head commit you reviewed.

```sh
gh pr checks "$PR" --required --watch &&
  gh pr merge "$PR" --squash --match-head-commit "$SHA"
```

Confirm the PR is `MERGED` and find the main push run by its final SHA. If a check stays pending, verify the PR head, workflow approval, merge conflicts and the PR trigger. Retry infrastructure failures on the same SHA. Keep administrator bypass out of routine merges.

For initial setup, deploy the workflow first. From a clean checkout of a green main revision, an administrator previews with `node scripts/ci/protect-main.mjs` and provisions it once with `node scripts/ci/protect-main.mjs --apply`. The script only displays existing rulesets. Review changes to the existing rule in GitHub and verify effective rules with `gh api repos/{owner}/{repo}/rules/branches/main`. If a broken trigger blocks all repairs, an administrator can temporarily disable only **Require tested integration on main**, repair the workflow, verify main and re-enable that rule. Preserve history and release-tag protections.

| Local focus | Command |
| --- | --- |
| Environment readiness | `pnpm doctor:dev` |
| Web tests | `pnpm --filter @ramulus/web test` |
| Host fast unit vs heavy integration | `pnpm --filter @ramulus/host test:unit` / `test:integration` |
| Workbench fast unit vs heavy audit/perf | `pnpm --filter @ramulus/workbench-ui test:unit` / `test:heavy` |
| Relay Rust↔TS golden parity | `pnpm --filter @ramulus/relay-transport test` |
| Documentation parity | `pnpm --filter @ramulus/i18n test src/docs-i18n.test.ts` |
| CI, verify-plan, and distribution contracts | `pnpm exec node --test scripts/ci/*.test.mjs scripts/release*.test.mjs scripts/distribution-notices.test.mjs scripts/npm/*/*.test.mjs` |
| Transport, restart, headless mount, tablet CDP & multi-Host | `pnpm accept:env smoke --skip-screenshots --browser-smoke --tablet-cdp --multi-host --json` |
| Electron Desktop headless boot & preload smoke | `node scripts/ci/smoke-electron.mjs --json` (prefix `xvfb-run -a` on headless Linux) |

If a job fails, reproduce its command on the same commit (inspect uploaded failure JUnit XML or `accept-smoke-logs` / `electron-smoke-logs` artifacts first). For a timeout, run the affected file in isolation, then retry the wider suite with fewer workers, for example `VITEST_MAX_WORKERS=2 pnpm verify --concurrency=1`. Record both outcomes. After a code fix, check the new commit's run.

## Code checks

| Check | Tier | Command |
| --- | --- | --- |
| Fast edit-loop check (changed-file fast Biome, direct typecheck, `vitest --related`, auto side-checks) | L1 (default while editing) | `pnpm verify:fast` |
| Pre-push focused check (branch diff incremental check, affected Turbo `typecheck`+`test`, auto side-checks) | L1.5 (default before push) | `pnpm verify:changed` (add `--direct` on broad `core` edits; `--staged` for index; `--full-check` for full Biome+Knip) |
| Whole workspace, excluding builds (rare locally; CI covers full matrix) | Full fallback | `pnpm verify` |
| Fast changed-file Biome + architecture check | L0/L1 | `pnpm check:fast` |
| Full zero-warning type-aware Biome, architecture, and Knip dead code | CI / `--full-check` | `pnpm check` |
| Workspace checks plus licenses and integration icons | CI `check` | `pnpm check:ci` |
| Types | L0 | `pnpm typecheck`, or `pnpm --filter @ramulus/<name> typecheck` |
| Unit / integration / related tests | L0 | `pnpm --filter @ramulus/<name> test <file>`, `test:unit`, `test:related`, or `pnpm test` |
| Lint only | L0 | `pnpm lint` |
| Cross-file dead code and unused dependencies | CI / `--with-deadcode` | `pnpm lint:deadcode` |

`pnpm verify:fast` inspects uncommitted + untracked edits against `HEAD` (falling back to the merge base with `origin/main` / `main` when the working tree is clean), runs `biome.fast.json` (~0.3s, deferring the two whole-repo project-graph nursery rules to CI), runs direct package `typecheck`, runs file-level `vitest related --run`, and automatically triggers matching side-checks (`docs-i18n`, CI contract tests, license audits, or direct Rust crate tests).

`pnpm verify:changed` compares the working tree against the merge base of `origin/main` (or local `main`; override with `--base <ref>`, `--staged`, or `TURBO_SCM_BASE`). It uses fast Biome + `lint:arch` by default, automatically escalates to Knip when manifests/configs/deleted files change (or to full `pnpm check` when root lint/TS configs change or `--full-check` is passed), runs Turbo affected `typecheck` + `test` (pass `--direct` to skip transitive fan-out locally), and auto-runs matching side-checks. Append `--dry-run` or `--dry=json` to inspect task selection.

Turbo caches successful checks per package and includes transitive workspace source in each task's inputs. A change to a shared contract invalidates the relevant consumers' cached results. Use `pnpm verify --force` to re-execute cached tasks or `--concurrency=2` to limit parallel tasks on a smaller machine.

When multiple worktrees share one machine, set the maximum number of concurrent Workbench frontend bundles by writing a positive integer to `~/.config/ramulus-build/serialize`. For example, `2` allows two builds to run while a third waits. An empty file selects one slot. Web (including fixtures), Mobile and Desktop renderer builds using the project Vite configurations share these slots across worktrees for the same user. Slots are released on completion or process exit. Dev servers and previews run independently. Remove the file to disable the limit for subsequent builds.

On macOS, create an additional empty file named `memory-pressure` beside `serialize` for adaptive admission. Normal pressure allows the configured maximum. At warning pressure, a build starts only when all running frontend builds have finished. Critical pressure pauses new starts. If the system reading is unavailable, one build may run. Waiting builds recheck every two seconds. Running builds finish normally.

Packages with suites declare a `test` script (`@ramulus/host` also provides `test:unit`, `test:integration`, and `test:related`; `@ramulus/workbench-ui` provides `test:unit`, `test:heavy`, and `test:related`). For a single file, use `pnpm --filter @ramulus/host test src/host.test.ts`. Installed Agent handshake checks are opt-in and run outside the Turbo cache with `RAMULUS_LIVE_AGENTS=1 pnpm --filter @ramulus/agents test src/live.test.ts`.

### Rust Computer driver (`native/computer/`)

`native/computer/Cargo.toml` is a **15-crate workspace** (~5,000 unit tests across `ramulus-computer-*`, `ramulus-media-*`, and `ramulus-relay-core`) whose `[profile.release]` enables `lto = "fat"` with `codegen-units = 1`. TS-only runs of `pnpm verify:fast` and `pnpm verify:changed` never invoke Cargo; when `native/computer/` files change, use `pnpm computer:test` (powered by `cargo metadata` and `cargo-nextest` when installed) so routine work stays strictly scoped while online CI tests every host-compatible crate:

| Change scope | Minimal local check / build | Avoid during routine local work | Online CI (`ci-rust.yml`) |
| --- | --- | --- | --- |
| TS-only Computer code (`apps/host/src/computer/`, `apps/desktop/src/main/computer.ts`, `packages/client/`, `packages/workbench-ui/`; `native/computer/` untouched) | `pnpm verify:fast` / `pnpm verify:changed` and relevant TS `computer*.test.ts(x)`; reuse an existing binary (`RAMULUS_COMPUTER_BIN` / `--skip-cargo`) if running live T2/T3 checks | `pnpm computer:build`, `pnpm computer:test`, `pnpm computer:check-licenses`, `cargo test` | Skips `ci-rust.yml` completely |
| Rust pure logic / contracts / media / relay / overlay / motion (`ramulus-computer-contract`, `core`, `motion`, `overlay`, `ramulus-media-*`, `ramulus-relay-core`, or `uia` policy) | `pnpm computer:test --changed --direct` (or `pnpm computer:test -p <crate> -- <filter>`, which also runs `cargo check -p ramulus-computer`) | Bare `cargo test` / `--workspace`, `cargo build --release`, full T3 live streaming | Runs `computer-test.mjs --ci --locked --runner nextest` across all host-compatible crates on Linux/macOS/Windows |
| Rust dependencies or license policy (`native/computer/Cargo.toml`, `crates/*/Cargo.toml`, `Cargo.lock`, `deny.toml`) | `pnpm computer:check-licenses` + `pnpm computer:test --changed` | Running license audits on TS-only edits or triggering `--release` unnecessarily | Enforces `check-licenses.mjs`, `cargo fmt`, `clippy -D warnings`, and full host-OS `nextest` |
| Daemon entry, IPC/Media protocol, runtime, or OS backend (`ramulus-computer`, `ramulus-computer-runtime`, `ramulus-computer-macos`/`windows`/`linux`, `helpers/`) | `pnpm computer:test --changed` on the current host OS → debug `pnpm computer:build` → T3 live check (plus only matching `-- --ignored <name>` hardware tests when relevant) | Running other OS crates' tests, bare `cargo test --workspace`, or `cargo build --release` | Narrowly targets affected OS runner when OS-only crate changed, or all 3 OSes when shared |
| Cross-crate workspace refactor, Rust toolchain/workspace dependency upgrade, or release packaging | `pnpm computer:test --ci` (host OS) and/or `cargo build --release` / `prepare:bundle` / release workflow matrix | Routine feature or bugfix verification | Full 3-OS `ci-rust.yml` + `release.yml` signed builds |

## Acceptance tiers

Code checks are the baseline, not product acceptance. Match acceptance depth to every layer a change touches (**tiers are additive**):

| Tier | Scope | Minimum acceptance requirement |
| --- | --- | --- |
| **T0 · Logic & contracts** | Pure rules, schemas, models, `i18n`, pure-logic Rust crates in `native/computer/` | `pnpm verify:fast` while iterating + `pnpm verify:changed` before push (TS), or `pnpm computer:test --changed` (Rust), with targeted regression/edge tests covering affected consumers. |
| **T1 · Frontend styling & UI** | Workbench CSS, tokens, themes, components, layout, motion | T0 plus real rendered multi-state screenshots across affected viewports and themes, inspected visually with an inspect-fix-recapture loop (plus a short video/recording when animations, complex interactions, multi-step flows, or dynamic visual effects are involved). |
| **T2 · Full-chain flow** | UI / CLI ↔ Client SDK ↔ Host ↔ SQLite / FS / Git / SSE | T0 (+ T1 when UI changes) plus real isolated end-to-end execution through production entry points, verifying UI/CLI feedback, Host persistence/receipts/SSE, reload/restart survival, and at least one negative or recovery path. |
| **T3 · Native shells** | Electron main/preload/vibrancy/`<webview>`/supervisor, `native/computer` daemon/IPC/OS backends, Capacitor plugins | Escalate to native shells only when these boundaries are touched; verify on the actual target runtime (isolated `--mode desktop` via outer `ramulus computer` on the verified test window or Cua fallback, debug-rebuilt `ramulus-computer` when `native/computer/` changed or an existing binary for TS-only edits, or Mobile via project-native `pnpm accept:mobile` on Android Emulator / iOS Simulator); browser checks do not substitute. |
| **T4 · External Agents & live turns** | Agent adapters, streaming turns, permission/question relay, fork, Skills+CLI, Worktrees, orchestration, Native Sync | Deterministic protocol fixtures, live CLI handshake when probing/catalog changed, and at least one controlled real isolated Agent turn when an authorized runtime and model are available. |
| **T5 · Recovery, multi-Host & Relay** | SQLite transactions, command receipts, crash recovery, Worktree fences, pairing/revocation, Relay/weak-net | Real storage/process failure-and-reopen checks; escalate to `--mode multi-host [--peers N] [--relay]` only when touching multi-Host pairing, route switching, revocation, cross-Host dispatch, or Relay recovery. |

## Full-chain verification

When a change crosses process, storage, network, or runtime boundaries, verify it against a real isolated instance rather than mocks or synthetic fixtures alone:

- **Default isolated acceptance harness (`pnpm accept:env`)**: for most T1/T2/T4/T5 work, start an isolated test-port Host + Dev-mode H5 (Vite HMR, loopback-authenticated HTTP/SSE/WebSocket proxy, `/fixtures.html`, dev-only `?skipOnboarding=1&appearance=...&locale=...` direct-entry query parameters, live `pnpm accept:env fault` weak-network/offline/SSE/WebSocket fault injection, one-command `pnpm accept:env smoke` end-to-end checks with optional `--browser-smoke`, `--tablet-cdp`, `--prod-h5`, and `--multi-host`, seeded Git workspace, `<envDir>/bin/inner-ramulus` CLI shim, and auto-TTL watchdog) via `pnpm accept:env up --name <task> --root <temp-root> --json`. Escalate to `--mode prod-h5 --build`, `--mode desktop`, `--mode multi-host [--peers N] [--relay]`, or project-native `pnpm accept:mobile` (with Android Debug WebView CDP `webview-eval`/`webview-console` and iOS Simulator `ramulus computer` bridging) **only** when those production-bundle, multi-Host/Relay, or native boundaries are actually touched.
- **Keep outer drivers and inner SUT separate**: inside Ramulus sessions (`RAMULUS_AGENT_TOKEN`), use the outer `"$RAMULUS_CLI_BIN"` only to drive automation (`browser`, `computer`, `genui`), and use `<envDir>/bin/inner-ramulus` (or `pnpm accept:env cli --name <task> -- ...`) for every inner Host query or mutation so outer pinned credentials never leak into the test Host.
- **Confirm source identity**: ensure the running Host, CLI, built Web/Desktop assets, or `ramulus-computer` binary matches the edited working tree and dedicated port. When testing a newly built debug `ramulus-computer` (`pnpm computer:build`), pass `--computer isolated --computer-bin "$PWD/native/computer/target/debug/ramulus-computer"` (or set `RAMULUS_COMPUTER_BIN` explicitly) because default resolution prefers `target/release` over `target/debug`.
- **Isolate state completely**: use a task-owned `RAMULUS_HOME` (which automatically isolates spaces under `<RAMULUS_HOME>/spaces`; optionally override `RAMULUS_SPACES_DIR` / `RAMULUS_PERSONAL_DIR`), a non-default `--port` (never `4317`), and disposable test workspaces or native Agent config roots (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, etc.) stored outside the repository. Never touch the user's live `~/.ramulus`, `~/Ramulus`, running managed Host, or real workspaces.
- **Verify both sides and persistence**: drive the real user entry point, inspect both UI/CLI behavior and authoritative Host state (`inner-ramulus ... --json`, receipts, SQLite/files/Git, SSE/WebSocket), then reload the client or run `pnpm accept:env restart-host --name <task> --json` to confirm durability without duplicate side effects.
- **Cover boundaries and hygiene**: exercise at least one relevant failure, authorization denial, cancellation, or receipt-recovery path; check for zero uncaught console errors, unexpected failed network/SSE loops, unhandled Host errors, or leaked child processes, and tear down via `pnpm accept:env down --name <task> --json`.

Concrete isolated launch and teardown recipes live in [e2e-recipes.md](../../../.agents/skills/ramulus-acceptance/references/e2e-recipes.md).

## UI verification

| Target | Primary inside Ramulus | Fallback (outside Ramulus, CI, or when outer driver is unavailable/under test) |
| --- | --- | --- |
| Dev/Prod H5 (`pnpm accept:env`), `fixtures.html`, DOM/CSS/layout | Outer `"$RAMULUS_CLI_BIN" browser` (`ramulus-browser`) | `agent-browser` or standalone CDP (`pnpm accept:tablet --driver cdp`, `smoke --browser-smoke`) |
| Isolated Electron Desktop (`--mode desktop`, T3 only): vibrancy, `<webview>`, native focus/IME/dialogs | Outer `"$RAMULUS_CLI_BIN" computer` targeting the exact task window with background input (`ramulus-computer`) | Cua (`cua-driver`, background-first); headless boot/preload check via `scripts/ci/smoke-electron.mjs` |
| Capacitor native mobile features (`apps/mobile`, T3 only) | Project-native `pnpm accept:mobile` (Android Emulator `adb`/`emulator` & iOS Simulator `xcrun simctl`, bridged to `pnpm accept:env`) | Direct `adb` / `xcrun simctl` / physical device |

When appearance, layout, responsive behavior, themes, or interaction ergonomics are part of the change, look directly at the rendered screenshots or live view rather than relying on DOM or accessibility assertions alone:

- **Target actual changed states**: open every affected view, wizard step, dialog, popover, sheet, or inspector and cover populated, empty, loading/streaming, dense/overflow, error/recovery, focus/active, and open/close/interrupted transitions as applicable.
- **Cover affected viewports**: scoped edits check at least affected desktop (`1440 × 900`) and phone (`390 × 844`), plus landscape tablet when relevant; shell, navigation, header, sidebar, composer, overlay, or multi-column layout edits cover all four Ramulus tiers with **both landscape and portrait tablet** viewports (`wide`: desktop `1440 × 900` and landscape tablet PWA `1180 × 820` / `1024 × 768`; `medium-dock`: landscape tablet H5 `1024 × 640` / `860 × 640`; `medium-sheet`: portrait tablet `820 × 1180`; `mobile`: phone `390 × 844`) plus narrow split panes (`≤ 600px`) and short phone landscape (`≤ 900 × ≤ 500`) where relevant. On landscape tablet H5/PWA specifically verify coarse-pointer hit targets (`≥ 44 × 44px`), bottom-left dock/rail overlays under constrained heights (`600–768px`), and both `rail=off` and `rail=on` — enforced automatically in CI by `tablet-landscape-audit.test.tsx` and `pnpm accept:tablet --driver cdp`, and runnable live against any isolated `accept:env` via `pnpm accept:tablet --env <name> --json`.
- **Cover theme, material, and locale**: inspect both Light and Dark modes; spot-check a non-default palette and `--tl: 0` / `prefers-reduced-transparency` when editing color or glass tokens; check both `zh-CN` and `en` when labels, headers, or the fixed `54px` rail could overflow.
- **Keep fixtures and real surfaces distinct**: `fixtures.html` (`pnpm --filter @ramulus/web build:fixtures`) is ideal for fast multi-state visual sweeps, but changes involving real data wiring or Electron chrome must also be verified on the real Host + Web/H5 or Desktop surface.
- **Inspect, fix, and re-capture**: audit screenshots against [DESIGN.md](../../../DESIGN.md) and [visual-checklist.md](../../../.agents/skills/ramulus-acceptance/references/visual-checklist.md); fix visible craft defects and re-capture to confirm.
- **Share visual evidence directly (acceptance & PRs)**: match the media format to the change rather than reporting text alone, keeping all captures scrubbed of private data:
  - **Animations, complex interactions, multi-step interaction flows, or dynamic visual effects**: prefer a short video or screen recording (live capture or labeled sampled frames; normal speed first, optional slow-motion pass; if recording is unavailable, state why and fall back to key-frame screenshots).
  - **Frontend, layout, theme, or styling changes (static visuals)**: share key final screenshots (and before/after comparisons when visual defects were fixed).
  - **Supporting visuals whenever they aid understanding**: even beyond pure styling edits, include helpful screenshots, annotated captures, or diagrams whenever they make a workflow, bug reproduction, or design easier to understand.
  - Inside Ramulus, present videos and screenshot sets via `ramulus-genui` (`data-rm-video` / `data-rm-showcase` / `data-rm-compare` / `data-rm-img` with exact absolute paths); when another chat environment explicitly supports inline HTML rendering, follow its documented specification; otherwise attach or embed media directly if supported, and fall back to readable out-of-repo file paths only in plain-text environments (without deleting referenced files before reporting).

### Mobile native T3 matrix (`apps/mobile`)

When a change touches mobile shell layout, themes, frosted glass, system bars, soft keyboard, gestures, or Capacitor plugins, run `pnpm verify:changed` (including `mobile-parity-audit.test.ts` and `native-contract.test.ts`), rebuild the native app from the current working tree, and verify on an Android emulator/device or iOS Simulator:

1. **Cold start & splash**: Light and Dark launches show matching splash/window backgrounds with zero white flash or post-mount safe-area jump.
2. **System bars & edge-to-edge**: Switching across all 6 palettes and Light/Dark updates both top status bar and bottom navigation/gesture bar icon polarity and canvas color cleanly.
3. **Typography stability**: Raising OS font size to 130% does not double-scale WebView controls or clip capsules/headers.
4. **Soft keyboard**: Opening and closing the IME in Composer, BottomSheet, and search produces zero double-offset jump and zero `100dvh` reflow thrash.
5. **Edge gestures**: Left-edge swipe-back in detail views and Settings does not collide with Android's system edge-back gesture.
6. **Visual parity**: Single healthy remote Host keeps cards, workspace picker, and detail headers clean (progressive disclosure), and floating glass surfaces render crisply while honoring `prefers-reduced-transparency`.
7. **Native bridges**: Selection haptics, voice recording, multi-photo gallery selection, file export via OS Share/Save sheet, and external OAuth links (`Browser.open`) work end to end.
8. **Build freshness**: **Settings › About** displays the expected build SHA matching the current working tree.

## Evidence boundaries

Do not present weaker evidence as proof of a stronger layer:

- `typecheck`, `lint`, and unit/`happy-dom` tests do not establish visual quality or real end-to-end behavior.
- DOM or accessibility queries do not establish visual alignment, concentric radii, contrast, glass clarity, or absence of clipping.
- `fixtures.html` synthetic data does not establish real Host API, auth, SQLite persistence, or SSE transport.
- Web/H5 browser checks do not establish Electron native shell (`preload`, vibrancy, `<webview>`, local supervisor) or Capacitor native plugin behavior.
- Fake Agent adapters and `RAMULUS_LIVE_AGENTS=1` handshakes (which send no prompts) do not establish real Agent turn execution, streaming, permission relay, or cancellation.
- Rust `cargo check` and `pnpm computer:test -p <crate>` do not establish live `ramulus-computer` IPC/media streaming, OS permissions, background input delivery, or Host/Desktop integration.
- Compiling or testing a non-host OS crate (`ramulus-computer-linux`, `ramulus-computer-windows`, or `ramulus-computer-macos` off its target OS) only exercises stubs and does not establish native behavior on that target OS.

## Reporting

Report the touched scope and acceptance tiers, source and isolated environment under test, exact commands and results for local L0–L2 checks and online L3–L5 checks, real full-chain flows observed, the visual coverage matrix (`surface × viewport × theme × state`) with findings and key visual evidence — short videos for animations, complex interactions, multi-step flows, or dynamic visual effects; key final screenshots or before/after comparisons for frontend and styling changes; and supporting images whenever they aid understanding (rendered via `ramulus-genui` inside Ramulus, per the environment's inline HTML specification when explicitly supported, embedded directly when supported, or linked by readable out-of-repo path otherwise) — and every check that was not run or blocked. Keep fixture, browser-only, desktop, mobile-native, and live-Agent evidence strictly distinct.
