---
title: CLI 参考手册与自动化契约
description: 完整概览 Ramulus 的 33 组 CLI 命令家族、确定性 JSON 信封、0-6 退出码、Pinned Agent Mode 与 ramulus:// URI 规范。
section: reference
order: 1
---

# CLI 参考手册与自动化契约

[English](../../en/reference/cli.md)

**`ramulus` CLI**（`@ramulus/cli`）是构建在 `@ramulus/client` 之上的一等公民客户端，与桌面端、移动端和 Web/H5 共享同一套 Host HTTP/SSE 契约。它同时支持本地化的人类终端输出（`zh-CN` / `en`）与面向脚本和 Agent 自编排的严格确定性英文 JSON 输出。

## 使用 npm 启动器

按[快速入门](../getting-started/quickstart.md#npm)安装后，将下文示例开头的 `ramulus` 换成 `ramulus-ai cli`。npm 上名为 `ramulus` 的包属于其他项目。

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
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

## 命令家族总览（33 组 + `vault`）

| 分类 | 命令家族 |
| --- | --- |
| **核心与自检** | `version`、`commands`、`schema`、`context`、`receipt`、`status`、`doctor`、`resolve`、`completion` |
| **项目与代码** | `project`（别名 `projects`）、`workspace`、`worktree`、`git`、`terminal` |
| **Agent 与编排** | `agent`、`assignment`、`graph`、`executors`（别名 `agents`）、`extensions`、`usage` |
| **内置能力** | `browser`、`computer`、`genui`、`plan`、`run`、`pet`、`spec`、`history` |
| **资产库与密钥** | `library`、`skills`、`profile`、`suite`、`vault` |
| **Host 与多设备** | `host`（`status`、`review`、`apply`、`restart --when-idle`、`pair`、`invite`、`add`、`use`、`list`、`devices`、`revoke`、`peer`、`capacity`、`recommend`） |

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
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

常用环境变量：

| 环境变量 | 作用 |
| --- | --- |
| `RAMULUS_HOME` | 产品数据主目录（默认 `~/.ramulus`） |
| `RAMULUS_HOST_URL` | 自定义本地回环 Host 地址（如 `http://127.0.0.1:4317`） |
| `RAMULUS_LOCALE` | 覆写终端界面语言（`zh-CN` 或 `en`；`--json` 始终保持英文） |
| `RAMULUS_AGENT_<ID>_BIN` | 覆写指定外部 Agent 的可执行文件路径 |
| `RAMULUS_RELAY_URL` | 自建 Relay 的 WebSocket 地址 |
