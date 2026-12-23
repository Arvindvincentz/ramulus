# Ramulus

[English](README.md) · [官网](https://ramulus.dev/zh-CN/) · [文档](https://ramulus.dev/zh-CN/docs/) · [在线演示](https://ramulus.app/?demo=1) · [下载](https://ramulus.dev/zh-CN/download/) · [开始使用](#开始使用)

Ramulus 是一个本地优先、完全开源的编程工作台，用于管理工作区和编排多个编程 Agent。

- **多端互通**　桌面端、手机和平板（iOS、Android）及浏览器连接同一台 Host，访问相同的项目、对话和运行中的任务。
- **核心能力对等**　各端都能启动和调度 Agent、操作文件、运行命令、审阅 Git 差异和处理审批。
- **本地运行**　项目文件、终端和 Agent 都在 Host 上。切换设备或关闭客户端窗口不影响正在运行的任务。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-connected-obsidian.webp" />
    <img src="design/assets/brand/ramulus-connected-alabaster.webp" alt="同一工作区里，笔记本电脑显示新建 Agent 页面，平板和手机显示代码改动和测试结果。" width="100%" />
  </picture>
</p>

## 多 Agent 编排

- **递归委派**　Agent 可以拆分任务并委派给子 Agent。子 Agent 可继续分工，权限受上级限制。
- **依赖调度**　在编排图谱中连接任务节点，设置依赖关系。无依赖的任务可并行执行，下游任务等待前置条件满足。点击节点可查看对应对话。
- **并行开发**　任务可分配到不同工作区。多个 Agent 同时修改同一仓库时，可以用独立的 Git 工作树隔离改动。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-branches-obsidian.webp" />
    <img src="design/assets/brand/ramulus-branches-alabaster.webp" alt="五个工作区协作发版。Codex 统筹，Gemini CLI 写发布说明，Claude Code 把桌面端测试交给 Copilot CLI，把移动端测试交给 OpenCode。" width="100%" />
  </picture>
</p>

[任务编排与依赖关系](docs/site/zh-CN/guides/orchestration.md) · [定时任务](apps/host/README.zh-CN.md#任务调度)

## 项目树与分屏

- **左侧项目树**　按项目列出工作区和 Git 工作树。展开 Agent，可以看到它的子 Agent、浏览器会话和终端。
- **多窗格**　桌面、平板和宽屏浏览器支持横向、纵向拆分。标签页可在窗格间拖动，对话、代码差异、终端和网页预览可同时显示。
- **手机双窗格**　竖屏上下排列。横屏宽度足够时左右并排，可以一边查看对话，一边核对改动。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-panes-obsidian.webp" />
    <img src="design/assets/brand/ramulus-panes-alabaster.webp" alt="左侧项目树展开限流功能的工作树、Agent、浏览器和终端。右侧分屏显示对话、代码差异和测试输出。" width="100%" />
  </picture>
</p>

[工作区与 Git 工作树](docs/site/zh-CN/guides/workbench-and-worktrees.md) · [各端布局](docs/zh-CN/architecture/clients.md)

## 原生接入与扩展管理

- **Agent 接入**　原生支持 Codex、Claude Code、Gemini CLI 等 21 款以上的编程 Agent，也支持自定义 ACP Agent。通过各自的 CLI 和协议接入，沿用已有账号、订阅和审批流程。
- **内置扩展**　内置技能和命令行工具默认从会话私有目录加载，不写入用户仓库或 Agent 全局配置。
- **资源库**　技能、MCP 服务器和指令可按工作区、Agent 或全局范围分配。
- **配置写入**　原生同步默认开启，会把托管条目写入相应的配置文件。支持预览分配结果、检查冲突、恢复备份和关闭同步。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-agents-obsidian.webp" />
    <img src="design/assets/brand/ramulus-agents-alabaster.webp" alt="六款 Agent 接入 Ramulus。测试工作区把发布清单、问题跟踪工具和项目指令分别分配给不同的 Agent。" width="100%" />
  </picture>
</p>

[原生接入](docs/zh-CN/architecture/agent-integration.md) · [资源库与配置同步](docs/site/zh-CN/guides/library-and-skills.md)

## 浏览器、Computer Use 与生成式界面

- **Browser Use**　Agent 可以打开网页、检查页面元素和操作本地开发服务器上的应用。浏览器会话可从项目树打开。
- **Computer Use**　Agent 可以操作已授权的桌面窗口。用户可实时查看、接管或停止操作。
- **GenUI**　对话中可直接显示交互式图表、对比表和表单。卡片在沙箱内运行，图中示例为不同负载下的延迟对比。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-computer-genui-obsidian.webp" />
    <img src="design/assets/brand/ramulus-computer-genui-alabaster.webp" alt="电脑操作演示旁的 GenUI 卡片展示了示例测试结果，可以选择负载、比较延迟。" width="100%" />
  </picture>
</p>

[浏览器与电脑操作](docs/site/zh-CN/guides/browser-and-computer.md) · [工作台与 GenUI](packages/workbench-ui/README.zh-CN.md)

## 开源与自部署

- Host、客户端和中继服务采用 [Apache 2.0](LICENSE) 许可证，原生电脑操作驱动采用 [MIT](native/computer/LICENSE.md) 许可证。
- 支持通过局域网、Tailscale 或[自建端到端加密中继](docs/site/zh-CN/guides/multi-host-and-relay.md)连接多台 Host。

## 开始使用

[桌面版](https://ramulus.dev/zh-CN/download/)自带 Host 和 CLI。也可以在项目所在的电脑上用 npm 启动，需要 Node.js 24.x（最低 24.22.2）和 `tar`。

```sh
npx --yes --ignore-scripts ramulus-ai
```

- Host 在前台运行时，请保留终端窗口。
- 安装本地 PWA 时，在「设置 → 通用」里选择「安装 Ramulus」。
- 其他设备可打开 [ramulus.app](https://ramulus.app)，选择「配对电脑」，通过 Host 发出的邀请连接。

Linux 服务器可按[引导安装与配对](scripts/npm/host/README.zh-CN.md#引导安装与配对)选择完整工作站或轻量开发服务器，再配对手机、桌面端或网页版。

[从网页版连接电脑](scripts/npm/README.zh-CN.md#从-ramulusapp-连接本机) · [安装 PWA 与后台运行](scripts/npm/README.zh-CN.md#把工作台安装为-pwa) · [无头 Linux](https://ramulus.dev/zh-CN/download/#portable-linux) · [从源码启动](#本地开发)

## 状态

Ramulus 正在持续开发中。各客户端和 Agent 的支持范围见[第一阶段说明](docs/zh-CN/product/phase-1.md)。仓库仍保留 `packages/engine` 内置执行器，当前产品没有接入该执行器。

桌面端关闭窗口后，Host 仍可继续运行。定时计划和运行记录保存在执行任务的 Host 上。[Host 连接](docs/zh-CN/architecture/clients.md#desktop-与-cli-的-host-连接) · [任务调度](apps/host/README.zh-CN.md#任务调度)

Ramulus 是由多位维护者和社区共同长期维护的开源项目。欢迎[参与贡献](CONTRIBUTING.md)。我们优先保持已发布接口、配置和数据的兼容性，破坏性变更需要说明影响、迁移方法和恢复步骤。自 `v17` 起，Host 对本机 `host.db` 逐版本向前迁移，并保留与 WAL 一致的滚动备份。

## 本地开发

使用 Node 24.22.2 和 pnpm 10.28.1。

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus
pnpm install --frozen-lockfile
pnpm dev
```

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 打开桌面端并连接本机 Host。没有运行中的 Host 时，桌面端会自动启动它（开发态支持进程内 HTTP/命令热替换）。 |
| `pnpm dev:all` | 同时启动两级热重载 Host 与桌面端（加 `--web` 启动 Web/H5，加 `--takeover` 接管空闲的托管 Host）。 |
| `pnpm host` | 在前台启动 Host。 |
| `pnpm dev:host` | 以两级热重载启动 Host（L1 路由/命令进程内热替换 + L2 优雅重启与执行器预热缓存）。 |
| `pnpm dev:web` | 启动支持热更新的 Web/H5 开发服务器。另开终端启动 Host。 |
| `pnpm start:web` | 构建 Web/H5 并启动提供页面的 Host。随后运行 `pnpm ramulus host pair`，在浏览器打开一次性配对链接。 |
| `pnpm build` | 使用本地构建缓存构建 Desktop 和 Web/H5。 |
| `pnpm ramulus status` | 查看正在运行的 Host。 |

默认数据目录与监听选项见 [Host README](apps/host/README.zh-CN.md)。

### 从开发到发版

1. 用 `pnpm verify:local` 快速检查，查看 `pnpm verify:remote plan`，按[验证指南](docs/zh-CN/engineering/verification.md#日常流程)审查 CI 证据并补验。
2. 推送任务分支，向 `main`（热修向 `release/*`）提交 PR 以启动 [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml)。合并前同步最新目标分支、解决审查对话并等待 `CI gate` 通过。详见 [CI 覆盖范围与合并规则](docs/zh-CN/engineering/verification.md#ci-覆盖范围)。
3. 准备发版时，按[公开发布检查](docs/zh-CN/engineering/publication.md)和[发版指南](docs/zh-CN/engineering/releases.md)操作。维护者用 `pnpm release plan beta` 或 `pnpm release plan stable` 预览版本。Actions 将统一版本列车（`vX.Y.Z`：桌面端、5 平台 Host、便携 Linux 与 5 个 npm 包）构建并附带 SLSA 来源证明上传至 GitHub Draft Release；人工审核后点击 **Publish release** 自动锁定不可变发布、经 OIDC 发布 npm 并同步 `releases.ramulus.dev/channels.json` 与官网。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [apps/](apps) | 可运行的入口：`host`、`cli`、`desktop`、`mobile`、`web`、`relay` |
| [packages/](packages) | 可复用的工作区包 |
| [builtins/](builtins) | 内置自包含 Skill、Profile、Suite、主题文档与原生桥接辅助工具 |
| [native/](native) | MIT 全平台原生驱动（基于 [`trycua/cua`](https://github.com/trycua/cua) 独立 Fork 演化的 Rust `computer` 驱动与平台辅助模块） |
| [docs/](docs) | 面向官网用户的多语言文档（`site/`）与面向开发者/Agent 的工程架构文档（`en/`、`zh-CN/`） |
| [design/](design) | 产品视觉、品牌与 Agent 素材 |
| [scripts/](scripts) | 仓库的构建、检查、打包、测试和验证脚本 |
| [lint/](lint) | 自定义 Biome GritQL 架构 lint 规则 |
| [fixtures/](fixtures) | 共享的测试夹具 |

各个包的说明见[源码组织](docs/zh-CN/architecture/source-organization.md)。

## 社区与安全

- [提问与讨论](https://github.com/ramulus-ai/ramulus/discussions) · [报告缺陷](https://github.com/ramulus-ai/ramulus/issues/new/choose)
- [官方网站（`ramulus.dev`）](https://ramulus.dev/zh-CN/) · [在线用户文档](https://ramulus.dev/zh-CN/docs/) · [即开即用 Web / PWA（`ramulus.app`）](https://ramulus.app) · [Ramulus Cloud](https://ramulus.dev/zh-CN/cloud/)
- [开发者与架构文档](docs/zh-CN/index.md) · [架构](ARCHITECTURE.zh-CN.md) · [设计](DESIGN.zh-CN.md) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md)
- [安全策略](SECURITY.md) — 请通过私密通道上报安全漏洞，勿在公开 Issue 中披露
- [品牌政策](TRADEMARKS.md) · [独立发行](docs/zh-CN/engineering/publication.md#独立发行) — 欢迎商用和自托管。独立发行时请使用自己的品牌。

## 许可证

[Apache-2.0](LICENSE) · [`native/computer/`](native/computer) 原生驱动基于 [`trycua/cua`](https://github.com/trycua/cua)（`libs/cua-driver/rust`）独立 Fork 并保持 [MIT](THIRD_PARTY_NOTICES.md) 许可 · [第三方许可声明](THIRD_PARTY_NOTICES.md)
