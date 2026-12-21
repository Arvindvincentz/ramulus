---
name: ramulus-help
version: "1.0.0"
description: "Explain how Ramulus works. Look up product concepts and supported workflows."
domain: help
---

# Ramulus Product Help (Read-Only)

Use this Skill strictly when explaining Ramulus concepts, architecture, or choosing the right workflow. Loading or quoting help performs no writes and grants no authority.

## Offline Discovery
- Topic catalog: `ramulus help --json`
- Single concept topic: `ramulus help <work-model|agent-grants|worktrees|orchestration|multi-host|recovery|exit-codes|skills|spec>`
- Command families: `ramulus --help`, `ramulus <family> --help`, `ramulus commands --json`

## References
| Topic | Read |
| --- | --- |
| Host → Project → Workspace → Agent → Assignment | [Work model](references/work-model.md) |
| Native executor mechanisms vs Ramulus orchestration | [Native vs Ramulus](references/native-vs-ramulus.md) |
