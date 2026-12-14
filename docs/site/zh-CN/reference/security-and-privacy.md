---
title: 安全、权限与隐私架构
description: 深入理解 Ramulus 如何通过 Host 边界落实本地优先归属、五类主体隔离、只读硬红线、系统钥匙串 SecretVault 与 Noise 端到端加密中继。
section: reference
order: 2
---

# 安全、权限与隐私架构

[English](../../en/reference/security-and-privacy.md)

因为 Ramulus 会协同管理本地代码仓库、终端、外部 AI Agent、内嵌浏览器与原生桌面控制，所有安全边界均在 **Host 权威层** 强制执行，而不是寄希望于前端按钮隐藏或大模型提示词自觉遵守。

## 核心隐私承诺

1. 使用 Ramulus Core 无需注册 Ramulus 账号，也没有强制遥测。项目和会话保存在你选择的 Host 上，已配对设备可能保留本地副本。外部 Agent 可将提示词、代码、文件、图像和工具输出发送给你配置的服务商。发送个人信息或机密前，请先查看对方的隐私政策。
2. **绝不擅自改动用户主目录**：内置技能（`ramulus-env`）、Library 暂存与模型探测目录均严格位于 Host 私有目录（`<RAMULUS_HOME>/...`）。除非你明确开启 Native Sync 或主动执行 Git 操作，否则绝不修改 `~/.claude`、`~/.codex`、`~/.agents` 或仓库文件。
3. **端到端加密远程接入**：经由自建 Relay（`@ramulus/relay`）中继的所有 HTTP 请求、SSE 事件流、令牌与桌面串流均采用 **Noise 协议** 端到端加密，并校验 Host 固定的 **Ed25519** 公钥指纹。即使中继节点被攻破，攻击者也无法解密任何业务明文。
4. 使用已开放的云功能时，服务会处理登录邮箱、账号与设备标识、绑定的 Host 和用量。中继可见连接元数据。加密同步与分享保存密文，执行任务的托管 Host 可接触工作明文。任何持有完整分享链接的人都能阅读和保存副本。 语音可传至所选 Host 或系统语音识别服务。开启推送后，已连接的 Host 会收到设备令牌和通知偏好。推送网关及 APNs 或 FCM 可能处理令牌和精简通知。你可在设置中关闭推送。

## 五类主体模型与最小硬红线拦截

到达 Host 的每个请求都会被明确鉴权为五类主体之一：

- **`local-operator`**：本机回环操作者令牌。
- **`browser`**：已配对的 Web/H5 浏览器会话（敏感操作需二次提权）。
- **`device`**：持有受限 `DeviceGrant`（指定工作区范围 + 显式能力列表）的远程桌面、手机或 CLI 设备。
- **`agent`**：会话绑定的 `Ramulus-Agent` 令牌，实时权限直接来源于 Agent 记录（`permissionMode`、`allowedPeerHostIds` 与可选 `scopeFence`）。
- **`companion_turn`**：独立的 Companion 轮次主体，对外部不可信内容进行角色隔离，并强制执行单 Companion 严格私有记忆边界（绝不跨伙伴或与 Workbench Agent 共享，写入前执行密钥扫描）。

Skills 仅提供方法指引，**不授予任何额外权限**。无论模型向 CLI 发出何种请求，Host 都坚决守住以下硬红线：

- **仅限人类的控制面**：回复外部 Agent 权限审批（`agent.answer`）、Hook 与定时调度治理、Library 设置与 Native Sync、知识库晋升与 Spec 审批、`project.delete`、Computer 紧急停止/人工恢复/安全设置，以及 Host Vault/设备/对等主机管理**严禁任何 Agent 令牌调用**。
- **`read-only` 全链路强拦截**：除向外部执行器透传最严格只读模式外，Host 自身也会拒绝所有写接口、终端、Worktree 写入与子 Agent 创建。
- **委派层级与权限** 子 Agent 的权限档位不得高于父 Agent，跨主机派发范围也只能是父 Agent 获准访问的主机。
- **沙箱与进程隔离**：Electron preload 仅放行主帧调用；内嵌浏览器运行在剥离 preload 且无 Node 权限的独立分区；GenUI 卡片严格隔离在 `ramulus-sandbox://frame/<token>` 自定义协议与顶层 CSP（`connect-src 'none'; object-src 'none'; frame-src 'none'`）之下；外部进程启动统一使用 `shell: false`。

## 密钥保护与全链路脱敏

- `SecretVault` 的主密钥存放于操作系统原生钥匙串（`dev.ramulus.host.vault`）。
- 注册的密钥值会自动接入全局脱敏器，防止泄漏进运行日志、报错详情、导出对话、History 检索索引以及移动端脱敏推送载荷。

## 安全漏洞报告

**请勿通过公开 Issue 或讨论区披露安全漏洞。**

- [私密报告安全漏洞](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
- 请附上受影响的版本、复现步骤和影响范围。
- 我们力争在 **72 小时内** 确认响应，并与报告者协调负责任的披露节奏。
