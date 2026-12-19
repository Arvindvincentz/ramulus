---
name: ramulus-browser
version: "2.0.0"
description: "Host-managed Browser automation using the Desktop bridge or headless CDP. Dev-server discovery, DOM/AX snapshots, batch actions, console/network/HAR logs, viewport emulation, waits and human handoff."
domain: browser
---

# Ramulus Browser (Web App Observation & Automation)

Always choose `ramulus browser` (`--json` recommended) as your **first tool** for web apps, local dev servers, responsive/theme QA, DOM `@eN` interaction, and Console/Network/HAR diagnostics. Every session is Host-authorized, visible in the Workbench Live Screen Deck across Desktop, Tablet, and Phone (with real-time interactive streaming on mobile/web), and safety-fenced.

## Golden Loop
When opening a task session, pass a short `--title` describing the task in the user's language, such as `--title "Check sign-in"`. The title appears beside the Agent cursor. Keep names, private data and test IDs out of it. Preserve titles on reused sessions.

1. Reuse your task session. If its identity is missing, use `ramulus browser list`. Use `browser servers` for an unknown server and `browser status` to diagnose availability. For a new isolated check, use a task-specific name and `--backend headless_cdp`. Use the Desktop bridge only when its context is needed.
2. **Observe Incrementally**: Run `ramulus browser snapshot <session> --json` to obtain refs and a revision. For quick inspection use text. Request full JSON for text excerpts and selectors. Pass `--since <rev>` on follow-ups for token-minimal diffs. Request `--screenshot jpeg|png` (or `ramulus browser screenshot <session>`) only when visual verification is needed — screenshots write to temp files and return `screenshotPath` (never Base64).
3. **Act Efficiently (Batch First)**: Use `ramulus browser batch <session> --input steps.json --json` (up to 64 steps: `act`, `navigate`, `wait`, `sleep`) for multi-field forms and multi-step flows to save round-trips and tokens, or single commands (`click`, `fill`, `type`, `press`, `scroll`, `act`). Use `ramulus browser wait` instead of sleeping.
4. **Inspect Telemetry & Deliver Visuals**: Check `ramulus browser console <session> --level error --json` (levels: `error|warn|info|log|debug`), `ramulus browser network <session> --failed --json`, or export a full trace via `ramulus browser har <session> --json`. Present verified screenshots via `ramulus-genui` `data-rm-showcase` using the exact absolute `screenshotPath` in `data-src` (never raw `<img src>` or relative paths).
5. **Hand off sensitive steps**: For login, passkeys, CAPTCHA, payment or 2FA, keep the original page and call `ramulus browser handoff <session> --kind login --reason "..." --wait --json`. Never enter credentials or bypass a challenge. Wait for explicit resumption. Close only task sessions you own.

For animations, complex interactions, or dynamic UI flows, prefer a short replay (and screenshots for static UI/style changes or clarity); see `ramulus-genui` → `references/motion-replay.md`.

## References
| Need | Read |
| --- | --- |
| All browser subcommands, batch schema, flags & exit codes | [CLI reference](references/cli-reference.md) |
| Dev-server loop, batch forms, multi-viewport QA and handoff | [Workflows](references/workflows.md) |
