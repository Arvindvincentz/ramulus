# Ramulus E2E & isolated runtime recipes

Inspect `pnpm verify:remote collect <id> --media` first. Use these local fallback recipes when executing **T2–T5** acceptance (or real-page **T1** verification). Keep all temporary homes, workspaces, logs, and screenshots inside a task-owned directory placed according to the local environment's artifact-storage policy (`--root` or `RAMULUS_ACCEPT_ROOT`) — never inside the repository and never inside `~/.ramulus` or `~/Ramulus`.

## 1. One-command isolated harness (`pnpm accept:env` — default)

Use `pnpm accept:env` as the default harness for **~85–90% of acceptance runs** (isolated test-port Host + Dev-mode H5 with Vite HMR, loopback-authenticated HTTP/SSE/WebSocket proxy, `/fixtures.html`, seeded Git workspace, `inner-ramulus` CLI shim, and auto-TTL cleanup watchdog).

For a direct `createLocalHostControl(...).bootstrap()` trial, pass `RAMULUS_LOCAL_PREVIEW=1` in the control environment with a task-owned home and port. When a short-lived setup script starts a multi-step trial, pass the long-lived task runner's PID as `RAMULUS_SUPERVISOR_WATCH_PARENT_PID`. Verify that the owned supervisor and Host exit after teardown. A quiet socket or an old start time alone cannot establish ownership.

### Outer driver vs. inner SUT boundary

When running inside a Ramulus Agent session (`RAMULUS_AGENT_TOKEN` is set), keep the two CLIs strictly separate:

| Role | Binary | Talks to | Use for |
| --- | --- | --- | --- |
| **Outer automation driver** | `"$RAMULUS_CLI_BIN"` | Live outer Ramulus Host | `browser` (driving inner Dev/Prod H5 & fixtures), `computer` (targeting the isolated Desktop window), `genui` |
| **Inner SUT operator CLI** | `<envDir>/bin/inner-ramulus` (or `pnpm accept:env cli --name <task> -- ...`) | Isolated acceptance Host | `status`, `doctor`, `workspace`, `worktree`, `agent`, `receipt`, `host pair`, all inner state queries/mutations |

Never run raw `pnpm ramulus` against the inner test Host inside a Ramulus session without stripping `RAMULUS_AGENT_TOKEN` and `RAMULUS_HOST_SOCKET`; `inner-ramulus` strips every outer `RAMULUS_*` variable automatically.

### Default recipe: Isolated Host + Dev H5 (T1 + T2)

