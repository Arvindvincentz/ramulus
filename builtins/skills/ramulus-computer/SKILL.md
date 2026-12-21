---
name: ramulus-computer
version: "2.0.0"
description: "Operate the user’s actual Chrome window, native apps and OS dialogs in the background. Verify results."
domain: computer
---

# Ramulus Computer (Native GUI Automation & Verification)

When asked to do something, take it through to a verified result. Inspect the target yourself, perform the authorized steps and check what changed. Continue across screens and ordinary dialogs without asking for each click or handing the user a checklist. Keep advice, observation-only requests and read-only sessions free of input.

## Choose the tool before opening a session

1. **Honor the user's explicit choice first.** “Use Chrome”, “my Safari tab”, a profile, window or session selects that exact target. Skip the default Browser probe. For the user’s Chrome, use `ramulus-computer` to verify the existing window, profile and tab unless an authorized connection already controls that exact profile. Preserve signed-in state and unsaved work. Use the bound session, window title and visible tab to resolve ambiguity. If still missing or unclear, ask one targeted question. Never silently substitute another browser. An explicit request for headless or a clean session also takes precedence.
2. **Ordinary web task, even from Computer** — when enabled, use the built-in `ramulus-browser` Desktop Browser for pages, forms, dev servers, DOM, console and network. Reuse the matching task session. For a new one pass `--backend desktop_bridge` explicitly. Start with `browser snapshot` and refs. Skip desktop enumeration for ordinary page tasks.
3. **Fallback order** — if Desktop is unavailable or cannot complete the step, prefer the user's existing browser profile. Use headless (`--backend headless_cdp`) last, only if a separate session fits. Explain the limitation. Check `ramulus browser status --json` once if uncertain. Skip disabled tools. Neither `--profile` nor `attach-browser` imports the user's Chrome profile. Never copy cookies or bypass a challenge.
4. **Mixed tasks** — keep in-page modals and forms in Browser. Handle only the OS dialog, such as a system file picker, in its verified owner window. Return to the original tab and verify the result. Hand off sign-in, passkeys, permissions and CAPTCHAs there. Keep native apps and requested recording on the verified target. For video edits use `ramulus-video-studio` when enabled.
5. **Stay in background mode.** Start Live only for an explicit “Go Live” request. Ordinary help, walkthroughs, real-time updates, recording and failed background input never require switching to Live. Continue an existing Live share only after verifying it is active and bound to this task.

## Complete the task

- Use the current state to choose the next action. Navigate, search, scroll, fill known non-sensitive values, select options and handle routine dialogs within scope. Batch predictable steps. Re-inspect after navigation, a changed window or an unexpected result. Verify the requested end state, such as a saved setting that persists when reopened.
- If a control is missing or stale, refresh the tree, reveal the relevant pane, try a menu or keyboard shortcut, or use a fresh window screenshot and geometry. Change approach when a step makes no progress. Check the actual outcome before repeating any input. Never replay a submission on an unknown result.
- Pause only the blocked step for human gates, unresolved target ambiguity or consequential actions outside the request. State exactly what is needed. After explicit resumption, inspect the same target and finish the remaining steps. Yield on user takeover. Respect scope and Host denials throughout.

## Commands
Give new sessions a short `--title` in the user's language. It labels the Agent cursor. Omit names, private data and test IDs. Keep existing titles on reuse.

1. **Choose the exact target**. Reuse a matching bound task session. For a new session run `ramulus computer status --json` and `ramulus computer targets --json`. Prefer the task's existing window with `backgroundCapable: true`. Confirm its app, PID, title and ID. Use `ramulus computer session open <targetId> --lifecycle task --isolation background_only --json` and keep the returned session ID. Never substitute the primary screen for a missing target. Do not change the display layout or move unrelated windows.
2. Run `ramulus computer inspect <target> --query <text>` for controls and tokens. Keep the session, target and geometry epoch. Use JSON for bounds, `--since <rev>` for AX diffs and `--screenshot jpeg|png` only for visual checks. Read `screenshotPath`.
3. **Act efficiently.** Prefer semantic AX actions (`ramulus computer act <target> --token <tok> --op click|set-value|menu`) or batching (`batch` up to 64 steps / sandboxed QuickJS `script`) over single coordinate clicks. Coordinate actions require normalized `--nx --ny` (`0..1`) and `--epoch <geometryEpoch>`.
4. **Verify the result** with `ramulus computer wait <target> --until change|text|element|gone --timeout 15s --json`. Only for a requested [MP4 recording](references/recording.md) on macOS with `targetedRecording`, use `ramulus computer record start <target> --fps 60 --quality high --json`, then `ramulus computer record stop <sessionId> --json`. Check `data.video.averageFps`. Keep the returned absolute `data.path` for delivery.
5. **Respect boundaries and clean up.** Never probe blocklisted apps or password fields (exit `3`). Honor `error.nextAction` (`stale_epoch`, `password_field_blocked`, `target_lost`). On login/CAPTCHA/sensitive prompts, pause via `ramulus computer handoff <target> --kind login --reason "..." --wait --json`. Stop recordings and close only your own temporary sessions with `ramulus computer session close <sessionId> --json`.

## References
| Need | Read |
| --- | --- |
| Complete CLI subcommands, flags, batch schema, QuickJS API & exit codes | [CLI reference](references/cli-reference.md) |
| MP4 screen selection, 60/120 FPS, high quality, H.264/HEVC, measured FPS | [Recording](references/recording.md) |
| Target selection, inspect, act, handoff and media delivery | [Workflows](references/workflows.md) |
