# Report once and handle interruptions

## As a worker

Return one structured report through the reporting path provided by the session. If the session accepts a fenced final report, end the reply with a `ramulus-report` JSON block. Otherwise use the CLI below with your own evidence. Do not submit both for the same outcome.

```sh
"$RAMULUS_CLI_BIN" agent report --status partial --summary "Unit checks passed. Device verification remains open." --json
```

Use `done` when complete, `partial` for mixed coverage, `blocked` for an unresolved dependency and `failed` for a definite failure. Use `--summary-file` or `--stdin` for long reports. Add repeatable `--finding`, `--finding-json` or `--artifact` values when the evidence calls for them. Verify the exact format with `agent report --help`.

## As a coordinator

When inline evidence is missing, request the relevant report using the actual Agent ID in `AGENT_ID`. Use a separate request for each independent Agent unless a shared coordination filter is supported.

```sh
"$RAMULUS_CLI_BIN" agent reports "$AGENT_ID" --json
```

For a work question, use `agent questions` to inspect the pending item and `agent reply` only when authorized to answer it. Surface permission requests and questions reserved for a human through the original approval channel. Never answer a native permission prompt on a human's behalf.

A timed-out wait leaves the task's outcome unresolved. Read any returned partial state before [continuing observation](compatibility-and-recovery.md). Never start a replacement worker just because a wait ended.
