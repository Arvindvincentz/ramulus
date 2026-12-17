# Continue an existing assignment

## Before the first write

Use the issuing session's CLI. If the relevant capabilities are unknown, inspect the exact command help. Check the installed family before recommending a follow-up.

```sh
"$RAMULUS_CLI_BIN" agent delegate --help
"$RAMULUS_CLI_BIN" assignment --help
```

If inline waiting is unavailable, choose a supported submission form once. Preserve the original objective, workspace, read-only restrictions, profile, worktree isolation and approvals. If the required controls are unavailable, stop and explain which capability is missing. Never probe a write by sending it.

## After submission

Use the returned assignment ID as `ASSIGNMENT_ID`. Pick the first applicable read below. Each example is independent.

If the assignment is still outstanding and the current CLI provides assignment waiting, continue observing the same work.

```sh
"$RAMULUS_CLI_BIN" assignment wait "$ASSIGNMENT_ID" --json
```

For a one-time inspection on a CLI with assignment details, read the exact assignment.

```sh
"$RAMULUS_CLI_BIN" assignment show "$ASSIGNMENT_ID" --json
```

If neither command exists, inspect the visible list once and match the exact ID. An absent row leaves the outcome unresolved.

```sh
"$RAMULUS_CLI_BIN" assignment list --json
```

Use Agent waiting only to observe an Agent's state. An idle Agent alone cannot establish task success. If a wait times out, continue observation only if needed. Never submit another task to extend a wait.

## Unknown acknowledgement

On exit 6, use the original Host and actor. Set `COMMAND_ID` to the original command ID.

```sh
"$RAMULUS_CLI_BIN" receipt get "$COMMAND_ID" --json
```

An accepted receipt supplies the original identifiers. If the receipt is missing or the effect is still unknown, report that uncertainty and follow the resource's reconciliation procedure. Do not resubmit the write. Respect human approvals and permission denials.
