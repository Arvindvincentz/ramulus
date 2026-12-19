---
name: ramulus-computer
version: "2.0.0"
description: "Native GUI and MP4 screen recording. Target an existing window or display. Background AX actions, QuickJS, waits, human handoff and macOS HiDPI capture up to 120 FPS."
domain: computer
---

# Ramulus Computer (Native GUI Automation & Verification)

Use `ramulus computer` with `--json` for Host-authorized macOS, Windows and Linux automation.

Use `ramulus-browser` first for web, DOM and network checks. Use Computer for native apps and OS dialogs. Use `ramulus-computer-live` only when enabled and explicitly requested for live voice, screen sharing or annotations. Leave credentials, passkeys, permissions and CAPTCHAs to the user.

For video edits or exports, use `ramulus-video-studio` from `ramulus-env` with the supplied footage or project. Record only for an explicit capture request.

## Golden Loop
Give new sessions a short `--title` in the user's language. It labels the Agent cursor. Omit names, private data and test IDs. Keep existing titles on reuse.

1. **Choose the exact target**: Run `ramulus computer status --json` and `ramulus computer targets --json`. Prefer the task's existing window with `backgroundCapable: true`. Confirm its app, PID, title and ID. Use `ramulus computer session open <targetId> --lifecycle task --isolation background_only --json` and keep the returned session ID. Never substitute the primary screen for a missing target. Do not change the display layout or move unrelated windows.
2. Run `ramulus computer inspect <target> --query <text>` for controls and tokens. Keep the session, target and geometry epoch. Use JSON for bounds, `--since <rev>` for AX diffs and `--screenshot jpeg|png` only for visual checks. Read `screenshotPath`.
3. **Act Efficiently**: Prefer semantic AX actions (`ramulus computer act <target> --token <tok> --op click|set-value|menu`) or batching (`batch` up to 64 steps / sandboxed QuickJS `script`) over single coordinate clicks. Coordinate actions require normalized `--nx --ny` (`0..1`) and `--epoch <geometryEpoch>`.
4. **Wait and record** with `ramulus computer wait <target> --until change|text|element|gone --timeout 15s --json` and [MP4 recording](references/recording.md). On macOS with `targetedRecording`, use `ramulus computer record start <target> --fps 60 --quality high --json`, then `ramulus computer record stop <sessionId> --json`. Check `data.video.averageFps`. Deliver `data.path` via `ramulus-genui` (absolute `data-rm-video`) or `ramulus agent report --artifact`.
5. **Respect Boundaries & Clean Up**: Never probe blocklisted apps or password fields (exit `3`). Honor `error.nextAction` (`stale_epoch`, `password_field_blocked`, `target_lost`). On login/CAPTCHA/sensitive prompts, pause via `ramulus computer handoff <target> --kind login --reason "..." --wait --json`. Stop recordings and close only your own temporary sessions with `ramulus computer session close <sessionId> --json`.

## References
| Need | Read |
| --- | --- |
| Complete CLI subcommands, flags, batch schema, QuickJS API & exit codes | [CLI reference](references/cli-reference.md) |
| MP4 screen selection, 60/120 FPS, high quality, H.264/HEVC, measured FPS | [Recording](references/recording.md) |
| Target selection, inspect, act, handoff and GenUI | [Workflows](references/workflows.md) |
