---
title: Design for Workbench 与 Host 性能优化及 Electron 同机路径
status: active
---

# Design

## Architecture anchors

当前应用由 Electron 主进程、本地 Host 子进程、Renderer Workbench 和 Client SDK 组成。Electron 主进程管理 Host 生命周期，Host 持有授权、SQLite、运行时和事件序列，Renderer 保存本地 UI 状态并通过 Client SDK 访问 Host。这个边界应继续保持。

~~~mermaid
flowchart LR
  Renderer[Electron Renderer Workbench] --> Selector[Client transport selector]
  Selector --> Http[Existing authenticated HTTP and SSE]
  Selector --> Local[Measured local transport profile]
  Http --> Host[Host process]
  Local --> Host
  Host --> Repo[Repository and event sequence]
  Host --> Runtime[Agent and external runtime]
  Renderer --> Shared[Shared SSE across Desktop windows]
  Shared --> Http
~~~

### Current Desktop lifecycle

`apps/desktop/src/main/index.ts` 创建 `createLocalHostControl`。该控制器负责本地 Host 的发现、启动、重启、Token 读取、连接证明和升级协调。首屏路径会异步调用连接预热和 Host bootstrap，避免把 Host 启动完全串在首帧之前。

`apps/desktop/src/renderer/bootstrap.ts` 创建 `createHostClient`。每次需要 Token 时从 preload bridge 读取本地 Host 连接，如果 base URL 发生变化就更新 Client。Desktop 多窗口会把 `sharedSse` 传给 HostDirectory，现有 `packages/client/src/shared-sse.ts` 通过 Web Locks 和 BroadcastChannel 选举一个 SSE leader。

`apps/host/src/main.ts` 当前先取得 loopback HTTP listener，再创建应用和数据库。`apps/host/src/server.ts` 为 SSE 提供 cursor、replay、scope 过滤、focus 更新和流式 delta 合并。现有代码已经区分 local、lan 和 constrained stream profile，这应当成为本 Spec 的实验基础。

## Proposed transport model

同机优化采用三层模型。三层模型共用相同的 Host 权限和数据一致性语义。

### Control plane

授权、Pairing、Token rotation、Host 诊断、写入命令和需要精确错误语义的请求继续使用当前 HTTP API。任何本地优化都不能让 Renderer 直接访问 SQLite、Host 私有目录、进程句柄或未授权的 Host API。

### Snapshot plane

初始快照、增量快照、历史分页和资源读取先保留当前 HTTP 与 ETag 路径。只有 profiling 证明 JSON body 的复制和解析占据主要成本时，才评估可传输 `ArrayBuffer` 或结构化对象的本地响应。快照必须带有 `hostId`、`dataEpoch`、scope、grant 作用域和 seq 绑定，不能使用跨 Host 的共享缓存。

### Event plane

事件流优先复用现有 SSE replay 语义。第一阶段只增加明确的 local profile 和批处理 instrumentation。第二阶段做一个独立的 Electron local transport spike，候选实现包含以下两种

- MessagePort broker。Electron 主进程创建经过 sender 校验的 port，并将事件请求转发到本地 Host。该方案需要验证主进程到 Host 子进程的传递是否引入额外结构化复制
- Unix domain socket 或 Windows named pipe。Host 提供受限的本地 listener，Electron 主进程或 Client adapter 通过 socket 连接。该方案需要验证 Node `fetch` 适配、端点生命周期、清理和签名分发

候选实现必须通过同一套协议测试后才可选择。没有证据时保留 HTTP/SSE 为默认实现。

## Local trust and selection rules

本地档位必须同时满足以下条件

- Desktop 主进程确认 Host 由当前 Desktop 实例管理，且 Host 发现记录和 supervisor PID 仍然匹配
- `createLocalHostControl` 已完成 loopback 观察证明，Token 与 `hostId`、`dataEpoch`、`instanceId` 绑定
- Renderer 来自受信任的 Ramulus Desktop preload，而不是普通浏览器页面或 guest webview
- 传输握手携带一次性 nonce、Host instance、协议版本、Token proof 和 capabilities
- Host 重启、Token 变化、data epoch 变化、grant 变化或窗口销毁时立即关闭本地通道并回退到 HTTP 重连
- 任何握手失败、响应 seq 不连续、scope 不一致或协议 decode 失败都回退到当前 HTTP/SSE 路径，并记录可诊断原因

