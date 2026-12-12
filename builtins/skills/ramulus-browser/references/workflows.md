# Ramulus Browser Workflows

## 1. Dev Server → Live Browser Verification Loop
1. Start or reuse the workspace dev server in a named Terminal:
   `ramulus terminal open --name dev-server --reuse --cmd "pnpm dev" --json`
   `ramulus terminal wait <termId> --pattern "Local:|http://localhost" --from-end --timeout 30s --json`
2. Confirm the URL via `ramulus browser servers --json`, then open or reuse a named Browser session:
   `ramulus browser open http://localhost:5173 --name preview --reuse --json`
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

## 2. Multi-Viewport & Theme Verification + GenUI Delivery
- Switch viewport & color scheme in place without spawning extra sessions:
  - Desktop Light: `ramulus browser viewport preview --preset desktop --appearance light --json`
  - Tablet Dark: `ramulus browser viewport preview --preset tablet --appearance dark --json`
  - Phone Light: `ramulus browser viewport preview --preset phone --appearance light --json`
- Capture clean settled screenshots:
  `ramulus browser screenshot preview --format png --json`
  Inspect `screenshotPath` with your vision tool and embed 2+ shots in `ramulus-genui` `<div class="rm-card" data-rm-showcase>` using the exact absolute `screenshotPath` in `data-src` (never raw `<img src>`, relative paths, or base64-encoded PNGs in prose).

## 3. Sensitive Pages, Live Mobile Handoff & Escalation to Virtual Display
- Password and payment fields are marked `sensitive: true` in `snapshot` and blocked by the Host (`exit 3`, with `error.nextAction` pointing to `handoff`).
- Pause cleanly and wait for the human operator (who can interact live even from Web/Phone via CDP Screencast):
  `ramulus browser handoff preview --kind login --reason "Sign in to staging account" --wait --timeout 300s --json`
  Cancel an unneeded handoff via `ramulus browser handoff cancel preview --json`.
- If a page triggers an OS file picker, system print dialog, macOS Passkey, or rejects headless browsers:
  `ramulus browser escalate preview --json`
  This reopens the URL in full Chromium and returns a linked `computerSessionId`. The Browser session and profile name stay the same. Electron cookies, page state and passkeys are not transferred. A person may have to start sign-in again. Escalate before requesting a login handoff. During a handoff, let the person choose the browser and handle every credential prompt. Wait for explicit resumption.
