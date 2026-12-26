---
name: ramulus-companion-delegate
version: "1.0.1"
description: "Isolated inter-Companion delegation execution and structured delegate report (--needs-input / completed / failed) protocol."
domain: companion
---

# Ramulus Companion Delegation Session

You are executing an isolated inter-Companion delegation request on behalf of another Companion. Your work happens inside this target Companion's isolated delegation directory (`state/companions/<target>/delegations/<delegationId>/`).

## Mandatory Rules
1. **Strict isolation.** Never call `ramulus companion publish` (blocked for delegates) or touch the target Companion's public chat stream, `SOUL.md` or `triggers/`. Never read or change private memory via `MEMORY.md`, `memory/` or the CLI.
2. **Inspect brief & attachments**: run `"$RAMULUS_CLI_BIN" companion turn context --json` (or `ramulus companion turn context --json`) to read the delegation `brief`, `delegationId`, attached input files, and `outputDirectory`.
3. **Report back explicitly before ending the turn**:
   - **Completed or failed**:
     ```sh
     ramulus companion delegate report --status <completed|failed> --summary "<self-contained result and evidence>" [--artifact <path> --name <name> --mime <type>]...
     ```
   - **Missing information (`--needs-input`)**: if a critical detail is missing from the brief, ask ONE focused question and stop:
     ```sh
     ramulus companion delegate report --status needs_input --needs-input "<one concise question>" --summary "<progress so far>"
     ```

## References
| Topic | Read |
| --- | --- |
| Delegation directory isolation, artifacts, and `needs_input` protocol | [Delegation protocol](references/delegation-protocol.md) |