仅凭 loopback hostname、`connection.local` 或浏览器 User-Agent 不能开启该档位。远程 Host 和普通 Web/H5 永远不进入该路径。

## Event delivery and scheduling

### Host side

保留 Host 事件的单调 seq、replay boundary、scope filtering 和 `host.cursor`。每条事件只允许在 Host 侧序列化一次，并在同一批次中复用已经生成的文本或字节。local profile 可以使用更短的 delta window，但必须通过配置或握手显式表达，不得改变远程 profile。

对 `item.delta` 进行按 `itemId` 和 field 的连续 offset 合并。权限请求、问题卡片、失败、完成、恢复、Companion phase 和 scope 变化属于不可丢弃事件。可丢弃 delta 必须有上限和 seq 恢复策略，不能静默丢失最终文本。

### Client side

Store 更新分为三类

- 立即类。权限、问题、错误、完成、连接变化、Host cursor 和用户明确操作
- 可合并类。同一 item 同一 field 的连续 delta
- 可延迟类。低优先级历史派生、预取、Markdown 衍生缓存和非可见 pane 计算

同一微任务或 frame budget 内的可合并更新只发布一次。任何 batching 都不能延迟用户输入确认、权限回答或错误反馈。Store 发布需要记录 batch size、等待时间、触发类型和最终 listener 数量。

## Hotspot work packages

### P1 conversation projection index

`publishConvFastPath` 目前对 scoped conversation 的相同长度 items 逐项比较引用。为 Store change payload 增加受影响 conversation、turn、item 和 field 的最小集合，或者建立按 itemId 的稳定索引。索引在 append、replace、remove 和恢复时维护，发现版本断点时重新建立。目标是让单条 delta 的投影工作量接近 O(changed items)，保留现有引用复用和 scope 投影。

不允许为了省扫描而复用跨 Host 或跨 grant 的对象。缓存 key 必须包含 Host、data epoch、grant 和 projection version。

### P1 entry construction

`buildEntries` 保留现有 completed turn cache、prefix reuse 和最新 running turn 语义。增加可观测的 changed range 或 append-only hint，避免在确认历史未变时再次从头建立 byTurn、markers 或最新 turn 的临时数组。任何 fork、carry context、follow up、permission item、optimistic send 和恢复路径都要有等价测试。

### P1 Store publication

保留现有 `convIds`、`companionIds` 和 `treeChanged` 标记。增加可合并 delta 的 microtask/frame scheduler，控制事件使用同步发布。scheduler 必须在 disconnect、abort、Host restart、window blur 和错误时 flush 或丢弃可恢复工作，不能留下悬挂 timer。

### P1 Companion window

服务端分页和 `MAX_CACHED_COMPANION_MESSAGES` 继续作为持久缓存边界。另设实时内存窗口和渲染派生预算，消息超出窗口时保留分页 cursor、最小化文本索引和当前滚动锚点。切换 Companion、关闭 pane、网络重连和 older/newer 请求取消时释放 AbortController、timer、listener 和派生缓存。

### P2 inactive panes

KeepAlive pane 继续保留 DOM、React 状态、虚拟列表几何和滚动位置。优化订阅层和派生计算层，让不可见 pane 暂停高成本 Markdown、搜索索引和非必要测量，激活时从现有状态快速恢复。不得卸载 pane，也不得改变打开、关闭和转场动画。

### P2 Markdown and tool card work

对 Envelope、MCP Tool Card、代码块、表格、Mermaid、KaTeX、HTML/SVG 清理和完成 turn 渲染分别采样。沿用已有有界缓存和懒加载。优先移除重复全文扫描、重复 JSON stringify 和重复 DOMPurify 输入，不能通过取消清理或放宽安全策略来优化。

### P2 glass and compositing

玻璃效果保持原有视觉参数和层次。优化方向只包括减少不必要的重绘范围、建立正确的 containment、避免同一元素重复创建合成层、合并同一 surface 的重复阴影计算和移除未显示元素的重复测量。必须用 GPU trace 和截图确认效果仍然可见，不能把关闭 blur 当作成功标准。

