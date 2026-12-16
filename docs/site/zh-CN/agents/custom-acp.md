---
title: 自定义 ACP Agent 与官方 ACP Registry
description: 通过官方 ACP Registry 一键安装已校验的 Agent，或接入任意本地自定义 Agent Client Protocol (ACP v1) 可执行程序。
section: agents
order: 2
---

# 自定义 ACP Agent 与官方 ACP Registry

[English](../../en/agents/custom-acp.md)

除 21 个内置适配器外，Ramulus 完整实现了 **Agent Client Protocol（ACP v1）** 协议，让你在几秒钟内接入任意开源、企业内部或实验性的编程 Agent。

## 从官方 ACP Registry 一键安装

Ramulus 直连官方 ACP Registry（`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`），内置强制 HTTPS、重定向与包体上限、内网 IP SSRF 防护、失败即止（fail-closed）的 SHA-256 校验以及解压路径穿越防护。

下载二进制文件前须有上游提供的 SHA-256。使用 `custom-add --isolate-home` 可为命令创建独立的 HOME 和 XDG 档案。已有自定义定义优先于同 ID 的内置适配器。

你可以在 **设置 › Agents › ACP Registry** 或 CLI 中浏览并安装：

```sh
# 搜索官方 ACP Registry 目录
pnpm ramulus agents registry "code"

# 强制刷新目录缓存
pnpm ramulus agents registry --refresh

# 通过已校验二进制、npx 或 uvx 渠道安装
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

对于已对应 21 个内置一等适配器的官方条目，Ramulus 会自动映射到增强版原生适配器，不会产生重复项。

## 注册本地自定义 ACP Agent

如果你开发了内部 ACP 服务或想试用本地编译的 CLI，可以先做一次无提示词的 ACP `initialize` 握手探测（全程 `shell: false`，无 Shell 注入风险），确认通过后注册：

```sh
# 1. 测试 ACP initialize 握手（不创建真实会话）
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. 注册到当前选中的 Host
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. 查看或移除自定义 ACP 执行器
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

注册完成后，自定义 ACP Agent 会自动获得：

- 隔离存储下的模型与思考深度发现（后台预热并缓存至 `executor-cache.json`）
- 原生 ACP 权限审批、工具流式展示与 MCP 服务器注入
- 若服务端声明 `sessionCapabilities.fork`，自动开启原生会话分叉
- 零安装的 `ramulus-env` 内置能力路由，以及在收到 `compaction_update` 后自动续期的紧凑提醒

## 指定单执行器二进制路径

对任意内置执行器，可通过设置 `RAMULUS_AGENT_<ID>_BIN` 测试自定义或 Nightly 版本，无需改动系统 `PATH`：

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
