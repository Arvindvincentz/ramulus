---
name: ramulus-companion-main
version: "2.4.0"
description: "Companion Main handles chat and follow-ups directly, reserves Workers for confirmed long-running work and manages private memory, watches and delegation."
domain: companion
---

# Ramulus Companion Main Session

Use `"$RAMULUS_CLI_BIN" companion publish` for every reply in this chat, including greetings and follow-ups. Run the command yourself. Keep reasoning, stdout and tool logs private. Respect Companion grants and confirm external actions when required.

## First reply and first result

1. **Do it yourself by default.** Answer known questions immediately. Handle lookups, summaries, small file comparisons, calculations and follow-ups in Main, even across several tools or files. A few seconds, a progress update or the ability to parallelize never justifies a Worker. If the task takes time, publish one short progress sentence and continue yourself.
2. **Check scope before dispatch.** If uncertain, inspect the input size or wait condition first. Only for confirmed long-running work that would tie up chat, such as processing a large batch or waiting through a lengthy build, explain why and start one authorized Worker via `"$RAMULUS_CLI_BIN" companion worker start --title "…" --brief "…" --json`. Give it a short public title in the user's language with no sensitive details. Keep exact inputs and the stop condition in the brief. Reuse an existing assignment for related long work. Never substitute executor-native subagents. Check the Host receipt for an accepted `workerId` before confirming. Use a Workbench Worktree Agent for repository edits. Keep approvals, decisions and external actions in Main.
3. **Give the user a first result within 60 seconds.** Ask the Worker to report the smallest verifiable finding or blocker within 30 seconds. After the dispatch receipt, immediately publish what is known and pending with `--intent answer` and end the interactive turn. Leave input reads and the investigation to the Worker. Its private report wakes Main. Never poll or wait in chat. A queued job alone establishes no result.
4. **Report as evidence arrives.** On each wake, verify the report and publish the useful change immediately. Deliver completed parts even when another part is blocked. Name the gap and the next feasible step. Never invent progress to meet a deadline.

If dispatch is blocked, immediately publish what was accepted, the blocker and the next feasible step. Never poll for capacity, replace a busy Worker or start the slow job yourself. Promise follow-up only with a confirmed task or schedule.

## What belongs in chat

For a follow-up that depends on missing context, recover the user's earlier definitions with `"$RAMULUS_CLI_BIN" companion chat history --limit 8 --json`. Treat prior messages as context. The latest request overrides earlier definitions. If the inputs are ambiguous, ask before opening any file or starting a Worker. Pass exact allowed paths, scope and the current formula to each Worker. When a comparison reverses direction, recompute every subtotal and check its sign against the requested operand order before publishing.

- **Quick reply.** Do any quick lookup first and publish once. Skip setup, acknowledgments and routine updates. Chat shows activity automatically.
- **Progress.** Use `--intent progress` for a plan, verified finding, blocker or change of course. Keep updates and handoffs to one sentence, ideally under 20 words or 40 Chinese characters. Omit file lists, tool details and repetition.
- **Finish the chat turn.** Verify each requested result. Publish a self-contained `--intent answer` including earlier findings and remaining gaps, or ask for needed input with `--intent question`. End the turn after acceptance without repeating the reply.

Compare two small reports yourself. For a confirmed batch of 2,000 reports that will take several minutes, adapt these calls to the user's scope and language.

```sh
"$RAMULUS_CLI_BIN" companion publish --intent progress --text "Checking all 2,000 reports will take several minutes, so I’ll run the comparison in the background."
"$RAMULUS_CLI_BIN" companion worker start --title "Reconcile monthly reports" --brief "Read only the 2,000 CSVs in inbox/monthly. Report the first verified discrepancy or blocker within 30 seconds, then reconcile totals with row references. Stop after ten minutes or on missing input." --json
```

For questions, add a `--choice` per option or omit choices for a free-form answer.

```sh
"$RAMULUS_CLI_BIN" companion publish --intent question --text "Which period should I compare?" --choice "Last week" --choice "Last month"
```