```sh
# 1. Boot isolated test-port Host + Vite Dev H5 + seeded Git workspace (`-s` suppresses pnpm's banner for clean JSON)
ENV_JSON="$(pnpm -s accept:env up --name <task> --root "$ACCEPT_ROOT" --seed workspace --json)"
WEB_URL="$(printf '%s' "$ENV_JSON" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).webUrl)')"
FIXTURES_URL="$(printf '%s' "$ENV_JSON" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).fixturesUrl)')"
INNER_CLI="$(printf '%s' "$ENV_JSON" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).innerCli)')"
ARTIFACTS_DIR="$(printf '%s' "$ENV_JSON" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).artifactsDir)')"

# 2. Drive the inner Dev H5 via outer Ramulus Browser (dev-only query params skip onboarding and pre-set theme/locale before first paint; fallback: agent-browser --session accept-<task>)
"$RAMULUS_CLI_BIN" browser open "${WEB_URL}?skipOnboarding=1&appearance=light&locale=zh-CN" --name "accept-<task>" --viewport desktop --appearance light --lifecycle task --json
"$RAMULUS_CLI_BIN" browser viewport "accept-<task>" --width 1440 --height 900 --appearance light --settle 250 --json
"$RAMULUS_CLI_BIN" browser snapshot "accept-<task>" --json
"$RAMULUS_CLI_BIN" browser screenshot "accept-<task>" --format png --settle 250 --output "$ARTIFACTS_DIR/desktop-light.png" --json
"$RAMULUS_CLI_BIN" browser console "accept-<task>" --level error --json
"$RAMULUS_CLI_BIN" browser network "accept-<task>" --failed --json

# Optional: one-command end-to-end smoke sweep (inner CLI + WS proxy guard + live weak-net fault & recovery + Host restart + headless browser + standalone CDP tablet + Prod-H5 pairing + Multi-Host Relay)
pnpm -s accept:env smoke --name <task> --root "$ACCEPT_ROOT" --browser-smoke --tablet-cdp --json
# Escalated formal smoke flags (also run automatically in CI / Nightly):
#   --prod-h5 [--build]   verify built Web unpaired 401 guard + /pair#<code> cookie reload survival
#   --multi-host          verify primary + peer-1 + loopback Relay pairing & restart recovery

# Optional: live Dev H5 proxy weak-net/offline/SSE/WebSocket fault injection (takes effect immediately without restarting Vite)
pnpm -s accept:env fault --name <task> --root "$ACCEPT_ROOT" --offline --drop-ws --json
pnpm -s accept:env fault --name <task> --root "$ACCEPT_ROOT" --clear --json

# 3. Inspect authoritative inner Host state via inner-ramulus
"$INNER_CLI" status --json
"$INNER_CLI" workspace list --json

# 4. Verify SQLite persistence across Host restart (same RAMULUS_HOME + port)
pnpm -s accept:env restart-host --name <task> --root "$ACCEPT_ROOT" --json
"$INNER_CLI" workspace list --json

# 5. Clean teardown (add --keep-artifacts if screenshots in $ARTIFACTS_DIR are referenced in the reply)
"$RAMULUS_CLI_BIN" browser close "accept-<task>" --json
pnpm -s accept:env down --name <task> --root "$ACCEPT_ROOT" --keep-artifacts --json
```

### Escalation modes (use ONLY when strictly necessary)

| Need | Command | Why escalate |
| --- | --- | --- |
| Built Web/H5, PWA/SW, `/pair#<code>` cookie auth | `pnpm accept:env up --name <task> --root "$ACCEPT_ROOT" --mode prod-h5 --build --json` | Serves built `apps/web/dist` directly from the isolated Host and prints `pairUrl` |
| Host + CLI only (no frontend) | `pnpm accept:env up --name <task> --root "$ACCEPT_ROOT" --mode host-only --seed git-worktree --json` | Fast T2/T4/T5 backend & Worktree flows |
| Electron native chrome / preload / vibrancy / `<webview>` / supervisor (**T3 only**) | `pnpm accept:env up --name <task> --root "$ACCEPT_ROOT" --mode desktop --json` | Starts isolated Electron dev app pinned to the isolated Host; drive via outer `"$RAMULUS_CLI_BIN" computer` with the verified test window ID (fallback: Cua, window-scoped) |
| Multi-Host topology & optional local Relay (**T5 only**) | `pnpm accept:env up --name <task> --root "$ACCEPT_ROOT" --mode multi-host [--peers 1] [--relay] [--no-pair] [--no-web] --json` | Starts isolated `primary` + `peer-1..N` (+ optional loopback Relay & Dev H5), auto-pairs peers, generates `inner-ramulus-peer-*`, and supports targeted `cli`/`restart-host --target primary\|peer-1\|relay` |
| Mobile native Android Emulator / iOS Simulator (**T3 only**) | `pnpm accept:mobile doctor\|boot\|build\|install\|launch\|connect\|screenshot\|ui-tree\|appearance\|font-scale\|shutdown` | Native SDK driver (`adb`/`emulator` & `xcrun simctl`/`xcodebuild`) with `adb reverse` + `ramulus://invite#...` auto-bridge to any isolated `accept:env` Host |
| Testing inner `ramulus-computer` daemon (**T3 only**) | Add `--computer isolated [--computer-bin "$PWD/native/computer/target/debug/ramulus-computer"]` | Default `--computer off` disables inner computer autostart to avoid interfering with outer sessions |
| Host hot-reload check | Add `--hot-reload` | Launches `apps/host/src/dev.ts` instead of `apps/host/src/main.ts` |

