# Ramulus Computer Live Safety, Privacy & Handoff

Live mode shares the physical display with the human operator. Host authority enforces all redlines; the Agent must cooperate immediately with every safety signal rather than retrying past it.

## 1. Opt-In Gate & Authority Boundaries
- Live mode is disabled by default (`ComputerSettings.live.enabled === false`). Only a human operator can enable or change `ComputerSettings.live` (`computer.settings.update` is human-only).
- Read-only Agents (`permissionMode: "read-only"`) can observe and explain, never inject input or mutate live control state.
- `emergency-stop`, `session resume`, and `handoff/resume` are strictly human-controlled recovery gates.

## 2. Physical Preemption (`physical_preempt`)
Whenever the human physically moves the mouse past `physicalPreemptThresholdPx` (default `16` px) or presses physical keys while the Agent is in `act` sub-mode:
- Host immediately revokes/pauses Agent actuation, marks `session.preempted = true` (with `preemptReason`), and emits `session.mode_changed`.
- **Agent rule**: Stop dispatching further actions at once. Do **not** fight the cursor, re-acquire the lease, or retry the interrupted click. Wait for the user to speak, resume, or ask you to continue.

## 3. Stale-Frame Protection (`stale_frame_nack`)
Every live action should carry `observedFrameSeq` and `expectedGeometryEpoch` from the `ComputerFrameAnchor` used to choose the target:
- If the window moved, resized, switched focus, or a newer visual state invalidated the anchor, Host rejects the action with `stale_frame_nack` / `stale_epoch` (exit `5`).
- **Agent rule**: Never blindly replay coordinates. Observe the fresh frame or run `ramulus computer inspect <target> --screenshot none --json`, re-verify the target element, and decide whether the action is still appropriate.

## 4. Emergency Stop (`emergency_stop`)
The user can halt live mode instantaneously via:
- Global shortcut (`globalEmergencyShortcut`, default `CommandOrControl+Shift+.`);
- Double-pressing Escape (`doubleEscEmergencyStop`, default `true`); or
- UI Stop button / operator `ramulus computer emergency-stop <sessionId> --json`.
- **Agent rule**: Treat `emergency_stop` as a hard halt. Clear transient mental plans, do not attempt recovery actions, and wait for explicit human resumption.

## 5. Privacy Blackout Zones & Sensitive Prompts
Host applies blackout filtering before frames reach AI vision (`blackoutMode: "exclude_and_mask"` by default, `"mask_only"`, or `"off"`):
- Protected areas include `ComputerSettings.safety.sensitiveAppBlocklist` (password managers, Keychain, System Settings), password fields (`blockPasswordFields: true`), and user-defined `ComputerSettings.live.customRedactedRects` (up to 16 normalized rectangles per display).
- **Agent rule**: Never try to read around a redacted/blacked-out region, scroll hidden credentials into view, ask the user to disable blackout, or type into password fields (exit `3`).
- Whenever login, 2FA, passkey, CAPTCHA, payment confirmation, or an OS permission dialog appears:
  1. Switch back to `guide` (or pause actuation) and clear misleading overlays.
  2. Call `ramulus computer handoff <target> --kind login --reason "Complete sign-in / 2FA" --wait --json` (using `--kind captcha|sensitive_prompt|verification|custom` as appropriate).
  3. Resume only after Host signals explicit human resumption.
