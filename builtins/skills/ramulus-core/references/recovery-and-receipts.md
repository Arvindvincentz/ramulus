# Recover an unconfirmed operation

Retain the issuing Host, actor, request payload, returned command ID and resource IDs. If explicitly assigning an idempotency key, keep it bound to the original operation and payload.

On exit 6, set `COMMAND_ID` to the original ID. Stay on the issuing Host with the same authority.

```sh
"$RAMULUS_CLI_BIN" receipt get "$COMMAND_ID" --json
```

- **Accepted** — use the returned resource IDs to follow the existing operation. Check any remaining external effect separately.
- **Rejected** — explain the reason and the allowed recovery path. Never switch credentials to bypass a denial.
- **Missing or still unknown** — keep the outcome unresolved. Look for the matching operation before using a domain-specific reconciliation command. Do not repeat the write. For a reviewed local Host service change use the original review ID with `host original` when authorized.

Acceptance alone does not prove a task finished. A stop acknowledgement alone does not prove process exit. An expired observation timeout does not cancel work.
