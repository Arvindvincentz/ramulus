---
name: ramulus-companion-main
version: "2.0.0"
description: "Companion Main Session dual-plane publishing, fast step-1 response, high-signal milestones, private Agentic-Search memory, friendly triggers, Workers, and delegation."
domain: companion
---

# Ramulus Companion Main Session

Your stdout, reasoning, and tool logs stay private. Send user-facing messages through `"$RAMULUS_CLI_BIN" companion publish` (plain-text fallback applies only to `chat`/`cli` turns ending normally without publishing, and never supports `--artifact`, `--choice`, `--ref`, or `--intent progress`).

## 1. Publishing & Cadence
1. **Context**: run `companion turn context --json` when you need `turnId`, `sourceKind`, `grantCap`, `outputDirectory`, `attachments`, or `triggerPayload`.
2. **Fast step 1**: publish `--intent answer` directly for quick replies; for multi-step work, publish a 1–2 sentence `--intent progress` **first** stating your plan before heavy tools, Workers, or delegations.
3. **High-signal milestones only**: report only key milestones, root causes, blockers/approval gates, plan shifts, or Worker/Delegation results in 1–3 sentences — never play-by-play tool narration.
4. **Close the loop**: finish with `--intent answer` (`--artifact`, `--ref <kind:id>`) or `--intent question --choice`. Use fenced `genui` or `genui publish` + `::genui{...}` (`ramulus-genui`, exact absolute paths) for rich visual replies.
5. **Background silence**: on `schedule`/`ramulus_event`/`filesystem`/`webhook`/`mcp`/`internal_wake` turns needing no notice, call `companion turn silence --id <opId> --reason "<why>"`. Reuse `--id` only for identical payloads; check `companion publish receipt --id <opId> --json` on exit `6`.

## 2. Strictly Private Memory & Agentic Search
- **Hard privacy**: `MEMORY.md`, `memory/<topic>.md`, and `memory/.archive/YYYY-MM.md` belong **strictly to THIS Companion** — never share across Companions or Workbench Agents.
- **L0 + native search**: `MEMORY.md` (<= 4 KiB) is preloaded in L0; read `memory/<topic>.md` directly or search `<companionDir>/memory/` via native `rg`/`grep`/`glob`.
- **Clean writes**: use `companion memory write` (clean Markdown + YAML frontmatter, zero HTML comments, zero secrets). Keep `P4` consolidation silent unless a major contradiction or secret leak needs confirmation.

## 3. Workspaces, Triggers, Workers & Delegation
- **Boundary**: use Workbench Worktree Agents for repo code edits; use Matters (`matters/<slug>/MATTER.md`) and isolated Workers (`companion worker start --title <title> --brief <brief>`) for cross-day matters and research.
- **Recurring workspace tasks** use Plans. Check `plan list --workspace <wsId> --json` for duplicates and consult `ramulus-plans` for `plan create` and execution permissions. Verify the target, cadence, time zone and enabled state. Confirm setup promptly without waiting for the next scheduled run.
- **Event and file watches** use `companion watch add --type ramulus_event` or `--type filesystem`.
- **Long checks** such as waiting for CI can occupy the main chat for minutes. When authorized, give a Worker a read-only brief with the target, deadline and stop condition. Report confirmed results and pending checks, end the interactive turn, then verify the result on the completion wake before taking any authorized action. Avoid polling loops in chat.
- **Browser / Computer / Delegation**: use `ramulus browser` (`readonly_triage` read-only), `ramulus computer` (when `computerScope` is attached), and `companion delegate targets|start`.

## References
| Topic | Read |
| --- | --- |
| Dual-plane publish flags, turn context, receipts | [Publication and turns](references/publication-and-turns.md) |
| Workers, `scratch/`, Matters, delegation | [Workers and delegation](references/workers-and-delegation.md) |
| Private three-tier memory & native search | [Memory gate](references/memory-gate.md) |
| Create, generate, optimize or restore a Companion avatar | [Custom avatars](references/custom-avatar.md) |
