# Verification

[简体中文](../../zh-CN/engineering/verification.md) · [Documentation](../index.md)

Coding agents use [ramulus-dev](../../../.agents/skills/ramulus-dev/SKILL.md) for local work, [ramulus-acceptance](../../../.agents/skills/ramulus-acceptance/SKILL.md) for product checks and [ramulus-ci](../../../.agents/skills/ramulus-ci/SKILL.md) for commits, pushes and Actions runs.

## Daily workflow

1. **Develop locally.** Follow [local setup](../../../README.md#develop-locally). Run the affected test file while iterating. Use `pnpm lint` for quick feedback on lint rules.
2. **Before committing**, run `pnpm verify:changed` and the [acceptance checks](#acceptance-tiers) for the affected paths. The command includes `pnpm check` and selects package type checks and tests. For broad changes to shared contracts or tooling, or when CI is unavailable, run `pnpm verify` locally for the full workspace.
3. **Review the commit.** Check `git status --short`, stage the intended paths, then run `git diff --cached` and `git diff --cached --check`. Keep local sessions, logs and credentials out of the commit.
4. **After pushing**, match `git rev-parse HEAD` to the branch run in [GitHub Actions](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml). Inspect failed or cancelled jobs before relying on the result. Record the commit, run link and any outstanding acceptance checks. Follow the [release guide](releases.md) when preparing a version.

### What CI covers

[CI](../../../.github/workflows/ci.yml) runs on branch pushes, pull requests targeting `main` and manual dispatch. It scans history for credentials, runs `pnpm check:ci`, checks release and npm scripts, runs workspace type checks and tests, and builds Desktop, Web and Mobile bundles on Linux. Host and Workbench tests run in separate shards. [Rust Computer CI](../../../.github/workflows/ci-rust.yml) runs separately for matching paths or by manual dispatch.

Run these focused checks when the corresponding files change. Workspace verification only runs declared package scripts. Native shells and live Agent turns need separate acceptance.

| Change | Local command | Coverage in CI |
| --- | --- | --- |
| Web app | `pnpm --filter @ramulus/web exec vitest run` | CI builds and type-checks Web. The package has no `test` script. |
| Documentation | `pnpm --filter @ramulus/i18n test src/docs-i18n.test.ts` | The i18n suite checks language pairs and links. Run it directly because docs-only edits can reuse cached test results. |
| Release or distribution scripts | `node --test scripts/release.test.mjs scripts/distribution-notices.test.mjs scripts/npm/*/*.test.mjs` | CI runs these separately from workspace tests. |

If a job fails, reproduce its command on the same commit. For a timeout, run the affected file in isolation, then retry the wider suite with fewer workers, for example `VITEST_MAX_WORKERS=2 pnpm verify --concurrency=1`. Record both outcomes. After a code fix, check the new commit's run.

## Code checks

| Check | Command |
| --- | --- |
| Changed packages and their dependents | `pnpm verify:changed` |
| Whole workspace, excluding builds | `pnpm verify` |
| Types | `pnpm typecheck`, or `pnpm --filter @ramulus/<name> typecheck` |
| Unit and integration tests | `pnpm test` or `pnpm test --filter @ramulus/<name>` |
| Lint, format, architecture, and ratchet | `pnpm check` (`pnpm check:changed` / `pnpm check:staged` for incremental Biome) |
| Lint only | `pnpm lint` |
| Workspace checks plus licenses and integration icons | `pnpm check:ci` |
| Cross-file dead code and unused dependencies, separate from CI | `pnpm lint:deadcode` |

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
| **T1 · Frontend styling & UI** | Workbench CSS, tokens, themes, components, layout, motion | T0 plus real rendered multi-state screenshots across affected viewports and themes, inspected visually with an inspect-fix-recapture loop. |
| **T2 · Full-chain flow** | UI / CLI ↔ Client SDK ↔ Host ↔ SQLite / FS / Git / SSE | T0 (+ T1 when UI changes) plus real isolated end-to-end execution through production entry points, verifying UI/CLI feedback, Host persistence/receipts/SSE, reload/restart survival, and at least one negative or recovery path. |
| **T3 · Native shells** | Electron main/preload/vibrancy/`<webview>`/supervisor, `native/computer` daemon/IPC/OS backends, Capacitor plugins | Escalate to native shells only when these boundaries are touched; verify on the actual target runtime (isolated `--mode desktop` via outer `ramulus computer` on a virtual display or Cua fallback, debug-rebuilt `ramulus-computer` when `native/computer/` changed or an existing binary for TS-only edits, or Mobile via project-native `pnpm accept:mobile` on Android Emulator / iOS Simulator); browser checks do not substitute. |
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
| Isolated Electron Desktop (`--mode desktop`, T3 only): vibrancy, `<webview>`, native focus/IME/dialogs | Outer `"$RAMULUS_CLI_BIN" computer` on a HiDPI virtual display (`ramulus-computer`) | Cua (`cua-driver`, background-first) |
| Capacitor native mobile features (`apps/mobile`, T3 only) | Project-native `pnpm accept:mobile` (Android Emulator `adb`/`emulator` & iOS Simulator `xcrun simctl`, bridged to `pnpm accept:env`) | Direct `adb` / `xcrun simctl` / physical device |

When appearance, layout, responsive behavior, themes, or interaction ergonomics are part of the change, look directly at the rendered screenshots or live view rather than relying on DOM or accessibility assertions alone:

- **Target actual changed states**: open every affected view, wizard step, dialog, popover, sheet, or inspector and cover populated, empty, loading/streaming, dense/overflow, error/recovery, focus/active, and open/close/interrupted transitions as applicable.
- **Cover affected viewports**: scoped edits check at least affected desktop (`1440 × 900`) and phone (`390 × 844`), plus landscape tablet when relevant; shell, navigation, header, sidebar, composer, overlay, or multi-column layout edits cover all four Ramulus tiers with **both landscape and portrait tablet** viewports (`wide`: desktop `1440 × 900` and landscape tablet PWA `1180 × 820` / `1024 × 768`; `medium-dock`: landscape tablet H5 `1024 × 640` / `860 × 640`; `medium-sheet`: portrait tablet `820 × 1180`; `mobile`: phone `390 × 844`) plus narrow split panes (`≤ 600px`) and short phone landscape (`≤ 900 × ≤ 500`) where relevant. On landscape tablet H5/PWA specifically verify coarse-pointer hit targets (`≥ 44 × 44px`), bottom-left dock/rail overlays under constrained heights (`600–768px`), and both `rail=off` and `rail=on` — enforced automatically in CI by `tablet-landscape-audit.test.tsx` and runnable live against any isolated `accept:env` via `pnpm accept:tablet --env <name> --json`.
- **Cover theme, material, and locale**: inspect both Light and Dark modes; spot-check a non-default palette and `--tl: 0` / `prefers-reduced-transparency` when editing color or glass tokens; check both `zh-CN` and `en` when labels, headers, or the fixed `54px` rail could overflow.
- **Keep fixtures and real surfaces distinct**: `fixtures.html` (`pnpm --filter @ramulus/web build:fixtures`) is ideal for fast multi-state visual sweeps, but changes involving real data wiring or Electron chrome must also be verified on the real Host + Web/H5 or Desktop surface.
- **Inspect, fix, and re-capture**: audit screenshots against [DESIGN.md](../../../DESIGN.md) and [visual-checklist.md](../../../.agents/skills/ramulus-acceptance/references/visual-checklist.md); fix visible craft defects and re-capture to confirm.
- **Share verification screenshots directly**: whenever visual verification captures screenshots, present the key final screenshots (or before/after comparisons) directly in the reply rather than reporting text alone. When the chat environment explicitly supports inline HTML rendering, follow its documented HTML rendering specification to display them inline; otherwise attach or embed images directly if supported, and fall back to readable out-of-repo file paths only in plain-text environments (without deleting referenced files before reporting).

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

Report the touched scope and acceptance tiers, source and isolated environment under test, exact commands and results, real full-chain flows observed, the visual coverage matrix (`surface × viewport × theme × state`) with findings and key final screenshots (rendered per the environment's inline HTML specification when explicitly supported, embedded directly when supported, or linked by readable out-of-repo path otherwise), and every check that was not run or blocked. Keep fixture, browser-only, desktop, mobile-native, and live-Agent evidence strictly distinct.
