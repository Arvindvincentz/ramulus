---
title: CLI 参考手册与自动化契约
description: 完整概览 Ramulus 的 34 组 CLI 命令家族、确定性 JSON 信封、0-6 退出码、Pinned Agent Mode 与 ramulus:// URI 规范。
section: reference
order: 1
---

# CLI 参考手册与自动化契约

[English](../../en/reference/cli.md)

**`ramulus` CLI**（`@ramulus/cli`）是构建在 `@ramulus/client` 之上的一等公民客户端，与桌面端、移动端和 Web/H5 共享同一套 Host HTTP/SSE 契约。它同时支持本地化的人类终端输出（`zh-CN` / `en`）与面向脚本和 Agent 自编排的严格确定性英文 JSON 输出。

## 先看摘要，需要时展开

```sh
ramulus status
ramulus worktree ps --since 1d
ramulus agent list --workspace current --limit 5
ramulus agent delegate --help --full
```

`worktree ps` 查询所选 Host 上同一仓库的工作树，默认最多显示 10 条。时间筛选基于工作区创建和未归档 Agent 更新，保留活跃或待处理的工作树。可在 `agent list` 和 `worktree ps` 使用 `--workspace branch:main` 选择唯一匹配的工作区。远程目标请显式指定工作区。

日常查看用文本，`--full` 展开详情。脚本默认的 `--json` 保持原有结果。对于声明 `summaryVersion: 2` 的命令，可用 `--json --output-version 2` 或进程变量 `RAMULUS_CLI_OUTPUT_VERSION=2` 请求摘要。确认响应中存在 `viewVersion: 2` 再读取摘要。新列表注意 `total`、`truncated` 和 `omittedAttention`。需要完整字段时使用 `--full --json`，未指定上限的旧列表恢复完整范围。文件、补丁和导出保持原格式。

执行写操作后保存原命令 ID。不要为了改变输出格式重复写入。查阅[任务跟踪](../guides/orchestration.md)了解不同 ID 的用途。

### 兼容说明

用 `ramulus commands agent --json` 查询当前版本支持哪些视图。在已绑定的会话中，`ramulus agent delegate "检查本次改动" --permission-mode read-only --wait` 可继承工作区和父 Agent。没有父 Agent 时需指定 `--executor`。套件要求角色时加上 `--profile`，并确认当前版本支持内联等待。脚本可用 `--output-version 1` 覆盖进程级摘要偏好。支持的列表可用 `-q` 取得 ID，接入管道前请核对范围。

未知选项现在返回退出码 2。没有绑定工作区时，用 `library target --global` 明确指定全局变更。`agent reports` 每次传入一个 ID，或按协调组过滤。用 `skills get <name>` 只读入口，`--ref <file.md>` 读取单篇参考，`--full` 阅读完整指南。

## 使用 npm 启动器

按[快速入门](../getting-started/quickstart.md#npm)安装后，将下文示例开头的 `ramulus` 换成 `ramulus-ai cli`。npm 上名为 `ramulus` 的包属于其他项目。

```sh
npm install -g --ignore-scripts ramulus-ai
```

在一个终端执行第一条命令，在另一个终端执行后两条。请勿分享配对链接。

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### 开发者工具

- 本地自动化 · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.zh-CN.md)
- 自行部署 · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.zh-CN.md)
- 自定义 ACP Agent · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.zh-CN.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.zh-CN.md)

## 四级帮助与机器自发现

所有命令均通过声明式 `CommandRegistry` 注册，随时可自检参数与 Schema：

```sh
ramulus --help                         # H0：顶层命令家族总览
ramulus <family> --help                # H1：查看某一家族下的子命令
ramulus <family> <subcommand> --help   # H2：查看具体参数、类型与示例
ramulus help <topic>                   # H3：内置概念速查文档
ramulus commands --json                # 输出完整机器可读命令目录
ramulus schema <command> --json        # 输出单条命令的精确 JSON Schema
ramulus completion <zsh|bash|fish>     # 生成 Shell 自动补全脚本
```

## 命令家族总览（34 组 + `vault`）

| 分类 | 命令家族 |
| --- | --- |
| **核心与自检** | `version`、`commands`、`schema`、`context`、`receipt`、`status`、`doctor`、`resolve`、`completion` |
| **项目与代码** | `project`（别名 `projects`）、`workspace`、`worktree`、`git`、`terminal` |
| **Agent 与编排** | `agent`、`assignment`、`graph`、`executors`（别名 `agents`）、`extensions`、`usage` |
| **内置能力** | `browser`、`computer`、`genui`、`plan`、`run`、`companion`、`spec`、`history` |
| **资产库与密钥** | `library`、`skills`、`profile`、`suite`、`vault` |
| **Host 与多设备** | `cloud`、`host`（`status`、`review`、`apply`、`restart --when-idle`、`pair`、`invite`、`add`、`use`、`list`、`devices`、`revoke`、`peer`、`capacity`、`recommend`） |

## 确定性 JSON 信封与退出码（0–6）

任意命令加上 `--json` 均输出稳定结构信封：

```json
{
  "ok": true,
  "schemaVersion": 1,
  "command": "status",
  "hostId": "h-local",
  "dataEpoch": 1,
  "data": {}
}
```

| 退出码 | 含义 | 自动化处理建议 |
| --- | --- | --- |
| `0` | 成功（含 `--help` 与 `version`） | 正常继续 |
| `1` | 运行时、网络传输或 Host `5xx` 错误 | 检查错误详情 |
| `2` | 参数、标志、Schema 无效或未知命令 | 修正调用参数 |
| `3` | 认证失败、权限越界或违反 Pinned Agent Mode | **禁止重试**，不要尝试切换凭据 |
| `4` | 资源未找到（`404`） | 检查资源 ID 或所选 Host |
| `5` | 状态冲突、限流/围栏拒绝（`busy`、`workspace_busy`）或有限等待超时 | 等待超时绝不取消后台任务，先观察状态再决定 |
| `6` | **`outcome_unknown`**（请求发出后响应丢失） | **重试前必须先运行 `ramulus receipt get <command-id> --json` 核验原结果** |

## Pinned Agent Mode（固定 Agent 模式）

当 Host 在 Ramulus 内启动外部 Agent 时，会注入会话级 `RAMULUS_AGENT_TOKEN` 并在子进程 `PATH` 前部挂入私有 CLI shim。在 **Pinned Agent Mode** 下：

- CLI 严格锁定到签发该令牌的 Host，绝不读取本机操作者凭据。
- 尝试传入 `--host`、`--hosts`、`--all-hosts` 或调用仅限人类的控制面命令会直接返回退出码 `3`。
- 跨 Host 委派只能经由源 Host 审核通过的 `PeerHostBinding` 转发。

## `ramulus://` URI 与常用环境变量

在 Workbench 按 **`⌘K`** 粘贴任意 `ramulus://` URI，或执行 `ramulus resolve <uri>` 即可直达目标实体：

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://companion/<id>`

常用环境变量：

| 环境变量 | 作用 |
| --- | --- |
| `RAMULUS_HOME` | 产品数据主目录（默认 `~/.ramulus`） |
| `RAMULUS_HOST_URL` | 自定义本地回环 Host 地址（如 `http://127.0.0.1:4317`） |
| `RAMULUS_LOCALE` | 覆写终端界面语言（`zh-CN` 或 `en`；`--json` 始终保持英文） |
| `RAMULUS_AGENT_<ID>_BIN` | 覆写指定外部 Agent 的可执行文件路径 |
| `RAMULUS_RELAY_URL` | 自建 Relay 的 WebSocket 地址 |
