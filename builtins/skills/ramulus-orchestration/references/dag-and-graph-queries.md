# Coordinate dependent tasks

Use a graph when dependencies, parallel ownership or review gates matter. A single task can use `agent delegate`. Use the workspace and role policy of the active Suite. Verify support with `assignment apply --help` when the CLI version is uncertain.

## Prepare the input

The following example assumes a bound workspace and permission to launch two read-only tasks. Save it as `dag.json` only when this matches the requested work. In a Suite, select the allowed profiles. For parallel writes, give each writer an isolated sibling worktree.

```json
{
  "nodes": [
    {
      "key": "inspect",
      "title": "Trace sign-in",
      "permissionMode": "read-only",
      "context": { "objective": "Identify the sign-in entry points and cite files." }
    },
    {
      "key": "review",
      "title": "Review coverage",
      "permissionMode": "read-only",
      "dependsOnKeys": ["inspect"],
      "context": { "objective": "Compare the inspected paths with the existing tests." }
    }
  ]
}
```

## Choose one path

**Human graph review.** When required, use the session's confirmed staging mechanism. On a CLI supporting the explicit flag, stage the graph as follows.

```sh
"$RAMULUS_CLI_BIN" assignment apply --input dag.json --confirm-graph --json
```

Verify the staged result, summarize it and end the turn for human review. If staging support is uncertain, present the draft without submitting it. Omitting a wait flag alone does not establish review mode.

**Immediate execution.** Only when authorized to launch and wait, on a CLI supporting inline waiting, submit once.

```sh
"$RAMULUS_CLI_BIN" assignment apply --input dag.json --wait --json
```

Read the returned task states and reports. For an unresolved dependency, inspect `graph dag` using the returned coordination ID. For a pending gate, identify the designated approver. For an interrupted wait or uncertain receipt, use [compatibility and recovery](compatibility-and-recovery.md). Never run both submission examples for the same graph.
