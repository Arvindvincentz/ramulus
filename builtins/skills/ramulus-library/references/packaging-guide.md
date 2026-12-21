# Portable Package Validation, Export & Import

## Package Directory Layout
- **Skill**: `SKILL.md` (required) + `references/*.md` (optional)
- **Profile**: `PROFILE.md` (required) + `references/*.md` + `skills/<slug>/SKILL.md` + `mcp.json`
- **Suite**: `SUITE.md` (required) + `orchestration.yaml` (required) + `profiles/<role>/PROFILE.md` + `skills/<slug>/SKILL.md` + `references/*.md` + `templates/*.md`

## Security Rules Enforced on Validate & Import
- No symlinks, no hidden dotfiles, no path traversal (`..`).
- No executable scripts (`.sh`, `.js`, `.ts`, `.py`, `+x` bits). Automation scripts belong in human-approved Library Hooks.
- Validation warns above 2,400 estimated tokens for the body of `SKILL.md`, 900 for `PROFILE.md` or `SUITE.md`, and 4,000 for each file under `references/`. The loader preserves the full text.
- Every package carries a deterministic `sha256` content digest across all package files.

## CLI Workflow
```sh
ramulus skills validate ./my-skill --json
ramulus profile export reviewer --out ./dist/reviewer --json
ramulus suite import ./dist/coding --json
```