*(Fallback when running outside Ramulus or when outer `ramulus browser` / `ramulus computer` is unavailable or itself under test: replace `"$RAMULUS_CLI_BIN" browser` with `agent-browser --session accept-<task> --idle-timeout 10m`, and `"$RAMULUS_CLI_BIN" computer` with `cua-driver`.)*

## 2. Manual isolated Host + CLI (fallback / custom topologies)

When testing custom multi-Host or specialized low-level launches outside `pnpm accept:env`, set explicit isolated env vars (and unset outer `RAMULUS_AGENT_TOKEN` / `RAMULUS_HOST_SOCKET` if inside a Ramulus session):

```sh
export TASK_ROOT="<environment-temp-root>/ramulus-accept-<task>"
export TMPDIR="$TASK_ROOT/tmp"
export RAMULUS_HOME="$TASK_ROOT/home"
export RAMULUS_SPACES_DIR="$TASK_ROOT/spaces"
export RAMULUS_VAULT_FILE_ONLY=1
export RAMULUS_SKIP_SHELL_ENV=1
export PORT=14317
export RAMULUS_HOST_URL="http://127.0.0.1:$PORT"
mkdir -p "$TMPDIR" "$RAMULUS_HOME" "$RAMULUS_SPACES_DIR"
```

1. **Start isolated Host**: `pnpm host -- --listen 127.0.0.1 --port "$PORT"` (never `4317`).
2. **Verify source identity & readiness**: `pnpm ramulus status --json` and `pnpm ramulus doctor --json`.
3. **Verify receipts and persistence**: inspect `pnpm ramulus receipt get <commandId> --json`, then restart the Host against the same `RAMULUS_HOME` and re-query.
4. **Verify Pinned Agent Mode boundary** (when touching CLI, Agent access, or scopes):
   - Run with `RAMULUS_AGENT_TOKEN=<issued-token>` and `RAMULUS_HOST_URL`.
   - Confirm allowed scoped commands succeed, while `--host`, `--all-hosts`, or operator-only commands (`library.settings.update`, Hook approval, device admin, `computer.settings`) fail deterministically with exit code `3`.

## 3. Production-bundle + browser pairing check (`--mode prod-h5`)

Required only when touching Web build, PWA/service worker, `/pair#<code>`, or cookie auth:

1. Start `pnpm accept:env up --name <task> --root "$ACCEPT_ROOT" --mode prod-h5 --build --json`.
2. Confirm an unpaired browser request to `<hostUrl>/api/snapshot` is rejected (`401`).
3. Open `pairUrl` (`<hostUrl>/pair#<code>`) in outer `"$RAMULUS_CLI_BIN" browser` (or `agent-browser`), verify the paired Workbench loads, execute the target workflow, and reload the browser to confirm the HttpOnly `SameSite=Lax` cookie session persists.

## 4. Synthetic UI fixture sweep & Tablet H5/PWA matrix (`pnpm accept:tablet`)

Run the automated landscape + portrait tablet H5/PWA geometry and screenshot verifier directly against an active isolated `pnpm accept:env` (`dev-h5` or `prod-h5`) whenever changes touch shell, sidebars, bottom-left dock, overlays, menus, or responsive styles:

```sh
RAMULUS_ACCEPT_ROOT="$ACCEPT_ROOT" pnpm accept:tablet --env <task> --json
# Outside Ramulus or in CI (standalone headless Chrome CDP):
RAMULUS_ACCEPT_ROOT="$ACCEPT_ROOT" pnpm accept:tablet --env <task> --driver cdp --json
```

