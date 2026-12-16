# Reporting, Q&A & Approval Escalation

- **Worker reporting**: call `ramulus agent report --status done|partial|blocked|failed --summary "<concise result>"` (or `--summary-file <path>` / `--stdin` for long summaries) before ending your turn. Unknown `--status` values are rejected with exit code `2` (safe synonyms `completed`/`complete`/`ok`/`success` map to `done`; `error`/`fail` map to `failed`).
- **Structured findings (`ReportFinding`)**:
  - Shorthand (repeatable): `--finding "[severity:]title[:detail]"` where `severity` is `info | warn | error | blocker` (defaults to `info`). Example: `ramulus agent report --status partial --summary "2 checks passed, 1 warning" --finding "warn:Slow query:took 4.2s" --json`.
  - Full JSON (repeatable): `--finding-json '{"severity":"error","title":"Type mismatch","detail":"Expected string","location":"src/app.ts:42"}'`.
- **Structured artifacts (`ReportArtifact`)**:
  - Shorthand file path (repeatable): `--artifact src/app.ts` (creates `{ kind: "file", label: "app.ts", ref: "src/app.ts" }`).
  - Full JSON (repeatable): `--artifact '{"kind":"commit","label":"fix commit","ref":"abc1234"}'` (`kind`: `file | diff | commit | branch | command | link`).
- **Cross-Agent Q&A**: use `ramulus agent ask --to <targetAgentId> --question "..." --json` and `ramulus agent reply <questionId> --reply "..." --json`.
- **Native permission boundary & early wakeup**: under default `--until settled`, `ramulus agent wait` and `ramulus assignment wait` wake immediately with `wakeReason: "attention"` or `"question"` whenever a watched child pauses for approval/question or opens a cross-Agent question (pass `--ignore-attention` to opt out). **Never attempt to auto-approve a child's native permission request** (Host returns `403 permission_answer_human_only`); surface the blocked child and prompt to the human user clearly.
- On `wait` timeout (exit code `5`), background workers are still running and partial state is included in `error.detail` — inspect `ramulus graph tree --json` or wait again rather than respawning duplicates.
