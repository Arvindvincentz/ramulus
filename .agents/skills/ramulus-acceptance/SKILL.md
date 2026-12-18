---
name: ramulus-acceptance
description: "Verify and accept changes in Ramulus before claiming completion: route verification depth by change scope (T0–T5), run real isolated end-to-end tests for full-chain workflows, perform substantive multi-state visual screenshot and video inspections for UI, styling, animation, and complex interaction changes, enforce evidence boundaries, and produce an auditable acceptance report."
license: MIT
metadata:
  author: Ramulus contributors
  reviewed_on: '2026-12-15'
---

# Ramulus acceptance

Automated code checks prove static and unit-level assumptions; acceptance proves the real product works and looks right through the user's actual entry point. Match verification depth to the real blast radius of the change, test full-chain flows against live isolated runtimes, inspect rendered screenshots substantively for UI/style changes, and never substitute weaker evidence for a stronger claim.

Read the L2 references on demand:
- Full-chain isolated launch, CLI, Desktop, native driver, live Agent, and recovery recipes: [references/e2e-recipes.md](references/e2e-recipes.md)
- Ramulus visual craft, responsive breakpoints, theme/material, and state-matrix audit list: [references/visual-checklist.md](references/visual-checklist.md)

## 1. Route verification depth by scope

Classify every change across all layers it touches. **Tiers are additive** — a feature spanning Host API, SDK projection, and Workbench UI requires `T0 + T1 + T2` (plus `T3` if it crosses Electron/native/mobile boundaries, or `T4` if it runs real Agent turns).

| Tier | Touched surface | Minimum acceptance bar | Pair with (when relevant) |
| --- | --- | --- | --- |
| **T0 · Pure logic & contracts** | `packages/core`, `i18n`, `relay-transport`, pure rules/parsers/models, pure-logic/media/relay Rust crates in `native/computer/` (`contract`, `motion`, `overlay`, `media-*`, `relay-core`, pure logic in `core`, `uia` policy) | Use `pnpm verify:local`, matching PR CI and targeted regression tests. Avoid local `pnpm verify`, bare `cargo test --workspace`, and `--release`. | `property-based-testing` |
| **T1 · Frontend styling, layout & interaction** | `packages/workbench-ui` CSS, tokens, themes, components, dialogs/wizards, shell layout, motion | T0 + **real rendered screenshots across affected states, viewports, and themes**, visually inspected pixel-by-pixel with an inspect-fix-recapture loop (plus a **short video/recording** when animations, complex interactions, multi-step flows, or dynamic visual effects are involved). | [visual-checklist.md](references/visual-checklist.md) |
| **T2 · Full-chain product flow** | UI / CLI ↔ `@ramulus/client` ↔ `@ramulus/host` ↔ SQLite / FS / Git / SSE | T0 (+ T1 if UI changed) + **real isolated end-to-end execution** through the production entry point, verifying UI/CLI feedback, Host persistence/receipts/SSE, reload/restart survival, and at least one negative/recovery case. | [e2e-recipes.md](references/e2e-recipes.md), `insecure-defaults` |
| **T3 · Native shell & privileged boundary** | `apps/desktop` (Electron main/preload, vibrancy, `<webview>`, local Host supervisor), `native/computer` daemon/IPC/OS backends, `apps/mobile` (Capacitor plugins) | Escalate to native shells **only when these boundaries are actually touched**. Verify on the real target runtime (isolated `--mode desktop` via outer `ramulus computer` targeting the exact test window or Cua fallback; debug-rebuilt `ramulus-computer` when `native/computer/` changed or an existing binary for TS-only edits; Mobile via project-native `pnpm accept:mobile` on Android Emulator / iOS Simulator). Browser/H5 checks never substitute for native boundaries. | `electron-boundary-review`, `ramulus-computer`, `cua-driver` |
| **T4 · External Agents, live turns & capability injection** | `packages/agents`, `packages/engine`, streaming turns, permissions/questions relay, fork, Skills+CLI injection, Worktrees, orchestration, Host Native Sync | Layer 1 deterministic fixtures + Layer 2 `RAMULUS_LIVE_AGENTS=1` handshake (when adapter probing/catalog changed) + **Layer 3 at least one controlled real isolated Agent/model turn** when an authorized runtime/model is available. | `agent-protocol-review` |
| **T5 · Durable recovery, multi-Host & Relay** | SQLite transactions, command receipts, crash recovery, Worktree destination fence, device pairing/revocation, multi-Host routing, Relay/weak-net | Real storage/process cut-point failure and reopen verification; escalate to `--mode multi-host [--peers N] [--relay]` **only** when touching multi-Host pairing/revocation, Peer Host routing, CompositeProject, cross-Host dispatch, or Relay recovery. | `durable-recovery-review` |

