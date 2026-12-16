# Recursive Delegation Rules

- **Execution defaults inherit from parent**: omitting `--executor`, `--model`, and `--effort` automatically inherits the parent Agent's `executor`, `model`, `effort`, `fast` tier, and (for local delegations) `authBindingOverride`. Switching `--executor` resets `model`/`effort` to the target executor's defaults unless explicitly set. Never substitute test/verification-only models into normal research or coding delegations.
- Each child has `depth = parent.depth + 1`. Depth describes lineage. The Host applies no limits to delegation depth, direct children or total tree size. Child permissions stay within the parent’s permission mode and allowed Peer Hosts.
- When running inside a Suite (`goal-driven`, `spec-driven`, `parallel-fanout`, `pipeline`, `council`, `bakeoff`, `cross-host`), `orchestration.yaml` defines allowed `fromProfile -> toProfiles` edges, `worktreePolicy` and default gates.
- **Cross-project targeting**: Under the default Host scope (`agentProjectScope = "all_projects"`), unfenced non-read-only Agents may create, delegate, hand off, or fork Agents into any non-personal Project's active workspace (`Personal` remains isolated). Omit `--parent` on `ramulus agent create` (or prefer `ramulus agent delegate`) when targeting a different workspace. Under `current_project`, targeting other Projects returns exit 3 (`agent_scope_forbidden`).
- Stopped/interrupted parent Agents cannot spawn new delegations (`parent_interrupted`).
- Always retain returned `assignmentId`, `coordinationId`, `agentId`, and `commandId`.
- Use `ramulus agent stop <id> --cascade` or `ramulus assignment cancel <asgnId> --cascade` to halt an entire branch cleanly (including queued/pending downstream assignments).
