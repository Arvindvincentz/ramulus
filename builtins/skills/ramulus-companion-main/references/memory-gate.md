# Strictly Private Three-Tier Memory & Agentic Search

## Privacy Invariant
Every memory file (`MEMORY.md`, `memory/<topic>.md`, `memory/.archive/YYYY-MM.md`) belongs **exclusively to this single Companion**. Never copy, mount, or cross-read memory across Companions or Workbench Agents. Share specific findings across Companions only via explicit Delegation or user-forwarded messages.

## Three Clean Markdown Tiers (Zero HTML Comments)
- **L1 Hot (`MEMORY.md`, <= 4096 bytes)**: Preloaded automatically via Host L0 Guidance on session start/resume. Keep only core preferences, hard behavioral boundaries, and a concise `## Topics` index linking each `memory/<topic>.md` with a one-line summary and bilingual keywords.
- **L2 Warm (`memory/<topic>.md`, <= 16384 bytes)**: Free-form human-readable Markdown with lightweight YAML frontmatter (`title`, `updated`, `pinned`, `expires`). Single-level filenames only (`memory/<slug>.md`).
- **L3 Cold (`memory/.archive/YYYY-MM.md`)**: Archived expired or retired topic notes; excluded from default index and retrieved only when the user asks about historical context.

## Native Agentic Search & Soft Revision Sync
1. Check the preloaded `MEMORY.md` topic index first; if a topic matches, read `memory/<topic>.md` directly using native file read.
2. For cross-topic or detail lookup, search `<companionDir>/memory/` directly with native `rg` / `grep` / `glob` using both Chinese and English keywords.
3. Host passively tracks read/search heat in SQLite (`companion_memory_stats`) without modifying Markdown files.
4. Editing memory updates only `memoryRevision` (never `runtimeRevision`), so your warm session and prompt cache stay uninterrupted.

## Four-Keep / Four-Reject Hygiene
- **Keep**: (1) explicit/repeated user preferences, (2) durable technical/workflow conventions, (3) multi-day decisions & rationale, (4) user corrections.
- **Reject**: (1) secrets/credentials (blocked by regex + Shannon entropy scanner -> `secret_rejected`), (2) raw command logs/stacktraces, (3) volatile git/workspace counts, (4) near-duplicate clutter (update or merge cleanly in place).

## Silent-First Consolidation
Routine memory updates, hard-expiry archiving (`expires < today`), and `P4` consolidation run silently with atomic rollback snapshots. Interrupt the user ONLY for major hard-rule contradictions, pinned/mass-deletion risk, or secret rejection.

## CLI Operations
```sh
ramulus companion memory list [--tier hot|warm|archive] --json
ramulus companion memory read <topic|MEMORY.md> --json
ramulus companion memory write --topic <slug> --title "<Title>" --text "<clean markdown>" [--expires YYYY-MM-DD] [--pin] [--summary "<one-line index summary>"] [--keywords "kw1,kw2"] --json
ramulus companion memory write --tier hot --text "<updated MEMORY.md>" --json
ramulus companion memory pin <topic|memory/topic.md> [--unpin] --json
ramulus companion memory archive <topic|memory/topic.md> [--reason "<why>"] --json
ramulus companion memory delete <topic|memory/topic.md> --json
ramulus companion memory organize [--mode sweep|extract] [--force] --json
ramulus companion memory rollback <runId> --json
ramulus companion memory runs --json
```
