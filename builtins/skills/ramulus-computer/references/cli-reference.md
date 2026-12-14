# Ramulus Computer CLI Reference

All subcommands route through `@ramulus/client` and honor `--json`, Pinned Agent Mode (`RAMULUS_AGENT_TOKEN` forbids `--host`/`--hosts`/`--all-hosts` with exit `3`), Host `ComputerSettings.safety` / `permissionMode`, and structured `error.nextAction` self-healing hints.

## Subcommands
1. `ramulus computer status [--json]` (`computer.observe`) — Check native daemon readiness, OS permissions, active sessions, and encoder capabilities.
2. `ramulus computer targets [--app <name>] [--display <id>] [--json]` (`computer.observe`) — List observable windows, displays, and virtual displays with `geometryEpoch`, `pixelScale`, `displayId`, and `backgroundCapable`.
3. Virtual Displays (`computer.display`):
   - `ramulus computer display list [--json]`
   - `ramulus computer display create [--width 1440] [--height 900] [--scale 1|2] [--name <n>] [--json]`
   - `ramulus computer display resize --id <id> --width <w> --height <h> [--scale 1|2] [--json]`
   - `ramulus computer display remove --id <id> [--json]`
   - `ramulus computer display windows <displayId> [--json]` — List windows currently residing on that display.
   - `ramulus computer display move-window <displayId> --pid <pid> --window-id <wid> [--json]` — Move a window onto `<displayId>` (or `--to-primary` to restore to the primary monitor).
   - `ramulus computer display launch <displayId> [--app <name|bundleId>] [--url <url>] [--json]` — Launch an app or open a URL directly onto `<displayId>` without stealing focus.
4. `ramulus computer cursor rescue [--json]` (`computer.act`) — Return a stranded physical cursor from a virtual display back to the primary display.
5. `ramulus computer inspect <target> [--since <rev>] [--query <q>] [--screenshot none|jpeg|png] [--max-elements <n>] [--max-depth <n>] [--json]` (`computer.observe`) — Return AX tree (or incremental diff since `--since`), `revision`, `geometryEpoch`, and optional `screenshotPath`.
6. `ramulus computer act <target> --token <tok> --op <click|double-click|right-click|set-value|focus|menu> [--value <v>] [--menu-path <p>] [--json]` (`computer.act`) — Execute a semantic AX action by element token.
7. Lease & Coordinate / Keyboard Primitives (`computer.act`):
   - `ramulus computer control take <target> [--json]` / `ramulus computer control release <target> --lease-id <id> [--json]`
   - `ramulus computer click <target> --nx <0..1> --ny <0..1> [--epoch <n>] [--button left|right|middle] [--click-count 1|2|3] [--lease-id <id>] [--json]`
   - `ramulus computer type <target> --text <str> [--lease-id <id>] [--json]` (full Unicode / CJK IME)
   - `ramulus computer key <target> --key <name> [--modifiers meta,shift] [--lease-id <id>] [--json]`
   - `ramulus computer hotkey <target> --keys <a+b> [--lease-id <id>] [--json]`
   - `ramulus computer scroll <target> --nx <0..1> --ny <0..1> --dx <n> --dy <n> [--epoch <n>] [--lease-id <id>] [--json]`
   - `ramulus computer drag <target> --nx <0..1> --ny <0..1> --to-nx <0..1> --to-ny <0..1> [--epoch <n>] [--lease-id <id>] [--json]`
8. `ramulus computer batch <target> --input <steps.json|-> [--json]` (`computer.act`) — Execute up to 64 steps (`[{ "tool": "click|type_text|press_key|hotkey|scroll|set_value|sleep", "args": {...} }]`) atomically and return incremental AX diff.
9. `ramulus computer script <target> --file <flow.js|-> [--timeout <ms>] [--json]` (`computer.script`) — Run deterministic QuickJS automation (`ctx.click(...)`, `ctx.type(...)`, `ctx.wait(...)`, `ctx.inspect()`) inside a zero-network, zero-filesystem sandbox.
10. `ramulus computer wait <target> --until <change|text|element|gone> [--text <s>] [--query <q>] [--timeout 15s] [--json]` (`computer.observe`) — Block on event-driven `damage.event` until condition matches or timeout.
11. Handoff (`computer.act`):
    - `ramulus computer handoff <target> --reason <text> [--kind captcha|login|sensitive_prompt|verification|custom] [--wait] [--timeout 300s] [--json]`
    - `ramulus computer handoff cancel <target> [--json]`
12. MP4 screen recording (requires Computer control).
    - `ramulus computer record start <target> [--output <absolute-host-path.mp4>] [--fps 30|60|120] [--quality standard|high] [--codec h264|hevc] [--json]`
    - `ramulus computer record stop <sessionId> [--json]`
    - See [Recording](recording.md) for macOS target IDs, defaults and measured FPS.
13. Sessions (`computer.observe` / `computer.act`):
    - `ramulus computer session list [--json]`
    - `ramulus computer session open <targetId|virtual_display> [--workspace <id>] [--name <slug>] [--title <label>] [--reuse] [--lifecycle task|workspace] [--quality auto|sharp|smooth|saver] [--isolation smart|virtual_display|background_only|allow_foreground] [--create-virtual-display] [--width <w>] [--height <h>] [--scale 1|2] [--json]`
    - `ramulus computer session update <sessionId> [--name <slug>] [--title <label>] [--workspace <id>] [--json]`
    - `ramulus computer session attach-browser <sessionId> [--browser <browserSessionId>] [--json]` — Link a CDP Browser session for DOM/Console/Network inspection.
    - `ramulus computer session close <sessionId> [--json]`
    - Human-only operator commands: `session resume`, `emergency-stop`, `clipboard read|write`, `curtain on|off`.

## Exit Codes (Canonical CLI Envelope)
- `0` OK · `1` runtime/host error · `2` invalid usage/flags · `3` auth/grant/scope/sensitive-block denied · `4` target/host/session not found · `5` conflict/stale-epoch/busy/timeout · `6` outcome unknown (`input_unknown` / `outcome_unknown` — re-inspect or check `receipt get` before retrying)
