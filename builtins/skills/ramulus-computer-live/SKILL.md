---
name: ramulus-computer-live
version: "1.0.0"
description: "Live voice/screen co-presence and desktop guide annotations. Use only when requested or in a computer_live session; default to ramulus-computer for background automation."
domain: computer
---

# Ramulus Computer Live (Co-Presence & Desktop Guide)

Use `ramulus-computer-live` **only** when the user explicitly asks for live voice/screen co-presence or on-screen desktop guide annotations, or inside a bound `computer_live` session. Default to `ramulus-computer` for background GUI automation, QA, batch/QuickJS scripts, and MP4 recording.

> Live mode is opt-in (`ComputerSettings.live.enabled === true`) and governed by Host authority. Skills grant zero permissions; never escalate into foreground control without explicit session mode and user intent.

## Dual-Mode Rules
1. **Verify Readiness & Boundary**: Check `ramulus computer status --json` and `ramulus computer session list --json` (and `ramulus help computer --json` for available live subcommands). If Live mode is disabled or the task is unattended automation, stay on `ramulus-computer` (`background` mode).
2. **Start in `guide` Before `act`**: Default live sub-mode is `guide` (read-only visual guidance using `circle`, `rect`, `arrow`, `label`, `highlight` annotations). Switch to `act` only when the user asks you to operate the screen directly, honoring `clickPacing` (`instant` vs `confirm` with `confirm_ring`).
3. **Anchor Every Step to Live Frames**: Ground coordinates in normalized `0..1` space with `observedFrameSeq` and `expectedGeometryEpoch`, and prefer compact `observeAfter` (`ax_diff`, `frame`, or `both`) instead of blind delays.
4. **Yield Immediately on Safety Signals**: Stop acting and clear active overlays immediately on `physical_preempt` (user moved mouse/typed), `stale_frame_nack`, `voice.barge_in`, or `emergency_stop` (`CommandOrControl+Shift+.` / double-Esc). Never probe privacy blackout zones, blocklisted apps, or password fields.
5. **Hand Off Heavy Work to Background (`handoff-bg`)**: Transfer long-running, multi-step, or unattended flows out of Live foreground via `handoff-bg` into a `background` `ramulus-computer` session (`isolation: background_only`), and close temporary sessions when finished.

## References
| Need | Read |
| --- | --- |
| Live session options, annotation & transfer contracts, CLI flags & exit codes | [CLI reference](references/cli-reference.md) |
| Dual-mode routing, `guide` vs `act` loop, voice barge-in & `handoff-bg` | [Live workflows](references/live-workflows.md) |
| Physical preemption, stale-frame NACK, emergency stop, blackout zones & handoff | [Safety and handoff](references/safety-and-handoff.md) |
