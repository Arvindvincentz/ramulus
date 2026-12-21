# Ramulus Browser CLI Reference

All subcommands route through `@ramulus/client` and honor `--json`, Pinned Agent Mode (`RAMULUS_AGENT_TOKEN`), Host `BrowserScope` enforcement, and structured `error.nextAction` hints.

## Subcommands
1. `ramulus browser status [--json]` (`browser.observe`) — Check backend readiness (`desktop_bridge`, `headless_cdp`, or `unavailable`) and active session count.
2. `ramulus browser servers [workspaceId] [--json]` (`browser.observe`) — Discover live local dev servers on this Host, prioritizing workspace-matched processes.
3. `ramulus browser profiles [--json]` (`browser.observe`) — List Ramulus profiles. These IDs do not select a running Chrome, Edge or Safari profile.
4. `ramulus browser list [workspaceId] [--all] [--json]` (`browser.observe`) — List active Browser sessions (state, owner, backend, URL and error counts).
5. `ramulus browser open [url] [--workspace <id>] [--name <slug>] [--reuse] [--title <label>] [--profile <id>] [--backend auto|desktop_bridge|headless_cdp] [--viewport responsive|desktop|laptop|tablet|phone|custom] [--width <w>] [--height <h>] [--appearance system|light|dark] [--lifecycle task|workspace] [--json]` (`browser.act`) — Use `desktop_bridge` for a new default session. `auto` may silently fall back to `headless_cdp`. Check the user’s existing browser before choosing headless unless the user requested otherwise. `--reuse` matches by name and can return a different backend or profile. Verify the match before navigation.
6. `ramulus browser update <session> [--title <label>] [--name <slug>] [--json]` (`browser.act`) — Update session title/name.
7. Navigation (`browser.act`):
   - `ramulus browser navigate <session> <url> [--json]`
   - `ramulus browser back <session> [--json]`
   - `ramulus browser forward <session> [--json]`
   - `ramulus browser reload <session> [--hard] [--json]`
8. Observation (`browser.observe`):
   - `ramulus browser snapshot <session> [--since <rev>] [--selector <css>] [--all] [--max-nodes 200] [--screenshot none|jpeg|png] [--full-page] [--json]` — Structured DOM/AX `@e1` refs, `revision`, optional incremental `diff`, `textExcerpt`, and optional temp `screenshotPath`.
   - `ramulus browser screenshot <session> [--format png|jpeg] [--full-page] [--output <path>] [--json]` — Capture standalone screenshot to disk and return `screenshotPath`.
9. Semantic & Batched Actions (`browser.act`):
   - `ramulus browser act <session> --op <click|dblclick|fill|type|select|check|uncheck|press|hover|focus|scroll|scroll_into_view> [--ref @e1] [--selector <css>] [--value <v>] [--key <k>] [--dx <n>] [--dy <n>] [--json]`
   - Shortcuts: `click <session> <@e1|sel>`, `fill <session> <@e1|sel> <val>`, `type <session> <@e1|sel> <val>`, `press <session> <key>`, `scroll <session> [--dx 0] [--dy 400]`
   - `ramulus browser batch <session> --input <steps.json|-> [--snapshot] [--json]` — Execute up to 64 steps (`act`, `navigate`, `wait`, `sleep`) in one round-trip, stopping cleanly on error or password auto-handoff.
   - `ramulus browser control take <session> [--json]` / `ramulus browser control release <session> --lease-id <id> [--json]`
10. `ramulus browser eval <session> [--expr <js> | --file <path|->] [--json]` (`browser.act`, gated by `browserScope.allowEval`) — Evaluate JS in the page.
11. Telemetry & Traces (`browser.observe`):
    - `ramulus browser console <session> [--level error|warn|info|log|debug] [--tail <n>] [--since <seq>] [--json]` (`warning` accepted as alias for `warn`)
    - `ramulus browser network <session> [--failed] [--tail <n>] [--since <seq>] [--json]`
    - `ramulus browser har <session> [--output <path>] [--json]` — Export captured network trace as HAR 1.2 JSON.
12. `ramulus browser viewport <session> [--preset responsive|desktop|laptop|tablet|phone|custom] [--width <w>] [--height <h>] [--rotated] [--appearance system|light|dark] [--zoom <z>] [--json]` (`browser.act`) — Emulate viewport size and color scheme.
13. `ramulus browser wait <session> --until <load|networkidle|selector|text|url|gone> [--selector <css>] [--text <str>] [--url <sub>] [--timeout 15s] [--json]` (`browser.observe`) — Wait for page condition.
14. Human handoff (`browser.act`):
    - `ramulus browser handoff <session> --reason <text> [--kind captcha|login|sensitive_prompt|verification|custom] [--wait] [--timeout 300s] [--json]`
    - `ramulus browser handoff cancel <session> [--json]`
15. `ramulus browser close <session> [--json]` (`browser.act`, own Agent sessions only) — Close a Browser session.

## Exit Codes (Canonical CLI Envelope)
- `0` OK · `1` runtime/host error · `2` invalid usage/URL · `3` auth/grant/origin/password/ownership denied · `4` session not found · `5` conflict/busy/wait-or-handoff timeout · `6` outcome unknown
