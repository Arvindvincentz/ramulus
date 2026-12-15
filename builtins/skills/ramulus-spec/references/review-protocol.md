# Planning Boundary & Independent Verification Protocol

## Revision (`mode=revise`, `allowCodeWrite=false`)
1. Read Spec files with `ramulus spec read <spec-id> <file>` and inspect repository source read-only to ground claims in real code.
2. Never edit production source files outside the scoped Spec directory.
3. Save clear, concise edits via `ramulus spec save <spec-id> <file>` and re-run `ramulus spec validate <spec-id> --json`.

## Independent Verification (`mode=verify`, `allowCodeWrite=false`)
1. Read Acceptance Criteria and checklist tasks via `ramulus spec show <spec-id> --json` and `ramulus spec read <spec-id> <file>`.
2. Verify every criterion with real observed evidence (tests, git diff, live CLI/UI checks). Never mark an item passed by assumption.
3. Check off directly verified tasks with `ramulus spec task check <spec-id> <task-key> --done` (or uncheck failing items with `--todo`).
4. Record your concise evidence verdict via `ramulus spec verify-record <spec-id> --outcome <passed|issues_found> --summary "<evidence>"`.
5. Never archive or delete a Spec — final archival is human-only.
