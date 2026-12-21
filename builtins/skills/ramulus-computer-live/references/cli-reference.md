# Ramulus Computer Live CLI Reference

Opening a new share requires an explicit “Go Live” request. Verify the bound active session and target before continuing an existing share.

All live commands run via `ramulus computer` (`@ramulus/client` -> Host API) under `ComputerSettings.live`, `ComputerSettings.safety`, and session `permissionMode`. Run `ramulus help computer --json` to inspect live flags on the active Host.

## Core Session & Inspection
1. `ramulus computer status --json` — Native driver readiness, OS permissions, live capability tags (`computer:live`), and active sessions.
2. `ramulus computer targets --json` — Observable displays/windows (`displayId`, `bounds`, `pixelScale`, `backgroundCapable`, `geometryEpoch`).
3. `ramulus computer session list --json` — Active `background` and `live` sessions (`mode`, `liveSubMode`, `preempted`, `preemptReason`).
4. `ramulus computer inspect <target> --screenshot none --json` — AX tree (`revision`, `geometryEpoch`) without pixels (`--since <rev>` for compact diffs).
5. `ramulus computer handoff <target> --kind login --reason "..." --wait --json` — Pause for human sign-in, 2FA, CAPTCHA, or OS prompts (`ramulus computer handoff cancel <target> --json` to cancel).
6. `ramulus computer session close <sessionId> --json` — Close temporary Agent-opened sessions.

## Live Subcommands & Frame-Anchored Actions
1. `ramulus computer live open <targetId> --sub-mode guide [--name <slug>] [--lifecycle task|workspace] [--json]` opens the explicitly selected target in Guide. Only the operator can authorize Act.
2. `ramulus computer live annotate <sessionId> --kind circle --nx 0.72 --ny 0.18 [--nw 0.1] [--nh 0.1] [--to-nx 0.8] [--to-ny 0.2] [--label "Click Export"] [--color "#ff6b35"] [--ttl-ms 6000] [--confirm-timeout-ms 1500] [--id step-1] [--replace] [--observed-frame-seq 142] [--expected-geometry-epoch 4] [--json]` — Upsert normalized desktop guide annotation (`circle | rect | arrow | label | highlight | confirm_ring`), or `--input <annotations.json|->` for batch (alias: `ramulus computer annotate`).
3. `ramulus computer live clear <sessionId> [--ids step-1,arrow-1] [--json]` — Clear listed annotation IDs or omit `--ids` to clear all (alias: `ramulus computer annotations-clear`).
4. `ramulus computer live mode <sessionId> --to live --sub-mode guide --json` returns a Live session to guidance. A human must authorize foreground promotion, Act and a different target.
5. `ramulus computer live handoff-bg <sessionId> [--reason "Continue in background"] [--json]` requests a transfer of the authorized Act session. A preempted session requires human recovery. Never use this operation to resume a stopped task.
6. `ramulus computer live barge-in <sessionId> [--reason "User spoke"] [--json]` — Pause in-flight live actuation on barge-in (alias: `ramulus computer barge-in`).
7. `ramulus computer live frame <sessionId> [--max-edge 1024] [--output <path>] [--json]` — Capture blackout-masked AI vision frame (`framePath`, no raw Base64 in stdout) + `FrameAnchor` (alias: `ramulus computer ai-frame`).
8. `ramulus computer live telemetry [--session <sessionId>] [--limit 50] [--json]` — Inspect per-stage loop timings and p50/p95/avg latency (alias: `ramulus computer telemetry`).
9. `ramulus computer live start-loop <sessionId> [--provider auto|standard_agent|openai_realtime|gemini_live|open_vlm] [--model <model>] [--max-fps 5] [--max-edge 1024] [--json]` starts the requested mode. Standard mode waits for an explicit operator instruction. Realtime mode waits for provider setup. Custom endpoints require the local operator. Never restart a run the user stopped.
10. `ramulus computer live stop-loop <sessionId> [--json]` — Stop the active Live Runner loop cleanly.
11. `ramulus computer live loop-status <sessionId> --json` reports the active provider, degradation, delivered inputs, responses, dropped frames, errors and measured timings. A configured key does not establish successful delivery. Missing optional timing series have no samples.
12. `ramulus computer live credentials [--json]` — Read masked Live Realtime provider credential readiness (raw keys never exposed; writes are human-only).
13. **Frame-anchored input + `--observe-after`**: `click`, `move`, `type`, `key`, `hotkey`, `scroll`, `drag`, and `act` accept `--observed-frame-seq <n>`, `--expected-geometry-epoch <n>`, `--observe-after none|ax_diff|frame|both`, `--settle-ms <ms>`, and `--max-edge <px>` (returning `observe.framePath` on frame captures):
   - `ramulus computer click <target> --nx 0.5 --ny 0.5 --observed-frame-seq 142 --expected-geometry-epoch 4 --observe-after frame --settle-ms 150 --max-edge 1024 --json`
   - `ramulus computer move <target> --nx 0.5 --ny 0.5 --observed-frame-seq 142 --expected-geometry-epoch 4 --json`
   - `ramulus computer act <target> --token <tok> --op click --observed-frame-seq 142 --expected-geometry-epoch 4 --observe-after ax_diff --json`

## Live Settings Defaults (`ComputerSettings.live`)
- `enabled`: `false` (human opt-in) · `defaultSubMode`: `"guide"` · `clickPacing`: `"instant"` (`"confirm"` shows `confirm_ring`)
- `globalEmergencyShortcut`: `"CommandOrControl+Shift+."` · `doubleEscEmergencyStop`: `true` · `physicalPreemptThresholdPx`: `16`
- `blackoutMode`: `"exclude_and_mask"` (`"mask_only"` / `"off"`) · `allowRealtimeModelDirect`: `true` · `voiceBargeIn`: `true`
- `aiVisionMaxFps`: `5` (`1..15`) · `aiVisionMaxEdge`: `1024` (`768 | 1024 | 1280`)

## Exit Codes
- `0` OK · `1` host/runtime error · `2` invalid flags · `3` auth/scope/`computer_live_disabled`/sensitive-block denied · `4` not found · `5` conflict (`stale_frame_nack`, `stale_epoch`, `physical_preempt`, timeout) · `6` outcome unknown (re-inspect before retrying)