It opens a task-scoped outer `ramulus browser` session (or standalone headless Chrome CDP when `--driver cdp` is set or `RAMULUS_CLI_BIN` is absent), verifies `860×640` (Light, `zh-CN`, coarse, root + Display & Language in-place drill-ins + Navigation rail live re-anchor + toggle-close), `1024×640` (Dark + `ramulus` palette, coarse), `1180×820` (Landscape PWA `wide`, `en`, coarse, zero footer clipping), and `820×1180` (Portrait `medium-sheet`, topbar avatar + left sheet `inert`), asserts zero console errors, saves PNGs under `<envRoot>/artifacts/tablet-shots/`, and closes its own browser session automatically. Inspect the captured PNGs directly — geometry assertions complement pixel review and never replace it.

Use `fixtures.html` to cover hard-to-trigger visual states deterministically (never as proof of T2+ Host E2E):

- **Via `pnpm accept:env` (`dev-h5`)**: open the returned `fixturesUrl` (`http://127.0.0.1:<webPort>/fixtures.html`).
- **Built fixtures**: `pnpm --filter @ramulus/web build:fixtures` (outputs `apps/web/dist-fixtures/`), served via `RAMULUS_WEB_DIST=<abs-path-to-apps/web/dist-fixtures>` or `vite preview`.
- **Supported query parameters** (`apps/web/src/fixtures.tsx`):
  - `?platform=desktop` — enables desktop traffic-lights/vibrancy layout chrome and `nativeWebview: true` UI states.
  - `?platform=mobile` — mounts mobile platform adapter semantics.
  - `?fresh` — skips persisted fixture `localStorage` state for a clean slate.
  - `?onboarding` — triggers the full-window Onboarding flow automatically.
  - `?script=0` — disables scripted synthetic activity when capturing calm static states.

## 5. Electron Desktop native verification (T3 — only when touched)

Escalate to Desktop **only** when changes touch `apps/desktop`, preload IPC, window frame/vibrancy, `--tl`, embedded `<webview>` browser, local Host supervisor lifecycle, or desktop-specific shortcuts/menus.

1. Launch `pnpm accept:env up --name <task> --root "$ACCEPT_ROOT" --mode desktop --json` (keeps `RAMULUS_HOME`, Electron `userData`, and Host port fully isolated; respects environment-configured Desktop dev runtime/generation roots).
2. Drive the isolated Electron window:
   - **Inside Ramulus (preferred)**: use outer `"$RAMULUS_CLI_BIN" computer targets --json` to match the test app's PID, title and window ID. Open that exact window with `--isolation background_only --lifecycle task`. Recheck identity if the window disappears. Never substitute a whole screen or change the user's display layout.
   - **Fallback**: Cua (`cua-driver`, background-first, scoped by `pid` + `window_id`, distinct task session label) when outside Ramulus or when outer `ramulus-computer` is unavailable/under test.
3. Verify Desktop-specific boundaries:
   - Native window vibrancy and translucency slider (`--tl`), theme polarity sync (`nativeTheme`), and clean rendering when `--tl: 0`.
   - Local Host supervisor lifecycle: Desktop stays usable when the managed Host is deliberately stopped; explicit stop stays suppressed across Desktop restart; crash/stale-PID recovery surfaces clear state.
   - Embedded browser (`<webview>`): page load, capture dock/annotation, guest isolation, and profile/extension actions (pair with `electron-boundary-review`).
   - Preload negative checks: confirm denied senders/subframes/paths produce no native effect (`pnpm --filter @ramulus/desktop test`).

## 6. Native `ramulus-computer` driver (T0 / T3)

For local reproduction only, match Cargo work strictly to what changed — `native/computer/` is a **15-crate workspace** (~5,000 unit tests across `ramulus-computer-*`, `ramulus-media-*`, and `ramulus-relay-core`) whose `[profile.release]` enables `lto = "fat"` + `codegen-units = 1`:

