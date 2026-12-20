---
title: Workbench 与 Host 性能优化及 Electron 同机路径
status: active
---

# Workbench 与 Host 性能优化及 Electron 同机路径

## Objective

建立一套可逐项交付、可测量、可回滚的性能优化路线，覆盖 Workbench 客户端、Client SDK、Host 数据链路和 Electron 同机运行时。整个方案必须在保持现有动画、玻璃模糊、阴影、转场、虚拟列表滚动、输入反馈和错误恢复体验的前提下减少 CPU、内存、序列化、复制、调度和重复渲染成本。

本 Spec 以当前工作树为扫描基线。工作树中未提交的 Companion 相关改动属于观察对象，不能从干净分支推断性能结论。本文只描述方案和验收要求，不直接修改生产代码或既有产品文档。

## Problem

当前代码已经拥有资源缓存、ETag 和 SWR、请求去重、LRU、细粒度订阅、SSE replay、快照延迟加载、会话分页、TanStack Virtual、Markdown 缓存和 Electron 本地 Host 管理。扫描没有发现需要立即修复的明显功能性性能故障，但高频流式更新仍存在可量化的优化空间。

最重要的风险集中在以下链路

- 一条流式 delta 进入 Store 后，HostDirectory 的会话快速路径仍可能按完整 `conversation.items` 数组扫描
- 长会话在 `buildEntries`、会话布局保留和最新 turn 重建之间可能重复遍历数据
- Store 需要同时通知全局订阅者、会话订阅者、Companion 订阅者和 HostDirectory 投影
- Companion 的持久化缓存有上限，内存中的实时消息窗口和流式渲染成本仍需要独立预算
- 隐藏的 KeepAlive pane 保留了 DOM、状态、虚拟列表几何和滚动位置，重型派生计算可能仍然持续
- Host 与 Client 同机时仍经过 loopback HTTP、JSON 编解码和 SSE 文本协议，现有协议已经正确且兼容，但同机数据面可以进一步做针对性优化
- 玻璃效果和多层阴影具有真实的 GPU 合成成本。任何通过删除效果换取帧率的做法都不符合本项目的视觉约束

## Scope

本 Spec 覆盖以下范围

- `packages/client` 的 Store、HostDirectory、HostClient、SSE 和本地缓存
- `packages/workbench-ui` 的 Conversation、Thread、entries、Markdown、Companion、KeepAlive pane 和相关渲染边界
- `apps/host` 的事件发布、SSE replay、增量快照、响应缓存和同机数据面
- `apps/desktop` 的本地 Host 启动、主进程桥接、Renderer 连接选择和多窗口共享事件流
- 性能 instrumentation、基准数据、自动化测试、Electron 验收和 UI 视觉回归

## Non goals

- 不移除或默认削弱 `backdrop-filter`、玻璃层、阴影、渐变、转场、滚动反馈或 Companion 的动态表现
- 不把所有请求改成 Electron 专用通道，也不破坏 Web、H5、Capacitor 或远程 Host
- 不绕过 Host 授权、Token、`hostId`、`dataEpoch`、`grantId`、scope fence、SSE cursor 或断线恢复语义
- 不在没有 profile 证据时改动 SQLite schema、换用新的序列化依赖或重写整个 Store
- 不将现有 Computer 二进制媒体通道直接复用于 Workbench 数据通道。该通道有自己的帧率、控制权和安全边界
- 不把浏览器单页的 BroadcastChannel 共享误认为跨进程共享内存

## Baseline evidence

源码确认的事实和待验证风险必须在后续实施中分开记录。

