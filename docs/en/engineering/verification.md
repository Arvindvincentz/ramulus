# Verification

[简体中文](../../zh-CN/engineering/verification.md) · [Documentation](../index.md)

Coding agents use [ramulus-dev](../../../.agents/skills/ramulus-dev/SKILL.md) for local work, [ramulus-acceptance](../../../.agents/skills/ramulus-acceptance/SKILL.md) for product checks and [ramulus-ci](../../../.agents/skills/ramulus-ci/SKILL.md) for commits, pushes and Actions runs.

## Daily workflow

1. **Develop locally.** Follow [local setup](../../../README.md#develop-locally). Run the affected test file while iterating. Use `pnpm lint` for quick feedback on lint rules.
2. **Before committing**, run `pnpm verify:changed` and the [acceptance checks](#acceptance-tiers) for the affected paths. The command includes `pnpm check` and selects package type checks and tests. For broad changes to shared contracts or tooling, or when CI is unavailable, run `pnpm verify` locally for the full workspace.
3. **Review the commit.** Check `git status --short`, stage the intended paths, then run `git diff --cached` and `git diff --cached --check`. Keep local sessions, logs and credentials out of the commit.
4. **Push a short-lived task branch and open a PR to `main` (or `release/*` for hotfixes).** Opening or updating the PR starts [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml). Record the run link, outstanding acceptance work, and scrubbed visual evidence where applicable (see [UI verification](#ui-verification) — prefer a short video for animations, complex interactions, multi-step flows, or dynamic visual effects; screenshots for frontend/styling changes; and supporting images whenever they aid understanding). After merging, verify the commit's `CI gate` before following the [release guide](releases.md).

### What CI covers

Use one branch per task and a separate worktree for each concurrent writer. Branch pushes without an open PR rely on local checks. The author supplies acceptance evidence and fixes failures on that branch.

| Event | Work and evidence |
| --- | --- |
| [PR to `main` or `release/*`](../../../.github/workflows/ci.yml) | Run a lightweight manifest-only `plan` job first so policy checks (`check`: incremental PR diff gitleaks scan, zero-warning Biome, architecture boundaries, Knip dead-code/dependency audit, licenses, CI/release/runtime-pin contracts and bilingual links) fan out in parallel with affected package verification (with read-only Turbo cache restore), Host (×3) and Workbench (×4) test shards, affected Linux bundles with size summaries, recovery + headless browser smoke, applicable Rust and mobile native checks, and an automatic [Windows runtime & migration guard](../../../.github/workflows/ci-platform.yml) when platform-sensitive Host, CLI, Desktop main/packaging, `host-service`, launcher, or lockfile paths change (add the `test-cross-platform` PR label to opt into both Windows and macOS on demand). A newer PR revision supersedes the previous one. |
| Push to `main` or `release/*` | Run full-history secret scan, workspace regression (updating the shared Turbo cache), all bundles, recovery + headless browser smoke and applicable Rust and mobile native checks on the merged commit. Each commit that passes `CI gate` on `main` or `release/*` is eligible for `release.yml` even if newer commits land later. |
| [Nightly](../../../.github/workflows/nightly.yml) at 19:23 UTC (or manual dispatch) | Standalone scheduled workflow with change detection (`scripts/ci/nightly-plan.mjs`): when `main` has not advanced since the last green Nightly, runs only the time-sensitive npm + RustSec/OSV dependency security audits (with Markdown step summaries); when `main` advances (or `force=true`), runs cold full workspace tests, all bundles + bundle-size reports, recovery + headless browser smoke, Linux/macOS/Windows Rust checks, [Windows and macOS runtime, SQLite migration, and Desktop bundle staging checks](../../../.github/workflows/ci-platform.yml), and both mobile native jobs with macOS-hosted jobs staggered (`rust` → `platform_macos` → `ios`) to prevent hosted runner queue starvation. [Nightly failure alerts](../../../.github/workflows/ci-nightly-alert.yml) listen solely to `Nightly` on `main`, separate runner-capacity abandonment from code failures, and auto-close the tracking issue on scheduled or manual recovery. Weekly [CodeQL](../../../.github/workflows/codeql.yml) and [Dependabot](../../../.github/dependabot.yml) (7-day version cooldown) cover static analysis and grouped dependency updates. |

The [planner](../../../scripts/ci/plan.mjs) compares a PR to its base SHA and a main push to the previous tip without needing `pnpm install`. It includes both ends of renames and resolves transitive workspace consumers directly from `package.json` manifests (mirroring Turbo's `transit` test/README boundary). Shared Core, package manifests, fixtures, built-ins and unclassified root inputs expand workspace coverage. An unknown diff runs all checks. Documentation and CI policy tests alone need only the plan, policy checks and gate. A Web-only change runs Web tests, the Web build and Host/H5 smoke. A Workbench change also rebuilds its consuming shells. Run `pnpm verify:changed --dry=json` to inspect local task selection.

[Host/H5 smoke](../../../scripts/accept-env.ts) uses a disposable home, tests WebSocket origin handling, an offline/recovery cycle, a Host restart with retained workspace data, and a headless Chromium mount check (`--browser-smoke`, verifying zero uncaught exceptions and zero console errors). [Rust CI](../../../.github/workflows/ci-rust.yml) checks licenses, formatting (`cargo fmt --check`), Clippy (`-D warnings`), daemon compilation, Linux driver source archive integrity, and portable + OS-specific crate tests across Linux, macOS and Windows.

Platform changes select the [iOS Simulator launch](../../../.github/workflows/ci-ios.yml) or the [Android debug APK check](../../../.github/workflows/ci-android.yml) independently. Shared mobile tooling and Capacitor configuration select both in parallel using the same mobile bundle. The iOS job allows six minutes for cold boot and uses the returned Simulator ID for installation, launch and shutdown. Keep signing keys, personal runners and live model credentials out of PR tests. Run the [acceptance tiers](#acceptance-tiers) separately for rendered UI, platform behavior, external Agents, upgrades and durable recovery.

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
| Web tests | `pnpm --filter @ramulus/web test` |
| Documentation | `pnpm --filter @ramulus/i18n test src/docs-i18n.test.ts` |
| CI and distribution contracts | `node --test scripts/ci/*.test.mjs scripts/release*.test.mjs scripts/distribution-notices.test.mjs scripts/npm/*/*.test.mjs` |
| Transport, restart and headless mount | `pnpm accept:env smoke --skip-screenshots --browser-smoke --json` |

If a job fails, reproduce its command on the same commit. For a timeout, run the affected file in isolation, then retry the wider suite with fewer workers, for example `VITEST_MAX_WORKERS=2 pnpm verify --concurrency=1`. Record both outcomes. After a code fix, check the new commit's run.

## Code checks

| Check | Command |
| --- | --- |
| Changed packages and their dependents | `pnpm verify:changed` |
| Whole workspace, excluding builds | `pnpm verify` |
| Types | `pnpm typecheck`, or `pnpm --filter @ramulus/<name> typecheck` |
| Unit and integration tests | `pnpm test` or `pnpm test --filter @ramulus/<name>` |
| Lint, format, architecture, and dead code | `pnpm check` (`pnpm check:changed` / `pnpm check:staged` for incremental Biome) |
| Lint only | `pnpm lint` |
| Workspace checks plus licenses and integration icons | `pnpm check:ci` |
| Cross-file dead code and unused dependencies (included in `check` / `check:ci`) | `pnpm lint:deadcode` |

Both verification commands run the workspace Biome check. Changed mode compares the working tree, including staged, unstaged and untracked files, with the merge base of `origin/main` (or local `main`). Set `TURBO_SCM_BASE` to compare with another branch or commit. For example, `TURBO_SCM_BASE=HEAD pnpm verify:changed` checks local edits. When Git cannot find a merge base, the command runs the full verification. Append `--dry=json` to inspect the task selection.

Turbo caches successful checks per package and includes transitive workspace source in each task's inputs. A change to a shared contract invalidates the relevant consumers' cached results. Use `pnpm verify --force` to re-execute cached tasks or `--concurrency=2` to limit parallel tasks on a smaller machine.

When multiple worktrees share one machine, set the maximum number of concurrent Workbench frontend bundles by writing a positive integer to `~/.config/ramulus-build/serialize`. For example, `2` allows two builds to run while a third waits. An empty file selects one slot. Web (including fixtures), Mobile and Desktop renderer builds using the project Vite configurations share these slots across worktrees for the same user. Slots are released on completion or process exit. Dev servers and previews run independently. Remove the file to disable the limit for subsequent builds.

On macOS, create an additional empty file named `memory-pressure` beside `serialize` for adaptive admission. Normal pressure allows the configured maximum. At warning pressure, a build starts only when all running frontend builds have finished. Critical pressure pauses new starts. If the system reading is unavailable, one build may run. Waiting builds recheck every two seconds. Running builds finish normally.

Packages with suites declare a `test` script. For a single file, use `pnpm --filter @ramulus/host test src/host.test.ts`. Installed Agent handshake checks are opt-in and run outside the Turbo cache with `RAMULUS_LIVE_AGENTS=1 pnpm --filter @ramulus/agents test src/live.test.ts`.

### Rust Computer driver (`native/computer/`)

`pnpm verify` and `pnpm verify:changed` cover `apps/*`, `packages/*`, and Biome; they intentionally exclude `native/computer/` so TypeScript edits never trigger Cargo builds or tests. Because `native/computer/Cargo.toml` is a 10-crate workspace with no `default-members` (~4,500 unit tests) and `[profile.release]` enables `lto = "fat"` with `codegen-units = 1`, always scope Cargo commands to the touched crates and avoid full workspace tests or `--release` builds during routine work:

| Change scope | Minimal check / build | Avoid during routine work |
| --- | --- | --- |
| TS-only Computer code (`apps/host/src/computer/`, `apps/desktop/src/main/computer.ts`, `packages/client/`, `packages/workbench-ui/`; `native/computer/` untouched) | `pnpm verify:changed` and relevant TS `computer*.test.ts(x)`; reuse an existing binary (`RAMULUS_COMPUTER_BIN` / `--skip-cargo`) if running live T2/T3 checks | `pnpm computer:build`, `pnpm computer:check-licenses`, `cargo test` |
| Rust pure logic / contracts / overlay / motion (`ramulus-computer-contract`, `ramulus-computer-motion`, `ramulus-computer-overlay`, pure logic in `ramulus-computer-core`, or `ramulus-computer-uia` policy) | `cargo test --manifest-path native/computer/Cargo.toml -p <crate> [filter]` + `cargo check --manifest-path native/computer/Cargo.toml -p ramulus-computer` | Bare `cargo test` / `--workspace`, `cargo build --release`, full T3 live streaming |
| Rust dependencies or license policy (`native/computer/Cargo.toml`, `crates/*/Cargo.toml`, `Cargo.lock`, `deny.toml`) | `pnpm computer:check-licenses` (plus scoped crate checks above) | Running license audits on TS-only changes or triggering `--release` unnecessarily |
| Daemon entry, IPC/Media protocol, runtime, or OS backend (`ramulus-computer`, `ramulus-computer-runtime`, `ramulus-computer-macos`/`windows`/`linux`, `helpers/`) | Targeted `cargo test --manifest-path native/computer/Cargo.toml -p <crate> [filter]` on the current host OS → debug `pnpm computer:build` → T3 live check (plus only matching `-- --ignored <name>` hardware tests when relevant) | Running other OS crates' tests, bare `cargo test --workspace`, or `cargo build --release` |
| Cross-crate workspace refactor, Rust toolchain/workspace dependency upgrade, or release packaging | `cargo test --manifest-path native/computer/Cargo.toml --workspace` (on host OS) and/or `cargo build --release` / `prepare:bundle` / release workflow matrix | Routine feature or bugfix verification |

## Acceptance tiers

Code checks are the baseline, not product acceptance. Match acceptance depth to every layer a change touches (**tiers are additive**):

| Tier | Scope | Minimum acceptance requirement |
| --- | --- | --- |
| **T0 · Logic & contracts** | Pure rules, schemas, models, `i18n`, pure-logic Rust crates in `native/computer/` | `pnpm verify:changed` (for TS) or scoped `cargo test -p <crate>` + `cargo check -p ramulus-computer` (for Rust), with targeted regression/edge tests covering affected consumers. |
| **T1 · Frontend styling & UI** | Workbench CSS, tokens, themes, components, layout, motion | T0 plus real rendered multi-state screenshots across affected viewports and themes, inspected visually with an inspect-fix-recapture loop (plus a short video/recording when animations, complex interactions, multi-step flows, or dynamic visual effects are involved). |
| **T2 · Full-chain flow** | UI / CLI ↔ Client SDK ↔ Host ↔ SQLite / FS / Git / SSE | T0 (+ T1 when UI changes) plus real isolated end-to-end execution through production entry points, verifying UI/CLI feedback, Host persistence/receipts/SSE, reload/restart survival, and at least one negative or recovery path. |
| **T3 · Native shells** | Electron main/preload/vibrancy/`<webview>`/supervisor, `native/computer` daemon/IPC/OS backends, Capacitor plugins | Escalate to native shells only when these boundaries are touched; verify on the actual target runtime (isolated `--mode desktop` via outer `ramulus computer` on the verified test window or Cua fallback, debug-rebuilt `ramulus-computer` when `native/computer/` changed or an existing binary for TS-only edits, or Mobile via project-native `pnpm accept:mobile` on Android Emulator / iOS Simulator); browser checks do not substitute. |
| **T4 · External Agents & live turns** | Agent adapters, streaming turns, permission/question relay, fork, Skills+CLI, Worktrees, orchestration, Native Sync | Deterministic protocol fixtures, live CLI handshake when probing/catalog changed, and at least one controlled real isolated Agent turn when an authorized runtime and model are available. |
| **T5 · Recovery, multi-Host & Relay** | SQLite transactions, command receipts, crash recovery, Worktree fences, pairing/revocation, Relay/weak-net | Real storage/process failure-and-reopen checks; escalate to `--mode multi-host [--peers N] [--relay]` only when touching multi-Host pairing, route switching, revocation, cross-Host dispatch, or Relay recovery. |

## Full-chain verification

When a change crosses process, storage, network, or runtime boundaries, verify it against a real isolated instance rather than mocks or synthetic fixtures alone:

- **Default isolated acceptance harness (`pnpm accept:env`)**: for most T1/T2/T4/T5 work, start an isolated test-port Host + Dev-mode H5 (Vite HMR, loopback-authenticated HTTP/SSE/WebSocket proxy, `/fixtures.html`, dev-only `?skipOnboarding=1&appearance=...&locale=...` direct-entry query parameters, live `pnpm accept:env fault` weak-network/offline/SSE/WebSocket fault injection, one-command `pnpm accept:env smoke` end-to-end checks, seeded Git workspace, `<envDir>/bin/inner-ramulus` CLI shim, and auto-TTL watchdog) via `pnpm accept:env up --name <task> --root <temp-root> --json`. Escalate to `--mode prod-h5 --build`, `--mode desktop`, `--mode multi-host [--peers N] [--relay]`, or project-native `pnpm accept:mobile` (with Android Debug WebView CDP `webview-eval`/`webview-console` and iOS Simulator `ramulus computer` bridging) **only** when those production-bundle, multi-Host/Relay, or native boundaries are actually touched.
- **Keep outer drivers and inner SUT separate**: inside Ramulus sessions (`RAMULUS_AGENT_TOKEN`), use the outer `"$RAMULUS_CLI_BIN"` only to drive automation (`browser`, `computer`, `genui`), and use `<envDir>/bin/inner-ramulus` (or `pnpm accept:env cli --name <task> -- ...`) for every inner Host query or mutation so outer pinned credentials never leak into the test Host.
- **Confirm source identity**: ensure the running Host, CLI, built Web/Desktop assets, or `ramulus-computer` binary matches the edited working tree and dedicated port. When testing a newly built debug `ramulus-computer` (`pnpm computer:build`), pass `--computer isolated --computer-bin "$PWD/native/computer/target/debug/ramulus-computer"` (or set `RAMULUS_COMPUTER_BIN` explicitly) because default resolution prefers `target/release` over `target/debug`.
- **Isolate state completely**: use a task-owned `RAMULUS_HOME` (which automatically isolates spaces under `<RAMULUS_HOME>/spaces`; optionally override `RAMULUS_SPACES_DIR` / `RAMULUS_PERSONAL_DIR`), a non-default `--port` (never `4317`), and disposable test workspaces or native Agent config roots (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, etc.) stored outside the repository. Never touch the user's live `~/.ramulus`, `~/Ramulus`, running managed Host, or real workspaces.
- **Verify both sides and persistence**: drive the real user entry point, inspect both UI/CLI behavior and authoritative Host state (`inner-ramulus ... --json`, receipts, SQLite/files/Git, SSE/WebSocket), then reload the client or run `pnpm accept:env restart-host --name <task> --json` to confirm durability without duplicate side effects.
- **Cover boundaries and hygiene**: exercise at least one relevant failure, authorization denial, cancellation, or receipt-recovery path; check for zero uncaught console errors, unexpected failed network/SSE loops, unhandled Host errors, or leaked child processes, and tear down via `pnpm accept:env down --name <task> --json`.

Concrete isolated launch and teardown recipes live in [e2e-recipes.md](../../../.agents/skills/ramulus-acceptance/references/e2e-recipes.md).

## UI verification

| Target | Primary inside Ramulus | Fallback (outside Ramulus or when outer driver is unavailable/under test) |
| --- | --- | --- |
| Dev/Prod H5 (`pnpm accept:env`), `fixtures.html`, DOM/CSS/layout | Outer `"$RAMULUS_CLI_BIN" browser` (`ramulus-browser`) | `agent-browser` |
| Isolated Electron Desktop (`--mode desktop`, T3 only): vibrancy, `<webview>`, native focus/IME/dialogs | Outer `"$RAMULUS_CLI_BIN" computer` targeting the exact task window with background input (`ramulus-computer`) | Cua (`cua-driver`, background-first) |
| Capacitor native mobile features (`apps/mobile`, T3 only) | Project-native `pnpm accept:mobile` (Android Emulator `adb`/`emulator` & iOS Simulator `xcrun simctl`, bridged to `pnpm accept:env`) | Direct `adb` / `xcrun simctl` / physical device |

When appearance, layout, responsive behavior, themes, or interaction ergonomics are part of the change, look directly at the rendered screenshots or live view rather than relying on DOM or accessibility assertions alone:

- **Target actual changed states**: open every affected view, wizard step, dialog, popover, sheet, or inspector and cover populated, empty, loading/streaming, dense/overflow, error/recovery, focus/active, and open/close/interrupted transitions as applicable.
- **Cover affected viewports**: scoped edits check at least affected desktop (`1440 × 900`) and phone (`390 × 844`), plus landscape tablet when relevant; shell, navigation, header, sidebar, composer, overlay, or multi-column layout edits cover all four Ramulus tiers with **both landscape and portrait tablet** viewports (`wide`: desktop `1440 × 900` and landscape tablet PWA `1180 × 820` / `1024 × 768`; `medium-dock`: landscape tablet H5 `1024 × 640` / `860 × 640`; `medium-sheet`: portrait tablet `820 × 1180`; `mobile`: phone `390 × 844`) plus narrow split panes (`≤ 600px`) and short phone landscape (`≤ 900 × ≤ 500`) where relevant. On landscape tablet H5/PWA specifically verify coarse-pointer hit targets (`≥ 44 × 44px`), bottom-left dock/rail overlays under constrained heights (`600–768px`), and both `rail=off` and `rail=on` — enforced automatically in CI by `tablet-landscape-audit.test.tsx` and runnable live against any isolated `accept:env` via `pnpm accept:tablet --env <name> --json`.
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
- Rust `cargo check` and `cargo test -p <crate>` do not establish live `ramulus-computer` IPC/media streaming, OS permissions, background input delivery, or Host/Desktop integration.
- Compiling or testing a non-host OS crate (`ramulus-computer-linux`, `ramulus-computer-windows`, or `ramulus-computer-macos` off its target OS) only exercises stubs and does not establish native behavior on that target OS.

## Reporting

Report the touched scope and acceptance tiers, source and isolated environment under test, exact commands and results, real full-chain flows observed, the visual coverage matrix (`surface × viewport × theme × state`) with findings and key visual evidence — short videos for animations, complex interactions, multi-step flows, or dynamic visual effects; key final screenshots or before/after comparisons for frontend and styling changes; and supporting images whenever they aid understanding (rendered via `ramulus-genui` inside Ramulus, per the environment's inline HTML specification when explicitly supported, embedded directly when supported, or linked by readable out-of-repo path otherwise) — and every check that was not run or blocked. Keep fixture, browser-only, desktop, mobile-native, and live-Agent evidence strictly distinct.
