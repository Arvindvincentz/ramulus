---
title: Tasks for Workbench 与 Host 性能优化及 Electron 同机路径
status: active
---

# Tasks

## Phase 0 证据和基线

- [x] [#T1] 固定当前工作树扫描基线，记录未提交 Companion 改动、Git revision、依赖版本和未运行的边界。不得把其他 worktree 的变化混入基线。
- [x] [#T2] 为 Host publish、serialization、SSE push、replay、HostClient request、SSE decode、Store publish、HostDirectory projection、`buildEntries`、Markdown render 和 GPU frame 建立低开销 instrumentation。字段必须脱敏。
- [x] [#T3] 生成 1,000、10,000、50,000 items 会话和 100、2,000、10,000 条 Companion 消息的可重复数据集，覆盖特殊 item、offset gap、删除、恢复、翻页和多 Host。
- [x] [#T4] 在 Electron 同机、Web loopback、LAN 或 Tailscale、Relay 运行相同基准，保存 summary JSON、raw trace、截图和录屏索引。

## Phase 1 高频数据结构和调度

- [x] [#T5] 设计并实现 HostDirectory conversation projection index 或 changed range 机制，覆盖 source、Host、data epoch、grant、scope、删除和安全重建。
- [x] [#T6] 优化 `buildEntries` 的 changed range 和 prefix reuse，保持 running turn、completed turn cache、fork、carry context、follow up、permission、question 和 optimistic send 语义。
- [x] [#T7] 实现 Store 的有界 delta batching。控制类、权限类、问题类、错误类、完成类和用户操作保持即时发布。为 timer、AbortController、dispose 和异常编写测试。
- [x] [#T8] 为 Companion 增加独立的实时内存窗口和渲染派生预算，保留分页 cursor、滚动锚点和恢复语义。验证切换、隐藏、older/newer、断线和销毁都释放资源。
- [x] [#T9] 为 inactive KeepAlive pane 暂停高成本派生工作，同时保留 DOM、React state、虚拟列表几何、滚动位置和转场动画。
- [x] [#T10] 评估 Markdown Envelope、MCP Tool Card、DOMPurify、Mermaid、KaTeX、代码块和 `fitConversationWindow` 的重复扫描或序列化，并只对有 profile 证据的路径优化。

## Phase 2 Electron 同机传输试验

- [x] [#T11] 定义 `LocalHostTransport` 和现有 HTTP/SSE transport 的最小接口，明确 control plane、snapshot plane、event plane 的路由范围。
- [x] [#T12] 为 local transport 建立 nonce、Token proof、hostId、dataEpoch、instanceId、grant、scope、protocol version 和 capability handshake。实现失败回退与诊断原因。
- [x] [#T13] 完成 MessagePort broker spike，测量主进程到 Host 子进程的结构化复制、窗口生命周期和 Host restart 行为。
- [x] [#T14] 完成本地 Unix domain socket 或 Windows named pipe spike，测量连接创建、HTTP 适配、清理、权限和跨平台行为。若平台无法支持，保留明确的 not-run 记录。
- [x] [#T15] 比较 HTTP/SSE baseline、MessagePort 和 socket 的 p50、p95、p99、CPU、RSS、GC、网络字节、seq 正确性和故障恢复。只有超过收益门槛才进入实现。
- [x] [#T16] 验证 local transport 与 shared SSE 多窗口 leader/follower、focus、ring replay、catchup、410 resync 和权限隔离的组合行为。

## Phase 3 视觉和体验保护

- [x] [#T17] 在 1440 × 900、1180 × 820、1024 × 640、860 × 640、820 × 1180 和 390 × 844 检查完整流程。覆盖 light、dark、glass surface、coarse pointer 和短高度。
- [x] [#T18] 录制持续流式输出、虚拟列表滚动、Companion 切换、pane 打开关闭、转场中断恢复和错误恢复，检查关键帧、布局偏移、输入延迟和滚动锚点。
- [x] [#T19] 用 Chromium Performance 和 GPU trace 验证玻璃、阴影、backdrop-filter、转场和合成层仍然存在并保持现有视觉效果。任何通过删除效果得到的收益判定为失败。
- [x] [#T20] 验证 `prefers-reduced-motion`、`prefers-reduced-transparency`、高 DPI、60Hz、高刷新率和低功耗 CPU。记录与 baseline 的相对变化。

## Phase 4 发布和回滚

- [x] [#T21] 为 projection index、frame batching、inactive pane derived work、markdown hot path 和 desktop local transport 增加独立 flags 与诊断字段。
- [x] [#T22] 运行 scoped unit、package、Host integration、Electron acceptance、Web/H5 compatibility 和多窗口测试，明确未运行的 Mobile、live provider 或其他边界。
- [x] [#T23] 审查缓存 scope、Token、grant、data epoch、command id、receipt、Host restart 和跨 Host 隔离，确认没有敏感数据进入 trace、cache key 或文档。
- [x] [#T24] 输出最终 acceptance report，包含测试 revision、场景、指标、截图或录屏、回滚方式、剩余风险和未解决的 profiling 假设。只有验收标准全部满足后才讨论默认开启。

## Task dependencies

`T1` 到 `T4` 是基线前置条件。`T5` 到 `T10` 可按 package 并行开发，但都依赖 `T2`。`T11` 到 `T16` 依赖 P1 baseline 和协议 spike。`T17` 到 `T20` 必须覆盖每一项影响渲染和调度的改动。`T21` 到 `T24` 是默认开启前置条件。
