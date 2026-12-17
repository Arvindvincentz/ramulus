---
name: ramulus-computer
version: "2.0.0"
description: "Native GUI and MP4 screen recording. Target an existing window or display. Background AX actions, QuickJS, waits, human handoff and macOS HiDPI capture up to 120 FPS."
domain: computer
---

# Ramulus Computer (Native GUI Automation & Verification)

Use `ramulus computer` with `--json` for Host-authorized macOS, Windows and Linux automation.

> For web pages, dev servers, DOM controls, Console/Network/HAR and responsive testing, use `ramulus-browser` first. Use Computer for native apps and identifiable OS dialogs. Use `ramulus-computer-live` only when the user explicitly requests live voice/screen co-presence or real-time desktop guide annotations and Live mode is enabled. Keep credentials, passkeys, permission prompts and CAPTCHAs with the person using the device.

For an explicit request to edit or export a video, check the `ramulus-env` index for `ramulus-video-studio`. Use the supplied recording or Studio project. Do not record fresh footage for an edit, a screenshot or a routine GUI task. For authorized raw MP4 capture alone, use the recording guide below.

## Golden Loop
1. **Choose the exact target**: Run `ramulus computer status --json` and `ramulus computer targets --json`. Prefer the task's existing window with `backgroundCapable: true`. Confirm its app, PID, title and ID. Use `ramulus computer session open <targetId> --lifecycle task --isolation background_only --json` and keep the returned session ID. Never substitute the primary screen for a missing target. Do not change the display layout or move unrelated windows.
2. **Observe Incrementally**: Use `ramulus computer inspect <target> --query <text>` for focused controls and tokens. Keep the exact session, target and geometry epoch. Use full JSON for bounds or raw changes and pass `--since <rev>` on follow-ups for compact AX diffs. Request `--screenshot jpeg|png` only for visual checks (`inspect` writes to a temp file and returns `screenshotPath`, never Base64).
3. **Act Efficiently**: Prefer semantic AX actions (`ramulus computer act <target> --token <tok> --op click|set-value|menu`) or batching (`batch` up to 64 steps / sandboxed QuickJS `script`) over single coordinate clicks. Coordinate actions require normalized `--nx --ny` (`0..1`) and `--epoch <geometryEpoch>`.
4. **Wait and record** with `ramulus computer wait <target> --until change|text|element|gone --timeout 15s --json` and [MP4 recording](references/recording.md). On macOS with `targetedRecording`, use `ramulus computer record start <target> --fps 60 --quality high --json`, then `ramulus computer record stop <sessionId> --json`. Check `data.video.averageFps`. Deliver `data.path` via `ramulus-genui` (absolute `data-rm-video`) or `ramulus agent report --artifact`.
5. **Respect Boundaries & Clean Up**: Never probe blocklisted apps or password fields (exit `3`). Honor `error.nextAction` (`stale_epoch`, `password_field_blocked`, `target_lost`). On login/CAPTCHA/sensitive prompts, pause via `ramulus computer handoff <target> --kind login --reason "..." --wait --json`. Stop recordings and close only your own temporary sessions with `ramulus computer session close <sessionId> --json`.

## References
| Need | Read |
| --- | --- |
| Complete CLI subcommands, flags, batch schema, QuickJS API & exit codes | [CLI reference](references/cli-reference.md) |
| MP4 screen selection, 60/120 FPS, high quality, H.264/HEVC, measured FPS | [Recording](references/recording.md) |
| Target selection, inspect, act, handoff and GenUI | [Workflows](references/workflows.md) |
