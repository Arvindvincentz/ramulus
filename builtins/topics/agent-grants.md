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
- **Unified `PermissionMode` (`read-only | ask | auto | full`) & `agentProjectScope` (`all_projects | current_project`)**: Interactive workspace sessions (`ask`, `auto`, `full`) hold full Ramulus capabilities (non-destructive `project.create`/`rename`/`setGroupKey`/`setAvatar`, workspaces, worktrees, delegation, Spec, Plans, GenUI, Browser, and Computer) while `read-only` blocks all mutating APIs/commands, terminals, worktrees, and subagent spawns on Host and maps to read-only or strictest mode on every executor. By default (`all_projects`, also set by `smooth` and `unrestricted` presets), unfenced Agents can view and target all non-personal Projects and spawn/delegate Agents across them while the `Personal` Project remains isolated. Switching to `current_project` (or applying the `safe` preset) limits Agents to their current non-personal Project and sibling worktrees and blocks creating/targeting other Projects.
- **Minimal Hard-Redline Interception**: Host strictly enforces human-only approvals & control-plane routes (native permission answers, Hook/Schedule execution governance, Knowledge promotion/approval, `project.delete` and mutating the `Personal` Project, Computer emergency stop/settings), explicit isolation fences (`read-only`, `Personal` Project isolation, `current_project` scope when set, internal `spec` fences, zero-trust `allowedPeerHostIds`, Companion untrusted/role isolation), and child permission inheritance. Children cannot raise their permission mode or expand their parent’s peer list.