## 2. Collect remote evidence first

Run `pnpm verify:local` for immediate feedback. Use [ramulus-ci](../ramulus-ci/SKILL.md) to identify the current PR or an authorized development run. Collect with `pnpm verify:remote collect <id> --media`. Review the receipt, selected jobs, tested SHA, scenario and each relevant screenshot. Record observed results separately for each tier. Keep unavailable, failed or skipped items visible. Do not repeat matching checks locally.

Compare the `visualReview` suggestions from `pnpm verify:remote plan` with the actual user-visible diff. Identify the exact changed state, such as a recovered draft or an interrupted update. The shell and Library matrix covers general navigation. Reuse a capture only when the changed state is actually visible. Collect missing native, live, visual and feature-specific evidence before claiming completion.

Use the following local procedures only for gaps, offline work or reproduction. Recreate sensitive states with disposable names, documents and accounts. Inspect final crops, metadata and recordings including audio. If safe reproduction fails, report what is blocked and keep review pending.

- Confirm built outputs match the edited source before testing them:
  - `apps/host` and `apps/cli` run TypeScript source directly.
  - Built Web/H5 (`pnpm start:web` / `smoke --prod-h5`) requires rebuilding `@ramulus/web`; synthetic fixtures require `pnpm --filter @ramulus/web build:fixtures` (or Vite dev server).
  - Packaged/preview Desktop and `scripts/ci/smoke-electron.mjs` require `pnpm --filter @ramulus/desktop build`.
  - **Rust computer/media/relay driver (`native/computer/`) — 15-crate workspace (~5,000 tests), scope strictly locally:**
    - If `native/computer/` was **not** edited (TS-only Computer edits in `apps/host`, `apps/desktop`, `packages/client`, or `packages/workbench-ui`), do **not** run `pnpm computer:test`, `cargo test`, `pnpm computer:build`, or `pnpm computer:check-licenses`; reuse an existing binary (`RAMULUS_COMPUTER_BIN` / `--skip-cargo`) when live T2/T3 testing is needed.
    - For local reproduction after a Rust change, run `pnpm computer:test --changed --direct` (or `pnpm computer:test -p <crate> -- <filter>`, which also runs `cargo check -p ramulus-computer` and uses `cargo-nextest` if installed). Do **not** run bare `cargo test --workspace` locally during routine work; online `ci-rust.yml` runs `node scripts/computer-test.mjs --ci --locked --runner nextest --profile ci` across all 15 crates per OS.
    - Rebuild the **debug** binary with `pnpm computer:build` only when daemon/IPC/runtime/OS-backend behavior changed (reserve `cargo build --release` — which enables `lto = "fat"` + `codegen-units = 1` — and `pnpm computer:test --ci` for cross-crate refactors, toolchain/dependency upgrades, or release packaging).
    - Run `pnpm computer:check-licenses` only when Cargo manifests (`Cargo.toml`), `Cargo.lock`, or `deny.toml` changed.

## 3. Real full-chain acceptance (T2–T5)

Unit tests, mocks, and `fixtures.html` do **not** satisfy full-chain acceptance.

### Default acceptance surface (`pnpm accept:env`) and escalation rule

- **Local fallback for affected product paths**: spin up an isolated test-port Host + Dev-mode H5 (Vite HMR + loopback-authenticated HTTP/SSE/WebSocket proxy + `/fixtures.html`) with one command:
  ```sh
  pnpm accept:env up --name <task> --root <temp-root> --json
  ```
  It automatically picks ephemeral ports (never `4317`), strips outer `RAMULUS_*` tokens, isolates `RAMULUS_HOME`, seeds a disposable Git workspace, writes an isolated `<envDir>/bin/inner-ramulus` CLI shim, and starts an auto-TTL cleanup watchdog.
