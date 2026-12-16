# Ramulus Computer Live Workflows

## 1. Dual-Mode Routing Decision
Choose the lightest mode that fits the user's request:
- **Use `ramulus-computer` (`background`) by default** for unattended GUI automation, repeatable QA flows, QuickJS `script` / `batch` execution, background window checks, and MP4 recordings.
- **Use `ramulus-computer-live` (`live`) only when**:
  1. The user explicitly asks for live screen/voice co-presence, real-time walkthroughs, or on-screen visual pointers/highlights; or
  2. The session is already launched in the `computer_live` scenario with a live-mode bound Computer session.
- **Keep web/DOM tasks in `ramulus-browser`**: never drive an entire desktop just to inspect a webpage or dev server.

## 2. Start in `guide` Sub-Mode First
Always begin live co-presence in `liveSubMode: "guide"` unless the user explicitly requested direct actuation:
1. Inspect the active live session via `ramulus computer session list --json` and `ramulus computer targets --json`.
2. Orient the user visually with concise, bounded overlays (`overlay.annotations.upsert`):
   ```json
   {
     "replace": true,
     "observedFrameSeq": 142,
     "expectedGeometryEpoch": 4,
     "annotations": [
       { "id": "step-1", "kind": "circle", "nx": 0.72, "ny": 0.18, "label": "Click Export", "ttlMs": 6000 },
       { "id": "arrow-1", "kind": "arrow", "nx": 0.62, "ny": 0.25, "toNx": 0.71, "toNy": 0.19, "ttlMs": 6000 }
     ]
   }
   ```
3. Keep annotations sparse (1–3 items at a time) with explicit `ttlMs`, and clear stale pointers (`overlay.annotations.clear`) as soon as the UI advances.

## 3. Escalate to `act` Only on Explicit User Intent
When the user asks you to click, type, or operate the desktop directly:
1. Confirm the session is in `liveSubMode: "act"` and not `preempted`.
2. Ground every pointer or keyboard action with `observedFrameSeq` and `expectedGeometryEpoch` from the latest `ComputerFrameAnchor`.
3. Prefer semantic AX actions (`ramulus computer act <target> --token <tok> --op click --json`) where an unambiguous AX element exists; fall back to normalized coordinates (`0..1`) otherwise.
4. Request compact post-action verification via `observeAfter` (`mode: "ax_diff"`, `"frame"`, or `"both"`, with `settleMs` tuned to UI animation) rather than inserting arbitrary sleeps.
5. Under `clickPacing: "confirm"`, emit a `confirm_ring` annotation and respect the confirmation window; abort cleanly if the user cancels or moves the cursor.

## 4. Handle Voice Barge-In Gracefully
When `voiceBargeIn` is enabled and a `voice.barge_in` control envelope arrives:
- Immediately pause pending multi-step actions and stop speaking/streaming old instructions.
- Clear obsolete guide overlays if the user changed direction.
- Acknowledge the updated instruction concisely and re-anchor on the newest `frameSeq` before resuming.

## 5. Transfer Heavy Work to Background (`handoff-bg`)
Live mode shares the user's active screen and attention. Whenever a requested subtask becomes repetitive, multi-window, or long-running (e.g., running an app verification script, filling a long form in a background window, or recording an MP4):
1. Identify the exact background-capable window target with `ramulus computer targets --json` (`backgroundCapable: true`).
2. Transfer via `ComputerLiveModeTransferRequest` (`handoff-bg`):
   ```json
   {
     "mode": "background",
     "targetId": "win:101:202",
     "reason": "Continue multi-step verification without occupying the user's screen"
   }
   ```
   Or open a dedicated background session with `ramulus computer session open <targetId> --lifecycle task --isolation background_only --json`.
3. Clear live annotations, let the user keep using their desktop, and continue the background workflow using `ramulus-computer`.
