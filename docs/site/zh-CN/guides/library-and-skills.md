---
title: Library、Skills（ramulus-env）、MCP 与 Hooks
description: 为已注册的 Agent 分配可复用资源，预览会话设置并管理原生配置。
section: guides
order: 3
---

# Library、Skills（`ramulus-env`）、MCP 与 Hooks

[English](../../en/guides/library-and-skills.md)

在 **Library（资产库）** 中选择全局或某个工作区，然后点击资源旁的 Agent 图标。打开计数按钮可以按名称搜索、查看兼容性或选择账号配置。**全选**会作用于该资源的可用目标。

点击 **全部 Agent**，选择一个 Agent 或账号。搜索只会缩小候选名单。选择后，资源行的开关控制这个目标。开启 **显示未分配资源** 可以添加其他资源。共享目录或所属 Agent 提供的资源会标明来源，关闭直接分配后可能仍然可用。

打开 **生效预览** 可以临时切换 Agent 和工作区，关闭后列表的筛选保持不变。**复制库内指令** 只复制当前分配的指令，**复制文件全文** 则保留磁盘上的完整原文。对比时仅核对文件中由 Ramulus 管理的部分。文件里可能包含其他来源的内容，实际加载情况取决于 Agent。

如果共用同一个项目文件的 Agent 需要不同的指令，请在 **冲突与备份** 中调整分配或保留本机配置。覆盖本地改动前需要确认并备份。手动写入或恢复备份后的项目指令文件由本机管理，可在工作区单独恢复自动写入。

默认只写入当前检出目录。可以选择同时写入同仓库中尚未注册的工作树。关闭后会撤回未被修改的托管指令区块，其他资源保留已有副本并停止更新。已注册的工作区始终使用各自的设置。

点击 **批量分配** 处理当前结果，或用 **多选** 跨搜索挑选资源。按住 Shift 点击可选择连续多项。全选和反选只作用于匹配项。点击已选数量可以查看全部选择，包括筛选外的资源。切换工作区或 Agent 会清空选择。

在分配面板选择 Agent，核对各自要更改的资源。**恢复继承** 会移除工作区单独设置。重新启用的 Hook 需要逐项确认。通过 **更多操作** 可全局暂停资源、仅本机关闭、调整技能分组、导出或移除所选项。每批最多处理 200 项。遇到失败时，请核对剩余项目后继续。

分组标题分别显示完整覆盖和部分覆盖的 Agent 数。点击摘要可补齐或移除分配。改名和解散分组会包含隐藏和暂停的成员。多选 MCP 时可点击 **体检**，直接查看每项结果。异常项可单独重试，需要登录的项目应先授权。选择 **复制为项目配置** 可按目标 Agent 的原生格式预览已保存的服务，查看需要补充的变量及因安全或兼容性跳过的条目。此操作不写入项目文件。

点击 Skill 即可阅读渲染后的文件，选择 **编辑** 修改内容。从 **生效预览** 进入资源详情可查看版本和来源，返回后仍在原列表。创建指令集不会自动切换。确认切换前先核对受影响的 Agent 和文件。集合已保存时，文件可能仍在等待写入。

在技能或 MCP 分类下展开 **发现**，最多可预览六条市场结果。点击 **打开市场** 或在搜索框中按回车，即可沿用当前分类和搜索词继续浏览。点击 **已在库中** 可在资源列表中定位该条目。

新建和市场安装会沿用当前工作区和所选目标。没有选择 Agent 时，技能和 MCP 默认仅加入库中。全局安装时可以另外选择与 Companion 共享。插件需要明确选择全局目标。

遇到同名但内容不同的本机技能，点击 **对比本机版本** 查看差异文件。可以保留原件，或另存为不带任何分配的库副本。批量导入会跳过这些版本。

要让某条资源仅供一个账号配置使用，只勾选该账号配置。父 Agent 上已有的分配仍会生效。Host 在该配置的新会话中私下暂存额外资源。启动前可使用**生效预览**查看预计配置。

## 零安装 `ramulus-env` 与用户 `ramulus-skills` 双路由隔离

在 Ramulus 内启动的每个 Agent 默认通过两套严格隔离的机制获得环境感知：

1. **L0 环境引导 + 常驻 `ramulus-env` 系统技能路由器** — 注入一段紧凑的环境头（默认上限 350 个估算 token，Companion 主会话上限 700 个），并将全部内置 Ramulus 能力技能（`ramulus-browser`、`ramulus-computer`、`ramulus-worktree`、`ramulus-orchestration`、`ramulus-spec`、`ramulus-plans`、`ramulus-history`、`ramulus-genui` 等）折叠进单一顶层索引技能 `ramulus-env`，保持 `O(1)` 恒定提示词开销且不污染 `/` 命令面板。
2. **可选用户 `ramulus-skills` 路由器** — 与内置技能彻底分桶，确保内置能力绝不会挤占用户自定义技能的描述额度（例如 Codex 的 1024 字节描述限制）。

## 编写自包含 Skill

一个可移植的 Skill 目录包含入口 `SKILL.md` 及按需读取的 `references/*.md`：

```text
my-review-skill/
├── SKILL.md           # 触发条件描述、核心步骤与引用指针
└── references/
    └── checklist.md   # 按需渐进加载的详细清单
```

每个执行器都会诚实上报其技能注入方式（`native-root`、`native-flag`、`isolated-home`、`native-config`、`prompt-fallback` 或 `builtin`）。也可通过 CLI 管理共享位置与链接方式：

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## 统一 MCP 服务器与 MCP Router

在 Library 中一次配置 stdio、Streamable HTTP 或传统 SSE 类型的 MCP 服务器，并直接引用 SecretVault 凭据 ID，避免明文令牌散落各处：

```sh
# 添加指定作用域的 MCP 服务器
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# 开启 MCP Router（按需连接或 Code Mode）
pnpm ramulus library mcp router --on --code-mode
```

## 原生 Hooks 与配置文件

- **原生 Hooks**：配置 `PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop`、`SessionStart`、`PermissionRequest`、`AfterAgent` 等命令钩子，自动映射到支持原生 Hook 的执行器（Codex、Claude Code、Gemini CLI、Grok Build、Antigravity 和 Factory Droid）。Hook 治理权限始终保留在人类操作者手里。
- 在 **更多操作 → 原生配置** 中管理自动写入、冲突和备份。已安装的内置 Agent 默认开启自动写入，分配资源可能写入 Agent 主目录和项目文件。若只想注入会话，请在分配前关闭 **自动写入原生配置**。写入记录表示曾经完成文件操作，请检查是否有冲突，必要时重启 Agent。
- **斜杠命令**和**原生规则**会为兼容的 Agent 写入文件。保存前请核对作用域、路径筛选和参数。**环境变量**可将 Host 上名为 `RAMULUS_EXPORT_…` 的非敏感变量绑定到指定启动环境中的变量名。密钥应存入保险库。
- **Profiles & Suites**：把指令、技能、MCP 和开场提示词打包为可复用的角色与套装，支持通过 `ramulus library project export` 导出分享。
