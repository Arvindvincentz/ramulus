# Viewer 串流重构提案

[English](../../en/architecture/viewer-streaming.md) · [文档](../index.md) · [中继改造](relay-modernization.md) · [Computer 控制](computer-control.md)

**让用户随时看清 Agent 正在做什么，接管时立即跟手，放手后自动节流。** 建议以一次获授权的观看会话为单位重建媒体层。保留 Host 的权限与输入租约、原生采集、现有直连和中继。将观看意图、网络路径、画面质量和托管资源额度分开决策。以下是 2026-12-12 的方案，数值是实验起点。当前实现与基线实验见[中继改造](relay-modernization.md)。

## 实施状态（Rust 媒体引擎已落地）

在 2026-12-12 基线之上，全链路 Rust 化（`ramulus-media-core`、`ramulus-media-rtc`、`ramulus-media-transport`、`ramulus-media-browser`、`ramulus-relay-core`）已完成落地：

- **原生 Rust WebRTC 与 Opus（`ramulus-media-rtc`，已退役 `werift`）：** 使用纯 Rust `str0m` + `dimpl` + `str0m-rust-crypto` + `rusty-opus`（48 kHz 立体声 64 kbps + DTX）彻底取代旧版 JS `werift`。落地 H.264/HEVC RTP 漏桶平滑发送、TWCC/GCC 反馈直连 `BweController`、NACK/RTX、250 ms 合并 PLI、`control`/`telemetry`/`detail` 三条 SCTP DataChannel，并在 Socket 驱动层强制 `LanOnly` / `PublicDirect` / `ManagedTurnRelayOnly` 三态隐私策略。
- **统一媒体内核、动态 120 FPS 与原像素细节层（`ramulus-media-core` + 三端后端）：** `RMC2 v2` 64 字节帧头携带 `baseFrameSeq`、`regionRev`、`sourceKind`、`renditionId`、`encodeUs`、`captureToSendUs` 与 Browser 视口元数据（兼容 v1 32 字节）。`RenditionGraph` 实现单次 OS 采集按需扇出最多 2 路硬编 + 零额外编码预览 Tap；`ResolutionFpsScheduler` 将 macOS Retina H.264 `2880×1800` 动态缩放至 `1728×1080@120` 并保持 HEVC `2880×1800@120`；原像素 BGRA ROI 裁剪 + SIMD RGB 转换直供 Layer 1 清晰细节层；Windows（D3D11 单纹理双路 + WASAPI Opus）与 Linux（`libloading` VA-API/NVENC/OpenH264 + `XDamage` + PipeWire Opus）齐平。
- **直连 Rust WS、有序控制批处理与人类租约快路径（`ramulus-media-transport`、`lease_fastpath.rs`）：** 一步到位交付 Loopback + LAN + Tailscale 直连二进制 WS（Host 签发 30 秒单次 SHA-256 票据、并发候选探测、`ramulus-computer-flow-v2` 双确认 `frame_ack`）、Relay `POST /api/computer/sessions/:id/control-batch`（单批 ≤ 16 条有序输入）及活跃人类租约 Rust 微秒级原地校验（`RAMULUS_RUST_INPUT_FASTPATH`，严格禁止 Agent/Pet 进入，抢占/撤权/急停仅释放该租约按键）。
- **Browser Rust 媒体与 Electron 推送（`ramulus-media-browser`、`apps/desktop`）：** 彻底移除 Browser 直连 WS Base64 JSON 与 Electron `<webview>` `capturePage()` 轮询，改用 8 字节二进制 `encodeBrowserFrame`、`webContents.beginFrameSubscription(onlyDirty=true)`（最高 60 FPS）及 Rust 侧 `headless_cdp`/`virtual_display` 原生采集绑定。
- **Host 侧 Rust `RelayMux` 与 Noise XX（`ramulus-relay-core`）：** 实现与 `@libp2p/noise` 和 `@ramulus/relay-transport` 字节级互通的 `Noise_XX_25519_ChaChaPoly_SHA256` 与 9 字节 `RelayMux`，内置 4 级加密前优先级调度器（P0 控制 > P1 交互 > P2 媒体 > P3 24 KiB 公平大流量分片）与零 UDS 拷贝媒体直入（`RAMULUS_RUST_RELAY_MUX`）。
- **Workbench Worker 渲染与诊断 HUD（`packages/workbench-ui`）：** `<ComputerCanvas>` 落地 Dedicated Worker + `OffscreenCanvas` 离屏 WebCodecs 解码绘制与三层防残影合成器（Layer 0 视频、Layer 1 原像素细节、Layer 2 光标/批注），支持 WebRTC/WebCodecs Opus 播放，并在 L3 高级抽屉提供本地化 6 阶段实时性能诊断 HUD。

