---
name: ramulus-orchestration
version: "1.0.0"
description: "Delegate an authorized task, coordinate dependent work, wait for a result or report as a worker."
domain: orchestration
---

# Coordinate work

Use this workflow when delegation is authorized. Follow the session's Suite roles, worktree policy, approval gates and any Spec planning boundary. A worker with a finished result can go straight to [reporting](references/reporting-and-escalation.md).

## One task

For a bound parent Agent and workspace, use the objective as the prompt. This example requires a CLI advertising `agent delegate --wait` and permission to delegate.

```sh
"$RAMULUS_CLI_BIN" agent delegate "Review the login change and report findings" --permission-mode read-only --wait --json
```

For a Suite, supply its selected role with `--profile`. Leave executor, model and effort to the configured routing unless explicitly requested. Give concurrent writers separate worktrees. Pass focused file or diff references.

## Use the result

- Keep the command, assignment, coordination and Agent IDs that were returned. A staged graph awaits human review. Summarize it and stop before launch.
- Use a complete inline report directly. A summary view may omit findings and artifacts. Use the report ID to fetch missing evidence. A pending question or approval needs attention. A timeout leaves the outcome unresolved.
- If support is uncertain, check `"$RAMULUS_CLI_BIN" agent delegate --help` before sending. For an older CLI or a lost acknowledgement, use [compatibility and recovery](references/compatibility-and-recovery.md). Never repeat a write to discover a flag.

## Choose one reference when needed

- [Multiple tasks, dependencies or graph review](references/dag-and-graph-queries.md)
- [Cross-Host work, recursive delegation and role constraints](references/recursive-delegation.md)
- [Worker reports, questions and escalation](references/reporting-and-escalation.md)
