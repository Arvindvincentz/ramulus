# 工具链

[English](../../en/engineering/toolchain.md) · [文档](../index.md) · [国际化架构](i18n.md)

确切版本锁定在 [pnpm-workspace.yaml](../../../pnpm-workspace.yaml) 的 `catalog` 中。包在其代码开始使用某个依赖时，用 `"<dep>": "catalog:"` 引用该锁定版本。

| 领域 | 技术 |
| --- | --- |
| 语言 | TypeScript / TSX，ESM |
| 运行时 | Node.js 24.22.x，锁定为 24.22.2 |
| 包管理器 | pnpm 10.28.1 |
| Monorepo | pnpm workspaces + Turbo 2.11.8 |
| 类型系统 | TypeScript 6.0.3；工作区类型检查使用 tsrs TypeScript 7 beta（`7.1.0-beta.tsrs5`） |
| 构建 | Vite 7.3.8、electron-vite 5.0.0、esbuild 0.28.2 |
| Lint / 格式化 / 死代码 | Biome 2.6.4（含 `lint/` 下的 GritQL 插件、按作用域显式启用的 React/Test domain 与类型感知规则）+ Knip 6.51.1 |
| 测试 | Vitest 4.1.12、happy-dom 21.0.4、`@testing-library/react` 16.3.3、`node:test`、生产组件 fixture |
| Schema / 校验 | zod 4.6.7 |
| Host 服务 | Hono 4.13.16 + `@hono/node-server` 2.1.8 |
| 本地持久化 | SQLite，基于 `better-sqlite3` 13.0.3 |
| 客户端通信 | 通过共享 Client SDK 使用 HTTP/SSE；Relay 与媒体传输采用 `@libp2p/*` Noise、`ws` 8.23.1、`werift` 0.29.2 |
| Agent 协议 | `@agentclientprotocol/sdk` 2.0.1（ACP v1）；Codex app-server JSON-RPC、Claude Code stream-json 和 Pi RPC 直接对接 |
| 前端 | React 19.3.0、React DOM 19.3.0 |
| UI 样式 | 工作台设计变量与 CSS、共享 React 控件、内置 Fontsource 可变字体与图标素材 |
| 状态 / 列表 | Zustand 5.1.0、`@tanstack/react-virtual` 3.14.26 |
| 终端 UI | `@xterm/xterm` 6.0.0（含 fit/search/unicode11/web-links/webgl 插件）与 `node-pty` 1.1.0 |
| 文档 / 媒体 / GenUI | `marked` 18.2.0、`dompurify` 3.5.0、`@tiptap/core` 3.31.3、CodeMirror 6、`mermaid` 12.4.1、`chart.js` 4.6.2、`d3` 7.9.2、`three` 0.187.0、`katex` 0.19.1、`pdfjs-dist` 6.5.438、`mammoth` 1.13.0、`read-excel-file` 9.3.20、`papaparse` 5.7.1、`fflate` 0.8.3 |
| i18n | `i18next` 27.1.2、`i18next-icu` 2.7.0、`intl-messageformat` 12.1.5，经 `@ramulus/i18n` 统一封装（[国际化架构](i18n.md)） |
| Desktop | Electron 45.7.0（`apps/desktop`） |
| Mobile | Capacitor 8.6.0（`apps/mobile` 中的 `@capacitor/core`、`@capacitor/ios`、`@capacitor/android` 与原生插件） |
| Web / H5 | 共享 Workbench 的 Vite 浏览器 / PWA 构建（`apps/web`） |
| 原生电脑控制驱动 | `native/computer` 下的 Rust 工作区（基于 [`trycua/cua`](https://github.com/trycua/cua) `libs/cua-driver/rust` 独立 Fork 的 MIT 三端后端、StreamEngine、Overlay 与守护进程/CLI） |

根目录与所有工作区包的外部依赖必须通过 `"catalog:"` 引用（由 `pnpm lint:arch` 强制校验），确保整个 monorepo 中每个外部依赖只有一个锁定版本。共享 Workbench 使用自有样式入口而非 Tailwind CSS，`@ramulus/i18n` 将 `i18next` + `i18next-icu` + `intl-messageformat` 与 `packages/workbench-ui/src/i18n.tsx` 中的轻量 React Hook 搭配使用，`@ramulus/mcp-client` 直接实现 MCP 传输协议。

## 根目录脚本

| 脚本 | 运行内容 |
| --- | --- |
| `pnpm doctor:dev` | 本地环境与可选工具链体检（Node、pnpm、Git、Rust/nextest、Chrome、Android SDK、Xcode simctl） |
| `pnpm build` | `turbo run build`（Desktop、Mobile 与 Web/H5） |
| `pnpm typecheck` | `turbo run typecheck`（每个包：`tsrs -p tsconfig.json --noEmit`） |
| `pnpm test` | `turbo run test`（有测试套件的包运行 `vitest run`；`@ramulus/host` 与 `@ramulus/workbench-ui` 另提供 `test:unit`、`test:integration` / `test:heavy` 与 `test:related`） |
| `pnpm lint` / `format` / `format:check` | Biome 代码检查与格式化 |
| `pnpm check:fast` | 改动文件快速 Biome（`biome.fast.json`，约 0.3s）+ 架构边界检查（`lint:arch`） |
| `pnpm check` / `check:ci` / `check:changed` / `check:staged` | 全仓零警告类型感知 Biome（`--error-on-warnings`）、工作区架构与依赖边界检查（`lint:arch`）及 Knip 死代码/依赖审计（`lint:deadcode`） |
| `pnpm lint:arch` / `lint:deadcode` | 架构与 catalog 边界检查，以及基于 Knip 的跨文件死代码/未使用依赖审计 |
| `pnpm computer:build` / `computer:test` / `computer:check-licenses` | 构建 `ramulus-computer` Rust 二进制、基于 `cargo metadata` 与 `cargo-nextest` 运行定向（`--changed` / `-p`）或全本平台（`--ci`）Rust 测试并审计 crate 许可证 |
| `pnpm verify:local` / `pnpm verify:remote plan` | 轻量反馈与影响预览，远程调度及收集产物需已登录的 GitHub CLI。参见[验证](verification.md)。 |

## 类型检查与构建

- **tsrs**（`7.1.0-beta.tsrs5`，TypeScript 7 beta 的 Rust 移植版）运行每个包的 `typecheck`。TypeScript 6.0.3 仍然保留安装，供编辑器工具和需要 `typescript` API 的库使用。
- **库导出源码。** 工作区包是私有的，导出 `src/index.ts`（及按需导出的子路径如 `@ramulus/i18n/runtime`）；它们没有 `dist/`，也没有声明文件构建。只有当某个包需要发布时才添加 `build:types`。
- **桌面端、移动端与 Web/H5 打包共享工作台。** Web/H5 与 Mobile 使用 Vite（Mobile 配合 Capacitor CLI 8.7.1 同步 iOS/Android 原生工程），桌面端使用 electron-vite。开发环境中的 Host 与 CLI 由 Node 直接运行 TypeScript 源码。