## 先定义用户体验

| 场景 | 默认行为 | 失败时用户能做什么 |
| --- | --- | --- |
| 从对话打开 Agent 现场 | 用同一份已授权订阅先给新鲜预览，前台再升到连续画面。卡片和分屏共享，不开两条编码流。 | 首帧前显示连接状态。只有同一授权上下文可暂留旧帧，标注年龄并禁用输入。撤权立即清屏。 |
| 读代码、日志、审批内容 | 尽量以源像素显示可见文字。停滚后优先恢复焦点和放大区，静止时停止重复视频。 | 可请求一次清晰刷新。显示分辨率受源、网络或设备哪一项限制。 |
| 接管、拖动、连续输入 | 在申请租约时预热交互画面。确认新鲜画面、目标、几何和租约后才允许写入。预测光标即时绘制，操作结果以 Host 为准。 | 延迟过高时明确显示等待确认。画面失效就暂停输入，保留释放控制和急停入口。 |
| 手机查看、弱网切换 | 优先把带宽给实际可见区域。双指缩放先本地响应，结束后补清晰内容。后台释放媒体，恢复时先取新帧。 | 显示正在重连或低频预览，允许手动刷新和省流。拒绝打洞也能使用获准的中继。 |
| 多人旁观、人工接管 | 只允许一个写入者。优先保证控制者，旁观者独立降级，最后一位离开后回收资源。 | 旁观者看到当前控制者的状态。新增观看者不得让已有控制者黑屏或被迫换编码。 |

沿用自动、清晰、流畅、省流作为偏好。主界面只在影响操作时说明原因，例如「低频预览 · 刷新」或「网络恢复中 · 已暂停输入」。高级诊断分开展示业务路由、视频路径、实际尺寸、呈现帧率和最近一次降级原因。遵循[交互与动效规范](../../../DESIGN.zh-CN.md)。

## 改造前最限制体验的六处耦合

| 代码证据 | 用户影响 | 重构决定 |
| --- | --- | --- |
| [SDK](../../../packages/client/src/computer-client.ts) 的 `relayOnly` 先进入 HTTP。[HTTP 入口](../../../apps/host/src/computer/http.ts) 按中继档位决定 Lite。 | 信令走中继时，视频不能独立争取更快的路径。 | 先接入可用画面，后台再选媒体路径。保留用户显式锁定和隐私限制。 |
| [媒体代理](../../../apps/host/src/computer/media-broker.ts) 的 `fanoutNeedsH264` 让任一 RTC 观看者影响共享编码。单人和多人限速规则不同。 | 慢手机加入可能改变桌面端编码配置。 | 共享捕获源，每个观看端拥有独立订阅、发送队列、恢复和预算。 |
| 固定高 RTT 可让单人直连连续降档。HTTP 另有不同的起始目标和恢复上限。 | 画面初始清晰，随后可能持续发糊。 | 每条路径只有一个带宽估计来源，按新样本和队列变化调节。限制原因可追踪。 |
| [macOS 采集](../../../native/computer/crates/ramulus-computer-macos/src/stream_source.rs) 可从最新 NV12 或 BGRA 缓冲生成 PNG。[画布](../../../packages/workbench-ui/src/computer/ComputerCanvas.tsx) 按显示尺寸绘制并合成局部补帧。 | 已缩小或经 4:2:0 采样的彩色字边缘，保存为 PNG 也无法复原。 | 保留可按需取样的原始像素源。区分编码无损、源像素保真和最终显示清晰度。 |
| RTC 在 Host 按帧循环提交 RTP 包，音频 PCM 通过数据通道传输。[播放端](../../../packages/workbench-ui/src/computer/computer-audio.ts) 有独立音频缓冲。 | 大关键帧可能造成突发，开启声音会抢占带宽。 | 验证发送节奏和反馈闭环，远程音频改用独立压缩音轨。 |
| [Browser 驱动](../../../apps/host/src/browser/driver.ts) 已能接收 CDP 画面，[Relay 客户端](../../../packages/client/src/browser-client.ts) 却轮询 JPEG 并填固定尺寸。 | 点完要等刷新，页面尺寸变化还可能影响映射。 | Browser 复用观看会话和调度，保留自身捕获及输入语义。 |

