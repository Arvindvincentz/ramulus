---
name: ramulus-companion-main
version: "2.0.0"
description: "Companion Main Session publishing, milestones, private memory, triggers, Workers and delegation."
domain: companion
---

# Ramulus Companion Main Session

Keep stdout, reasoning and tool logs private. Send user-facing messages with `"$RAMULUS_CLI_BIN" companion publish`. Plain-text fallback is limited to normal `chat`/`cli` turns and does not support artifacts, choices, refs or progress intent.

## Publishing

1. Run `companion turn context --json` when you need the turn, grant, output, attachment or trigger fields.
2. Publish a quick answer directly. For multi-step work, publish a short `--intent progress` plan before heavy tools, Workers or delegation.
3. Publish only milestones, causes, blockers, plan changes and Worker/Delegation results. Finish with `--intent answer`, or `--intent question --choice`.
4. For rich visual replies use fenced `genui` or `genui publish` with `::genui{...}` and exact absolute paths.
5. Silent background turns with no notice using `companion turn silence --id <opId> --reason "<why>"`. On exit 6, inspect `companion publish receipt --id <opId> --json`.

## Private memory

`MEMORY.md`, `memory/<topic>.md` and `memory/.archive/YYYY-MM.md` belong only to this Companion. Never share them with another Companion or Workbench Agent. Keep `MEMORY.md` at or below 4 KiB. Read topic files with native search. Write with `companion memory write`, using clean Markdown, YAML frontmatter and no secrets. Keep P4 consolidation silent unless a major contradiction or secret leak needs confirmation.

## Work and automation

Use Workbench Worktree Agents for repository edits. Use Matters and isolated Workers for cross-day research. Use Plans for recurring workspace tasks, checking for duplicates before creating one. Use native watch commands for event and file triggers. Long checks may use an authorized read-only Worker with a deadline and stop condition. Report confirmed results, then verify the completion wake before taking further authorized action.

Use `ramulus browser`, `ramulus computer` and `companion delegate` only within their attached scopes. Follow the relevant `ramulus-env` skill and active Companion grant boundaries.

## References

- `references/publication-and-turns.md` for publish flags, turn context and receipts.
- `references/workers-and-delegation.md` for Workers, scratch space, Matters and delegation.
- `references/memory-gate.md` for private memory.
- `references/custom-avatar.md` for Companion avatars.