- **Escalate ONLY when strictly necessary**:
  - `--mode prod-h5 --build` — only when verifying production Web bundle, PWA/service worker, `/pair#<code>` pairing, or HttpOnly cookie auth.
  - `--mode desktop` — only when verifying Electron main/preload IPC, macOS vibrancy/`--tl`, titlebar chrome, embedded `<webview>`, or local Host supervisor lifecycle.
  - `--mode multi-host [--peers 1..4] [--relay] [--no-pair]` — only when verifying multi-Host pairing/revocation, Peer Host routing, CompositeProject aggregation, cross-Host dispatch, or zero-knowledge Relay outages/recovery.
  - `pnpm accept:mobile` (Android Emulator / iOS Simulator) — only when verifying `apps/mobile` Capacitor native plugins, system bars, OS dark/light appearance, 130% font scale, IME/safe-area, or `ramulus://` deep links.
- **Strict outer driver vs. inner SUT CLI split** *(critical when running inside Ramulus)*:
  - **Outer Ramulus CLI (`"$RAMULUS_CLI_BIN"`)** — use **only** to drive outer native automation tools (`browser` for Dev/Prod H5 and `fixtures.html`, `computer` targeting the verified task window in the background for `--mode desktop`) and to publish `genui` reports.
  - **Inner SUT CLI (`<envDir>/bin/inner-ramulus` or `pnpm accept:env cli --name <task> -- ...`)** — use for **all** Host/workspace/agent/receipt inspection and mutations against the isolated acceptance Host. Never run raw `pnpm ramulus` without stripping outer `RAMULUS_AGENT_TOKEN` / `RAMULUS_HOST_SOCKET`.

When a change crosses process, storage, network, or runtime boundaries, complete all five steps:

