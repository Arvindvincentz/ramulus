---
id: spec
order: 9
title: "Spec Workflow (Generic + Enhanced, Global & Project)"
summary: "Lightweight non-dogmatic Specs, Planning Boundary inline review, task-to-Worktree/DAG dispatch, and archive merge."
relatedFamilies: ["spec", "worktree", "assignment"]
relatedSkills: ["ramulus-spec"]
---

# Ramulus Spec Workflow

- **Dual-mode storage**: mount in-repo (`project`) or Host-managed global (`global_bound` zero-mutation / `global_shared`) sources with built-in Git snapshots.
- **Generic + enhanced**: any plain Markdown file works immediately (`generic`), or create `quick` / `structured` changes with `changes/specs/archive` views and soft lint validation.
- **Planning Boundary**: Spec review & inline comment revision Agents run with `specScope.allowCodeWrite = false`; production code changes start only after explicit human approval and dispatch.
- **Built-in `spec-driven` Suite**: Pair `ramulus spec` with the `spec-driven` Suite (or choose **Spec-Driven** in the Spec implementation dispatch wizard) to enforce Spec authoring/validation under Planning Boundary, human approval (`spec-approved`), isolated worktree implementation, independent review (`spec-verified`), and verified task check-off (`ramulus spec task check`).
- See `ramulus spec --help` for the available commands. Use `ramulus spec list` to locate a Spec and `ramulus spec show <specId>` to check its status. Use `ramulus spec read <specId>` for the document.
