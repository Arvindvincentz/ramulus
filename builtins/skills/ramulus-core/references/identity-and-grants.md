# Identity and Access Boundaries

- **Five distinct actors**: `local-operator`, `browser`, `device`, `agent` (`Ramulus-Agent`), and `companion_turn`.
- When `RAMULUS_AGENT_TOKEN` is present, the CLI runs in **Pinned Agent Mode**: locked to the issuing Host via `@ramulus/client`, unable to read local operator credentials or switch `--host`.
- `ramulus context --offline --json` inspects local environment variables without contacting the Host (`offline: true`). Use `ramulus context --json` for authoritative Host-verified `access` scope and live `workspaceSummary`.
- **Skills grant no authority**: Host checks your live `Agent` permission mode (`read-only | ask | auto | full`), workspace/repo-family visibility, `allowedPeerHostIds`, and optional domain fence (`design`/`spec`) on every read, admission, and write. Workspace sessions (`ask`/`auto`/`full`) have full workspace-scoped capabilities while Host strictly enforces human-only control-plane redlines, `read-only`/domain/Companion isolation fences, zero-trust `allowedPeerHostIds`, and monotonic child attenuation.
- On exit code `3` (`agent_scope_forbidden`, `permission_answer_human_only`, `operator_required`), stop and report the missing scope to the user. Never clear environment markers or hunt for local Host tokens.
