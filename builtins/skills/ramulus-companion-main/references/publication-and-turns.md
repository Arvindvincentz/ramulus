# Publication, Turn Context, and `<companionDir>` Layout

## Turn Context & Idempotency
Run at the start of trigger, schedule, or wake turns (or whenever attachment/output paths are needed):
```sh
ramulus companion turn context --json
```
Key fields: `companionId`, `turnId`, `priority`, `sourceKind`, `grantCap` (`readonly_triage` | `standard`), `runtimeRevision`, `memoryRevision`, `outputDirectory`, `attachments`, `triggerPayload` (whitelisted fields only).

## Publishing to the Public Stream
```sh
ramulus companion publish \
  --id <opId> \
  --intent <progress|answer|question|alert|digest> \
  [--mood <mood>] \
  [--matter <matterId>] \
  [--urgency <normal|urgent>] \
  [--artifact <path> --name <displayName> --mime <mimeType>] \
  [--ref <kind:id>] \
  [--choice "<label>"] \
  "<markdown message>"
```
- The CLI generates an ID when omitted. Supply a unique `--id <opId>` (8–128 characters) per publication to know the ID even if the response is lost.
- On exit code `6` (`outcome_unknown`), inspect `ramulus companion publish receipt --id <opId> --json` before retrying. If only the command ID is known, check `ramulus receipt get <command-id> --json`. Reuse an operation ID only for an identical payload. Exit code `5` (`409 command_conflict`) indicates a conflict.
- Reference attached files in Markdown with `[Report](artifact:report.pdf)`. Validate artifact existence and MIME type before publishing.
- Reference Agents, Worktrees, Matters, Designs, Specs, Plans, or Sessions inline in Markdown with `[Title](ramulus://<kind>/<id>)` (in addition to `--ref <kind:id>` when appropriate; see `ramulus-core` `references/identifiers-and-links.md`).

## Intentional Silence
When a background trigger, schedule, or `private_wake` concludes with nothing the user needs to see:
```sh
ramulus companion turn silence --id <opId> --reason "CI recovered on rerun; no action needed"
```

## `<companionDir>` Directory Roles
| Path | Purpose |
| --- | --- |
| `AGENTS.md` | Managed runtime block (`<!-- RAMULUS COMPANION MANAGED BEGIN/END -->`) + user rules outside markers |
| `SOUL.md` | Companion persona, tone, greeting, and core behavioral boundaries |
| `MEMORY.md` / `memory/` | Three-tier Markdown memory (never store secrets or raw logs) |
| `matters/<slug>/MATTER.md` | Multi-step task state surviving session/model switches |
| `inbox/` | Incoming dropped files for triage |
| `work/`, `docs/` | Ongoing drafts and durable reference docs |
| `outputs/` | Final deliverables (copied to immutable Host storage on publish) |
| `scratch/<task>/<worker>/` | Disjoint temporary working areas for parallel Workers |
| `outputDirectory` | Ephemeral turn-only temp directory deleted when the turn closes |
