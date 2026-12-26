# @ramulus/companion

[简体中文](README.zh-CN.md)

Pure Companion domain catalog and helpers shared by the Host and Workbench UI.

The managed `AGENTS.md` block directs Main to handle routine work itself, check scope when uncertain and reserve Workers for confirmed long-running tasks. It cues Main to use visuals only when GenUI is enabled. The Host supplies the matching role guide privately for each turn.

- **Catalog (`src/catalog.ts`)**: 17 head-only little animal presets across 3 categories (`companion` / `woodland` / `water`), 6–7 multi-zone colorways per species, 14 head-native multi-slot stackable accessories (`head` / `ear` / `eyes` / `charm`), multi-zone custom coat/accent/eye shading derivation, persona presets, escalating pat reactions and Host management domain descriptors.
- **Share codes (`src/share-code.ts`)**: compact `ramulus-companion:v1:...` parametric appearance encoder/decoder.
- **Framing (`src/avatar-framing.ts`)** maps circle, rounded square, soft blend and subject isolation (the default) to version-one frames and optional masks. Switching to the subject resets scene zoom and keeps the normalized outline. Share codes preserve preset framing.
- **Avatar packs (`src/avatar-pack.ts`)**: `.rmcompanion` manifest helpers, strict SVG sanitizer, pose fallback resolution, legacy `8×11` sprite sheet preset and Agent co-creation prompt builder.
- **Workspace files (`src/workspace-files.ts`)**: non-destructive `AGENTS.md` managed-block helpers (`<!-- RAMULUS COMPANION MANAGED BEGIN/END -->`), `SOUL.md` serialization and parsing (`# Name`, `Tone`, `Greeting`, `Rules` while preserving user-authored sections verbatim), `MATTER.md` frontmatter/body serialization, directory collision and containment checks, and instruction byte-budget accounting.
- **Triggers (`src/triggers.ts`)**: pure `triggers/<slug>.yaml` parser/serializer, plaintext secret guard, structured filter predicates, and whitelist field extraction.
- **Public progress (`src/messages.ts`)** identifies ordinary milestones shared between Host delivery and Workbench display. All published messages stay in the conversation. Ordinary progress leaves the final reply pending.
- **Failure classification (`src/failure.ts`)**: pure `classifyCompanionFailure()` mapping raw executor and runtime errors into structured `CompanionFailureCode` values and parsed retry delays.
- **Memory (`src/memory.ts`)**: Pure rules for **strictly single-Companion private three-tier Markdown memory** (`MEMORY.md` `<= 4 KiB`, `memory/<topic>.md` `<= 16 KiB`, `memory/.archive/YYYY-MM.md`): YAML frontmatter parsing/serialization (`title`, `updated`, `pinned`, `expires`), safe relative path & symlink containment checks, secret scanning, and byte-budget enforcement. Memory is strictly private to one Companion instance — never shared across Companions or Workbench Agents, and never polluted with inline HTML comments or backend substring indices (recalled natively via L0 `MEMORY.md` injection + Agentic Search). [Private memory](../../docs/en/product/companion-memory.md) uses contextual judgment for preferences. The library checks credentials, pinned edits and large deletions without inferring contradictions from word overlap.
- **Entry**: `src/index.ts`
- **Workspace dependencies**: `@ramulus/core`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
