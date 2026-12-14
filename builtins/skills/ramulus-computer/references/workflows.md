# Ramulus Computer Workflows

## 1. Isolated Setup (HiDPI Virtual Display / Background First)
- Prefer targets with `backgroundCapable: true` so the human operator's active focus stays undisturbed.
- For multi-window flows, native app testing, or apps needing an isolated desktop surface:
  1. Create a HiDPI virtual display (or open a session directly with `--create-virtual-display`):
     `ramulus computer display create --width 1440 --height 900 --scale 2 --name verify-ui --json`
     *(or shortcut: `ramulus computer session open virtual_display --lifecycle task --json`)*
  2. Launch an app or URL directly onto that virtual display without stealing main-screen focus:
     `ramulus computer display launch <displayId> --app "Safari" --url "http://localhost:5173" --json`
  3. Inspect resident windows on the virtual display or move an existing window in/out:
     `ramulus computer display windows <displayId> --json`
     `ramulus computer display move-window <displayId> --pid <pid> --window-id <wid> --json`
- Ramulus automatically parks virtual displays at an isolated outer corner with a cursor fence (physical pointer never accidentally wanders in). Use `ramulus computer cursor rescue --json` if a pointer ever needs returning to the primary monitor.
- Virtual displays automatically restore surviving windows to the primary monitor on close. Always close temporary `--lifecycle task` sessions when done.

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

## 3. Browser ↔ Computer Escalation & Attachment
- **Escalate from Browser**: If `ramulus-browser` hits an OS file chooser, macOS Passkey/Keychain dialog, print dialog, or anti-bot gate, run `ramulus browser escalate <browserSessionId> --json` to move it into an isolated `virtual_display_cdp` session with a linked `computerSessionId`.
- **Attach Browser from Computer**: If a Computer session is inspecting a CDP browser window, link DOM/Console/Network inspection via `ramulus computer session attach-browser <computerSessionId> --json` so ordinary DOM edits stay fast and token-cheap.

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
