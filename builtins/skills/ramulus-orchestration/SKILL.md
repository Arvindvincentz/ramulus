---
name: ramulus-orchestration
version: "1.0.0"
description: "Multi-level recursive delegation, task DAGs, reference-first context handoff, graph queries, reports, and SSE wait."
domain: orchestration
---

# Ramulus Orchestration & Graph Coordination

## Quick Cheat Sheet (`"$RAMULUS_CLI_BIN"`)

```sh
# Single delegation (inherits parent executor/model/effort; --new-worktree <branch> isolates edits; --wait returns latestReport)
"$RAMULUS_CLI_BIN" agent delegate --workspace <wsId> --title "<t>" --objective "<brief>" --profile <role> [--wait] --json

# Atomic DAG (file, `-`, or inline JSON; --wait dispatches & awaits; --confirm-graph stages for user review)
"$RAMULUS_CLI_BIN" assignment apply --input dag.json [--wait|--confirm-graph] [--max-concurrency <n>] --json
"$RAMULUS_CLI_BIN" assignment launch-graph <cordId> --json

# Edit unlaunched nodes, retry with fallback executor, deliver worktree, or cancel
"$RAMULUS_CLI_BIN" assignment update <asgnId> [--title "<t>"] [--executor <e>] [--gate auto|human] [--depends-on <id>] --json
"$RAMULUS_CLI_BIN" assignment retry <asgnId> [--executor <e>] [--objective "<rev>"] [--wait] --json
"$RAMULUS_CLI_BIN" assignment diff|conflicts|merge|cleanup <asgnId> --json
"$RAMULUS_CLI_BIN" assignment cancel <asgnId> [--cascade] [--cleanup-worktree] --json

# SSE wait (no polling; wakes early on approval/question and embeds latestReport + deliverable)
"$RAMULUS_CLI_BIN" agent wait <agentIds...> --mode all --timeout 300s --json
"$RAMULUS_CLI_BIN" assignment wait --coordination <cordId> --mode all --timeout 300s --json

# Worker report (fastest: end reply with fenced ```ramulus-report JSON block, or built-in ramulus_report tool)
"$RAMULUS_CLI_BIN" agent report --status done --summary "<result>" --finding "info:Title:Detail" --artifact path/file --json

# Handoff & in-place executor/model switch
"$RAMULUS_CLI_BIN" agent handoff --workspace <wsId> [--new-worktree <branch>] --summary "<s>" --files src/a.ts [--wait] --json
"$RAMULUS_CLI_BIN" agent switch <agentId> [--executor <e>] [--model <m>] [--effort <lvl>] [--revert] --json
```

- **`switch` vs `handoff` vs `fork`:** `switch` changes executor/model **in place** (`--revert` restores); `handoff` passes a compact brief to another Agent; `fork` branches a sibling Agent.

## Decision Flow
1. Check context & lineage via `context --json` and `graph lineage <self> --json`.
2. **Inherit by default:** omit `--executor`/`--model`/`--effort` unless switching runtimes.
3. Choose topology: 2+ tasks → `assignment apply`; read-only review → same-Workspace `agent delegate`; parallel edits → `--new-worktree <feat/...>`; remote Host → `--target-host <peerHostId>`.
4. Pass a compact **reference-first `ContextBundle`** (objective, constraints, refs) — never full transcripts.
5. Wait via SSE (`agent wait` / `assignment wait`); wakes immediately on `attention` / `question` (`agent questions --coordination <id> --json`).
6. Inspect outcomes via `agent reports <id> --recursive --json` and `graph dag <cordId> --json`.
7. As a delegated worker, always finish with a fenced `ramulus-report` JSON block or `agent report`.
8. Link entities in replies as `[Title](ramulus://<kind>/<id>)`.

## References
| Task | Read |
| --- | --- |
| Recursive depth, attenuation, Suite orchestration.yaml | [Recursive delegation](references/recursive-delegation.md) |
| DAG batch submission and graph tree/dag/lineage/impact | [DAG and graph queries](references/dag-and-graph-queries.md) |
| Structured reports, cross-Agent Q&A, approval escalation | [Reporting and escalation](references/reporting-and-escalation.md) |
