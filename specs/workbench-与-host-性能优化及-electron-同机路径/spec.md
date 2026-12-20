---
title: Specification for Workbench 与 Host 性能优化及 Electron 同机路径
status: active
---

# Specification

## Objective

在不降低现有动画、玻璃效果、阴影、转场、虚拟列表滚动、输入响应、错误恢复和整体 UI/UX 表现的前提下，降低 Workbench 在长会话、持续流式输出、Companion 使用、多窗口和 Electron 同机 Host 场景中的重复计算、对象复制、序列化、调度和合成成本。

## Functional requirements

### PERF-001 证据驱动

每个实施项必须在同一代码版本、同一设备和同一数据集上提供优化前后 trace。报告必须区分源码确认事实、profile 观察和仍然未验证的假设。没有性能收益或无法稳定复现的改动不得进入默认档位。

### PERF-002 会话投影增量化

HostDirectory 的会话快速路径必须使用可验证的 changed range、changed item set 或稳定索引，避免每条 delta 对完整长会话 items 做无关扫描。必须保留当前的 Host、data epoch、grant、source 和 projection 隔离，并在版本断点、恢复、删除、排序变化和引用不可信时安全重建。

验收至少覆盖 1,000、10,000 和 50,000 items，以及单 item、并行 item、删除、替换、offset gap、断线 replay 和多 Host 同时流式输出。

### PERF-003 entry 构建复用

`buildEntries` 必须保留 completed turn cache、prefix reuse、running turn、optimistic send、follow up、fork marker、carry context、permission request 和 question 的现有语义。只有确认未受影响的历史区间时才允许跳过重建。任何复用失败都必须回到正确的完整构建路径。

### PERF-004 Store 调度

Store 必须对同一 frame budget 内的可合并 item delta 做有界合并，对控制类、错误类、权限类、问题类、完成类和用户操作做及时发布。调度器必须在 abort、disconnect、Host restart、window disposal 和异常中清理 timer、queue 和 listener。

### PERF-005 Companion 内存和生命周期

Companion 的持久缓存、实时内存窗口、渲染派生缓存和分页状态必须分别有明确的容量与失效策略。切换 Companion、older/newer 分页、重新连接、隐藏 pane 和销毁组件后，不得残留读请求、AbortController、timer、listener 或无法回收的消息数组。

### PERF-006 非活动 pane

KeepAlive pane 继续保留 DOM、React state、虚拟列表几何和滚动位置。非活动 pane 可以暂停高成本派生任务，但重新激活必须从现有状态恢复，不得触发不必要的完整 Host snapshot。打开、关闭、中断和转场过程必须保持现有动画。

### PERF-007 Markdown 和 Tool Card

Markdown、Envelope、MCP Tool Card、代码块、表格、Mermaid、KaTeX、HTML/SVG 清理和完成 turn cache 必须通过独立 profile。优化必须保持 DOMPurify 安全边界、懒加载行为、代码高亮、数学公式和 Mermaid 的最终可见结果。

### PERF-008 玻璃和合成

不得通过删除或默认关闭 `backdrop-filter`、玻璃 surface、阴影、渐变、转场或滚动反馈获得性能分数。允许的优化只能减少无效重绘、重复测量和重复合成工作。现有设计 token、圆角关系、层级和交互状态必须保持。

## Electron same-machine requirements

### LOCAL-001 本地档位必须基于证明

只有 Desktop 主进程确认其管理的 Host 仍在运行，loopback 观察证明有效，Token、hostId、dataEpoch 和 instanceId 一致，Renderer 来自受信任 preload 时，才能尝试 local transport。loopback 地址本身不能作为充分条件。

### LOCAL-002 保留兼容路径

HTTP、SSE、HostClient 的 retry、ETag、cursor、replay、410 resync、command id、receipt recovery 和 scope filtering 必须继续可用。local transport 失败、超时、decode 失败、seq 不连续、Host 重启或 Token 轮换时，必须自动回退并通过现有路径恢复。

### LOCAL-003 分离控制面和数据面

写命令、授权、pairing、Token rotation、诊断和需要精确错误语义的 API 默认保留 HTTP。local transport 的首批范围只允许经过 benchmark 证明的事件流和快照读取。不得向 Renderer 暴露 SQLite、Host 私有目录、子进程控制句柄或未授权路由。

### LOCAL-004 传输试验必须可比较

至少比较现有 loopback HTTP/SSE、MessagePort broker 和 Unix domain socket 或 Windows named pipe 方案。每个候选方案必须测量端到端延迟、序列化成本、结构化复制成本、CPU、内存、窗口数量、Host restart、断线恢复和错误注入。若收益不足，保留现有 HTTP/SSE 并关闭实验 flag。

### LOCAL-005 多窗口一致性

Desktop 多窗口继续使用 scope 正确的 shared SSE leader/follower 机制，且共享 key 必须不会跨 Host、data epoch 或 grant 复用。leader 交接期间不得重复提交命令，不得丢失 seq，不得把一个窗口的 focus 泄漏给另一个权限上下文。

### LOCAL-006 本地事件语义

local event plane 必须保持单调 seq、replay boundary、focus filter、scope filter、不可丢弃控制事件和可合并 delta 的最终一致性。可丢弃 delta 只能在有明确 cursor 恢复策略时丢弃，最终 item text 必须可恢复。

## Performance budgets

下面的预算是验收目标。实际设备 baseline 必须一起报告，若设备达不到绝对值，应优先使用同一设备优化前后的相对预算，并记录理由。

