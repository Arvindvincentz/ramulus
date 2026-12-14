---
id: skills
order: 8
title: "Self-Contained Skills, Profiles & Suites"
summary: "Guidance-first L0 injection, zero-install ramulus-env router, portable packages, and zero-mutation staging."
relatedFamilies: ["skills", "profile", "suite", "library"]
relatedSkills: ["ramulus-core", "ramulus-library"]
---

# Self-Contained Packages & `ramulus-env`

- **Skill**: Single capability package (`SKILL.md` + `references/*.md`).
- **Profile**: Self-contained Agent role package (`PROFILE.md` + `references/` + bundled `skills/` + `mcp.json`).
- **Suite**: Self-contained collaboration paradigm / orchestration package (`SUITE.md` with `requiresProfiles` / `requiresSkills` + `orchestration.yaml` + optional suite-local `profiles/` overrides + shared `skills/` + read-only `templates/`).
- **Guidance-First L0 + `ramulus-env` System Skill Router**: Every Agent launched in Ramulus receives compact scenario-tailored L0 Environment Guidance (`default`, `spec`, `orchestration`, `browser`, `computer`, `companion`) and an automatic zero-install `ramulus-env` index Skill folding the 12 general built-in Ramulus Skills (of 15 total built-in Skills, with 3 role-disjoint Companion-turn-internal `ramulus-companion-*` skills) at O(1) prompt overhead, kept separate from user Library's optional `ramulus-skills` router. User Library skills take override precedence over built-ins.
- **Zero-Mutation Staging**: All packages are plain text, content-addressed (`sha256`), validated offline, and staged exclusively inside Host-private per-Agent directories—never modifying user repositories or global Agent homes.
