---
id: skills
order: 8
summary: "Native Skill discovery, compact guidance, the ramulus-env fallback index and portable packages."
summary: "Guidance-first L0 injection, zero-install ramulus-env router, portable packages, and zero-mutation staging."
relatedFamilies: ["skills", "profile", "suite", "library"]
relatedSkills: ["ramulus-core", "ramulus-library"]
---

# Self-Contained Packages & `ramulus-env`

- **Skill**: Single capability package (`SKILL.md` + `references/*.md`).
- **Profile**: Self-contained Agent role package (`PROFILE.md` + `references/` + bundled `skills/` + `mcp.json`).
- **Suite**: Self-contained collaboration paradigm / orchestration package (`SUITE.md` with `requiresProfiles` / `requiresSkills` + `orchestration.yaml` + optional suite-local `profiles/` overrides + shared `skills/` + read-only `templates/`).
- **Discovery** — Load a matching Skill directly. Use `ramulus-env` to find the right guide when uncertain. Enabled general Skills are available through native Skill discovery where supported. The optional `ramulus-skills` router handles user Skills separately. User Library overrides win and Companion role guides stay private to the active role.
- **Zero-Mutation Staging**: All packages are plain text, content-addressed (`sha256`), validated offline, and staged exclusively inside Host-private per-Agent directories—never modifying user repositories or global Agent homes.
