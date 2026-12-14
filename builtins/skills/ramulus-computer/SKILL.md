---
name: ramulus-computer
version: "1.2.0"
description: "Native GUI and MP4 screen recording. Capture a macOS display or window in HiDPI at up to 120 FPS. Cross-platform AX actions, virtual displays, app launch, QuickJS, waits and handoff."
domain: computer
---

# Ramulus Computer (Native GUI Automation & Verification)

Use `ramulus computer` with `--json` for Host-authorized macOS, Windows and Linux automation.

> **Routing Rule**: For ordinary web pages, local dev servers, DOM `@eN` controls, Console/Network/HAR, and responsive themes, **always use `ramulus-browser` first**. Use `ramulus-computer` for native desktop apps, OS file/print/Passkey dialogs, or after escalating a blocked browser (`ramulus browser escalate <id>`). If a Computer session views a CDP browser window, attach DOM/Console via `ramulus computer session attach-browser <id>`.

## Golden Loop
1. **Discover & Isolate**: Run `ramulus computer status --json` and `ramulus computer targets --json`. Prefer background-capable window targets or create a **HiDPI 2x Virtual Display** (`ramulus computer display create --width 1440 --height 900 --scale 2 --json`, or `ramulus computer session open --create-virtual-display --width 1440 --height 900 --scale 2 --lifecycle task --json`). Virtual displays isolate physical mouse input (rescue via `ramulus computer cursor rescue --json`). Launch apps/URLs onto the virtual display via `display launch <displayId> --app <name> | --url <url> --json`, or move windows via `display move-window <displayId> --pid <p> --window-id <w>`.
2. **Observe Incrementally**: Run `ramulus computer inspect <target> --screenshot none --json` first; pass `--since <rev>` on follow-ups for compact AX diffs. Request `--screenshot jpeg|png` only for visual checks (`inspect` writes to a temp file and returns `screenshotPath`, never Base64).
3. **Act Efficiently**: Prefer semantic AX actions (`ramulus computer act <target> --token <tok> --op click|set-value|menu`) or batching (`batch` up to 64 steps / sandboxed QuickJS `script`) over single coordinate clicks. Coordinate actions require normalized `--nx --ny` (`0..1`) and `--epoch <geometryEpoch>`.
4. **Wait and record** with `ramulus computer wait <target> --until change|text|element|gone --timeout 15s --json` and [MP4 recording](references/recording.md). On macOS with `targetedRecording`, use `ramulus computer record start <target> --fps 60 --quality high --json`, then `ramulus computer record stop <sessionId> --json`. Check `data.video.averageFps`. Deliver `data.path` via `ramulus-genui` (absolute `data-rm-video`) or `ramulus agent report --artifact`.
5. **Respect Boundaries & Clean Up**: Never probe blocklisted apps or password fields (exit `3`). Honor `error.nextAction` (`stale_epoch`, `password_field_blocked`, `target_lost`). On login/CAPTCHA/sensitive prompts, pause via `ramulus computer handoff <target> --kind login --reason "..." --wait --json`. Close temporary `--lifecycle task` sessions and Agent-owned virtual displays when done.

## References
| Need | Read |
| --- | --- |
| Complete CLI subcommands, flags, batch schema, QuickJS API & exit codes | [CLI reference](references/cli-reference.md) |
| MP4 screen selection, 60/120 FPS, high quality, H.264/HEVC, measured FPS | [Recording](references/recording.md) |
| Displays, inspect, act, handoff and GenUI | [Workflows](references/workflows.md) |
