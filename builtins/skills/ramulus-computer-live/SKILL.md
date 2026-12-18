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
2. **Follow the current session permissions.** Workbench shares can already be authorized for Act. In Guide, give concise guidance and annotations only. In Act, perform only the operations the user requests on the shared target. Never promote yourself, switch targets or clear a takeover. The Host owns click confirmation and the approval ring.
3. **Anchor Every Step to Live Frames**: Ground coordinates in normalized `0..1` space with `observedFrameSeq` and `expectedGeometryEpoch`, and prefer compact `observeAfter` (`ax_diff`, `frame`, or `both`) instead of blind delays.
4. **Yield Immediately on Safety Signals**: Stop acting and clear active overlays immediately on `physical_preempt` (user moved mouse/typed), `stale_frame_nack`, `voice.barge_in`, or `emergency_stop` (`CommandOrControl+Shift+.` / double-Esc). Never probe privacy blackout zones, blocklisted apps, or password fields.
5. **Keep the original task.** The operator can transfer authorized, unfinished work to the same background-capable window. Check the resulting session, use background-only actions and report verified outcomes in the original chat. A transfer receipt alone provides no evidence of completion.
6. **Follow the conversation across pauses.** Use the latest complete correction. Treat partial speech and screen changes as context only. Standard Live supplies a snapshot per instruction. Realtime can deliver ongoing audio and sampled images out of order. Verify the current target when uncertain and avoid narrating every frame.
7. **Track verified progress.** While listening, identify likely targets silently. Keep the goal, latest correction, confirmed results and pending step distinct as older images expire. Wait for a complete request before acting.

## References
| Need | Read |
| --- | --- |
| Live session options, annotation & transfer contracts, CLI flags & exit codes | [CLI reference](references/cli-reference.md) |
| Dual-mode routing, `guide` vs `act` loop, voice barge-in & `handoff-bg` | [Live workflows](references/live-workflows.md) |
| Physical preemption, stale-frame NACK, emergency stop, blackout zones & handoff | [Safety and handoff](references/safety-and-handoff.md) |
