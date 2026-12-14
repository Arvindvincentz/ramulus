# Inter-Companion Delegation Protocol

## Working Directory & Isolation
Run `ramulus companion turn context --json` to read:
- `delegationId`, `fromCompanion`, `title`, `brief`
- `delegationDir` (`state/companions/<target>/delegations/<delegationId>/`)
- `attachments` (read-only staged copies from the originating Companion)
- `outputDirectory` (disposable turn temp directory)

Keep intermediate work inside your delegation directory or `outputDirectory`. Do not modify files in unrelated workspaces or other delegations.

## Self-Contained Reporting
The originating Companion receives your `summary` and declared `artifacts` via `P2 private_wake`:
```sh
ramulus companion delegate report \
  --status completed \
  --summary "Checklist verified: 4/4 gates passed. See attached diff summary." \
  --artifact ./checklist-report.md \
  --name checklist-report.md \
  --mime text/markdown
```
- Always include essential conclusions and evidence directly in `--summary` so the originating Companion can synthesize an answer without guessing.
- Declare every output file explicitly with `--artifact <path> --name <name> --mime <type>`.
- If blocked by missing user/caller input, use `--status needs_input --needs-input "<single clear question>"` and end the turn.