- **TS-only Computer edits** (`apps/host/src/computer/`, `apps/desktop/src/main/computer.ts`, `packages/client/src/computer-client.ts`, or `packages/workbench-ui/src/computer/`, with **`native/computer/` untouched**):
  - Skip `pnpm computer:test`, `cargo test`, `pnpm computer:build`, and `pnpm computer:check-licenses`.
  - Run `pnpm verify:local` (plus targeted TS `computer*.test.ts(x)`), and if T2/T3 live verification is needed, reuse an already built `ramulus-computer` binary via `--computer isolated --computer-bin <path>` / `RAMULUS_COMPUTER_BIN` (and pass `--skip-cargo` when running `apps/desktop/scripts/prepare-bundle.ts` or `bundle-computer.ts`).
- **Rust pure-logic / contract / media / relay / rendering crates only** (`ramulus-computer-contract`, `ramulus-computer-motion`, `ramulus-computer-overlay`, `ramulus-media-*`, `ramulus-relay-core`, pure logic in `ramulus-computer-core`, or `ramulus-computer-uia` policy):
  - Run scoped T0 checks only — do **not** run bare `cargo test` / `--workspace`, `cargo build --release`, or live T3 streaming sessions:
    ```sh
    pnpm computer:test --changed --direct
    # or explicitly target one crate / test filter (automatically follows with `cargo check -p ramulus-computer`):
    pnpm computer:test -p <crate> -- [test_filter]
    ```
