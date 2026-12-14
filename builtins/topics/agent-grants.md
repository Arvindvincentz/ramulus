---
id: agent-grants
order: 2
title: "Identity, Permissions & Security Boundaries"
summary: "Actors, Pinned Agent Mode, full-capability workspace defaults, minimal hard-redline interception, and monotonic attenuation."
relatedFamilies: ["context", "agent", "receipt"]
relatedSkills: ["ramulus-core"]
---

# Identity, Permissions & Security Boundaries

- **Actors**: `local-operator`, `browser`, `device`, `agent` (`Ramulus-Agent` token), and `companion_turn`.
- **Pinned Agent Mode**: When `RAMULUS_AGENT_TOKEN` is set, the CLI locks to the issuing Host via `@ramulus/client`, never reads local operator credentials, and rejects `--host` overrides (exit 3).
- **Unified `PermissionMode` (`read-only | ask | auto | full`)**: Interactive workspace sessions (`ask`, `auto`, `full`) hold full workspace-scoped Ramulus capabilities (worktrees, delegation, Spec, Plans, GenUI, Browser, and Computer) while `read-only` blocks all mutating APIs/commands, terminals, worktrees, and subagent spawns on Host and maps to read-only or strictest mode on every executor.
- **Minimal Hard-Redline Interception**: Host strictly enforces human-only approvals & control-plane routes (native permission answers, Hook/Schedule execution governance, Knowledge promotion/approval, `project.delete`, Computer emergency stop/settings), explicit isolation fences (`read-only`, internal `spec` fences, zero-trust `allowedPeerHostIds`, Companion untrusted/role isolation), and child permission inheritance. Children cannot raise their permission mode or expand their parent’s peer list.
