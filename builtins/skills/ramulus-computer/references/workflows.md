# Ramulus Computer Workflows

Use background Computer for native windows, including the user’s browser when a matching browser connection is unavailable. Keep ordinary page work in Browser. Never switch to Live to recover failed background input. A new Live share requires an explicit “Go Live” request.

## 1. Choose an existing window

1. Check `ramulus computer status --json`, then `ramulus computer targets --app <name> --json`. Match the exact app, window title, PID and target ID. Prefer `backgroundCapable: true`. Use the bound session and task-specific window or tab labels to disambiguate. Ask only if multiple plausible targets remain.
2. If a session is already bound to the requested target, keep its ID. Otherwise open `ramulus computer session open <targetId> --name verify-ui --lifecycle task --isolation background_only --json`. Use the returned session ID for subsequent actions.
3. For multiple windows, discover and verify each one separately. Do not change the monitor layout, reposition windows or switch to full-screen capture to work around a missing window. If background delivery fails, try a supported semantic control or menu on the same window. Use foreground only when authorized and permitted by the active session. Respect user takeover.
4. Stop your recordings and close only sessions you opened: `ramulus computer session close <sessionId> --json`. Leave the user's apps, windows and sessions intact.

## 2. Carry an action through to a verified result

- “Change the app theme to dark” → identify the requested app, open Settings, find Appearance, select Dark, apply if required, then reopen Appearance and confirm the selection. Reuse a saved selection if already correct. Report the observed result.
- “Where is the theme setting?” → locate it and give the path. Leave the selection untouched.
- “Fill in this form but leave it as a draft” → fill the known fields, check their values and leave Submit untouched. Ask only for missing required information. Never send, purchase or delete outside the requested scope.

### Observe, act and verify
1. Baseline AX tree without pixels:
   `ramulus computer inspect <target> --screenshot none --max-elements 200 --max-depth 12 --json`
   Save the returned `revision`, `geometryEpoch`, and relevant element `token`s.
2. Execute multi-step UI sequences in one round-trip with `batch` (up to 64 steps) or `script` (QuickJS):
   ```json
   [
     { "tool": "click", "args": { "element_token": "tok_1" } },
     { "tool": "type_text", "args": { "text": "hello" } },
     { "tool": "press_key", "args": { "key": "Return" } }
   ]
   ```
   `ramulus computer batch <target> --input steps.json --json`
   Use `inspect --since <rev> --screenshot none` for compact follow-up diffs.
3. Take an on-demand visual check only after state transitions settle:
   `ramulus computer inspect <target> --screenshot jpeg --json`
   Read the image file at `data.screenshotPath` with your vision/file tool; Base64 is never printed to stdout.
4. Wait via `damage.event` instead of `sleep`:
   `ramulus computer wait <target> --until text --text "Saved" --timeout 15s --json`
   Exit `5` means timeout/conflict; re-inspect before deciding whether to retry.

## 3. User browsers and native dialogs

- A named browser, profile, tab or window overrides the default. For “use Chrome”, check the requested context directly. Prefer a supported connection to that exact profile. Otherwise run `ramulus computer targets --app "Google Chrome" --json`, match the app, PID, title and window ID, then inspect the profile and tab in the verified window. Prefer background controls. Leave other tabs unchanged. If several accounts are plausible, ask which one. A specified target that is unavailable requires clarification before switching.
- For unspecified web tasks, use the built-in Desktop Browser (`--backend desktop_bridge`), then an authorized existing user browser profile, then headless only for compatible work. Skip disabled routes. A known login or draft in an existing tab requires that tab. Never relaunch a browser with debugging flags against personal data or transfer cookies.

- Keep DOM, console and network actions in the original Browser session. To associate a known Browser with a Computer session, use `ramulus computer session attach-browser <computerSessionId> --browser <browserSessionId> --json`. This does not move the window or transfer credentials.
- For a native file chooser or print dialog, use Computer only if the dialog is visible in `targets` and you can verify its owner. Otherwise request a Browser handoff. The person completes login, passkey, 2FA and CAPTCHA prompts in the original session. Wait for explicit resumption.

## 4. Recover and resume

- When a control disappears, inspect again and check the focused pane, disclosure state, scroll position and owning dialog. Reacquire tokens after transitions. For a custom canvas, inspect a fresh screenshot and use window-relative normalized coordinates with its current epoch.
- For a lost window, rediscover the same app and task context. Reuse a verified matching window or pause if the original target cannot be identified. On a partial batch, verify completed steps and continue from the first unfinished step.
- After the person releases a handoff, inspect again, verify the gate cleared, and complete the rest of the request. Never resume control yourself or work around a denial.
- Check `error.nextAction` on CLI failures:
  - `stale_epoch` (exit `5`) includes the current `expectedGeometryEpoch` — re-run `inspect` and recompute the action against fresh geometry.
  - `password_field_blocked` (exit `3`) includes the exact `ramulus computer handoff` command to pause for human sign-in.
  - `input_unknown` (exit `6`) revokes the input lease automatically — re-run `inspect` to observe actual UI state before acting again.
- Request human takeover cleanly when encountering login, 2FA, CAPTCHA, or OS permission prompts:
  `ramulus computer handoff <target> --kind login --reason "Sign in to staging account" --wait --timeout 300s --json`
  Cancel an unneeded wait with `ramulus computer handoff cancel <target> --json`.

## 5. Recording and visual delivery

1. For an explicit recording request, follow [Recording](recording.md) to choose the exact display or window, start a high-quality 60 or 120 FPS recording on macOS, stop using the same session and verify the measured cadence.
2. Verify screenshots and recordings before sharing them. Use the exact absolute `screenshotPath` or finalized `path`. For orchestration reports, use `ramulus agent report --status done --summary "Verified flow" --artifact ... --json`.