| 指标 | Electron 同机目标 | 远程兼容约束 |
| --- | --- | --- |
| 已建立连接的本地事件传输 p95 | 不超过 8 ms | 不得比基线恶化超过 5% |
| 60 delta/s 时 HostDirectory 单条增量投影 p95 | 不超过 4 ms，且不随历史 items 线性增长 | 保持现有 profile 行为 |
| Store 到可见会话状态的 p95 | 不超过 12 ms | 不得比基线恶化超过 5% |
| 60Hz 帧时间 | 至少 95% 帧不超过 16.7 ms，长任务不得增加 | 不得比基线恶化超过 5% |
| 用户输入到可见反馈 p95 | 不超过 50 ms | 不得比基线恶化超过 5% |
| 同数据集 Renderer RSS | 不比基线增加超过 10% | 不比基线增加超过 10% |
| 断线恢复 | 在当前基线的 1.1 倍时间内完成，并保持 seq 正确 | 保持当前恢复语义 |
| 首屏与首个可交互状态 | 不得因 Host bootstrap 回到首帧关键路径 | Web、H5、Mobile 不回归 |

## UI and UX acceptance

### Visual fidelity

- light 和 dark 主题下，玻璃面板仍然可见并保持当前模糊、透明度、阴影、渐变、圆角和层级关系
- 打开、关闭、转场被中断后重新打开，动画仍然完成到正确状态，不能出现闪烁、跳位、黑色三角标记或残留遮罩
- Conversation、Thread、Companion 和 Inspector 的虚拟列表滚动保持锚点、惯性、自动跟随和用户手动滚动行为
- KeepAlive pane 切换后保留滚动位置、已输入草稿、选中状态和虚拟列表几何
- `prefers-reduced-motion` 和 `prefers-reduced-transparency` 仍遵循项目既有策略，不能把性能 flag 当成用户偏好替代品

### Representative viewports

必须在受影响的主题下检查以下尺寸，并记录观察结果

- Desktop 1440 × 900
- Landscape PWA 1180 × 820
- Landscape H5 1024 × 640 和 860 × 640，并使用 coarse pointer
- Portrait tablet 820 × 1180
- Phone 390 × 844

短高度场景必须确认底部 action sheet、dialog、drawer、导航和流式区域没有裁剪、重叠或遮挡。性能优化不能改变四级 shell layout boundaries 和手机 Master–Detail 行为。

## Test coverage

### Unit and package tests

- HostDirectory changed index 的 append、replace、remove、scope、grant、data epoch、replay 和 fallback
- `buildEntries` 的所有特殊 item 类型、prefix reuse 失效和 completed cache 失效
- Store scheduler 的合并、立即发布、abort、异常、dispose 和 timer 清理
- Companion 内存窗口、分页、取消、切换和恢复
- local transport handshake、token proof、seq、scope、fallback 和协议版本拒绝
- shared SSE key 隔离、leader 交接、ring replay 和 catchup resync

### Integration tests

- Host SSE replay 与 local profile 的 1、20、60 delta/s 负载
- Electron 主进程启动、Host restart、Token rotation、窗口新增、窗口关闭和故障回退
- snapshot ETag 命中、304、full resync、data epoch 变化和 grant 变化
- 同一命令在回退期间不重复提交，receipt 能通过 command id 恢复

### Acceptance tests

- H5 和 Web 只走兼容路径并完成核心会话、Companion、权限和恢复流程
- Electron 在同机 Host 下比较 HTTP baseline 与启用 local flag 的完整流程
- Desktop 多窗口执行 shared SSE leader/follower、focus 更新和窗口交接
- 录制持续流式输出、滚动、Companion 切换、玻璃面板打开关闭和转场中断，检查关键帧和短视频
- 低功耗 CPU、高 DPI、60Hz 和高刷新率设备分别记录帧时间和输入延迟

## Observability requirements

所有性能记录必须包含测试版本、Git revision、Host version、transport profile、数据集、窗口数、主题、viewport、设备条件和是否启用 reduced motion/transparency。日志和 trace 不得包含 Token、私有路径、消息正文或其他凭据。

每一阶段必须输出以下内容

- baseline 与 candidate 的 summary JSON
- p50、p95、p99、最大值和样本数
- CPU、RSS、GC、frame time、long task、input delay、网络字节和重试
- 失败、回退、resync、seq gap 和未运行的测试
- 代表性的截图或录屏，以及视觉回归说明

## Rollout and rollback

按 feature flag 分阶段启用。默认先启用 P1 数据结构优化，local transport 在 spike 和 Electron acceptance 完成前保持关闭。任一 UI/UX、权限、恢复、跨 Host 或远程兼容回归都应立即关闭对应 flag，回到现有 HTTP/SSE、完整 compose 或旧 scheduler。回滚不能清除持久数据，也不能要求用户手动删除 Host 数据库。

## Acceptance Criteria

- [x] [#A1] 所有 P1 热点都有可复现 baseline 和 candidate profile，长会话与 60 delta/s 场景达到性能预算，未验证假设仍被明确标注
- [x] [#A2] HostDirectory、buildEntries、Store 和 Companion 的自动化测试覆盖增量、回退、取消、恢复、多 Host 和多窗口场景
- [x] [#A3] local transport spike 完成 HTTP、MessagePort 和本地 socket 候选的对照，只有通过安全、恢复和收益门槛的方案才进入实现
- [x] [#A4] Electron 同机、远程 Host、Web/H5 和多窗口 acceptance 均通过，未运行边界已记录
- [x] [#A5] 所有代表性 viewport、light/dark 主题、reduced motion/transparency、滚动、转场、玻璃和阴影视觉检查通过
- [x] [#A6] feature flags、回滚路径、诊断字段和敏感数据清理经过代码审查
