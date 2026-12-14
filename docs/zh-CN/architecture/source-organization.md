# 源码组织

[English](../../en/architecture/source-organization.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md)

```text
ramulus/
├── apps/                  # 可运行的入口
│   ├── cli/               # ramulus CLI，本地与远程 Host 操作
│   ├── host/              # Host 服务：授权、事务、执行组合、持久化
│   ├── desktop/           # Electron Desktop
│   ├── mobile/            # Capacitor iOS/Android
│   ├── web/               # 浏览器 Web/H5
│   └── relay/             # Relay 服务入口
├── packages/              # 可复用的工作区包
│   ├── core/              # 纯领域规则、契约 schema、身份/归属模型
│   ├── client/            # Client SDK：HTTP/SSE、命令、读模型、投影
│   ├── engine/            # 内置 Agent Harness（当前已从产品表面断开，仅在仓库内保留）
│   ├── agents/            # 外部 Agent 适配器、协议、原生会话
│   ├── workbench-ui/      # Desktop/Mobile/Web 共享的 React Workbench
│   ├── profile/           # Skill/Profile/Suite 格式与加载
│   ├── spec/              # Spec 文档与变更工作流
│   ├── extensions/        # 扩展声明、能力词汇表
│   ├── mcp-client/        # MCP 客户端传输与能力
│   ├── documents/         # 文档解析、索引、展示支持
│   ├── relay-transport/   # Relay 载体、Noise 通道、HTTP 分帧
│   ├── companion/         # Companion 共享逻辑
│   ├── host-service/      # 本机 Host 守护进程、独占租约、规范目录布局与构建/崩溃恢复
│   └── i18n/              # 语言区域协商、ICU 运行时、文案目录
├── builtins/              # 统一内置能力目录：Skills、Profiles、Suites、L3 Help 专题与原生桥接辅助工具
├── native/                # 原生系统工作区（MIT 许可）
│   └── computer/          # Ramulus Computer Rust 工作区（基于 trycua/cua MIT libs/cua-driver/rust 独立 Fork：StreamEngine、三端后端、Overlay、守护进程/CLI）
├── lint/                  # 自定义 Biome GritQL 架构 lint 规则（如 platform-io-boundary.grit）
├── scripts/               # 构建、检查、打包、测试、验证脚本
├── docs/{en,zh-CN}/       # 文档
├── design/                # 产品视觉、品牌与 Agent 素材
└── fixtures/              # 测试夹具
```

所有包都以 `@ramulus/<name>` 的名称发布在工作区内。

## 允许的工作区依赖

在各自的 `package.json` 中声明；本表与之保持一致。

| 包 | 可依赖 |
| --- | --- |
| `core`、`host-service`、`i18n`、`relay-transport` | — |
| `agents`、`documents`、`extensions`、`mcp-client`、`companion`、`profile` | `core` |
| `spec` | `core`、`documents` |
| `engine` | `core`、`mcp-client` |
| `client` | `core`、`relay-transport` |
| `workbench-ui` | `core`、`client`、`host-service`、`i18n`、`companion` |
| `host` | `core`、`client`、`agents`、`profile`、`spec`、`extensions`、`mcp-client`、`documents`、`companion`、`relay-transport`、`host-service`、`i18n` |
| `cli` | `core`、`client`、`host-service`、`profile`、`i18n` |
| `desktop` | `core`、`client`、`host-service`、`workbench-ui`、`i18n` |
| `mobile`、`web` | `core`、`client`、`workbench-ui`、`i18n` |
| `relay` | `relay-transport` |

修改依赖时，需同时修改本表和 `package.json`。[分层](layering.md)

## 包与目录 README

- **应用（Apps）：** [cli](../../../apps/cli/README.zh-CN.md) · [host](../../../apps/host/README.zh-CN.md) · [desktop](../../../apps/desktop/README.zh-CN.md) · [mobile](../../../apps/mobile/README.zh-CN.md) · [web](../../../apps/web/README.zh-CN.md) · [relay](../../../apps/relay/README.zh-CN.md)
- **工作区包（Packages）：** [core](../../../packages/core/README.zh-CN.md) · [client](../../../packages/client/README.zh-CN.md) · [engine](../../../packages/engine/README.zh-CN.md) · [agents](../../../packages/agents/README.zh-CN.md) · [workbench-ui](../../../packages/workbench-ui/README.zh-CN.md) · [profile](../../../packages/profile/README.zh-CN.md) · [spec](../../../packages/spec/README.zh-CN.md) · [extensions](../../../packages/extensions/README.zh-CN.md) · [mcp-client](../../../packages/mcp-client/README.zh-CN.md) · [documents](../../../packages/documents/README.zh-CN.md) · [relay-transport](../../../packages/relay-transport/README.zh-CN.md) · [companion](../../../packages/companion/README.zh-CN.md) · [host-service](../../../packages/host-service/README.zh-CN.md) · [i18n](../../../packages/i18n/README.zh-CN.md)
- **支撑目录：** [builtins](../../../builtins/README.zh-CN.md) · [native/computer](../../../native/computer/README.zh-CN.md) · [scripts](../../../scripts/README.zh-CN.md) · [fixtures](../../../fixtures/README.zh-CN.md)

## 包入口

每个包以 `src/index.ts`（或 `src/index.tsx`）作为公开入口，并按需导出精细子路径（如 `@ramulus/i18n/runtime` 与 `@ramulus/host-service/paths`）。每个应用以 `src/main.ts` 作为入口（`apps/web` 使用 `src/main.tsx`，`apps/desktop` 使用 `src/main/index.ts`）。内部结构随需要它的代码一起添加，并在包的 README 中说明。