1. **Prove source identity.** Verify the launched Host, Web/Desktop bundle, CLI, or native binary comes from the current working tree and listens on the task's dedicated port (`pnpm accept:env status --name <task> --json`) — never accept a stale already-running process by accident.
2. **Isolate completely.** Use `pnpm accept:env` (or manual task-owned `RAMULUS_HOME` + non-default `--port` + disposable temp directories/Git repos stored under the environment's temporary artifact policy, never inside the Git repo). For Host Native Sync tests, isolate target config roots (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, etc.). Never touch the user's live `~/.ramulus`, `~/Ramulus`, active managed Host (`:4317`), real workspaces, or global Agent config directories.
3. **Exercise the real user entry point and verify both sides.** Trigger the workflow from Dev/Prod H5 (or Desktop when T3 requires it) or the inner CLI (`inner-ramulus`), never bypassing `@ramulus/client` or calling Host internals directly. Confirm both:
   - The user-facing UI or CLI output reflects the expected state transitions;
   - The authoritative Host state committed cleanly (inspect via `inner-ramulus ... --json`, Host API/receipts, SQLite/files/Git state, and live SSE/WebSocket propagation).
4. **Verify survival across reload and restart.** Refresh the browser/view and, for durable state changes, run `pnpm accept:env restart-host --name <task> --json` (or restart the isolated Host against the same `RAMULUS_HOME`). Confirm persisted records, drafts, projections, grants, and recovery UI rehydrate accurately with no lost state or duplicate side effects.
5. **Check at least one negative/recovery path and runtime hygiene.**
   - Run the sharpest boundary test for the change: invalid input, cross-origin/unpaired browser rejection, `Ramulus-Agent` pinned-mode denial (exit code `3`), revoked device stream cutoff, mid-turn cancellation, lost-response recovery via the original `commandId` receipt, or `outcome_unknown` reconciliation.
   - Verify zero uncaught renderer console errors, zero unexpected 4xx/5xx responses or SSE reconnect loops, zero unhandled Host stderr exceptions, and zero leaked child processes or sockets after teardown.

### Additional rules for T3 & T4

- **T3 (Desktop / Native / Mobile — escalate only when touched):** Verify Electron-only surfaces (vibrancy, `--tl` translucency, traffic lights, preload IPC, embedded `<webview>` browser, local Host supervisor lifecycle, `ramulus-computer`) inside a real isolated Desktop window (`pnpm accept:env up --mode desktop ...`). Inside Ramulus, prefer driving it with outer `"$RAMULUS_CLI_BIN" computer` targeting the verified task window in the background (`ramulus-computer`); fall back to Cua (`cua-driver`, background-first) outside Ramulus or when outer `ramulus-computer` is unavailable or itself under test. When verifying a debug-rebuilt `ramulus-computer` binary from `pnpm computer:build`, pass `--computer isolated --computer-bin "$PWD/native/computer/target/debug/ramulus-computer"` (or set `RAMULUS_COMPUTER_BIN` explicitly) because default resolution prefers `target/release` over `target/debug`; skip Cargo rebuilds entirely on TS-only edits. Do not claim Capacitor native bridge acceptance from a `390×844` browser viewport.
- **T4 (Live Agent / LLM):** Keep the three layers separate:
  1. Deterministic fake-adapter/protocol tests (`pnpm --filter @ramulus/agents test`);
  2. Live installed-CLI probe & ACP handshake (`RAMULUS_LIVE_AGENTS=1 pnpm --filter @ramulus/agents test src/live.test.ts` — sends **no prompts**);
  3. Real controlled turn on an isolated Host and disposable workspace using the environment's authorized Agent/model (never silently substituting unauthorized accounts or models). Verify streaming delta convergence, permission/question relay or cancellation when in scope, and clean child-process exit. If no authorized live runtime/model is available, report Layer 3 honestly as `BLOCKED` or `UNRUN`.

## 4. Substantive visual and frontend acceptance (T1 and all UI changes)

A single default Desktop Light screenshot — or DOM/AX assertions alone — is **not** visual acceptance. Whenever appearance, layout, responsive behavior, themes, or interaction ergonomics are part of the change:

1. **Choose the right surface and driver.**
   - **Inside Ramulus sessions (`RAMULUS_AGENT_TOKEN`)**: prefer outer `"$RAMULUS_CLI_BIN" browser` (`--name accept-<task> --lifecycle task`) to drive the isolated `pnpm accept:env` Dev/Prod H5 (`webUrl`) and `/fixtures.html` (`fixturesUrl`), and outer `"$RAMULUS_CLI_BIN" computer` (background input on the exact test window) when T3 strictly requires `--mode desktop`.
   - **Fallback**: use `agent-browser` (unique `--session <task>`) for Web/H5/fixtures and Cua (`cua-driver`) for Desktop when running outside Ramulus, or when outer `ramulus browser` / `ramulus computer` is unavailable, broken, or itself the target under test.
   - Use `fixtures.html` (`?platform=desktop|mobile`, `?fresh`, `?onboarding`, `?script=0`) for fast, deterministic coverage of hard-to-trigger visual states (empty, streaming, dense lists, error/unknown cards, onboarding).
   - Whenever the change also wires real data, Host/SSE/WebSocket state, or host-specific styling, capture and inspect the **real** isolated Host + Dev H5 (`pnpm accept:env`) page as well.
   - Escalate to the real Desktop window (`--mode desktop`) **only** when Electron chrome (macOS vibrancy, `--tl`, titlebar, embedded `<webview>`) is affected.
2. **Cover the actual states, not just the landing screen.** Navigate into every affected view, tab, wizard step, dialog, popover, sheet, or inspector. Cover the relevant states: populated/normal, empty, loading/streaming, dense/long-text overflow and scrolling, error/recovery, focus/active states, and open → close → interrupted transitions (plus usability after resizing).
3. **Cover the affected viewports (Ramulus 4-tier shell, including landscape & portrait tablet).**
   - Scoped component/style change: at minimum affected **Desktop (`1440×900`)** and **Phone (`390×844`)** (plus **Landscape Tablet** `1024×640` / `1180×820` if layout or overlay height differs).
   - Shell, rail, header, sidebar, composer, overlay, or multi-column layout change: all four tiers including **both landscape and portrait tablet H5/PWA** — `wide` (Desktop `1440×900` + Landscape Tablet PWA `1180×820`), `medium-dock` (Landscape Tablet H5 `1024×640` / `860×640` with coarse pointer & constrained vertical height), `medium-sheet` (Portrait Tablet `820×1180`), and `mobile` (`390×844`) — plus narrow split pane (`≤ 600px`) and short phone landscape (`≤ 900 × ≤ 500`) when relevant. Run `pnpm accept:tablet --env <name> --json` (uses outer `ramulus browser` inside Ramulus, or standalone headless Chrome `--driver cdp` outside Ramulus and in CI) against the isolated `accept:env` to execute the automated landscape/portrait tablet geometry assertions and screenshot sweep, then visually inspect the captured PNGs.
4. **Cover theme, material, and locale.**
   - Inspect both **Light and Dark** appearance.
   - When touching color tokens, borders, shadows, or 4-tier glass (`--tl`), spot-check **at least one non-default palette** (from the 6 curated palettes) and opaque fallback (`--tl: 0` / `prefers-reduced-transparency`).
   - When touching labels, headers, badges, or the fixed `54px` rail, verify both **`zh-CN` and `en`** fit cleanly without broken wrapping or clipping.
5. **Inspect pixels and run the fix-recapture loop.**
   - Open and visually examine **every** captured screenshot against [DESIGN.md](../../../DESIGN.md) and [references/visual-checklist.md](references/visual-checklist.md): concentric geometry (`outer = inner + inset`, `--radius-pill`, `--radius-round`, no sharp-box regressions), contrast, breathing room, alignment, overflow/truncation, viewport-clamped overlays, coarse-pointer hit targets (`≥ 44×44px`, no hover-only primary controls), and interaction surface grammar (`.dlg.wiz` vs `formDialog` vs `.dlg.confirm`).
   - If you spot a visual defect, fix it and **re-capture the affected view** to verify the fix before reporting done.
6. **Share visual evidence directly in your reply (and in PRs).**
   - Retain the selected files outside Git. Record the actual capture revision, baseline for comparisons, platform, state, dimensions, theme, and any simulation or cropping. Follow [PR visual evidence](../../../docs/en/engineering/verification.md#pr-visual-evidence). Include the same representative media in your reply. When PR edits are authorized, verify the resulting attachments with `pnpm pr:visual check --pr NUMBER` and inspect the returned PR body.
   - **Animations, complex interactions, multi-step interaction flows, or dynamic visual effects**: prefer capturing and sharing a short video/replay of the rendered interaction (in both the acceptance reply and any PR). Use live recording (`ramulus computer record`) for gesture timing and perceived responsiveness, or sample browser frames for transition detail. Show normal speed first and add a slower pass when useful; label sampled footage and speed changes. If recording is unavailable, state why and share key-frame screenshots instead. See `ramulus-genui` → `references/motion-replay.md` for capture options and a `data-rm-video` example.
   - **Frontend, layout, theme, or styling changes (static visuals)**: deliver key final screenshots (and before/after comparisons when visual defects were fixed) directly to the user and in PRs rather than summarizing in text alone or dumping a wall of raw `.png` links.
   - **Supporting visuals whenever they aid understanding**: even outside pure styling changes (e.g. workflow demos, error/recovery states, CLI/UI reproductions, or clarifying layouts/diagrams), include relevant images whenever they help the user or PR reviewer understand faster — keeping media scrubbed of private data and free of filler.
   - Match the chat environment's rendering capabilities:
     - **Inside Ramulus (`ramulus-genui`)**: use `<div data-rm-video="/abs/path/replay.mp4" ...>` for short interaction/motion clips, and for **2+ screenshots or before/after visual comparisons**, emit a single compact fenced ```` ```genui title="..." kind=report ```` card using `<div class="rm-card" data-rm-showcase>` with `<figure data-rm-shot data-src="/abs/path/to/shot.png" data-group="Desktop|Tablet|Phone" data-tags="Light|Dark,1440×900" data-status="ok|fixed" [data-before="/abs/path/to/before.png"] [data-file="src/..."]><figcaption>…</figcaption><p>…</p></figure>` (or standalone `<div data-rm-compare>`). Always pass exact absolute paths for `data-src` / `data-before` / `data-rm-img` / `data-rm-video` (never raw `<img src>`, `<video src>`, `file://`, or relative `./`/`../` paths) and never base64-encode PNGs into chat text — `data-rm-img` / `data-rm-showcase` loads cached thumbnails via the Host-authorized RPC bridge and upgrades to full native resolution on click in `ImageLightbox`. For 1 standalone image, standard Markdown `![caption](path)` (or `<img data-rm-img="/abs/path">` inside an existing GenUI card) is fine.
     - If another environment explicitly supports inline HTML rendering, follow its documented HTML rendering specification (such as self-contained inline `data:` URLs, size limits, and embed syntax).
     - Otherwise, if the environment supports direct image/video display or attachment, include the visuals directly.
     - Only fall back to readable out-of-repo file paths in plain-text environments that support neither GenUI/inline HTML nor direct media rendering.

## 5. Evidence boundaries (anti-substitution rules)

Never launder weaker evidence into a stronger acceptance claim:

| Evidence observed | Establishes | Does NOT establish |
| --- | --- | --- |
| `typecheck`, `lint`, `vitest` (`happy-dom` / unit) | Type, format, and unit/component logic | Visual correctness, real transport, or working E2E product flow |
| DOM snapshot / Accessibility tree query | Element presence, text, and ARIA structure | Visual alignment, radii, contrast, glass clarity, or clipping absence |
| `fixtures.html` (synthetic client) | UI layout, visual craft, and component interactions | Real Host API, auth, SQLite persistence, SSE, or SDK transport |
| Web/H5 via `ramulus browser` or `agent-browser` | Shared Workbench and browser/H5 behavior | Electron main/preload/vibrancy/`<webview>`/supervisor or Capacitor native bridges |
| Fake Agent adapter or `RAMULUS_LIVE_AGENTS=1` | Protocol fixture behavior or CLI probe/handshake | Real Agent prompt execution, streaming, tool/permission relay, or cancellation |
| Rust `cargo check` / `cargo test -p <crate>` | Rust crate compilation and unit logic | Live `ramulus-computer` IPC/media streaming, OS permissions, background input, or Host/Desktop integration |
| Non-host OS crate build/test (`linux`/`windows`/`macos` off target OS) | Cross-platform stub compilation only | Native runtime behavior on that target OS |
| Single Desktop Light landing screenshot | One static state in one viewport and theme | Multi-state, responsive, Dark-mode, or interactive visual coverage |

If an acceptance layer cannot run (missing hardware/simulator, unavailable authorized model, OS gate), explicitly report it as `UNRUN` or `BLOCKED` with the exact reason.

## 6. Clean teardown

- Close task-owned outer browser/computer sessions (`"$RAMULUS_CLI_BIN" browser close <name>`, `"$RAMULUS_CLI_BIN" computer close <id>`, or fallback `agent-browser --session <name> close` — never `close --all` — and task-owned Cua sessions).
- Tear down the isolated environment with `pnpm accept:env down --name <task> [--keep-artifacts] --json` (pass `--keep-artifacts` only when retaining screenshots or videos in `artifacts/` that are referenced by path in the final reply), and if you booted a simulator/emulator for mobile T3, run `pnpm accept:mobile shutdown --platform <android|ios> --json`.
- Leave the user's shared Host/Desktop (`:4317`), `~/.ramulus`, `~/Ramulus`, and real workspaces untouched.
- Keep screenshots, videos, logs, and temporary verification artifacts out of the Git working tree; verify `git status` is clean of scratch outputs before finishing. Do not delete out-of-repo media files that are referenced by path in your final report or `genui` cards.

## 7. Acceptance report format

Summarize acceptance concisely using these six sections:

1. **Scope & acceptance tiers**: touched packages/surfaces and required tiers (e.g., `T0 + T1 + T2`).
2. **Source & environment**: branch/working-tree state, isolated Host/client runtime, and port/build freshness confirmed.
3. **Automated checks**: remote run links and attempts, submitted and tested revisions, commands, results and missing coverage.
4. **Full-chain E2E observed** *(when T2–T5 apply)*: real entry point → actions → observed UI/CLI, Host/storage/SSE, reload/restart, and negative/recovery results.
5. **Visual coverage, media & findings** *(when T1 or visual/interactive changes apply)*: matrix of `surface × viewport × theme × state` inspected, concrete visual checks performed, any defects fixed and re-verified, and key visual evidence delivered directly in the reply (short video via `data-rm-video` for animations, complex interactions, multi-step flows, or dynamic visual effects; key final screenshots / before-after comparisons via `data-rm-showcase` / `data-rm-compare` for frontend and styling changes; plus supporting visuals whenever they aid understanding — rendered via `genui` in Ramulus, direct media display when supported, or readable out-of-repo file paths in plain-text environments).
6. **Unrun / blocked & residual risks**: every skipped or environment-blocked layer stated explicitly without softening.
