# Toolchain

[简体中文](../../zh-CN/engineering/toolchain.md) · [Documentation](../index.md) · [Internationalization](i18n.md)

Exact versions are pinned in the `catalog` of [pnpm-workspace.yaml](../../../pnpm-workspace.yaml). A package references a pin with `"<dep>": "catalog:"` when its code starts using it.

| Area | Technology |
| --- | --- |
| Language | TypeScript / TSX, ESM |
| Runtime | Node.js 24.22.x, pinned to 24.22.2 |
| Package manager | pnpm 10.28.1 |
| Monorepo | pnpm workspaces + Turbo 2.11.8 |
| Type system | TypeScript 6.0.3; workspace type builds use the tsrs TypeScript 7 beta (`7.1.0-beta.tsrs5`) |
| Build | Vite 7.3.8, electron-vite 5.0.0, esbuild 0.28.2 |
| Lint / format / dead code | Biome 2.6.4 (with GritQL plugins in `lint/`, scoped React/Test domains, and type-aware rules) + Knip 6.51.1 |
| Tests | Vitest 4.1.12, happy-dom 21.0.4, `@testing-library/react` 16.3.3, `node:test`, production-component fixtures |
| Schema / validation | zod 4.6.7 |
| Host service | Hono 4.13.16 + `@hono/node-server` 2.1.8 |
| Local persistence | SQLite via `better-sqlite3` 13.0.3 |
| Client communication | HTTP/SSE through the shared Client SDK; Relay & media via `@libp2p/*` Noise, `ws` 8.23.1, `werift` 0.29.2 |
| Agent protocols | `@agentclientprotocol/sdk` 2.0.1 (ACP v1); Codex app-server JSON-RPC, Claude Code stream-json and Pi RPC spoken directly |
| Frontend | React 19.3.0, React DOM 19.3.0 |
| UI styling | Workbench design tokens and CSS, shared React controls, bundled Fontsource variable fonts and icon assets |
| State / lists | Zustand 5.1.0, `@tanstack/react-virtual` 3.14.26 |
| Terminal UI | `@xterm/xterm` 6.0.0 (+ fit/search/unicode11/web-links/webgl addons) and `node-pty` 1.1.0 |
| Documents / media / GenUI | `marked` 18.2.0, `dompurify` 3.5.0, `@tiptap/core` 3.31.3, CodeMirror 6, `mermaid` 12.4.1, `chart.js` 4.6.2, `d3` 7.9.2, `three` 0.187.0, `katex` 0.19.1, `pdfjs-dist` 6.5.438, `mammoth` 1.13.0, `read-excel-file` 9.3.20, `papaparse` 5.7.1, `fflate` 0.8.3 |
| i18n | `i18next` 27.1.2, `i18next-icu` 2.7.0, `intl-messageformat` 12.1.5 via `@ramulus/i18n` ([i18n architecture](i18n.md)) |
| Desktop | Electron 45.7.0 (`apps/desktop`) |
| Mobile | Capacitor 8.6.0 (`@capacitor/core`, `@capacitor/ios`, `@capacitor/android`, and native plugins in `apps/mobile`) |
| Web / H5 | Vite browser/PWA build of the shared Workbench (`apps/web`) |
| Native Computer driver | Rust workspace in `native/computer` (MIT fork of [`trycua/cua`](https://github.com/trycua/cua) `libs/cua-driver/rust`: OS backends, StreamEngine, overlay, daemon/CLI) |

Every external dependency across root and workspace manifests must reference `"catalog:"` (enforced by `pnpm lint:arch`), keeping one pinned version per dependency across the monorepo. The shared Workbench uses its own stylesheet entry rather than Tailwind CSS, `@ramulus/i18n` pairs `i18next` + `i18next-icu` + `intl-messageformat` with lightweight React hooks in `packages/workbench-ui/src/i18n.tsx`, and `@ramulus/mcp-client` implements MCP transport directly.

## Root scripts

| Script | Runs |
| --- | --- |
| `pnpm doctor:dev` | Local environment & optional toolchain readiness check (Node, pnpm, Git, Rust/nextest, Chrome, Android SDK, Xcode simctl) |
| `pnpm build` | `turbo run build` (Desktop, Mobile, and Web/H5) |
| `pnpm typecheck` | `turbo run typecheck` (each package: `tsrs -p tsconfig.json --noEmit`) |
| `pnpm test` | `turbo run test` (packages with suites: `vitest run`; `@ramulus/host` and `@ramulus/workbench-ui` also expose `test:unit`, `test:integration` / `test:heavy`, and `test:related`) |
| `pnpm lint` / `format` / `format:check` | Biome lint and formatting |
| `pnpm check:fast` | Fast changed-file Biome (`biome.fast.json`, ~0.3s) + workspace architecture audit (`lint:arch`) |
| `pnpm check` / `check:ci` / `check:changed` / `check:staged` | Full zero-warning type-aware Biome (`--error-on-warnings`), workspace architecture audit (`lint:arch`), and Knip dead-code/dependency audit (`lint:deadcode`) |
| `pnpm lint:arch` / `lint:deadcode` | Architecture & catalog boundary check and Knip cross-file dead-code / unused-dependency audit |
| `pnpm computer:build` / `computer:test` / `computer:check-licenses` | Build the `ramulus-computer` Rust binary, run scoped (`--changed` / `-p`) or full-OS (`--ci`) Rust tests via `cargo metadata` + `cargo-nextest`, and audit crate licenses |
| `pnpm verify:local` / `pnpm verify:remote plan` | Lightweight feedback and impact preview. Dispatch and collection require authenticated GitHub CLI. See [verification](verification.md). |

## Type checking and builds

- **tsrs** (`7.1.0-beta.tsrs5`, the TypeScript 7 beta Rust port) runs every package's `typecheck`. TypeScript 6.0.3 stays installed for editor tooling and libraries that need the `typescript` API.
- **Libraries export source.** Workspace packages are private and export `src/index.ts` (plus targeted subpath exports such as `@ramulus/i18n/runtime`); they have no `dist/` and no declaration build. `build:types` is added only if a package is ever published.
- **Desktop, Mobile, and Web/H5 bundle the shared Workbench.** Web/H5 and Mobile use Vite (with Capacitor CLI 8.7.1 syncing native iOS/Android projects), and Desktop uses electron-vite. The development Host and CLI run TypeScript source directly with Node.
