# Static Validation Checklist (`ramulus spec validate`)

`ramulus spec validate <spec-id>` runs 4 fast, non-blocking checks directly against disk files:

1. **Non-empty content (`thin_content`)** — Warns when total prose across Spec files is fewer than 8 words.
2. **Mermaid syntax (`invalid_mermaid`)** — Warns on unsupported diagram types, raw HTML tags inside labels, or unbalanced quotes.
3. **Links & code anchors (`broken_link`)** — Warns when relative Markdown links (`./design.md`) or workspace code links (`apps/host/src/server.ts#L10-L42`) point to missing files or out-of-range lines.
4. **Acceptance & tasks (`missing_acceptance` / `unchecked_tasks`)** — Suggests adding an `Acceptance Criteria` heading or `- [ ]` checklist, and warns when an archived Spec still has unchecked tasks.
