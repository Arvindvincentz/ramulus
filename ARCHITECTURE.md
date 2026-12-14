# Ramulus architecture

[简体中文](ARCHITECTURE.zh-CN.md) · [Product design](DESIGN.md) · [Documentation](docs/en/index.md)

## Runtime path

```mermaid
flowchart LR
    D["Electron Desktop"] --> UI["Shared React Workbench"]
    M["Capacitor Mobile"] --> UI
    W["Web / H5"] --> UI
    UI --> SDK["Client SDK"]
    CLI["CLI"] --> SDK
    SDK --> H["Host"]
    H --> A["Agents · external Agent adapters"]
```

```text
Electron Desktop / Capacitor Mobile / Web · H5
  → Shared React Workbench
  → Client SDK
  → Host

CLI
  → Client SDK
  → Host
```

The Host is the center of authorization, transactions, resource ownership and execution composition. Every client reaches it through the Client SDK; no client talks to the Host any other way. [Clients](docs/en/architecture/clients.md)

## Layers

```text
Core
  ← Client SDK
  ← CLI / Workbench UI / Desktop / Mobile / Web

Core
  ← Host use cases
  ← Agents
```

| Layer | Responsibility | Does not |
| --- | --- | --- |
| `core` | Pure rules, contract schemas, identity | Touch UI, Host, SQLite or provider sessions |
| `client` | Typed transport, projections, receipt matching | Perform authorized writes |
| `host` | Authorization, transactions, resource ownership, external effects | Render UI |
| `workbench-ui` | Presentation, interaction, drafts, focus/IME, reader lifecycle | Reach the Host except through the Client SDK |
| `desktop` / `mobile` / `web` / `cli` | Platform composition and entry points | Expose privileged capabilities to the renderer |

[Layering](docs/en/architecture/layering.md)

## Where a change belongs

| Responsibility | Package |
| --- | --- |
| Domain rules, contract schemas, identity and ownership model | [packages/core](packages/core) |
| Companion catalog, avatar packs, private memory rules, triggers and workspace files | [packages/companion](packages/companion) |
| Authorization, transactions, execution composition, persistence | [apps/host](apps/host) |
| Built-in executor harness *(currently disconnected from product surfaces; preserved in-repo)* | [packages/engine](packages/engine) |
| External Agent adapters, protocols, native sessions | [packages/agents](packages/agents) |
| HTTP/SSE, commands, read models, projections | [packages/client](packages/client) |
| Shared Desktop/Mobile/Web React workbench | [packages/workbench-ui](packages/workbench-ui) |
| Platform shells | [apps/desktop](apps/desktop), [apps/mobile](apps/mobile), [apps/web](apps/web), [apps/cli](apps/cli) |
| Relay | [apps/relay](apps/relay), [packages/relay-transport](packages/relay-transport) |

## Companion architecture

Companion (`Ramulus` by default, plus additional user-created Companions) is a long-lived personal AI partner running on top of native external Agent runtimes under Host authority:

- **Strictly private single-Companion Memory (hard invariant):** Each Companion owns a private three-tier Markdown store inside its own directory — `MEMORY.md` (`<= 4 KiB` hot index), `memory/<topic>.md` (`<= 16 KiB` topic files with YAML frontmatter `title`, `updated`, `pinned`, `expires`), and `memory/.archive/YYYY-MM.md`. Memory is **strictly private to that single Companion instance** and is never shared across other Companions or Workbench Agents. On session start/resume, L0 guidance delivers `MEMORY.md` directly while `AGENTS.md` guides the model to recall `memory/*.md` via native Agentic Search (`rg`/`grep`/file reads) with zero backend substring search or inline HTML metadata comments. Sidecar SQLite tables (`companion_memory_stats`, `companion_memory_runs`) record passive access heat, run deterministic hard-expiry sweeps, drive silent low-priority (`P4`) extraction, store atomic snapshot rollbacks, and surface only high-risk conflicts (`contradiction`, `pinned_edit`, `mass_delete`, `secret_rejected`) to the user.
- **Dual-plane output & split revisions:** Interactive `chat`/`cli` turns publish via `companion publish` or fall back safely to the final post-tool plain-text answer (`fallback_published`) without exposing thinking or tool stdout; background turns (`trigger`, `delegation`, `maintenance`) remain strictly governed by explicit `publish`/`silence`. Configuration changes split into `runtimeRevision` (hard native session reset) and `memoryRevision` (warm session preserved with compact external-edit delta hints).
- **Clear subsystem boundaries:** Reusable MCP servers, Skills, and Connectors belong strictly to the top-level **Library** (selected per Companion via bindings); user-facing scheduled jobs live in **Plans**, while reactive event/watch rules stay in Companion Triggers (`triggers/<slug>.yaml`); Companion-to-Companion Delegations and optional read-only `workspaceRef` Workers collaborate across Hosts under Host authority while Workbench tabs open directly in split panes without duplicating Agent sessions.

[Source organization](docs/en/architecture/source-organization.md) lists every package.
