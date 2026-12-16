# DAGs & Graph Queries

- Submit multi-stage dependencies or 2+ parallel sibling tasks atomically with `ramulus assignment apply --input dag.json --json` (also accepts `--input -` for stdin or inline JSON starting with `{` or `[`). Nodes may omit `executor`, `model`, and `effort` to inherit from the parent Agent. Host rejects cycles (`dag_cycle_detected`) before creating any Agent.
- Dependent assignments stay in `pending_deps` (consuming zero execution slots) until all upstream `dependsOnKeys` complete; upstream `AgentReport` refs are injected automatically into downstream `ContextBundle.refs`.
- Use `gate: "human"` or `gate: "coordinator"` when a stage requires explicit approval (`ramulus assignment approve <asgnId>`).
- Wait on a full DAG (including `pending_deps` and cross-Host tasks) via `ramulus assignment wait --coordination <coordinationId> --mode all --timeout 300s --json`.

## Minimal 2-Node `dag.json` Example

```json
{
  "nodes": [
    {
      "key": "implement",
      "title": "Implement feature in worktree",
      "targetWorkspaceId": "w-main",
      "profile": "builder",
      "dependsOnKeys": [],
      "context": {
        "objective": "Implement the requested change and run unit tests.",
        "acceptanceCriteria": ["Unit tests pass", "Structured report submitted"]
      }
    },
    {
      "key": "review",
      "title": "Independent review",
      "targetWorkspaceId": "w-main",
      "profile": "reviewer",
      "permissionMode": "read-only",
      "dependsOnKeys": ["implement"],
      "context": {
        "objective": "Review the diff and upstream report against acceptance criteria."
      }
    }
  ]
}
```

## Graph Inspection
- Inspect topology without dumping transcripts:
  - `ramulus graph tree <rootId> --json`
  - `ramulus graph dag <coordinationId> --json` (includes `criticalPathIds` and `blockingNodeIds`)
  - `ramulus graph lineage <agentId> --json`
  - `ramulus graph impact <targetId> --json`
  - `ramulus assignment show <assignmentId> --json`
  - `ramulus agent read <id> --tail 20 --json`
