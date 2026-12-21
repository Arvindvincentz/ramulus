# Ramulus Browser Workflows

## Browser selection examples

- “Open the dashboard in Chrome” or “use the tab I signed into” → go straight to the requested browser. Use a connection that already controls this profile or the verified window through Computer. Keep the same tab for follow-up checks. If the target cannot be verified, ask for it. A fresh CDP instance cannot stand in for this session.
- “Check my local app” → use the built-in Desktop Browser. If the bridge is down or unsuitable, try the user's authorized existing profile before headless. If only a clean DOM check is needed and the existing browser cannot provide it, explain why and use a task-specific headless session. Skip unavailable or disabled routes.
- “Reproduce in headless” → directly select `--backend headless_cdp`. A request for isolation excludes the user's personal profile.

## 1. Dev Server → Live Browser Verification Loop
1. Start or reuse the workspace dev server in a named Terminal:
   `ramulus terminal open --name dev-server --reuse --cmd "pnpm dev" --json`
   `ramulus terminal wait <termId> --pattern "Local:|http://localhost" --from-end --timeout 30s --json`
2. Confirm the URL via `ramulus browser servers --json`, then reuse a verified task session or open a new one with a unique name:
   `ramulus browser open http://localhost:5173 --name preview --title "Verify local app" --backend desktop_bridge --lifecycle task --json`
3. Inspect the interactive tree first (zero screenshot token cost):
   `ramulus browser snapshot preview --json`
4. Drive multi-step forms in one round-trip with `batch`:
   ```json
   [
     { "kind": "act", "op": "fill", "ref": "@e2", "value": "Ada Lovelace" },
     { "kind": "act", "op": "fill", "ref": "@e3", "value": "ada@example.com" },
     { "kind": "act", "op": "click", "ref": "@e5" },
     { "kind": "wait", "until": "text", "text": "Saved", "timeoutMs": 10000 }
   ]
   ```
   `ramulus browser batch preview --input steps.json --snapshot --json`
5. Verify console & network errors (or export HAR on failure):
   `ramulus browser console preview --level error --json`
   `ramulus browser network preview --failed --json`
   `ramulus browser har preview --output /tmp/trace.har --json`

## 2. Multi-Viewport & Theme Verification
- Switch viewport & color scheme in place without spawning extra sessions:
  - Desktop Light: `ramulus browser viewport preview --preset desktop --appearance light --json`
  - Tablet Dark: `ramulus browser viewport preview --preset tablet --appearance dark --json`
  - Phone Light: `ramulus browser viewport preview --preset phone --appearance light --json`
- Capture clean settled screenshots:
  `ramulus browser screenshot preview --format png --json`
  Inspect the rendered result with your vision tool. Keep the exact absolute `screenshotPath` for delivery.

## 3. Sensitive pages and live human handoff
- Password and payment fields are marked `sensitive: true` in `snapshot` and blocked by the Host (`exit 3`, with `error.nextAction` pointing to `handoff`).
- Pause cleanly and wait for the human operator (who can interact live even from Web/Phone via CDP Screencast):
  `ramulus browser handoff preview --kind login --reason "Sign in to staging account" --wait --timeout 300s --json`
  Cancel an unneeded handoff via `ramulus browser handoff cancel preview --json`.
- For a file picker or print dialog, stay on the current page. If Computer is enabled and an accessible native dialog exists, identify its exact window with `ramulus computer targets --json` before using `ramulus-computer`. Return to the same Browser session and verify the page. Otherwise ask the person to complete the step.
- If a site refuses headless access, or a passkey, credential or CAPTCHA is required, request a human handoff. Do not switch backends, relaunch a URL to bypass a challenge, or assume that system browser credentials transfer into Ramulus. Wait for explicit resumption.
