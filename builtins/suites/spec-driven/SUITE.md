---
name: spec-driven
version: "2.0.0"
description: "Spec-driven delivery integrated with Ramulus Spec: drafts and validates Specs under Planning Boundary, implements tasks in worktrees, and independently verifies acceptance criteria."
category: delivery
whenToUse: "Contract-first features, architectural changes, or auditable deliverables managed through Ramulus Spec (`ramulus spec`): align on a reviewed Spec before touching code, then execute and verify task by task."
starters:
  - label: "Author, validate & ship a new Spec"
    prompt: "Inspect existing Specs and code read-only with researcher, draft and validate a grounded Spec, pause for my confirmation, then implement tasks with builder and run independent reviewer verification."
  - label: "Revise & implement an active Spec"
    prompt: "Refine the active Spec under Planning Boundary via researcher, confirm alignment, dispatch builder tasks in isolated worktrees, and verify every acceptance criterion with reviewer."
  - label: "Verify an active Spec independently"
    prompt: "Read the active Ramulus Spec via `ramulus spec show`, inspect workspace changes and tests with reviewer, check off verified tasks via `ramulus spec task check`, and record the verdict via `ramulus spec verify-record`."
entryProfile: coordinator
mode: pipeline-dag
requiresProfiles: [coordinator, researcher, builder, reviewer]
requiresSkills: [ramulus-spec]
---

# Spec-Driven Suite (`pipeline-dag`)

Deliver changes strictly from a grounded **Ramulus Spec** (`ramulus spec`), keeping planning cleanly separated from production edits.

## Workflow
1. **Ground & author Spec (`researcher`):** Inspect existing Specs (`ramulus spec list --json`, `ramulus spec show <spec-id> --json`) alongside read-only codebase inspection. Create or update Markdown files (`ramulus spec create` / `ramulus spec save`) with clear Acceptance Criteria and `#T1..#Tn` tasks.
2. **Planning Boundary & human confirmation (`researcher` -> `spec-approved` gate):** Run `ramulus spec validate <spec-id> --json`, keep `allowCodeWrite=false`, and wait for explicit human confirmation (`defaultGate: human`) before dispatching mutating implementation work.
3. **Task-anchored implementation (`builder`):** Execute Spec checklist tasks—using isolated sibling Git worktrees whenever multiple tasks write concurrently—keeping each assignment anchored to Spec refs.
4. **Independent verification & closeout (`reviewer` -> `spec-verified` gate):** Verify every Acceptance Criterion with real observed evidence, mark only verified tasks done via `ramulus spec task check <spec-id> <task-key> --done`, record the verdict via `ramulus spec verify-record <spec-id> --outcome <passed|issues_found> --summary "..."`, and hand the completed Spec back to the human operator for archival.