| 分类 | 结论 | 证据 |
| --- | --- | --- |
| 已确认 | Desktop 主进程解析本地 Host 入口，创建 `createLocalHostControl`，并在首屏准备期间预热连接和异步启动 Host | [apps/desktop/src/main/index.ts](apps/desktop/src/main/index.ts#L287-L312) [apps/desktop/src/main/index.ts](apps/desktop/src/main/index.ts#L2890-L2902) |
| 已确认 | 本地 Host 控制层读取发现文件，校验 loopback 观察证明和 Token，并保留连接缓存 | [packages/host-service/src/client.ts](packages/host-service/src/client.ts#L249-L410) |
| 已确认 | Host 先取得 loopback HTTP listener，再创建应用和数据库，主 URL 是 HTTP 地址 | [apps/host/src/main.ts](apps/host/src/main.ts#L160-L245) [apps/host/src/main.ts](apps/host/src/main.ts#L430-L445) |
| 已确认 | Renderer 使用 `createHostClient`，Token 从 Desktop bridge 读取，HostDirectory 在 Desktop 多窗口场景启用 shared SSE | [apps/desktop/src/renderer/bootstrap.ts](apps/desktop/src/renderer/bootstrap.ts#L66-L119) |
| 已确认 | HostClient 有 ETag 缓存、读请求优先级限制、自适应并发和 SSE stream reader | [packages/client/src/host-client.ts](packages/client/src/host-client.ts#L2091-L2180) [packages/client/src/host-client.ts](packages/client/src/host-client.ts#L2710-L2840) |
| 已确认 | Host SSE 保留 cursor、replay、scope 投影、delta 合并和 focus 更新 | [apps/host/src/server.ts](apps/host/src/server.ts#L8295-L8350) [apps/host/src/server.ts](apps/host/src/server.ts#L8440-L8525) |
| 已确认 | HostDirectory 的流式快速路径已跳过部分完整 compose，但 scoped conversation 的 items 长度相等路径仍逐项检查引用 | [packages/client/src/host-directory.ts](packages/client/src/host-directory.ts#L2715-L2885) |
| 已确认 | 会话 entry 构建已有 prefix、完成 turn cache 和 item 引用复用 | [packages/workbench-ui/src/workbench/model/entries.ts](packages/workbench-ui/src/workbench/model/entries.ts#L1013-L1089) |
| 已确认 | Companion 本地缓存最多保留 100 条消息，服务端读取和分页另有上限 | [packages/client/src/local-cache.ts](packages/client/src/local-cache.ts#L274-L274) [apps/host/src/storage/repo.ts](apps/host/src/storage/repo.ts#L2985-L3010) |
| 已确认 | KeepAlive pane 使用 `content-visibility` 保留界面状态和几何，需要保留该行为 | [packages/workbench-ui/src/ui/KeepAlivePanels.tsx](packages/workbench-ui/src/ui/KeepAlivePanels.tsx#L1-L95) |
| 待验证 | 长会话中逐项扫描、对象复制和 Store listener fan-out 是否造成可感知帧时间上升 | [packages/client/src/host-directory.ts](packages/client/src/host-directory.ts#L2760-L2855) |
| 待验证 | loopback HTTP、SSE 文本和 JSON 编解码是否已经成为同机主要瓶颈 | [packages/client/src/host-client.ts](packages/client/src/host-client.ts#L2710-L2840) [apps/host/src/server.ts](apps/host/src/server.ts#L8440-L8689) |
| 待验证 | 玻璃层数量、模糊半径和阴影叠加是否在目标设备上造成合成压力 | [packages/workbench-ui/src/styles/workbench.css](packages/workbench-ui/src/styles/workbench.css) [packages/workbench-ui/src/styles/base.css](packages/workbench-ui/src/styles/base.css) |

## Guiding principles

1. 先测量再改变高频路径。每项优化必须有基线、目标、回滚开关和失败证据。
2. 先做数据结构和调度优化，再评估传输协议优化。减少无效 work 的收益应当独立于传输实现。
3. 同机路径是受证明的本地信任档位，不是按 `127.0.0.1` 猜测出来的权限升级。
4. 控制事件、权限问题、问题卡片、失败和恢复事件必须保持及时。只有可合并的流式文本和低优先级派生工作允许延迟。
5. 视觉保真是硬性验收门槛。帧率提升不能通过删减动效、降低玻璃效果、压缩交互反馈或破坏虚拟列表滚动来达成。
6. 远程 Host、Web、H5、Capacitor 和旧版本混合运行必须继续使用当前兼容协议。

## Deliverable

最终交付应包含一个经过验证的实现计划、分阶段任务清单、profiling 数据、自动化测试和 Desktop UI 证据。每个阶段都应能单独合入或回滚，不能把同机传输试验和渲染热点修复绑定成不可拆分的大改动。
