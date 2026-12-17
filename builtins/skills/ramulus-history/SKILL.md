---
name: ramulus-history
version: "1.0.0"
description: "Read-only full-text search and inspection of past Ramulus Agent conversations within authorized Workspaces."
domain: orchestration
---

# Ramulus History Search (Read-Only)

Use this Skill to recall prior architecture decisions, recurring bug investigations, file change discussions, and archived Agent conversations across your authorized Workspaces before duplicating work.

## Authority & Security Boundaries
- **Loading this Skill grants NO extra permissions.** Every request is enforced by the Host against your active `AgentGrant`.
- With a `Ramulus-Agent` token, you can only search, read, and export Ramulus sessions inside your `allowedWorkspaceIds` (`agent.observe` or `context.read`).
- `ramulus history reindex` is strictly operator-only (HTTP 403 / exit code 3 for Agent tokens). Never retry forbidden calls or probe external host directories.
- Start with a narrow query and a small page. Use the returned cursor to continue, then request the relevant turn. Use `--json` for parsing and the summary view when only titles or short snippets are needed. Never switch `--host` in Pinned Agent Mode.

## Read-Only Workflow
1. Search past conversations (active + archived) by keywords, branch, file paths, or content flags:
   - `ramulus history search "<query>" [--workspace <id>] [--branch <name>] [--file <path>] [--has diff|error|tool|report|fork] [--after 7d] [--before YYYY-MM-DD] [--archived|--active] [--include-aux|--no-aux] [--limit 20] [--json]`
   - Supported inline qualifiers in `<query>`: `branch:<name>`, `file:<path>`, `has:<flag>`, `is:archived|active`, `after:7d|YYYY-MM-DD`, `before:YYYY-MM-DD`, `"exact phrase"`, `-exclude`.
   - Prefer 3+ character terms for fast FTS5 trigram recall; add `--file <path>` when tracing why a specific file changed.
2. Browse recent sessions by time bucket when exploring without a specific keyword:
   - `ramulus history list [--bucket day|yesterday|week|month|all] [--workspace <id>] [--archived|--active] [--limit 20] [--json]`
3. Inspect a matched turn window without waking or mutating the target Agent:
   - `ramulus history show <ramulus:agentId|agentId> [--turn <n>] [--before-turn <n>] [--limit 30] [--json]`
4. Export a clean redacted transcript (visible Ramulus sessions only):
   - `ramulus history export <ramulus:agentId|agentId> [--format markdown|json] [--no-tools] [--json]`
5. Quick Agent-centric search including archived sessions and message bodies:
   - `ramulus agent search "<query>" --archived --messages [--file <path>] [--after 7d] [--json]`
6. Inspect index readiness if a recent turn appears missing:
   - `ramulus history status --json`
7. When citing prior conversations in your reply, link them as `[Session Title](ramulus://agent/<agentId>)` (or `[Session Title](ramulus://session/ramulus/<agentId>)`) rather than pasting opaque raw keys (see `ramulus-core` `references/identifiers-and-links.md`).
