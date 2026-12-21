# Companion Worker Protocol

## Context & Isolation
Run `ramulus companion turn context --json` at the start of the turn to verify:
- `workerId` and `taskId`
- `scratchRelDir` (`scratch/<taskId>/<workerId>/`)
- `outputDirectory` (cleaned automatically when the turn closes)
- Your effective `AgentGrant` (`ramulus context --json`)

Keep all created/modified intermediate files inside `scratch/<taskId>/<workerId>/` unless the brief explicitly assigns a path under `work/` or `docs/`. Report paths relative to `<companionDir>` so the Main Session can inspect and promote deliverables to `outputs/`.

## Submitting the Final Report
Always submit a concise, evidence-backed private report before ending your turn:
```sh
ramulus companion worker report \
  --status done \
  --summary "Summarized findings and generated scratch/t1/w1/summary.md" \
  --artifact scratch/t1/w1/summary.md
```
- Use `--status partial` for an early finding during ongoing work. State what remains and continue to a final `done` or `failed` report. A checkpoint keeps the Worker active.
- Use `--status failed` with the concrete error/blocker if the task could not succeed.
- On exit code `6` (`outcome_unknown`), verify with `ramulus receipt get <command-id> --json` before retrying.