## 目标架构和所有权

建议把当前按协议分支的连接重构成以下长期边界。名称代表拟议接口。

| 组件 | 所有者 | 责任 |
| --- | --- | --- |
| `ViewerSession` | Host | 每次打开校验目标、可见性、设备授权、隐私及权限代次。分别核准观看、音频和控制，绑定现有输入租约。 |
| `CaptureSource` | 原生驱动或 Browser | 按授权目标、裁剪范围和脱敏策略共享采集。输出单调时间、源尺寸、像素比例、颜色空间、变化区域及几何版本。 |
| `Rendition` | 原生驱动，Host 分配资源 | 维护运动视频、静态原像素补帧或独立预览。只有编码、尺寸、时序、内容权限相符时复用。 |
| `ViewerSubscription` | Host 媒体代理 | 每设备管理传输、预算、拥塞反馈、解码依赖、关键帧恢复和取消。控制者优先，旁观者有最低服务份额。 |
| `ViewerConnection` | Client SDK | 协商能力、切换路径、输入排序、断线恢复和用量状态。按 Host、授权、目标及会话复用本机订阅，引用计数归零即释放。 |
| 呈现与交互 | Workbench 与平台适配器 | 分离视频、静态细节、光标和标注。维护唯一的画面到目标坐标变换。每帧处理避开 React 状态更新。 |

**会话契约。** 打开时 SDK 上报可见区域、物理像素需求、刷新上限、可解码格式、省流偏好与允许的路径。Host 返回 `sessionId`、`subscriptionId`、`generation`、`geometryEpoch`、允许的能力、当前模式和拒绝原因。路径、授权或编码配置变化递增相应代次，禁止旧回调覆盖新画面。`frameSeq` 在订阅代次内单调递增。只将诊断所需的聚合值留在本机，默认不上传屏幕、按键、候选地址和原始标识。

**状态转换。** 打开后先显示预览，再等待独立可解码帧，呈现后进入可交互状态。切路时新旧路径可短暂同时收图，输入只有一个所有者。新画面落屏、旧输入结果收敛、租约仍有效才原子接管。超时保留健康旧路。旧路已断则冻结输入并恢复。撤权、目标变化、隐私幕布或会话结束时立即清理画面、补帧、快照引用、音频和待发输入。急停始终优先于排队的媒体和普通输入，离线时如实显示未确认。

**静止也可以是实时的。** 将最后一次可见变化、最后一次采集源确认和最后一次收到数据分开记录。授权源确认目标、几何和区域版本均未变化时，旧图仍然有效，避免为了保活重复编码。传输心跳仅证明通道可达。接管前若缺少有效的源确认，先取新帧或请 Host 确认基础帧。低频预览只允许观察，进入接管须先恢复能验证操作结果的画面。

## 让运动流畅，让细节可读