### P3 build and cold start

用真实 Web、Desktop 和 Mobile 构建产物验证 manual chunks、KaTeX、Three.js、Mermaid、PDF 和 Office preview 的懒加载边界。记录 chunk 数量、首屏脚本、解析时间、首屏后网络请求和缓存命中。没有产物证据时不改变已存在的分包策略。

## Issue register

以下登记表把扫描结果拆成可执行工作包。源码中的触发机制是已确认事实，实际帧时间、CPU 和用户可感知程度仍以 profiling 为准。

| 优先级 | 文件和符号 | 触发机制 | 影响范围 | 优化建议 | 测试覆盖 |
| --- | --- | --- | --- | --- | --- |
| P1 | [packages/client/src/host-directory.ts](packages/client/src/host-directory.ts#L2715-L2885) `publishConvFastPath` | scoped conversation 的 items 长度相等时仍逐项比较引用 | 长会话每条流式 delta 的 Client CPU 和 Store 发布 | 维护 changed item index 或 changed range，保留 scope 和引用复用 | 1k、10k、50k items，append、replace、remove、replay、grant 隔离 |
| P1 | [packages/workbench-ui/src/workbench/model/entries.ts](packages/workbench-ui/src/workbench/model/entries.ts#L1013-L1089) `buildEntries` | prefix 不可复用或最新 running turn 变化时重建 turn entry 和临时数组 | 长会话渲染派生和滚动期间的主线程时间 | 增加 changed range 和 append hint，扩展已有 completed turn cache | 特殊 item、fork、carry context、follow up、permission、question、optimistic send |
| P1 | [packages/client/src/store.ts](packages/client/src/store.ts#L2943-L3018) `republishNow` | 一次状态发布遍历全局 listeners，多个切片可能同批触发 | 多窗口、多 pane 和 Companion 同时运行时的 fan-out | 对可合并 delta 做 bounded scheduler，控制类事件即时发布 | listener 计数、异常、dispose、abort、disconnect、窗口切换 |
| P1 | [packages/client/src/store.ts](packages/client/src/store.ts#L7173-L7280) Companion older/newer merge | 分页结果与实时消息合并时排序、去重和数组复制 | Companion 翻页、重连、隐藏 pane 的内存和 CPU | 独立实时窗口、cursor 和消息索引，超窗保留恢复锚点 | 100、2k、10k 消息，older/newer、切换和取消 |
| P1 | [packages/workbench-ui/src/companion/CompanionStream.tsx](packages/workbench-ui/src/companion/CompanionStream.tsx#L884-L1045) Companion stream render | messages、delegations、triggers 和 backdrop 派生可能被同一批更新反复触发 | 流式 Companion 文本、卡片和 backdrop 交互 | 按可见区和消息版本拆分 memo，暂停非活动派生 | 流式 60 delta/s、卡片、附件、语音、滚动锚点 |
| P2 | [apps/host/src/application/library/mcp-router.ts](apps/host/src/application/library/mcp-router.ts#L221-L318) Tool Card cache | Tool Card 缓存对象和磁盘 JSON 读写需要 profiling，失效边界可能放大同步成本 | Library/MCP 卡片首次打开和更新 | 保留有界缓存，批量或异步持久化，明确失效和恢复 | cache hit/miss、损坏文件、并发更新、重启恢复 |
| P2 | [packages/workbench-ui/src/companion/CompanionPanel.tsx](packages/workbench-ui/src/companion/CompanionPanel.tsx#L1744-L1830) 与 [packages/workbench-ui/src/ui/KeepAlivePanels.tsx](packages/workbench-ui/src/ui/KeepAlivePanels.tsx#L1-L95) | pane 隐藏后仍保留订阅、React 状态和可能的高成本派生 | Companion、Inspector 和多 pane 同开时的 CPU/RSS | 保留 DOM、几何和动画，只暂停重型派生与非必要请求 | pane 切换、滚动位置、草稿、转场中断和重新激活 |
| P2 | [packages/workbench-ui/src/markdown.tsx](packages/workbench-ui/src/markdown.tsx#L2874-L2901) Envelope scan | 增量前缀不满足时重新扫描完整 raw 文本，复杂消息还会进入 sanitizer 和扩展渲染 | 长流式消息的解析、DOMPurify、Mermaid 和 KaTeX CPU | 以消息版本和已扫描边界复用结果，保持安全清理和懒加载 | prefix append、replace、HTML/SVG、代码块、表格、公式、Mermaid |
| P2 | [apps/host/src/server.ts](apps/host/src/server.ts#L8440-L8689) SSE serialization and delta batch | replay、scope 投影、文本序列化和 delta window 在同机持续流式时叠加 | Host CPU、loopback 字节、Renderer decode 和首屏恢复 | 复用已序列化 frame，按 profile 调整 window，保留 seq 和不可丢失事件 | local、lan、relay、scope、focus、410 resync、seq gap |
| P2 | [packages/workbench-ui/src/styles/base.css](packages/workbench-ui/src/styles/base.css#L3431-L3432) 和 [packages/workbench-ui/src/styles/workbench.css](packages/workbench-ui/src/styles/workbench.css#L654-L771) glass surfaces | 多层 backdrop-filter、阴影和重绘区域可能增加 GPU 合成成本 | 玻璃面板、转场、滚动和低功耗设备 | 只优化 containment、重绘范围和重复测量，不删除视觉效果 | GPU trace、light/dark、reduced transparency、关键帧和录屏 |

## Failure and rollback model

每个优化点都应有独立 feature flag 或可配置策略。建议的 flag 包括 `clientProjectionIndex`、`clientFrameBatching`、`desktopLocalEventTransport`、`inactivePaneDerivedWork` 和 `markdownHotPathCache`。flag 默认值由阶段验收决定，任何协议或视觉回归都能在不迁移数据的情况下回到 HTTP、全量 compose 和现有调度。

本地传输切换不能改变持久数据。关闭通道后使用最后确认的 seq 重新进入现有 `/api/events` replay。replay 失败按当前 410 resync 语义取得新快照。未确认的命令继续使用 command id 和现有 receipt 恢复流程。

## Profiling plan

- Host 使用 `perf_hooks` 和现有诊断记录 Host event publish、serialization、HTTP headers、SSE push、replay read 和 SQLite query 时间
- Client 在 HostClient、SSE reader、Store publish、HostDirectory projection、`buildEntries` 和 Markdown render 入口记录 `performance.mark`，每次采样带 host、data epoch、grant、seq、item id 和 transport profile 的非敏感标识
- Electron 使用 Chromium Performance、content tracing 和窗口级长任务记录，区分 main process、renderer、Host 和 GPU compositor
- 每次基准同时保存 CPU time、wall time、p50、p95、p99、allocation、RSS、GC pause、frame time、long task、input delay、network bytes 和 retry count
- 本地路径与远程路径使用相同数据集和相同代码版本，保留 raw trace、summary JSON、截图和录屏索引

## Benchmark matrix

| 维度 | 代表样本 |
| --- | --- |
| 会话规模 | 1,000、10,000、50,000 items，混合文本、tool call、permission、question、carry context 和 fork marker |
| 流式负载 | 1、20、60 delta/s，单 item 和多 item 并行，连续及带 gap offset |
| Companion | 100、2,000、10,000 条消息，older/newer 翻页、切换、隐藏 pane 和重连 |
| Host 拓扑 | Electron 同机、Web loopback、LAN、Tailscale 或 Relay 远程 |
| 窗口数量 | 一个主窗口、两个 Desktop 窗口、窗口切换和 leader 交接 |
| 视觉环境 | light、dark、glass surface、prefers-reduced-motion、prefers-reduced-transparency |
| 设备条件 | 当前开发机、高 DPI、低功耗 CPU、60Hz 和高刷新率显示器 |

## Decision gates

1. P0 只有在得到可复现的 baseline trace 后才能进入实现。
2. P1 数据结构优化必须证明长会话 CPU 或 frame time 改善，同时通过现有协议和 UI 测试。
3. Local transport spike 必须证明端到端收益超过维护成本，并且不能增加窗口交接、Host restart、权限隔离和断线恢复风险。
4. 视觉验收失败时，即使 CPU 下降也不能推广该优化。
5. 远程路径出现超过预算的回归时，本地收益不能作为接受理由。