- **Rust daemon, IPC/Media protocol, runtime, or OS backend edits** (`ramulus-computer`, `ramulus-computer-runtime`, `ramulus-computer-macos`/`windows`/`linux`, `helpers/`):
  1. Run scoped unit tests for the touched crate(s) on the current host OS (add `-- --ignored <test_name>` **only** for specific live display/hardware tests matching the changed path; do not run other OS crates' tests):
     ```sh
     pnpm computer:test --changed
     ```
  2. Run `pnpm computer:check-licenses` **only** when `Cargo.toml`, `Cargo.lock`, or `deny.toml` changed.
  3. Rebuild the **debug** daemon binary (avoid `cargo build --release` outside release packaging):
     ```sh
     pnpm computer:build
     ```
  4. Start the isolated environment with `--computer isolated --computer-bin "$PWD/native/computer/target/debug/ramulus-computer"` (required because default resolution checks `target/release` before `target/debug`).
  5. Confirm readiness via `"$INNER_CLI" extensions --json`, open a real Computer session, verify frame delivery and input routing, and verify scope enforcement (`ComputerScope` deny / `computer.emergencyStop` / human-only handoff resume).
- **Full Rust workspace / Release qualification** (`pnpm computer:test --ci` on host OS, `cargo build --release`, or `prepare:bundle` without `--skip-cargo`):
  - Reserve for cross-crate workspace refactors, Rust toolchain or workspace dependency upgrades, binary-size/performance benchmarking, or release packaging (`.github/workflows/release.yml`). Online `ci-rust.yml` automatically discovers and tests all host-compatible crates across all 15 crates via `cargo-nextest` on Linux, macOS, and Windows. Non-host OS crates compile stubs only and never substitute for native OS testing.

## 7. Mobile / Capacitor via `pnpm accept:mobile` (T3 — only when touched)

- `ramulus browser` / `agent-browser` at `390×844` / `820×1180` validates **H5 responsive layout and touch CSS**, **not** Capacitor native plugins.
- Escalate to `pnpm accept:mobile` (project-native Android Emulator & iOS Simulator driver over `adb`/`emulator` and `xcrun simctl`/`xcodebuild`, zero external orchestrator dependency) **only** when changes touch `apps/mobile` native bridges (StatusBar, SafeArea insets, native Keyboard events, Haptics, QR scanner, `ramulus://pair#...` / `ramulus://invite#...` deep links, Android hardware back LIFO stack, SecureStorage, or OS font scale):

```sh
# 1. Check installed SDKs, AVDs, iOS runtimes, and debug APK freshness
pnpm -s accept:mobile doctor --json

# 2. Choose a unique AVD name for the task. Keep the serial for the whole run.
BOOT=$(pnpm -s accept:mobile boot --platform android --headless --device "ramulus-<task>" \
  --avd-home "$ACCEPT_ROOT/avds" --json) || exit 1
DEVICE_ID=$(node -p 'JSON.parse(process.argv[1]).deviceId' "$BOOT") || exit 1
REUSED=$(node -p 'JSON.parse(process.argv[1]).reused' "$BOOT") || exit 1

# 3. Rebuild only when apps/mobile or workbench-ui changed, then install & launch
pnpm -s accept:mobile build --platform android --json     # optional if APK is already fresh
pnpm -s accept:mobile install --platform android --device "$DEVICE_ID" --json
pnpm -s accept:mobile launch --platform android --device "$DEVICE_ID" --clear-data --json

# 4. With one local slot, start the Host after boot and build.
pnpm -s accept:env up --mode host-only --name <task> --root "$ACCEPT_ROOT" --json
pnpm -s accept:mobile connect --platform android --device "$DEVICE_ID" --accept-name <task> --root "$ACCEPT_ROOT" --open --json

# 5. Exercise T3 mobile matrix: light/dark OS bars, 130% font scale, UI tree, Android Debug WebView CDP, logs, screenshots
pnpm -s accept:mobile appearance --platform android --device "$DEVICE_ID" dark --json
pnpm -s accept:mobile font-scale --platform android --device "$DEVICE_ID" 1.3 --json
pnpm -s accept:mobile ui-tree --platform android --device "$DEVICE_ID" --interactive --json
pnpm -s accept:mobile webview-eval --platform android --device "$DEVICE_ID" "document.title" --json
pnpm -s accept:mobile webview-console --platform android --device "$DEVICE_ID" --level error --json
pnpm -s accept:mobile screenshot --platform android --device "$DEVICE_ID" --output "$ARTIFACTS_DIR/android-dark-130.png" --json
pnpm -s accept:mobile logs --platform android --device "$DEVICE_ID" --lines 60 --json

# 6. Restore font scale and shut down only the emulator this run started.
# adb emu avd stop keeps QEMU and its memory alive and can leave a CPU busy.
pnpm -s accept:mobile font-scale --platform android --device "$DEVICE_ID" 1.0 --json
if [ "$REUSED" = false ]; then
  pnpm -s accept:mobile shutdown --platform android --device "$DEVICE_ID" --json
fi
```

*(Note: on iOS Simulator, `boot`, `build`, `install`, `launch`, `connect`, `open-url`, `appearance`, `font-scale`, `screenshot`, `logs`, and `shutdown` run natively via `xcrun simctl`, while `ui-tree`, `tap` [coords or `--token`], `swipe`, `type`, and `key` bridge automatically through outer `"$RAMULUS_CLI_BIN" computer` whenever Simulator.app is open. If neither SDK/simulator is installed, explicitly report native mobile verification as `UNRUN`.)*

## 8. External Agents, live turns, Skills+CLI & Native Sync (T4)

Keep the three verification layers distinct:

1. **Layer 1 — Deterministic protocol & adapter tests**:
   ```sh
   pnpm --filter @ramulus/agents test
   ```
2. **Layer 2 — Live installed-CLI probe & ACP handshake** *(sends no prompts; checks versions, auth status, model catalogs, and ACP `initialize`)*:
   ```sh
   RAMULUS_LIVE_AGENTS=1 pnpm --filter @ramulus/agents test src/live.test.ts
   ```
3. **Layer 3 — Controlled live end-to-end turn** *(when touching real turn execution, streaming convergence, composer send, permissions/questions relay, steer/queue, cancellation, fork, Skills+CLI injection, or orchestration)*:
   - Start `pnpm accept:env up --name <task> --root "$ACCEPT_ROOT" --mode host-only --seed workspace --json` (or `--mode dev-h5` when verifying UI streaming too).
   - Use an installed, authorized runtime and the environment's configured/approved model (never silently substitute unauthorized accounts or models).
   - Send a small, deterministic prompt through Dev H5 or `"$INNER_CLI"`.
   - Observe:
     - Live streaming deltas render smoothly and converge cleanly with zero duplicated/corrupted Markdown on completion;
     - Native permission prompts or questions surface in UI and relay answers accurately (when in scope);
     - Stop/cancel terminates native execution promptly without leaving orphan processes;
     - Verify the compact L0 header, individual enabled general Skills on native runtimes, and `ramulus-env` fallback on prompt-only runtimes. Check user overrides, disabled Skills, Companion role isolation and `read-only` / `spec` fences. Keep Host secrets private.
4. **Host Native Sync safety**:
   - When testing opt-in Host Native Sync, override native home env vars (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GEMINI_CLI_HOME`, `PI_CODING_AGENT_DIR`, etc.) to directories inside `<envDir>/fake-agent-homes/`.
   - Verify sync write, pre-write backup creation, conflict guard, and clean withdrawal without ever touching real user `~/.claude`, `~/.codex`, etc.

## 9. Durable recovery, Worktrees & Multi-Host / Relay (T5)

- **SQLite & receipt recovery**: pair with `durable-recovery-review`. Pick the discriminating cut point (before commit, after commit before client ack, or mid-external dispatch), run `pnpm accept:env restart-host --name <task> --root "$ACCEPT_ROOT" --json`, query `"$INNER_CLI" receipt get <id> --json` with the original `commandId` and payload, and assert exact retained facts with no duplicate side effect.
- **Git Worktree engine**: boot with `--seed git-worktree` (pre-seeds `main` + `feat/demo`). Verify `worktree check-conflicts` leaves both working tree and index untouched, verify real worktree create/merge/remove, and verify `outcome_unknown` destination fence blocks conflicting mutations until `worktree.reconcile`.
- **Multi-Host / Pairing / Revocation / Relay (`--mode multi-host` — ONLY when touching multi-Host or Relay)**:
  ```sh
  # 1. Boot primary + peer-1 + isolated loopback Relay + Dev H5 (pass --no-pair to test manual invite/confirm, --no-web for CLI-only)
  pnpm -s accept:env up --name <task> --root "$ACCEPT_ROOT" --mode multi-host --peers 1 --relay --seed workspace --json

  # 2. Verify paired peer connectivity and targeted peer CLI
  pnpm -s accept:env cli --name <task> -- host peer list --json
  pnpm -s accept:env cli --name <task> --target peer-1 -- workspace list --json

  # 3. Verify independent Peer or Relay outage/restart recovery (keeps same ports and RAMULUS_HOME)
  pnpm -s accept:env restart-host --name <task> --target peer-1 --json
  pnpm -s accept:env restart-host --name <task> --target relay --json

  # 4. Verify revocation cuts off remote access immediately, then tear down all hosts + relay
  pnpm -s accept:env down --name <task> --root "$ACCEPT_ROOT" --json
  ```

## 10. Teardown checklist

Before completing the task:
- Close task-owned outer `"$RAMULUS_CLI_BIN" browser` / `"$RAMULUS_CLI_BIN" computer` sessions (or fallback `agent-browser --session <task> close` — never `close --all` — and task-owned Cua sessions).
- Run `pnpm accept:env down --name <task> --root "$ACCEPT_ROOT" [--keep-artifacts] --json` to stop Host, Peer Hosts, Relay, Vite, Desktop, and watchdog process groups cleanly.
- If a mobile simulator/emulator was booted for T3 verification, run `pnpm accept:mobile shutdown --platform <android|ios> --json`.
- Verify `git status` contains zero stray screenshots, logs, or scratch files inside the repository.
