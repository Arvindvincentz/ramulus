# Ramulus Computer Workflows

## 1. Choose an existing window

1. Check `ramulus computer status --json`, then `ramulus computer targets --app <name> --json`. Match the exact app, window title, PID and target ID. Prefer `backgroundCapable: true`. If multiple candidates remain, ask which one to use.
2. If a session is already bound to the requested target, keep its ID. Otherwise open `ramulus computer session open <targetId> --name verify-ui --lifecycle task --isolation background_only --json`. Use the returned session ID for subsequent actions.
3. For multiple windows, discover and verify each one separately. Do not change the monitor layout, reposition windows or switch to full-screen capture to work around a missing window. If background delivery is unavailable, pause for handoff rather than taking focus silently.
4. Stop your recordings and close only sessions you opened: `ramulus computer session close <sessionId> --json`. Leave the user's apps, windows and sessions intact.

## 2. Token-Minimal Observe → Act → Verify Loop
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

## 3. Browser and native dialogs

- Keep DOM, console and network actions in the original Browser session. To associate a known Browser with a Computer session, use `ramulus computer session attach-browser <computerSessionId> --browser <browserSessionId> --json`. This does not move the window or transfer credentials.
- For a native file chooser or print dialog, use Computer only if the dialog is visible in `targets` and you can verify its owner. Otherwise request a Browser handoff. The person completes login, passkey, 2FA and CAPTCHA prompts in the original session. Wait for explicit resumption.

## 4. Sensitive Boundaries, Self-Healing Errors & Handoff
- Check `error.nextAction` on CLI failures:
  - `stale_epoch` (exit `5`) includes the current `expectedGeometryEpoch` — update `--epoch` or re-run `inspect`.
  - `password_field_blocked` (exit `3`) includes the exact `ramulus computer handoff` command to pause for human sign-in.
  - `input_unknown` (exit `6`) revokes the input lease automatically — re-run `inspect` to observe actual UI state before acting again.
- Request human takeover cleanly when encountering login, 2FA, CAPTCHA, or OS permission prompts:
  `ramulus computer handoff <target> --kind login --reason "Sign in to staging account" --wait --timeout 300s --json`
  Cancel an unneeded wait with `ramulus computer handoff cancel <target> --json`.

## 5. Recording and visual delivery

1. Follow [Recording](recording.md) to choose the exact display or window, start a high-quality 60 or 120 FPS recording on macOS, stop using the same session and verify the measured cadence.
2. Deliver screenshots and recordings directly in visual replies using `ramulus-genui` (always copy the exact absolute `screenshotPath` / finalized `path` — never raw `<img src>`/`<video src>`, `file://`, or relative paths):
   - Multiple screenshots / before-after: `<div class="rm-card" data-rm-showcase>` with `<figure data-rm-shot data-src="/abs/path/shot.png">`
   - MP4 recording: `<div data-rm-video="/abs/path/verify.mp4" data-title="Verified flow"></div>` (or `<video data-rm-video="/abs/path/verify.mp4" controls></video>`)
   - Orchestration reports: `ramulus agent report --status done --summary "Verified flow" --artifact ... --json`.
