# Spec File Format & Templates

Ramulus Specs store plain Markdown directly on disk (single file or multi-file folder):

- **Single file (`--template single`)**: `spec.md` with light frontmatter (`title`, `status`), `## Objective`, `## Design`, `## Acceptance Criteria`, and `- [ ] [#T1] ...` tasks.
- **Standard folder (`--template standard`)**:
  - `proposal.md` — Problem, motivation, and scope
  - `design.md` — Architecture (Mermaid diagrams), trade-offs, and code anchors `[path/to/file.ts#L10-L42](path/to/file.ts#L10-L42)`
  - `spec.md` — Concrete requirements and `## Acceptance Criteria`
  - `tasks.md` — Interactive checklist (`- [ ] [#T1] ...`)

You may freely add or remove `.md` files inside a Spec folder at any time — no mode upgrades or delta merges are required.
