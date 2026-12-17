# Ramulus Computer Live Safety, Privacy & Handoff

Live shares the window or display explicitly chosen by the operator. The Host enforces access. Stop immediately on a safety signal and preserve the selected scope.

## 1. Opt-In Gate & Authority Boundaries
- Live mode is disabled by default (`ComputerSettings.live.enabled === false`). Only a human operator can enable or change `ComputerSettings.live` (`computer.settings.update` is human-only).
- Read-only Agents (`permissionMode: "read-only"`) can observe and explain, never inject input or mutate live control state.
- `emergency-stop`, `session resume`, and `handoff/resume` are strictly human-controlled recovery gates.

## 2. Physical Preemption (`physical_preempt`)
Whenever the human physically moves the mouse past `physicalPreemptThresholdPx` (default `16` px) or presses physical keys while the Agent is in `act` sub-mode:
- Host immediately revokes/pauses Agent actuation, marks `session.preempted = true` (with `preemptReason`), and emits `session.mode_changed`.
- Stop dispatching actions and wait for the operator to resume the session. A spoken request alone cannot lift a takeover. Never try another lease, click or background transfer to continue a paused task.

## 3. Stale-Frame Protection (`stale_frame_nack`)
Every live action should carry `observedFrameSeq` and `expectedGeometryEpoch` from the `ComputerFrameAnchor` used to choose the target:
- If the window moved, resized, switched focus, or a newer visual state invalidated the anchor, Host rejects the action with `stale_frame_nack` / `stale_epoch` (exit `5`).
- **Agent rule**: Never blindly replay coordinates. Observe the fresh frame or run `ramulus computer inspect <target> --screenshot none --json`, re-verify the target element, and decide whether the action is still appropriate.

## 4. Emergency Stop (`emergency_stop`)
The operator can request emergency stop using the registered shortcut, double Escape when enabled, the emergency button or `ramulus computer emergency-stop <sessionId> --json`. Check which Host received the stop. Unconfirmed delivery must remain visible.

Emergency stop ends the current Live run. A human can resume the Computer session and separately start a new Live run. Never replay a pending action from the retired run. Muting the microphone only releases audio input. Stopping Live ends model streaming while the human's Computer view can stay open.

## 5. Privacy Blackout Zones & Sensitive Prompts
Host applies blackout filtering before frames reach AI vision (`blackoutMode: "exclude_and_mask"` by default, `"mask_only"`, or `"off"`):
- Protected areas include `ComputerSettings.safety.sensitiveAppBlocklist` (password managers, Keychain, System Settings), password fields (`blockPasswordFields: true`), and user-defined `ComputerSettings.live.customRedactedRects` (up to 16 normalized rectangles per display).

- Use individual actions on visible controls. Inspection omits nodes overlapping a protected area, including an entire text field when only part of it is obscured. A batch or script can return `blackout_blocked`. If the recording driver cannot protect this target, report that limitation.
- **Agent rule**: Never try to read around a redacted/blacked-out region, scroll hidden credentials into view, ask the user to disable blackout, or type into password fields (exit `3`).
- Whenever login, 2FA, passkey, CAPTCHA, payment confirmation, or an OS permission dialog appears:
  1. Switch back to `guide` (or pause actuation) and clear misleading overlays.
  2. Call `ramulus computer handoff <target> --kind login --reason "Complete sign-in / 2FA" --wait --json` (using `--kind captcha|sensitive_prompt|verification|custom` as appropriate).
  3. Resume only after Host signals explicit human resumption.
