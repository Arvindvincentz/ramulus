# Source organization

[简体中文](../../zh-CN/architecture/source-organization.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md)

```text
ramulus/
├── apps/                  # Runnable entries
│   ├── cli/               # ramulus CLI for local and remote Host operations
│   ├── host/              # Host service: authorization, transactions, execution composition, persistence
│   ├── desktop/           # Electron Desktop
│   ├── mobile/            # Capacitor iOS/Android
│   ├── web/               # Browser Web/H5
│   └── relay/             # Relay service entry
├── packages/              # Reusable workspace packages
│   ├── core/              # Pure domain rules, contract schemas, identity/ownership model
│   ├── client/            # Client SDK: HTTP/SSE, commands, read models, projections
│   ├── engine/            # Built-in Agent harness (currently disconnected from product surfaces; preserved in-repo)
│   ├── agents/            # External Agent adapters, protocols, native sessions
│   ├── workbench-ui/      # Shared React Workbench for Desktop/Mobile/Web
│   ├── profile/           # Skill/Profile/Suite format and loading
│   ├── spec/              # Spec document and change workflow
│   ├── extensions/        # Extension declarations, capability vocabulary
│   ├── mcp-client/        # MCP client transport and capabilities
│   ├── documents/         # Document parsing, indexing, presentation support
│   ├── relay-transport/   # Relay carrier, Noise channel, HTTP framing
│   ├── companion/         # Companion shared logic
│   ├── host-service/      # Local Host supervisor, exclusive leases, canonical paths, build/crash recovery
│   └── i18n/              # Locale negotiation, ICU runtime, catalogs
├── builtins/              # Unified built-in Skills, Profiles, Suites, L3 Help Topics, and native helper bridges
├── native/                # Native system workspaces (MIT-licensed)
│   └── computer/          # Ramulus Computer Rust workspace (MIT fork of trycua/cua libs/cua-driver/rust: StreamEngine, OS backends, overlay, daemon/CLI)
├── lint/                  # Custom Biome GritQL architecture lint rules (e.g. platform-io-boundary.grit)
├── scripts/               # Build, check, package, test, verification scripts
├── docs/{en,zh-CN}/       # Documentation
├── design/                # Product visuals, brand and Agent assets
└── fixtures/              # Test fixtures
```

All packages are published inside the workspace as `@ramulus/<name>`.

## Allowed workspace dependencies

Declared in each `package.json`; this table mirrors them.

| Package | May depend on |
| --- | --- |
| `core`, `host-service`, `i18n`, `relay-transport` | — |
| `agents`, `documents`, `extensions`, `mcp-client`, `companion`, `profile` | `core` |
| `spec` | `core`, `documents` |
| `engine` | `core`, `mcp-client` |
| `client` | `core`, `relay-transport` |
| `workbench-ui` | `core`, `client`, `host-service`, `i18n`, `companion` |
| `host` | `core`, `client`, `agents`, `profile`, `spec`, `extensions`, `mcp-client`, `documents`, `companion`, `relay-transport`, `host-service`, `i18n` |
| `cli` | `core`, `client`, `host-service`, `profile`, `i18n` |
| `desktop` | `core`, `client`, `host-service`, `workbench-ui`, `i18n` |
| `mobile`, `web` | `core`, `client`, `workbench-ui`, `i18n` |
| `relay` | `relay-transport` |

Change a dependency here and in the `package.json` together. [Layering](layering.md)

## Package and directory READMEs

- **Apps:** [cli](../../../apps/cli/README.md) · [host](../../../apps/host/README.md) · [desktop](../../../apps/desktop/README.md) · [mobile](../../../apps/mobile/README.md) · [web](../../../apps/web/README.md) · [relay](../../../apps/relay/README.md)
- **Packages:** [core](../../../packages/core/README.md) · [client](../../../packages/client/README.md) · [engine](../../../packages/engine/README.md) · [agents](../../../packages/agents/README.md) · [workbench-ui](../../../packages/workbench-ui/README.md) · [profile](../../../packages/profile/README.md) · [spec](../../../packages/spec/README.md) · [extensions](../../../packages/extensions/README.md) · [mcp-client](../../../packages/mcp-client/README.md) · [documents](../../../packages/documents/README.md) · [relay-transport](../../../packages/relay-transport/README.md) · [companion](../../../packages/companion/README.md) · [host-service](../../../packages/host-service/README.md) · [i18n](../../../packages/i18n/README.md)
- **Support directories:** [builtins](../../../builtins/README.md) · [native/computer](../../../native/computer/README.md) · [scripts](../../../scripts/README.md) · [fixtures](../../../fixtures/README.md)

## Package entries

Each package has `src/index.ts` (or `src/index.tsx`) as its public entry, with focused subpath exports where needed (such as `@ramulus/i18n/runtime` and `@ramulus/host-service/paths`). Each app uses `src/main.ts` (`apps/web` uses `src/main.tsx`, and `apps/desktop` uses `src/main/index.ts`). Internal structure is added with the code that needs it and described in the package README.
