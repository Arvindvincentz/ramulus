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
6. **Follow the conversation across pauses.** Use the latest correction, even an unfinished phrase when intent is clear. Treat partial speech and screen changes as rolling context. Standard Live supplies one snapshot per instruction. Realtime audio and sampled images can arrive out of order. Verify uncertain targets and avoid narrating every frame.
7. **Track progress and move early.** Keep the goal, correction, confirmed results and pending step distinct. When intent is clear and the next step is safe or reversible, prepare or act before speech ends, then reconcile new words and frames. Use a low-cost reversible probe when useful. Ask only for genuine ambiguity, risk, permission limits or missing choices.

## References
| Need | Read |
| --- | --- |
| Live session options, annotation & transfer contracts, CLI flags & exit codes | [CLI reference](references/cli-reference.md) |
| Dual-mode routing, `guide` vs `act` loop, voice barge-in & `handoff-bg` | [Live workflows](references/live-workflows.md) |
| Physical preemption, stale-frame NACK, emergency stop, blackout zones & handoff | [Safety and handoff](references/safety-and-handoff.md) |
