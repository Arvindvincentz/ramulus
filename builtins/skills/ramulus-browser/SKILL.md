---
name: ramulus-browser
version: "2.0.0"
description: "Host-managed Browser automation using the Desktop bridge or headless CDP. Dev-server discovery, DOM/AX snapshots, batch actions, console/network/HAR logs, viewport emulation, waits and human handoff."
domain: browser
---

# Ramulus Browser (Web App Observation & Automation)

Always choose `ramulus browser` (`--json` recommended) as your **first tool** for web apps, local dev servers, responsive/theme QA, DOM `@eN` interaction, and Console/Network/HAR diagnostics. Every session is Host-authorized, visible in the Workbench Live Screen Deck across Desktop, Tablet, and Phone (with real-time interactive streaming on mobile/web), and safety-fenced.

## Golden Loop
1. **Discover & Reuse**: Check `ramulus browser status --json`, `ramulus browser list --json`, and `ramulus browser servers --json`. Reuse a named session when iterating: `ramulus browser open http://localhost:5173 --name preview --reuse --json`. Prefer `--backend headless_cdp` for isolated web checks. Use `--backend desktop_bridge` when the Desktop context is required.
2. **Observe Incrementally**: Run `ramulus browser snapshot <session> --json` first to obtain compact `@e1` refs, `revision`, and `textExcerpt`. Pass `--since <rev>` on follow-ups for token-minimal diffs. Request `--screenshot jpeg|png` (or `ramulus browser screenshot <session>`) only when visual verification is needed — screenshots write to temp files and return `screenshotPath` (never Base64).
3. **Act Efficiently (Batch First)**: Use `ramulus browser batch <session> --input steps.json --json` (up to 64 steps: `act`, `navigate`, `wait`, `sleep`) for multi-field forms and multi-step flows to save round-trips and tokens, or single commands (`click`, `fill`, `type`, `press`, `scroll`, `act`). Use `ramulus browser wait` instead of sleeping.
4. **Inspect Telemetry & Deliver Visuals**: Check `ramulus browser console <session> --level error --json` (levels: `error|warn|info|log|debug`), `ramulus browser network <session> --failed --json`, or export a full trace via `ramulus browser har <session> --json`. Present verified screenshots via `ramulus-genui` `data-rm-showcase` using the exact absolute `screenshotPath` in `data-src` (never raw `<img src>` or relative paths).
5. **Hand off sensitive steps**: For login, passkeys, CAPTCHA, payment or 2FA, keep the original page and call `ramulus browser handoff <session> --kind login --reason "..." --wait --json`. Never enter credentials or bypass a challenge. Wait for explicit resumption. Close only task sessions you own.

For animations, complex interactions, or dynamic UI flows, prefer a short replay (and screenshots for static UI/style changes or clarity); see `ramulus-genui` → `references/motion-replay.md`.

## References
| Need | Read |
| --- | --- |
| All browser subcommands, batch schema, flags & exit codes | [CLI reference](references/cli-reference.md) |
| Dev-server loop, batch forms, multi-viewport QA and handoff | [Workflows](references/workflows.md) |
