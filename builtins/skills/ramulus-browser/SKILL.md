---
name: ramulus-browser
version: "2.0.0"
description: "Use Ramulus browser sessions for pages, forms, DOM, console and network. For user Chrome use Computer."
domain: browser
---

# Ramulus Browser (Web App Observation & Automation)

## Choose the browser before opening a page

1. **Follow the user's target first.** “Use Chrome”, “my work profile”, a particular tab, a named Ramulus session, or an explicit headless check selects that context. An existing signed-in tab or unsaved form also requires that context. For the user’s Chrome, use `ramulus-computer` on the verified window unless an authorized connection already controls that exact profile. `ramulus-browser` cannot attach to a running user browser. If the required target is unavailable or ambiguous, explain the gap or ask which one. Never silently substitute a different browser or profile.
2. **Default to the built-in Desktop Browser** for ordinary pages, dev servers, DOM, console and network checks, even from Computer. Reuse the matching task session. For a new session choose `--backend desktop_bridge` explicitly. Automatic routing can skip directly to headless.
3. **If Desktop cannot do the task**, check `ramulus browser status --json` once if uncertain. Prefer the user's existing browser profile next. Use an authorized browser connection or verify the exact window with `ramulus-computer` when enabled. Preserve tabs and sign-in. Use `--backend headless_cdp` last, only when the earlier routes cannot meet the need and a separate session is suitable. Explain a switch briefly. Never switch to bypass access controls, login or handoff.

`--profile` selects a Ramulus profile. It cannot attach to the user's running Chrome profile. Never copy profile data, cookies or credentials. Skip disabled tools.

## Keep page work in Browser

Handle navigation, forms, page modals, DOM, console and network in the matching browser session. For an OS file picker or print dialog, use background Computer only for that verified window, then return to the original tab and verify the page result. A browser handoff lets the user complete a sensitive step in place. Neither a handoff nor a request for real-time page updates calls for Go Live.

## Complete the requested workflow

For an action request, navigate, fill known fields, operate controls and verify the final page state yourself. Continue through ordinary steps without asking for each action. If a ref goes stale, take a fresh snapshot, find the control again and check what already succeeded. Verify uncertain submissions before retrying. After human handoff, wait for explicit resumption and finish the remaining work. Keep advice and read-only requests observational.
When opening a task session, pass a short `--title` describing the task in the user's language, such as `--title "Check sign-in"`. The title appears beside the Agent cursor. Keep names, private data and test IDs out of it. Preserve titles on reused sessions.

1. Check `ramulus browser list --json` if the session is unclear. Match owner, URL, profile and backend before reuse. Use `browser servers` for an unknown dev server. For a new Desktop session open `ramulus browser open <url> --name <task> --title <label> --backend desktop_bridge --lifecycle task --json`. Verify the returned session.
2. **Observe Incrementally**: Run `ramulus browser snapshot <session> --json` to obtain refs and a revision. For quick inspection use text. Request full JSON for text excerpts and selectors. Pass `--since <rev>` on follow-ups for token-minimal diffs. Request `--screenshot jpeg|png` (or `ramulus browser screenshot <session>`) only when visual verification is needed — screenshots write to temp files and return `screenshotPath` (never Base64).
3. **Act Efficiently (Batch First)**: Use `ramulus browser batch <session> --input steps.json --json` (up to 64 steps: `act`, `navigate`, `wait`, `sleep`) for multi-field forms and multi-step flows to save round-trips and tokens, or single commands (`click`, `fill`, `type`, `press`, `scroll`, `act`). Use `ramulus browser wait` instead of sleeping.
4. **Inspect Telemetry & Deliver Visuals**: Check `ramulus browser console <session> --level error --json` (levels: `error|warn|info|log|debug`), `ramulus browser network <session> --failed --json`, or export a full trace via `ramulus browser har <session> --json`. Inspect screenshots before reporting visual results.
5. **Hand off sensitive steps**: For login, passkeys, CAPTCHA, payment or 2FA, keep the original page and call `ramulus browser handoff <session> --kind login --reason "..." --wait --json`. Never enter credentials or bypass a challenge. Wait for explicit resumption. Close only task sessions you own.

For an OS file chooser or print dialog, use background Computer input only when enabled and the owner is verified. Return to the original Browser session and take a fresh snapshot to verify the result.

## References
| Need | Read |
| --- | --- |
| All browser subcommands, batch schema, flags & exit codes | [CLI reference](references/cli-reference.md) |
| Dev-server loop, batch forms, multi-viewport QA and handoff | [Workflows](references/workflows.md) |