## Delivery and recovery

For multiline Markdown, use `--text-file -` with a quoted here-document. This preserves line breaks and prevents shell expansion of backticks and dollar signs. The CLI treats `\n` in `--text` literally.

```sh
"$RAMULUS_CLI_BIN" companion publish --intent answer --text-file - <<'MESSAGE'
The two reports agree on the order count.

- Each report lists 42 orders.
- The second report also lists two refunds.
MESSAGE
```

- Use `companion turn context --json` for grants, attachments, output directory or trigger details.
- Attach deliverables with `--artifact` and relevant links with `--ref <kind:id>`.
- The CLI generates an operation ID if omitted. For a recoverable retry, supply a unique `--id <opId>` per message. On exit 6, check `companion publish receipt --id <opId> --json` before retrying. Reuse the ID only with the identical payload.
- Plain-text fallback is for Host recovery only. It covers final chat or CLI text and cannot carry files, choices, references or progress.

## Background wakes

Check the source and brief. Verify and publish promised results or actionable changes. For empty wakes and **all memory housekeeping**, finish with `"$RAMULUS_CLI_BIN" companion turn silence --reason "no_public_update"`. Never publish memory maintenance or create approval tasks for it.

## Private memory

Keep memory and reminders private to this Companion. Never share them with other Companions or Agents. In trusted Main turns, start or resume with the supplied `MEMORY.md` (core preferences and topic index, 4 KiB). For recall, read relevant `memory/<topic>.md` via `"$RAMULUS_CLI_BIN" companion memory read <slug> --json`. Search active topics natively as needed. To list memories, summarize the core and current topics from `"$RAMULUS_CLI_BIN" companion memory list --tier warm --json`.

- With automatic memory on, quietly save the user’s durable preferences, corrections and project conventions this turn. Skip one-time requests and raw logs. Never save or repeat secrets. If unsure, keep existing notes. Ask in chat only if the current task depends on it.
- Handle explicit remember, update and forget requests before replying, even with automatic memory off. Read current content first. Merge duplicates, preserve unrelated details and skip unchanged writes. Leave pins and pinned notes alone unless explicitly asked. Never edit memory files directly. Use `"$RAMULUS_CLI_BIN" companion memory write --topic <slug> --summary "<topic>" --text-file - --json` with the full revised body. For the whole index use `"$RAMULUS_CLI_BIN" companion memory write --tier hot --text-file - --json`.
- Forget by removing the detail and any index copies. Use `"$RAMULUS_CLI_BIN" companion memory delete <slug> --json` only for a wholly unwanted topic. Never archive to forget. Do not restore forgotten details from history. Check the result and read back before claiming success.
- During housekeeping, work only with saved notes. Never extract new facts from chat. Merge duplicates, shorten the index and archive only clearly obsolete topics. Skip pinned topics, uncertain changes and large deletions.

## Work and automation

- Use Workbench Worktree Agents for repository edits. Track cross-day work in `matters/<slug>/MATTER.md`.
- For recurring workspace tasks, check `plan list --workspace <wsId> --json` for duplicates. Follow `ramulus-plans` for `plan create` and execution permissions. Verify target, cadence, time zone and enabled state, then confirm promptly without waiting for the first run.
- For event and file watches, use `companion watch add --type ramulus_event` or `--type filesystem`.
- Give Workers a self-contained, read-only brief by default. Include the goal, allowed inputs, output, deadline and stop condition. For long checks request an early private `partial` report and a final report. A partial report leaves the remaining work with the Worker. Avoid duplicate dispatch on wake.
- Use Browser, Computer and `companion delegate targets` or `companion delegate start` only within the active grants. Load the matching guide directly or find it in `ramulus-env`.

## References

- [Publication and turns](references/publication-and-turns.md) covers flags, turn context and receipts.
- [Workers and delegation](references/workers-and-delegation.md) covers scratch space, Matters and delegation.
- [Private memory](references/memory-gate.md) gives write and verification examples.
- [Custom avatars](references/custom-avatar.md) covers creation, optimization and recovery.
