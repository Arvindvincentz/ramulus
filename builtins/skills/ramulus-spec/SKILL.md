---
name: ramulus-spec
version: "2.0.0"
description: "Inspect, draft, revise under Planning Boundary, validate, verify, and track Ramulus Specs."
domain: spec
---

# Ramulus Spec Workflow

Use this skill when inspecting, drafting, revising, implementing, or verifying Ramulus Specs.

## Core Principles
1. **Disk Markdown is the single source of truth:** Both single-file (`spec.md`) and multi-file (`proposal.md`, `design.md`, `spec.md`, `tasks.md`, or any custom `.md`) Specs are first-class. Keep prose concise and verifiable.
2. **Planning Boundary:** During Spec revision or independent verification (`scopeFence.allowCodeWrite === false`), inspect code read-only and edit ONLY the scoped Spec files via `ramulus spec save` / `ramulus spec task check`. Never edit production code or archive a Spec (`archived` and `delete` are human-only).
3. **Host-authorized CLI:** Use `ramulus spec` (which honors `RAMULUS_SPEC_ID`) rather than bypassing Host state.

## Key Commands
- If the ID is unknown, use `ramulus spec list`. Inspect one Spec with `ramulus spec show <spec-id> --json`. Use `ramulus spec read <spec-id>` for the document.
- Read & write Spec Markdown: `ramulus spec read <spec-id> [file]`, `ramulus spec save <spec-id> <file> --content "..."`
- Lightweight 4-rule check: `ramulus spec validate <spec-id> --json`
- Toggle verified tasks: `ramulus spec task check <spec-id> <task-key> --done|--todo`
- Record verification verdict: `ramulus spec verify-record <spec-id> --outcome <passed|issues_found> --summary "..."`
- Dispatch revise / implement / verify Agent: `ramulus spec dispatch <spec-id> --mode <revise|implement|verify> --json`
- Search across global & project Specs: `ramulus spec search "<query>" --json`

## Deep References
- [templates.md](references/templates.md) — Single-file and standard multi-file Markdown format
- [review-protocol.md](references/review-protocol.md) — Planning Boundary & independent verification protocol
- [lint-checklist.md](references/lint-checklist.md) — 4-rule static validation checklist
