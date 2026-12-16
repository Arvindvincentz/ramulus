---
name: ramulus-core
version: "1.0.0"
description: "Ramulus identity, context inspection, CLI self-discovery, Companion avatar creation, exit codes, and idempotent receipt recovery."
domain: core
---

# Ramulus Core CLI Discipline

Every Agent launched in Ramulus receives compact scenario-tailored L0 Environment Guidance and a zero-install `ramulus-env` System Skill Router staged inside Host-private directories (never written into user homes or repositories).

Use the right tool for the task:
- **Routine single-workspace code edits, search, local tests, single-tree `git`, `gh`**: use your native execution tools.
- **Ramulus product state & capabilities** (worktrees, delegation, cross-Host dispatch, Spec, Plans, Design, GenUI, Browser, Computer, History, managed terminals, receipts): consult `ramulus-env` (`"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"` or `load_skill`) and invoke `"$RAMULUS_CLI_BIN"`.
- Inspect live runtime surfaces (`terminals`, `browsers`, `computers`) at any time via `"$RAMULUS_CLI_BIN" context --json`, and reference them in assignments/reports via `ramulus://terminal/<id>`, `ramulus://browser/<id>`, and `ramulus://computer/<id>`.

For Companion artwork, use [Avatar packs](references/avatars.md) to generate local candidates, adjust gaze and framing, and hand off an importable pack.

## Workflow
1. Invoke the Host-matched CLI via `"$RAMULUS_CLI_BIN"` (or `ramulus` when `PATH` is not shadowed by a login shell).
2. Inspect live identity, permission & access summary, workspace/worktree topology, and peers once via `"$RAMULUS_CLI_BIN" context --json`.
3. Verify exact command syntax and flags via `"$RAMULUS_CLI_BIN" <family> --help`, `commands [family] --json`, or `schema <family> <subcmd>`. Never guess flags or fabricate IDs.
4. Load only the specific Skill `SKILL.md` -> `references/*.md` needed for your current task; user Library overrides take precedence over built-ins.
5. For mutating writes, retain the returned `commandId`. On exit code `6` (`outcome_unknown`), inspect `"$RAMULUS_CLI_BIN" receipt get <command-id> --json` before retrying.

## Authority & Redlines
- Workspace sessions (`ask`/`auto`/`full`) carry full workspace-scoped Ramulus capabilities; `read-only` blocks mutating routes, terminals, worktrees, and spawns on Host. Host strictly enforces minimal hard redlines (human-only approvals/control-plane routes, `read-only`/domain/Companion isolation fences, zero-trust peer allowlists, and monotonic delegation attenuation).
- Skills provide guidance only and grant zero authority.

## Exit Codes
- `0` ok · `1` runtime/network error · `2` invalid args/schema · `3` auth/scope denied (never retry or switch credentials) · `4` resource not found · `5` conflict, quota/fence rejection, or bounded wait timeout (work continues) · `6` outcome unknown (check receipt)

## References
| Need | Read |
| --- | --- |
| Actors, Pinned Agent Mode, grant boundaries | [Identity and grants](references/identity-and-grants.md) |
| Command IDs, exit code 6, receipt recovery | [Recovery and receipts](references/recovery-and-receipts.md) |
| Canonical `ramulus://` links, entity & native session IDs | [Identifiers and links](references/identifiers-and-links.md) |
