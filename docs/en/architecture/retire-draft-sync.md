# Local drafts and recovery

[简体中文](../../zh-CN/architecture/retire-draft-sync.md) · [Documentation](../index.md) · [Clients](clients.md)

## Editing and delivery

Unsent Agent, New Agent and Companion text stays in local client storage. Typing, switching tabs and reconnecting make no draft requests. Another device receives no draft preview, badge or notification. Reading positions, recent tabs and preference sync remain separate.

- When closing a New Agent tab, the Workbench saves a local draft for that workspace. If closing the last tab opens a blank replacement, use **+ → Restore saved draft** in the empty composer. Discard is also available there. Ordinary reopening can restore the draft automatically.
- Adding an attachment can upload it to the workspace Host before sending. The Host can reclaim unbound uploads after 24 hours. If the Host rejects an expired reference, the composer can upload the local original again. Check the files before resending. A preview cannot replace a missing original.
- While offline, the Agent composer keeps edits on this device. Send after the connection returns. For earlier outbox entries, select each unsent message to send it. Interrupted sends only check the original command receipt. A delayed acknowledgement leaves newer input intact.

## Upgrading

Update the Host and all clients. Older clients connected to older Hosts may still exchange drafts. Keep any needed unsent content on its original device before upgrading.

Host schema v30 removes the draft table, indexes, triggers and revision counter through the standard [backup and migration process](../../../apps/host/README.md). Unbound uploads referenced by old drafts get a new 24-hour grace period. The database backup can contain old text and references. It does not include external attachment files.

The updated client ignores older snapshot fields and events. It removes old sync identifiers and locally decrypted draft copies, leaving local editing and delivery data in place. Cloud sync skips old encrypted draft records while advancing the page cursor. They are excluded from restore and export. Upgrading does not erase remote vault history or previous backups.