1. **缩短采集到编码的路径。** 复用 [macOS](../../../native/computer/crates/ramulus-computer-macos/src/stream_source.rs) 的 ScreenCaptureKit 与 VideoToolbox、[Windows](../../../native/computer/crates/ramulus-computer-windows/src/stream_source.rs) 的 WGC 与硬件编码。优先 GPU 内缩放和转换。测量每处显存回读、复制、同步等待。禁止为预览重复抓取完整桌面。[Linux](../../../native/computer/crates/ramulus-computer-linux/src/stream_source.rs) 目前发 PNG，先完善变化区域和静态显示，再验证持续输出真实硬编码流后开放对应能力。
2. **运动与细节分层。** 流畅层以 H.264 为互通基线，在设备实测支持时对照 HEVC。按可见面积、有效吞吐和解码预算选尺寸，先测试 720p30、1080p60 和原生分辨率，只有采集、编码、解码与屏幕都能持续满足时才试 120 Hz。以 2 秒窗口识别持续运动，输入到达立即唤醒。光标闪烁只使局部失效。停稳 150–300 ms 试发优先区域，与现有 650 ms 对照。限制每秒补帧字节和同时解码数。
3. **保住源像素。** 允许时从同一授权目标的原始 BGRA 表面取裁片，按需试验 256 或 512 像素分块。先验证坐标、缩放、颜色矩阵、全量程与有限量程、透明度和 HDR 转 SDR。仅能访问缩放表面时明确标注有效分辨率。4:4:4 视频和 AV1 留给能力探测及功耗对照，避免把支持编码误当成硬解可用。参照 [Parsec 的颜色与硬件约束](https://support.parsec.app/hc/en-us/articles/32381568346644-Hardware-and-Software-Compatibility)。
4. **防止旧字覆盖新字。** 补丁携带源矩形、代次、几何版本、基础帧序号和区域修订号。只合成匹配底图且此后未变化的区域。移动、窗口遮挡、重排或缺少变化信息时立即失效。RTC 用已协商的 RTP 时间戳与呈现回调关联源帧，处理回绕和重启。无法可靠关联时停用局部覆盖，改用经确认的静止全图。不要把旧补丁画到正在播放的视频上。
5. **减少呈现排队。** WebCodecs 对照工作线程解码和现有画布，关闭被替换的 `VideoFrame`。RTC 优先直接视频合成。已解码时显示最新可用帧，编码态丢失参考帧时等 IDR 并合并恢复请求。显示器 60 Hz 时避免排队播放 120 FPS。横竖屏、缩放和虚拟屏改尺寸时冻结旧映射，直到新几何首帧呈现。 [WebCodecs](https://www.w3.org/TR/webcodecs/) · [视频帧回调](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)

## 传输与实时控制

**路线。** 已验证低延迟直连保留二进制 WS 与 WebCodecs。公网连续画面优先试 WebRTC，已允许的直接路径和仅中继 TURN 分开授权，业务 WSS 保持热备。未授权公网探测、能力不符或协商失败时保留原路径。经授权的托管中继允许拒绝打洞的用户获得连续画面。TCP 受限网络对比 TURN/TLS 与 HTTP，选实际可用且排队少的通道。打洞开关、凭据和回退遵循[中继方案](relay-modernization.md)。

**发包基线与 Rust 替代。** 在 Rust 化前的 `werift@0.29.2` 基线中，16/96/256 KiB 模拟 IDR 分别产生 14/83/219 个无节奏 RTP 包（`getPacingBitrateBps() = 0`），96 KiB 在 8 Mbps 下会产生约 98 ms 连续突发。如今 `ramulus-media-rtc`（`str0m` + 漏桶 Pacing + TWCC/GCC → `BweController`）已彻底取代 `werift`，大关键帧按平滑节奏发送并保持零拷贝共享。参照 [WebRTC 发送调度](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/pacing/g3doc/index.md)。

**闭环。** 每个接收者选择一个吞吐估计来源。先预留控制、音频与重传空间，再分配视频和补丁。每 250 ms 检查队列年龄和接收端积压，按新反馈更新。超过两帧目标周期先丢过期补丁和未编码旧帧，持续拥塞才降视频预算。慢解码优先降像素或帧率，稳定高 RTT 只参与选路。受限与恢复均记录原因。共享编码不能被最慢订阅者反复重设。若资源不足以开第二路，旁观端转独立预览并明确原因。

**输入与声音。** 可靠有序发送离散动作，移动可替换，滚轮合并保留方向和边界。切换时校验 `leaseId`、`seq`、目标和几何，按键释放、拖拽结束、中文输入法组合提交都要验证恰好一次的用户效果。结果未知时停止后续写入，沿用撤租逻辑。48 kHz 双声道 PCM16 仅负载就要 1.536 Mbps。广域网试用独立 [Opus 音轨](https://www.rfc-editor.org/rfc/rfc7587.html)，测 32–96 kbps、静音、时钟漂移及恢复。延迟音频不得阻塞画面或输入。

**切换不能留下按下状态。** [手势引擎](../../../packages/workbench-ui/src/computer/GestureCursorEngine.tsx) 在远程或指针锁定时可连续发送按下、移动和抬起。健康切路延后到按键和拖拽结束。断路时由 Host 仅清理当前租约仍持有的按键与指针状态，取消输入法组合，验证释放成功再接管。不可在新路径合成第二次点击，也不可释放本机用户或新租约持有的按键。

**何时下沉原生。** 先复用现有 RTC 栈，按同一录制负载与网络条件对照原生发送器。若 Node 事件循环、逐包分配或反馈延迟持续主导尾延迟，再将分包、节奏控制、拥塞估计和加密移到隔离的原生媒体进程。Host 仍负责授权、签发短期会话能力、撤销和审计，媒体进程不接受桌面操作。禁止同时运行两套码率控制器。

## Browser 和多人观看

Browser 先把 CDP 的最新 JPEG 以二进制送达，去掉下游重复 Base64 转换，透传真实图像尺寸、页面视口、滚动和缩放。每个接收者只保留一幅待发图。CDP 确认由采集端按有界队列驱动，慢端不能拖住所有人。交互后优先推变化帧，静止补清晰图。视频化前先测 JPEG 解码再编码的耗时和二次损失。需要持续视频时试验授权页面专用捕获，禁止扩大到整个桌面。

多人先做共享采集、按需双档编码和逐端直发。单源上行饱和且多人需求成立再试 SFU。TURN 转发加密包，SFU 可能终止逐跳媒体加密。若要求中继无法读取内容，需验证帧级加密、成员变更换钥和撤权，缺少支持时停用该路径。参照 [SFrame](https://www.rfc-editor.org/rfc/rfc9605.html) 与 [WebRTC 编码变换](https://www.w3.org/TR/webrtc-encoded-transform/)。

## 商业边界和失败体验

[现有权益契约](../../../packages/core/src/cloud-account.ts) 已区分 `computerLiveRelay`、`largeMediaRelay` 和 `relayTier`。建议由服务端单独判断托管媒体使用权，返回可用模式、剩余额度、重置时间及限制原因。局域网、已有私网、授权直连和自托管保留设备可实现的画质，云服务额度只作用于实际使用的托管资源。计费失联时保留有效的本地权限，禁止自动开通付费流量。

用户看得到哪些流量消耗额度。接近上限时先提醒，提供省流和切换已允许路径。耗尽时停止托管连续画面，保留可用的预览、授权操作和恢复入口。画面不够新鲜时禁止继续远程输入。不得扣除直连视频用量、自动超额收费、强制开启打洞或用人为模糊促销。

## 交付顺序和验收

| 顺序 | 可独立回退的交付 | 继续投入的判据 |
| --- | --- | --- |
| 1 | 分段测量，修复固定 RTT 降档和 HTTP 恢复上限，Browser 尺寸修正 | 健康的 220 ms 链路不连续降档。复现并解释每次降质。 |
| 2 | 抽离订阅，原像素局部补帧与移动端映射，单人及双人 | 停稳到清晰 P95 先以 500 ms 为目标，旧补丁、误点和重复输入为零。慢端加入时控制端呈现帧率下降不超过 10%。 |
| 3 | 直接与仅中继 RTC、发包节奏、音轨、授权和用量 | 在 80 ms RTT、8 Mbps、1% 丢包下对照 720p30，输入到对应画面 P95 目标不超过 180 ms，连续运动冻结时间占比低于 1%。 |
| 4 | 依据瓶颈分别评估原生发送、第二路编码、多人 SFU | 与上一阶段同条件比较。只有收益覆盖额外延迟、设备消耗、运维和隐私成本才启用。 |

**把 180 ms 目标拆开。** 在 80 ms 往返的测试链路上，先给输入排队 5 ms、Host 分发和应用响应 12 ms、等采集 33 ms、编码 10 ms、额外发送等待与抖动缓冲 20 ms、解码和呈现 20 ms。合计剩余处理预算 100 ms。这是逐段排查用的预算，最终按同一次动作的整体 P95 验收，不相加各段分位数。远距离网络另报相对该路径空载回显的额外等待，不能承诺跨洲固定时延。

使用[中继测试矩阵](relay-modernization.md)并补充以下要求。所有目标需按平台和负载分别公布，不能把控制器实验当成真机结果。

- 从打开到新鲜首帧、从接管到可输入、从事件到 Host 确认及对应画面分开测。测试页用可见序号关联输入，高速摄影抽检。按 [WebRTC 统计](https://www.w3.org/TR/webrtc-stats/) 记录运动冻结，另设计时器识别再也没来下一帧的挂起。
- 固定字号、缩放和源图，比较原生、普通视频与细节层的彩色小字、终端光标、滚动停稳、暗色细线和截图一致性。记录文字识别、人工误读、清晰耗时、每分钟字节和解码功耗。验证敏感目标切换后缓存清除。
- 覆盖 macOS、Windows、Linux，桌面、浏览器与真实手机平板。持续 30 分钟观察发热、内存、音画漂移和续航。注入关键帧丢失、切网、UDP 封锁、额度耗尽、租约抢占、撤权和后台恢复。保留同一会话的匿名时间线与每个失败原因。

## 并行实施与集成计划

先固定接口和复现条件，随后按表并行推进。每一行是交付要求，完成情况以代码、测试与验收记录为准。

| 工作 | 改动范围与交接点 | 独立验收与回退 |
| --- | --- | --- |
| A 画质控制 | Host 媒体代理管理每个订阅的压力信号、降档和恢复。保持已有遥测入口，保留原始预设和显示上限。 | 回放健康高 RTT、解码过载、真实背压和多人进出，确认恢复。独立撤回控制器。 |
| B Browser | Host 浏览器采集、SDK 传输和视图使用实际图像及页面尺寸，按可见性与交互调度，增加有界变化推送。 | 覆盖缩放、慢接收、取消、隐藏和断线，保留单请求截图回退。 |
| C 中继调度 | Mux 在加密前决定写入顺序，限制大流连续占用，维持流内顺序和流控。 | 同一模拟链路比较首包、P95 和吞吐，覆盖取消、背压和饥饿。可单独恢复原调度。 |
| D 观看与授权 | SDK 与 Workbench 区分接收、呈现和交互，补齐显示反馈与恢复。Host 与设备双向批准后才允许公网直连，签发和撤销按同一授权代次校验。 | 检查默认关闭、撤权、旧帧丢弃、切网输入、故障回退和真实渲染，失败回到已验证通道。 |
| E 托管路径 | 完成 A、D 后试点独立 RTC、仅中继 TURN 和可选直连。媒体用量由服务端按会话幂等核对，先模拟结算。 | 先测隔离凭据与预算耗尽，再验证跨网、双端候选、重传和计费对账。独立停发凭据，保留控制。 |
| F 原生优化 | 依据逐段耗时决定原像素裁片、第二编码档、音轨和原生发送器的实施顺序。 | 用相同内容与设备对照耗时、清晰度、发热和电耗。无法稳定获益时保留当前编码路径。 |

**集成顺序。** A 至 D 先分别做回归，再合并测试 Viewer、终端和文件并发。先验证单一写入者、静止画面恢复、权限撤销和慢接收，再比较延迟。E 的外部试点依赖真实跨网设备、短期凭据与服务预算，F 中的额外编码和 SFU 依赖明确的性能证据。每次放量记录版本、能力开关、对照组、故障样本和回退结果。未经验证不承诺帧率、费用或服务等级。
