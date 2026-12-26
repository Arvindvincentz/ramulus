# Ramulus 中继与 Viewer 串流改造方案

[English](../../en/architecture/relay-modernization.md) · [文档](../index.md) · [客户端架构](clients.md) · [Viewer 串流重构提案](viewer-streaming.md)

Cloudflare WSS 443 负责配对、信令和兜底。第一条通过验证的路径可立即使用。自动模式下，已配对的设备随后可将日常业务切换到直连，无需安装 Tailscale。视频和托管 TURN 单独控制。下文的区域中继和媒体试点指标仍是 2026-12-12 设计评审的建议。

## 工作树验证结果

后文的部署观察与对照实验记录改造起点。授权和切换见 [Viewer 实施状态](viewer-streaming.md)。

| 改动 | 证据和边界 |
| --- | --- |
| 应用数据通道 | 在同机双 Host 环境中为 Relay 增加 550 毫秒往返延迟。交替进行五轮测试，每条路径各读取目录 30 次，Relay 和直连的 P95 分别为 557 毫秒和 3 毫秒。在独立的 UDP 端口映射模拟中，双方发包后才放行，24、100 和 220 毫秒往返延迟下均成功升级。直连持续变慢后，客户端改用更快的 Relay，随后恢复直连。单独限制为公网反射候选时，本地回环未能完成握手，仍可经 Relay 读取。以上结果无法推断跨运营商打洞成功率。 |
| 恢复直连 | 上次使用的 Relay 与符合条件的直连同时启动，仍给直连留出 120 毫秒优先窗口。自动模式下首次重检到可用直连后，前台 SDK 自动复核该地址的签名证明。隔离回环环境模拟 LAN 故障，在本地 Relay 重启前后分别测试，从开始复核到切回 LAN 约 1.55 秒和 1.54 秒，撤权后两条路径都拒绝访问。该时间不含故障发现或公网打洞。 |
| 手动换路 | 隔离回环环境下，在本地 Relay 重启前后各走一轮 Relay → LAN → Relay → LAN。每轮只取一次初始快照，四次事件订阅使用同一游标。六次换路各验证一次新地址，从选择到收到新事件流响应头耗时 15–49 毫秒。模拟目标不可达和偏好保存失败时，SDK 维持在线。这些数据只衡量控制链路，未包含公网延迟和视频首帧。 |
| 加密前的 Mux 调度 | 模拟 8 Mbps 链路并发下载 4 MiB，若干轮本地实验中小请求 P95 从 462 ms 降到 191–312 ms。下载耗时从 4.294 秒变为 4.289–4.563 秒。这个实验衡量排队竞争，无法据此推算公网画面延迟。 |
| 单人自适应 | 稳定的高 RTT 本身不再触发降档。用新的探测序号区分排队增长和物理距离。解码压力先降帧，延迟增长伴随积压或丢帧时才考虑降码率。健康的媒体样本可触发恢复。HTTP 画质跟随所选预设，多人观看恢复共享采集上限。 |
| Browser 走 Relay | 非计量 Relay 的已配对 CDP 会话支持有界 JPEG 变化推送。计量或不支持的会话保留单请求截图。隐藏视图时取消工作。 |
| 验证 | 本地双 Host 环境强制通过 Relay 配对并读取 Computer 设置成功。缺少同意时返回 HTTP 403。撤权后同一设备收到 HTTP 401。未覆盖公网 ICE、Cloudflare 部署、真机采集和用户扣费。 |

## 从用户症状定位链路

| 现象 | 先核对 | 优先处理 |
| --- | --- | --- |
| 操作确认很快，画面隔几秒才变 | Computer 的 `relayLite` 标记或 Browser 的 `http_fallback`、计量状态 | 区分低频预览和连续串流。缩短 RTT 无法消除两秒的发送间隔。 |
| 刚打开很清楚，十几秒内又糊又卡 | WS 或 WebRTC 单人观看时的码率目标、基础 RTT 和最新一次降档原因 | 修正固定 RTT 阈值，复核采集分辨率和接收端负载。 |
| 独看正常，打开文件后连终端也慢 | 同一 Relay 的发送队列年龄、流控等待和 Host 回显 | 先隔离大流突发，再比较区域。 |
| 指针跟手，按键或点击后内容迟迟不变 | 分别看本地预测、Host 确认和首个对应画面 | 测输入排队和视频积压，防止预测光标掩盖真实延迟。 |
| 运动尚可，停下后小字仍糊 | 实际编码尺寸、画布物理像素、缩放和高清补帧是否到达 | 让静止文字恢复清晰，保留运动时的低延迟。 |

## 当前部署与测量

| 证据 | 观察 | 能据此判断什么 |
| --- | --- | --- |
| 公开端点，2026-12-12 03:43 SGT | `relay.ramulus.app/healthz` 连续 6 次返回 200，HTTP/2。首个新连接 TTFB 804 ms。5 次复用连接的 TTFB 为 196–269 ms，中位数 217 ms，全从 `LAX` 入口接入。 | 这台设备当前路径到 Worker 的开销。样本只有一个网络出口，健康检查未经过 Host 及其 Durable Object。 |
| 公开 `/v1/info` | 返回 `ramulus-relay-v2`、产品档位 `free`、Web 邀请入口 `https://ramulus.app/invite`，入口区域为 `LAX`。 | 产品档位与 Cloudflare 账号套餐是独立设置。入口区域也无法定位实际承载 Host 会话的对象。 |
| 应用基线 | `5340737` 及工作树已有 HTTP 流标记、后台保留连接至空闲期限、Mux 去除第二层 SSE 攒批。 | 核对发布差异并回归，旧排查中的 85 ms 二次等待、32 秒断开和 45 秒静止断流不宜直接当成当前结论。 |

入口 Worker 先验证接入令牌，再按 Host 注册身份路由到同一个 `HostSessionDO`。Host 主动建立一条出站 WebSocket，每台设备单独建立会话，转发的是 Noise 密文。DO 管理会话编号、连接和公平配额，Host 继续管理配对、授权与业务状态。 [Relay transport](../../../packages/relay-transport/README.zh-CN.md) · [自托管 Relay](../../../apps/relay/README.zh-CN.md)

部署版本、绑定和用量快照由运营方单独留存。复核时将 Worker 请求量、命名空间指标与实际账单分开。 [Wrangler 命令](https://developers.cloudflare.com/workers/wrangler/commands/workers/) · [DO 指标](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)

## 改造前 Viewer 和 Relay 的耦合

完整的采集、编码、观看订阅、输入与产品体验决策见[Viewer 串流重构提案](viewer-streaming.md)。这里保留现状、基线和跨路径对照。

一次会话同时记录 Host 路由、媒体载体、输入载体、实际权益和降级原因。`relayOnly` 在协议偏好之前就进入 HTTP，现阶段从官方 Relay 连接时单选 WebRTC 无法升级。直连失败也可落到 HTTP，因此只看 `relay_abr` 无法判断是否经过 Cloudflare。 [SDK 协商](../../../packages/client/src/computer-client.ts) · [Host 分档](../../../apps/host/src/computer/http.ts) · [媒体代理](../../../apps/host/src/computer/media-broker.ts)

| 当前路径 | 画面与输入 | 影响 |
| --- | --- | --- |
| Computer `local_ws` | 已验证的直连地址，含局域网或用户已有的私网。二进制 WS、WebCodecs、累计收帧确认和同连接控制。 | 支持高刷新率。交互放大超过 1 倍后，Viewer 在该路径防抖约 240 ms 请求局部高清补帧。 |
| Computer `webrtc` | Host API 交换 SDP 和 ICE，H.264 RTP 交给视频元素，可靠控制通道和无序遥测通道分开。 | 需另测抖动缓冲、丢包和解码。声明 TWCC、处理 PLI 尚不足以证明反馈驱动了编码器。视频轨不会自动携带无损图片补帧。 |
| Computer 普通 `relay_abr` | `stream-http` 下行，`control` POST 上行。单观看者由 128 KiB 流队列背压调节，大关键帧可在近空队列通过。 | 默认实验初始请求 60 FPS、20 Mbps，降档从至多 4 Mbps 乘 0.65 并减 5 FPS，恢复每 5 秒乘 1.25 并加 5 FPS，受上限约束。首次拥塞后可能长期低于初始清晰度。 |
| Computer Lite | Host 在 Relay 入口且有效权益为免费时启用。单独观看初始请求 1 FPS、250 kbps，最多每 2 秒转发一幅独立画面，丢弃差分和局部补帧，静音，光标间隔至少 600 ms。 | 0.5 FPS 是上限。到期遇到差分帧还要等新关键帧。保活约 60 秒，SDK 不发主动画面探针。应明确显示「低频预览」。 |
| Browser Viewer | 直连可用 WS。Relay 通过 HTTP 取 JPEG，按量时质量 52、每 2.5 秒轮询，非按量时每 750 ms 一次，动作后可额外刷新。 | 回调宽高写死为 `1440×900`。先核对原图、页面视口和输入坐标。Computer 编码器调参无法改善这条链路。 |

[Browser 传输](../../../packages/client/src/browser-client.ts) · [Viewer 输入与遥测](../../../packages/workbench-ui/src/computer/ComputerStageView.tsx) · [解码与呈现](../../../packages/workbench-ui/src/computer/ComputerCanvas.tsx) · [Computer 架构](computer-control.md)

## 两个可复现的基线实验

### 稳定的高 RTT 也会不断降档

复用 [MediaBroker 测试夹具](../../../apps/host/src/computer/media-broker.test.ts) 的模拟 IPC、隔离 SQLite 和可控时钟，单个回环 WS 每秒提交一次 `stream.telemetry`，共 14 次。固定解码 4 ms、渲染 60 FPS、丢帧 0，只改变上报的 RTT。记录 `stream.reconfigure` 请求，单位为 FPS / Mbps。

| RTT | 初始 | 第 1 次 | 第 6 次 | 第 13 次 |
| --- | --- | --- | --- | --- |
| 80 ms | 60 / 20 | 不变 | 不变 | 不变 |
| 220 ms | 60 / 20 | 50 / 14.4 | 5 / 2.786 | 5 / 0.300 |

单人 WS 和 WebRTC 共用控制器。RTT 超过 180 ms、解码超过 28 ms、缓冲至少 6 帧或丢帧至少 3 帧，任一项就能触发降档，冷却 500 ms，每次减 10 FPS、码率乘 0.72。SDK 每 3 秒探测一次，Viewer 最快每秒上报一次，同一个 RTT 可能被重复使用。HTTP 跳过此遥测。实验验证了控制器行为，未运行真实采集、编码或公网 WebRTC。

### 大文件挤占小请求

用真实 [RelayMux](../../../packages/relay-transport/src/mux.ts)、Noise 和 [SocketStream](../../../packages/relay-transport/src/channel.ts)，双向各一条有序模拟链路，8 Mbps、单向传播 40 ms、无丢包。预热后每隔 100 ms 发一个返回两字节的小 GET，共 40 个，同时可下载 4 MiB。每组独立运行三轮，表中是各轮分位数的范围。

| socket 写缓冲上限 | 并发下载 | 小 GET P50 | 小 GET P95 | 下载完成 |
| --- | --- | --- | --- | --- |
| 512 KiB | 无 | 83–86 ms | 86–95 ms | — |
| 512 KiB | 有 | 384–389 ms | 465–471 ms | 4.295–4.305 s |
| 128 KiB | 有 | 164–178 ms | 193–250 ms | 4.288–4.516 s |

在 8 Mbps 下，串行发完 58 KiB 约需 59 ms，384 KiB 约需 393 ms。该实验隔离了排队影响，未模拟 TCP 丢包、Cloudflare 或原生视频。128 KiB 仅作敏感性对照。长距离高带宽链路需要足够的在途数据，先限制等待发送的数据年龄，再校准窗口。

### 复测大文件和丢包

**同时上传和下载。** 一个方向的文件数据可能挡住反向流的多条回执，使其集中到达。发送端据此估算带宽时会放大队列。双方在 [WebSocket 流上协商](../../../packages/relay-transport/README.zh-CN.md)后，接收端在同时发送大文件时用原有回执报告实际收包速率。发送端据此安排文件记录的发送间隔，共享写队列、控制帧和终端输入不用等待这个计时器。原有的每条流额度仍按已消费的字节数计算。这一做法参考了 [DERP 限制单批发送量的调度原则](https://github.com/tailscale/tailscale/blob/main/derp/derpserver/derpserver.go#L2598-L2650)，保留应用流的可靠传输。

运行 `pnpm exec node scripts/bench-peer-relay.ts --bidirectional --duplex --parallel=3 --delay=40 --mbps=8`。隔离 Host 在接收三个独立的 4 MiB 附件时，同时提供另外三个各 4 MiB 的预览文件。测试逐个校验文件，核对一次重命名的回执和事件，并记录两个方向的代理排队峰值、双向全部完成时间和终端回显分位数。添加 `--down-mbps=30` 可改为下行更快，使用 `--mbps=30 --down-mbps=8` 则上行更快。添加 `--metered` 使用普通额度回补，添加 `--browser` 进行浏览器测试，采样期间保持标签页可见。

**消息开销。** 并发 WebSocket 压测会输出隔离 Relay 的 `sessionTraffic` 累计值。比较 `fromDeviceMessages` 和 `fromHostMessages` 时，也要看 `fromDeviceBytes`、`fromHostBytes`、回显延迟及采样节奏。[DERP 分别统计包数和字节数](https://github.com/tailscale/tailscale/blob/main/derp/derpserver/derpserver.go#L3020-L3024)，消息数减少并不意味着流量会等比例下降。累计值包含建连和交互请求。同一会话内重复测试时，减去上次快照可得到新增流量。详见 [Relay 统计范围](../../../apps/relay/README.zh-CN.md)。

**带宽变化。** 运行 `pnpm exec node scripts/bench-peer-relay.ts --bidirectional --duplex --parallel=3 --delay=60 --mbps=30 --dip-mbps=4`。代理在一秒后把带宽从 30 Mbps 降至 4 Mbps，三秒后恢复初始速率。两次切换都会计入已经排队的字节。添加 `--dip-leg=up` 或 `--dip-leg=down` 可只改变一个方向。每行 `probes` 依次记录从传输开始到输入发出的时间、终端回显往返时间和授权读取耗时，单位为毫秒。比较各轮结果前，检查最大采样延迟 `maxCadenceSlipMs` 和启动代理计时的耗时 `armMs`。分别比较两个方向的完成时间和全部文件传完的时间。

[DERP 测量排队时间](https://github.com/tailscale/tailscale/blob/main/derp/derpserver/derpserver.go#L2281-L2291)，[quic-go 限制突发发送量](https://github.com/quic-go/quic-go/blob/master/internal/congestion/pacer.go#L28-L57)。WebSocket 多路复用使用本地记录时间戳和已协商的速率来限制排队的文件数据。反馈沿用现有回执格式，发送端可利用文件记录判断带宽是否恢复。

**上传期间的交互。** 参考 [DERP 的控制帧优先级和单批发送上限](https://github.com/tailscale/tailscale/blob/main/derp/derpserver/derpserver.go#L2598-L2650)，客户端在加密前限制同一 WebSocket 上并发上传的发送量。上传和下载分别估算速率。客户端只在有近期参考延迟且回补持续滞后时放慢文件发送。检查吞吐、代理排队峰值和输入回显分位数时，还要比较消息数。响应变快时，终端会把更少的输入合并到同一请求里。详见[传输约定](../../../packages/relay-transport/README.zh-CN.md)。

在有 POSIX 终端的环境中运行 `pnpm exec node scripts/bench-peer-relay.ts --upload --parallel=3 --delay=40 --mbps=8`。每个附件包含 4 MiB 独立随机数据。脚本建立隔离的终端和事件订阅，每 250 毫秒输入一行带编号的文本并读取设备授权。它检查每行经终端事件流按序返回，各附件仅提交一次，落盘文件的 SHA-256 匹配，并核对一次项目重命名的回执和事件。用 `--browser` 在可见的浏览器标签页复测，用 `--metered` 验证普通回补阈值。默认终端计时覆盖 SDK 的 HTTP 输入合并和 SSE 回显。添加 `--duplex` 后，测试使用 SDK 终端连接，要求全程只建立一条双向流，且不回退到 HTTP 输入。两种模式都使用回环代理，公网链路仍需单独测量。

运行 `pnpm exec node scripts/bench-peer-relay.ts --bulk --ws-only --parallel=3 --fixed-cadence --delay=40 --mbps=8` 可并行下载三个各含 4 MiB 独立随机数据的文件。期间每 250 毫秒读取一次设备授权，前一请求尚未完成时仍继续采样。比较端到端延迟分位数、代理串行发送排队峰值、各文件完成时间及校验字节数。请求到达代理前还可能在 SDK 等待。添加 `--repeat` 可在同一 Node 会话复测，`--metered` 可验证普通额度回补阈值，`--browser` 可在浏览器中验证文件摘要。不加 `--fixed-cadence` 时，每次探测等待前一请求完成后再过 40 毫秒发出。

[Tailscale DERP](https://github.com/tailscale/tailscale/blob/main/derp/derpserver/derpserver.go#L2281-L2293) 会测量数据包排队时间，并[限制每批待发送工作](https://github.com/tailscale/tailscale/blob/main/derp/derpserver/derpserver.go#L2414-L2448)。Ramulus 的文件传输需要按序完整交付。[WebSocket 多路复用层](../../../packages/relay-transport/README.zh-CN.md)在加密记录进入串行写队列前控制各条流的发送份额。Host 可利用旧客户端的普通额度回补限制排队。更小的回补批次仅用于双方协商成功的非计量响应。

**旧 Host 的下载调度。** 客户端先看身份应答中的 `sharedDownloads` 和文件应答中的 `responseCredit`。发送端已支持共享调度时由发送端控速。对两者均未声明的旧端，客户端可以错开完整文件请求，并暂缓归还已消费额度，让已经排队的数据先传完。每条流分别计数，空闲保护间隔由块到达速度决定。收到快速样本后短时跳过错峰。测试时固定发送端版本，同时检查冷启动、再次读取、计量模式、快速链路和调用方取消。单独记录 SDK 等待、网络排队与文件总耗时。见[传输约定](../../../packages/relay-transport/README.zh-CN.md)。

使用 `pnpm exec node scripts/bench-peer-relay.ts --bulk --first-file` 验证无历史下载时的首次文件读取。添加 `--nat --direct-only` 可测试直连，使用 `--attachment` 可测试已入库的附件。用 `--cut` 替换 `--first-file` 可在传输途中阻断数据报。直连时还可用 `--reset-channel` 关闭通道。分别使用 `--replace-on-resume` 或 `--meter-on-resume` 在续传前更换文件或切换到计量模式，两种情况下均须保留原始文件内容。使用 `--browser --bulk --cold` 可在前台浏览器标签页验证首次读取停滞。

运行 `pnpm exec node scripts/bench-peer-relay.ts --bulk --ws-only --delay=70`，在带延迟的 WebSocket 上下载 4 MiB 文件。改用 `--delay=40 --mbps=8` 可限制 TCP 链路速率。每轮先独立下载一次，再穿插小请求重复下载。代理保持 TCP 顺序。延迟以毫秒为单位，按每个方向施加。带宽上限仅作用于 WebSocket 代理的每个方向。

去掉 `--ws-only` 测试 UDP 中继，或加上 `--direct-only --nat` 测试 WebRTC 直连。通道建立后再给两条路径的两个方向施加相同的传播延迟。最后一次下载会在超过 800 字节的 UDP 数据报中每百包丢一包。添加 `--cold` 可在丢包阶段换成同样大小的未读文件。复核请求次数、续传偏移量、完整字节对比、小请求延迟和 CPU 耗时。测试在同一 Node 进程内运行，无法模拟运营商网络。近期通过非计量 WebSocket 完整读取过同一版本时，可使用缓存的摘要。兼容的 Host 还可在首次下载时通过[区间响应中的完整表示摘要](https://www.rfc-editor.org/rfc/rfc9530#section-3)支持续传。这里参考了 [Tailscale Taildrop](https://github.com/tailscale/tailscale/blob/main/feature/taildrop/resume.go) 续传时核对内容的做法。Ramulus 在交付前校验重组后的完整 Blob。验证真实浏览器时，给基准脚本添加 `--browser --bulk`，在前台标签页打开输出的回环地址。测试会在第二次读取开始后暂停传输，校验补齐后的文件，再通过 WebSocket 读取同一文件，并确认普通读取仍走原有对等路径。

## 优先修复交互与画质

1. **让数据能解释卡顿。** 把 `stream.stats.pipeline` 中采集、提交编码、完成编码和耗时接到 Viewer，补充每个观看者的发送等待、收帧、解码、呈现和丢弃原因。`stream.frame_ack` 只表示收到。WebCodecs 记录 `decodeQueueSize`、解码完成至绘制时间和被覆盖帧，RTC 按统计增量算 `ΔjitterBufferDelay / ΔjitterBufferEmittedCount`、丢包和解码，分母为零时记缺失。用 `requestVideoFrameCallback` 观察提交合成的节拍。记录实际尺寸、编解码器、可获取的硬解状态、目标与实际码率及每次调档理由。 [WebRTC 统计](https://www.w3.org/TR/webrtc-stats/) · [WebCodecs](https://www.w3.org/TR/webcodecs/) · [视频回调](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
2. **分开距离、拥塞和解码瓶颈。** 试用每条路径最近 30 秒 RTT 的低分位作基线，按探针序号去重，切网重置。连续两个新窗口排队增加且伴随吞吐不足或丢包时降码率，队列触顶立即止损。解码积压先限帧率或像素，单独高 RTT 只影响选路。健康 5 秒小步恢复到用户预设、屏幕刷新和实测吞吐共同允许的范围。HTTP 从实际生效值起步，分离产品上限和临时降档。RTC 只保留一个码率决策者，先验证发送端反馈闭环。
3. **运动时保新鲜，停下后保小字。** 当前自动与流畅最大 `2880×1800`，清晰 `3840×2400`，节流 `1280×800`。4 Mbps 分给 `2880×1800@60` 约为每像素每帧 0.013 bit，仅作预算提示。按可见区域、设备像素比、源尺寸和预设确定输出，避免重复缩放。滚动优先稳定节拍，文字编辑优先分辨率，停稳后对照已有 650 ms 无损刷新，优先发可见区域。按会话代次、`geometryEpoch` 和基础帧序号淘汰过期补丁。RTC 另验授权的静态图片通道，Lite 限额内只替换下一幅预览。 [采集预设](../../../apps/host/src/computer/coordinator.ts)
4. **每个观看者独立恢复。** 共享采集时慢端只保留最新可解码画面，预测链断裂就等待新 IDR，合并关键帧请求，禁止把任意差分帧拼到旧画面。先测一快一慢、Lite 加全速、隐藏和恢复，再决定是否为低频预览独立抽帧。第二路编码需证明 CPU、GPU 和功耗预算足够。
5. **缩短输入排队。** 当前 HTTP 同时仅一条输入在途，WS 和 RTC 有序离散输入最多 12 条，移动和滚轮可合并。220 ms 往返下，串行 5 次操作仅等待确认就约 1.1 秒。先试有序控制通道或带序号的短批次，按租约和几何版本验证，逐条返回结果。点击、按下与释放必须保序。失联按 Host 的未知结果和撤租语义处理，禁止盲目重放。
6. **Browser 单独改。** 先返回真实尺寸和截图序号，操作后优先刷新，隐藏时暂停。再试由画面变化触发的二进制推送，单接收者最多一张待发图，静止时补高清，保留限频轮询。按实际字节、动作到可见变化和文字可读性决定是否继续投入视频编码。

## 优化 Cloudflare 主路径

1. **分开测 Worker、Host 和排队。** 记录建连至首个有效事件、Relay 心跳 RTT、同一条已验证连接上的 Host 回显 RTT、Mux 排队与 socket drain 等待、断线原因。按入口区域、路径和发布版本聚合。公开健康检查保持轻量，端到端探测用已配对的测试设备。按会话批量上报计数，日志仅保留诊断所需字段，排除原始令牌、业务载荷和候选地址。 [Cloudflare DO 指标](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)
2. **按流调度。** 普通流从 512 KiB 窗口开始。同一 WebSocket 上的并发文件响应共享自适应目标，各自保有最低份额。普通额度回补阈值为 128 KiB，协商成功的非计量下载可用 32 KiB。所有流共用串行写队列。加密前优先流控、输入确认、终端与首个事件，再对视频与文件按字节公平轮转。保持流内顺序、文件最低份额和单设备上限。先试 16–32 KiB 的大流突发，比较队列年龄、吞吐和配额消耗。Noise 加密后无法抢占，云端也看不到流类型。[Host SSE](../../../apps/host/src/server.ts) 当前在空闲后立即发首批，Relay 默认窗口 50 ms。保留生产端合批，测首字、终端回显和消息数。[客户端网络分档](../../../packages/client/src/local-cache.ts) 在未知 RTT 时保守，已有实测值时结合省流设置和网络状态判断。该分档与视频权益独立。 [SDK 恢复与缓存](../../../packages/client/README.zh-CN.md)
3. **延续休眠和热连接。** 保留 DO WebSocket Hibernation 自动应答，客户端继续按正常空闲期限回收连接。核对本地 DO 改动上线前后的唤醒、CPU、SQL 读写与建连次数。重点验证休眠唤醒后的 attachment 重建、Host 握手替换、会话编号唯一性和午夜配额滚动。配额批量持久化要验证进程退出和低频流量反复休眠后的计数损失，确认漂移有界后再调整批量大小。 [Cloudflare WebSocket 休眠](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) · [DO 生命周期](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
4. **在 Cloudflare 上用新对象做选址对照。** 选取代表性的 Host 与设备网络，在隔离测试环境比较默认选址与 `apac`，记录两端出口以及完整路径 P50/P95，覆盖 Host 经代理转出的情况。优先对新 Host 试点。若用户集中在东北亚或东南亚，再分别用新对象对照 `apac-ne` 或 `apac-se`。提示只在对象首次创建时生效，且是尽力而为。现有对象需要独立的迁移设计，包含注册身份到主对象的唯一所有权、旧连接退场和配额接续。生产域名继续按同一 Host 注册身份路由，避免按浏览器 PoP 创建各自的主对象。 [Cloudflare 对象选址](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint)

## 区域中继与自动选路

Tailscale 让接收端公布常驻 DERP，发送端按需接入该区域，回程可以复用已有连接。常驻中继同时承担发现和兜底，区域内冗余允许一跳转发。旧路径仍可用时，明显且持续的改善才触发切换。这套做法适合迁入 Ramulus 的 Host 到设备拓扑。 [DERP 架构](https://github.com/tailscale/tailscale/blob/v1.104.7/derp/README.md) · [回程复用](https://github.com/tailscale/tailscale/blob/v1.104.7/wgengine/magicsock/derp.go#L315-L370) · [区域切换](https://github.com/tailscale/tailscale/blob/v1.104.7/net/netcheck/netcheck.go#L1289-L1419)

| 环节 | 首次试验 |
| --- | --- |
| Host 注册 | 选一个实测占优的区域，运行现有 `apps/relay`。测试 Host 同时保持区域与官方两个出站入口，复用同一 Host 身份和配对授权。区域入口只接入显式获准的 Host 和设备，使用按中继区分的凭证。 |
| 发现与验证 | 从已验证的 Host 或配对资料获得绑定 Host 公钥、端点与有效期的连接描述。缓存最近验证成功的描述，让已经配对的设备在目录请求失败时仍可尝试可达入口。每条候选路径独立完成 Noise 或现有直连身份校验，以及必要的 Host 授权。 |
| 选路 | 先用已验证的热路径；首次连接时让可达的候选快速返回首个有效响应。后台用到同一 Host 的往返、丢包或失败率和排队延迟比较路径。连续样本达到门槛再切换，并为失败候选设带抖动的冷却期。 |
| 恢复 | 故障时优先用热备，SSE 从最后应用的 durable 游标恢复。请求断在提交附近时，保留原 Host、授权、载荷和命令 ID 查回执。每个请求只向一条路径提交，路径切换不产生新的命令 ID。 |
| 推广边界 | 区域节点压力或故障超出试点预算时撤下候选入口，由官方 Relay 接管。保留官方 Host 会话的配额边界，区域试点设置自己的并发与带宽上限。商业化时再确定统一计量与区域节点运营方式。 |

**已配置的区域。** 客户端比较到同一 Host 的配对认证测量结果。采用 [netcheck 的相对门槛](https://github.com/tailscale/tailscale/blob/main/net/netcheck/netcheck.go)，同时保留试点更严格的 20 毫秒绝对门槛。三次比较中每次都须至少缩短三分之一。先用两轮签名探测验证 Host 实例和授权，再用已认证的 Host 多路复用回显复核热连接。SDK 等待至少 30 秒才会再次主动切换区域，硬故障仍可触发常规故障切换。这项机制仅用于已配置的 WebSocket 区域，单独配置的 UDP 地址归主注册连接使用。

在工作区根目录执行 `pnpm exec node scripts/bench-relay-regions.ts`。两个隔离的回环 Relay 连接到同一台测试 Host。暂停 1 MiB 文件读取后，测试会反转两条链路的相对延迟。普通 SDK 读取应自动触发一次切换，事件从游标恢复，每条写入仅提交一次，原下载完成后逐字节核对。设备侧注入的延迟用来模拟路由变化。测试未覆盖公网传输、独立的生产凭据或区域计量。

### 分开选择业务和媒体路径

借鉴 [Tailscale 连接升级](https://tailscale.com/docs/reference/connection-types) 的先可达、再升级和故障回退。Peer Relay 要求授权节点和双方可达的 UDP 端口。自托管 Relay 现在为固定公钥和在线动态注册提供可选的 UDP Peer Relay 监听器，WSS 继续作为回退。NetBird 提供 QUIC/UDP 443 和 WSS/TCP 443。先用 UDP 试点和区域 WSS 做业务对照，再让现有 WebRTC 试跑媒体。QUIC、WebTransport、全设备 VPN 和多人 SFU 仍属于独立的运维工作。 [Peer Relay](https://tailscale.com/docs/features/peer-relay) · [NetBird](https://docs.netbird.io/selfhosted/maintenance/scaling/set-up-external-relays)

| 策略 | 业务和信令 | 画面 |
| --- | --- | --- |
| 默认 | 立即使用已验证的地址或 WSS。自动模式下，双方均允许时尝试应用直连。 | 直连 WS 或 HTTP，免费档明确标识低频预览。公网视频探测需单独同意。 |
| 仅媒体中继试点 | 原连接保持，按权限发放短期凭据 | 只允许 TURN 中继候选。双方均禁止直接候选，单独授权试点。失败保留原画面通道。 |
| 双方允许打洞 | 同一条已认证连接交换限时协商信息 | 后台尝试 ICE 直连，验证首个可解码帧后按质量切换。受限网络继续使用获准的中继。 |
| 应用直连 | SDK 在可靠有序的数据通道上验证双方 Noise 身份、Host 签名证明和有效授权。 | Browser 和 Computer 观看器保留各自的传输和许可规则。 |

**实现边界。** 让 [SDK 路由](../../../packages/client/src/remote-host.ts) 提供已验证的连接，Computer 客户端把当前 `relayOnly` 早返回改成「先开 HTTP，再按授权协商」。Host 在处理 offer、后续候选和接入媒体时都检查会话可见性、设备授权与策略代次。切换期间只允许一条输入通道。Workbench 同时展示业务路径和画面模式，例如「官方中继 · 低频预览」或「官方中继 · 视频直连」。

**切换规则供试验。** 健康时先比连续三个有效窗口，候选的 Host 回显中位数至少改善 20% 且 20 ms，尾延迟不恶化，切后冷却 30 秒。媒体另看可见变化延迟、冻结和文字质量。新通道先拿关键帧并验证尺寸，旧通道短暂只读，原子切换输入所有权并丢弃旧代次回调。硬故障或撤权立即退出，重验租约后才能输入。官方 DO 上相同注册的第二个 Host 会替换前者，区域备路须有独立端点、凭证和签名有效期，禁止同一 DO 双注册。

### Peer Relay 协议边界

Peer Relay 是独立的数据面能力。它不能把普通 Host 变成任意设备的透明代理，也不能让中继节点看到 Host HTTP。

下述签名数据报协议适用于原生节点。浏览器使用本节后面介绍的独立会话注册机制。

1. **接入。** Host 操作者显式启用 Peer Relay。Host authority 签发短期 descriptor，并将其绑定到源设备、目标 Host 身份、grant ID、运行实例、Peer Relay 公钥、允许的传输方式和过期时间。没有 descriptor 的设备继续使用 Direct 或区域 Relay。
2. **不透明转发。** Peer Relay 只能收到包含 flow ID、源与目标 peer key、序列元数据和加密载荷的不透明 packet envelope。它不能解密 Noise 或 DTLS-bound 应用通道。中继只映射两条已认证的腿并转发字节，不能构造 Fetch 请求，也不能执行 Host 应用权限。
3. **握手。** 源端和目标端通过现有已验证 Relay control path 完成 peer authentication。Peer Relay 收到签名、单次使用的 binding token，并拒绝 Host ID、grant ID、实例 ID、代次不匹配或已过期的 token。放行应用流量前，数据通道再次完成现有 Noise 身份校验或 DTLS binding 校验。
4. **路径升级。** Peer Relay 探测期间保留当前 Relay 应用路径。只有连续三个有效 echo 窗口显示至少 20 ms 且 20% 的改善，并且尾部延迟没有恶化时才升级。新请求一起切换。现有 SSE 从已应用 cursor 继续。命令保留原 command ID 和回执恢复路径。
5. **撤销与故障。** grant 撤销、Host 重启、Peer Relay 丢失、token 过期和身份变化都会关闭两条腿。客户端回到温连接的区域 Relay，不重放请求。中继按源、目标和设备限制流数量，暴露队列年龄与字节数，并在消费者卡死时只关闭对应流。
6. **传输顺序。** Native 客户端可以使用已认证的 UDP 或 QUIC Peer Relay。浏览器 H5 在可用时使用 WebRTC 或 WebTransport candidate，最后回退到 WSS。Peer Relay 是 Direct 与区域 Relay 之间的高吞吐 fallback，不替代区域 Relay control path。

**Node Host 直连。** 两台已配对的 Node Host 在现有的认证 Relay 会话上交换提议和应答。直连无需 UDP Relay。发起方提供有序数据通道、现有 Relay 密钥和可中止的本地穿透策略。SDK 复用浏览器的验证和选路逻辑。参考 [magicsock 持续探测路径的方式](https://github.com/tailscale/tailscale/blob/main/wgengine/magicsock/endpoint.go)，当 ICE 一直处于初始或检查状态时，SDK 最多每分钟提前刷新一次候选。已验证的 UDP 中继可以支持这次重试。只有 WebSocket 时，双方须完成增量候选交换，存在同一地址族的映射或公网 IPv6 候选，并且至少 2.5 秒没有新候选。重试至少等待 3.2 秒和八个参考往返时间，且须复核授权。慢请求期间 Host 回显正常时，保持原备用读取时限。回显也停滞时，可以提前发起一次备用 GET 或 HEAD。写入保留原始提交。

运行 `pnpm exec node scripts/bench-peer-relay.ts --hosts --nat --direct-only`，用关闭 UDP 的 Relay 配对两台隔离 Node Host。测试仅在自身进程中替换 STUN 列表，只保留本地服务返回的映射候选。每个回环映射向对应端口发出数据后才接受该端口的回包。将 `--direct-only` 替换为 `--reclaim` 可测试初始直连受阻，替换为 `--outage` 可测试直连中途断流。测试覆盖实际对等 Host 管理器、事件流切换、两端的穿透开关、命令计数和撤权。映射不随目标变化，入站按地址和端口过滤。

使用 `pnpm exec node scripts/bench-peer-relay.ts --hosts --nat --direct-only --silent-stun --sustain-direct --direct-blip` 模拟一个 STUN 服务不应答。连续 320 秒检查直连和事件流，跨过五分钟签名复核后再中断直连 1.8 秒。用 `--stale-mapping` 替换最后三个选项，可以使首次提议中的映射在信令途中失效，检查无换网通知时的重试。

**降级与恢复。** 已认证的 WebSocket 始终可以承载首批请求。直连优先窗口随 WebSocket 往返时间缩短，超过 200 毫秒后每多 1 毫秒缩短 2 毫秒，最短 450 毫秒。对等中继仍需获准并通过三轮配对测速。即使增量候选迟于首次检查窗口到达，SDK 也会在双方完成交换后，根据最后一批已确认的候选重新计算停滞时间。缺少会话标识或候选接口返回 404、405、501 时，先让原始地址继续尝试。若停滞，仍按每分钟一次的限额改用非增量提议，重新验证授权。401、403 或 409 会终止本次直连，不触发兼容回退。

在 `--hosts --nat --direct-only --stale-mapping` 后加 `--delayed-ice` 可让前三次候选轮询各延迟 1.2 秒，改加 `--no-trickle` 可模拟候选接口返回 405。另用 `--hosts --nat --reclaim --relay-chain` 验证直连受阻时先由对等中继承载，再中断 UDP 验证 WebSocket 上的读取和事件流，最后恢复直连。

**换网恢复。** SDK 参考 [Tailscale netcheck](https://github.com/tailscale/tailscale/blob/main/net/netcheck/netcheck.go#L681-L696) 的映射比较方法安排探测。ICE 可能省略探测目标或去掉重复映射，因此只比较组件、本地关联地址和有效关联端口相同的 UDP 候选。原生通配套接字还要求 ICE 基础标识一致。若双方在 SDP 或增量候选中各自出现不同映射，立即启动符合条件的 Peer Relay 协商，保留原 ICE 搜索直到正常时限，跳过推测性重试。只有一侧受限时，仍可能通过对端实际发包的地址建立直连。

SDK 将连续换网或唤醒通知合并到 150 毫秒的窗口，取消尚未接管流量的协商，清除 10 至 12 分钟的重试等待，并在重新拨号前核对授权。健康的活动通道继续承载请求。若唤醒检查失败，可提前重试一次，仍受一分钟恢复冷却时间限制，参考 [magicsock 的限频恢复](https://github.com/tailscale/tailscale/blob/main/wgengine/magicsock/magicsock.go#L1585-L1610)。已连接的 WebSocket 单独探测边缘节点。仅网速估计变化时保留原退避时间。Host 有自动模式的对等连接经 Relay 通信或有符合条件的路径提示订阅者时，3 秒后复查网卡，否则等待 15 秒。从收到通知起测量的时间不含网卡检测耗时。

**仅目标端换网。** 参考 [Tailscale 的 CallMeMaybe 处理](https://github.com/tailscale/tailscale/blob/main/wgengine/magicsock/endpoint.go#L2054-L2117)，对端可提醒发起方再探测一次。已配对设备通过 `pathHints=1` 订阅后，目标 Host 可在经 Relay 或 Peer Relay 的事件流上发送 `: ramulus-path-change`。允许穿透时每 5 秒最多发送一次。注释不带地址、凭据或序号，可丢弃，不会重放。前台自动模式只在原中继仍在使用时响应，每分钟最多提前重试一次直连，重新核验授权，不重置局域网冷却时间。旧 Host 忽略参数，旧客户端可继续使用普通事件流。若换网时事件流本身已断开，则依赖原有的恢复逻辑。

运行 `pnpm exec node scripts/bench-peer-relay.ts --hosts --symmetric` 模拟双方映射都随目标变化。两个 STUN 端口共用一个回环地址。测试先切换到普通映射，再发送三次唤醒通知。添加 `--park` 可等待 ICE 超时，添加 `--direct-only` 可关闭 UDP 中继。将 `--symmetric` 替换为 `--remote-wake` 可仅通知目标端，换成 `--mixed --direct-only` 可验证发起端受限、目标端开放的场景，换成 `--lost-mapping` 可丢弃正在使用的映射，换成 `--wake-write` 可在唤醒期间暂停命令响应。运营商 NAT 和真实换网仍须另行验证。

**Node Host 间的 UDP 中继。** 双方配置相同的 IPv4 UDP 入口并允许穿透时，自动模式在已认证的 WebSocket 上协商。Relay 在注册连接上公布进程公钥，用签名挑战核对两端的地址与角色。两端只向自己的回环 ICE 套接字转交数据，SCTP 在 DTLS 上恢复丢包并按序交付。Noise 再次核对设备和 Host 的身份。60 秒的绑定在到期前约 15 秒通过原控制连接续签。旧绑定独立到期，续签不重建 SCTP。Rust 试运行版本保留原有路径。

**浏览器试点。** [显式启用](../../../apps/relay/README.zh-CN.md#端点一览)并验证 Host 身份后，SDK 依据 WebSocket 往返耗时给直连 450 至 1,200 毫秒的优先窗口。直连失败、两端映射均随目标变化、增量候选交换不可用或结束后没有可匹配的公网候选时，可立即启动第二路协商。专用 WebRTC 连接指向单个 IPv4 UDP 地址。双方在本地替换远端候选，专用连接不使用公共 STUN 服务器。Host 通过已认证的控制连接为该设备会话注册双方的短期 ICE 用户名和密码。Relay 分别验证两个地址的 STUN 消息完整性和反向事务，成功后才转发 STUN 和 DTLS。Relay 能看到这些临时凭据和端点元数据。SDP、DTLS 密钥、Noise 私钥和应用凭据由端点持有。注册每 40 秒续期，60 秒到期，会话关闭时立即移除。参考 [Tailscale 的路径选择逻辑](https://github.com/tailscale/tailscale/blob/main/wgengine/magicsock/endpoint.go)，中继承载请求时继续探测直连。UDP 实际可用时清除因缺少 STUN 应答而推断的阻断状态。浏览器网速估计变化只触发限频探测，正常连接保持打开。

运行 `pnpm exec node scripts/bench-peer-relay.ts --browser`，用新的浏览器会话打开一次输出的回环地址。默认测试拒绝直连，验证中继路径、文件完整性、丢包、恢复和撤权。测试前台路径发现时保持标签页可见。添加 `--renew` 检查网速变化并跨过首次注册期限，`--resume` 验证 SDK 在后台暂停探测并在前台恢复，`--direct` 验证直连读写 48,000 字节，`--direct --roam` 在健康通道上注入换网通知，`--reclaim` 在中继下载过半时暂停，恢复直连并写入一次，最后校验两次传输的内容，`--reclaim --remote-wake` 靠目标端的提示在该传输中自动恢复直连，`--equal` 验证无额外延迟的 WebSocket 基线。

执行 `pnpm exec node scripts/bench-peer-relay.ts --renew` 可验证设备配对、三次回显、文件完整性、断网回退、SSE 游标和撤权。该测试只给设备的 WebSocket 链路单向增加 25 毫秒，仅对超过 800 字节的 UDP 包注入周期性丢包。可用 `--loss-first` 调换前两次 UDP 下载的顺序。使用 `--equal` 可取消人为延迟，检查客户端能否保留快速的 WebSocket。测试不反映公网条件。

正式公开部署前还需要多设备授权测试、撤销 cut point、NAT 与 UDP 封锁试验、队列上限、独立成本审查和滥用审查。

**Cloudflare Realtime TURN 与 Rust `IceDriver`。** 保持 WSS 信令，用已授权的 Host 会话绑定 SDP 指纹、设备、随机数和有效期。后端保管长期密钥，按设备签发短期凭据并限额，过滤下发列表中附带的 STUN 项。客户端要求 `iceTransportPolicy: "relay"`，Host 侧由原生 Rust `ramulus-media-rtc`（`str0m` + `IceDriver`，已彻底取代旧版 `werift`）强制 `IcePolicy::ManagedTurnRelayOnly`，同时支持 UDP 3478/443 与 TLS 5349/443（`rustls` + `rustls-native-certs`）。检查实际候选对、零 host/srflx 泄露、撤销与过期重连。Cloudflare 中国网络未承载 Realtime，需单测实际出口。 [TURN](https://www.rfc-editor.org/rfc/rfc8656.html) · [服务端口](https://developers.cloudflare.com/realtime/turn/) · [凭据](https://developers.cloudflare.com/realtime/turn/generate-credentials/) · [区域与计费](https://developers.cloudflare.com/realtime/turn/faq/)

## 自动打洞与隐私

- **开关。** 应用层打洞在两端均默认开启，旧配置中没有保存过该选项时也一样。Host 操作员可在远程访问中关闭。设备可在配对时或「我的 Host」中对单个 Host 关闭，选择仅保存在本端。手动指定 Relay 也会跳过打洞。LAN 和 Tailscale 选路相互独立。
- **地址可见性。** 配对后，仅当处于前台的客户端使用已认证的 Relay 路径且收到 Host 明确支持的答复，才会启动 ICE。[配置的 STUN 服务](../../../packages/core/src/connectivity.ts)由 Cloudflare 和 Google 提供，能收到源地址。配对双方可能通过 [WebRTC](https://www.w3.org/TR/webrtc/#revealing-ip-addresses) 看到彼此的公网或内网 IP 地址。候选地址通过加密会话交换，不写入保存的路由。遇到旧版 Host、缺少 WebRTC 支持或 UDP 受限时继续使用 WSS。此过程不会申请 TURN 凭据。
- **原生 Rust 媒体与 RelayMux 隐私强制。** 原生 Rust `IceDriver`（`ramulus-media-rtc/src/stun_turn.rs`）取代旧版 `werift` 后，`IcePolicy::LanOnly` 仅枚举私网 LAN/Tailscale 接口且零公网 STUN 探测，`IcePolicy::PublicDirect` 仅在双向同意后查询 STUN，`IcePolicy::ManagedTurnRelayOnly` 仅产出 TURN 中继候选（已通过零 host/srflx 泄露单测）。Host 侧 Relay 复用由 `ramulus-relay-core`（`RAMULUS_RUST_RELAY_MUX=1`）执行 Noise XX 与 9 字节 `RelayMux` 及 4 级加密前优先级调度（24 KiB 大流分片），完整保留 Cloudflare DO Hibernation 保活与 Node.js Hono 权威鉴权。 [WebRTC 策略](https://www.w3.org/TR/webrtc/)
- **接入。** [Host](../../../apps/host/src/connections/direct.ts) 仅通过 Relay 设备会话接收数据通道提议。新通道以相同的双方密钥执行 Noise XX，或使用明确协商的 DTLS 通道绑定，每次请求沿用原 Relay 授权及检查规则。关闭 Host 开关、修改授权或轮换令牌会断开通道。[SDK](../../../packages/client/src/direct-path.ts) 验证同一运行实例的签名响应。参考 [Tailscale 的路径测量](https://github.com/tailscale/tailscale/blob/main/wgengine/magicsock/endpoint.go#L1875-L1918)，SDK 可以使用已认证通道的回显计时。签名请求和 100 毫秒后的多路复用回显都应满足可用参考耗时的 95% 门槛，门槛最低为 15 毫秒。只有签名请求偏慢时，100 毫秒后再做一次回显，要求两次回显都通过。缺少回显能力时仍间隔 350 毫秒检查两次签名。等待已发出的写请求返回响应头后，新请求一同切换，SSE 从最后应用的游标继续。命令响应丢失时仍须使用原 ID 恢复回执。
- **地址发现。** 支持增量交换候选时，Node 对等端最多等待 1.5 秒收集初始候选。首个映射或可匹配的公网 IPv6 地址可提前启动连通性检查。这段时间包括最多 500 毫秒的系统 DNS 并行预解析。各套接字在本轮共用已解析的 STUN 服务 IPv4 地址，未解析的服务仍使用原网址。每个 STUN 查询从启动起最多等 3 秒，在原套接字上接收迟到的映射。旧版协商仍保留 1.5 秒的 STUN 窗口。缺少 STUN 映射可能与解析、代理或网络限制有关，不能据此断定 UDP 全部被阻断。SDK 使用协商好的媒体标识处理迟到的候选。在原有的 15 秒握手时限内，SDK 根据 Relay 延迟为每轮候选交换预留 2 至 4 秒。候选交换超时或暂时不可用时，按 150、300、600、1,200、2,400 毫秒逐步退避，在最后一级保持间隔，并遵守当前交换的 `Retry-After`。迟到的候选在本批次之后发送。Host 会保留候选，直到客户端确认已经应用。
- **恢复。** ICE 短暂断开时，新请求和事件流转到备用路径。客户端给原通道六秒恢复，Host 等待 6.5 秒，明确失败或关闭立即生效。忙碌通道的回显停滞时，若已确认备用路径更快，也可先切换并保留原连接。切回前重新验证签名，确认速度并等待在途写入响应头。若签名请求受重传积压影响，须连续两次新回显达标。若已验证的直连意外中断，前台可在约 2.5 秒后快速重试一次，每分钟最多一次。首次收集到本地地址却缺少 STUN 映射和公网 IPv6 地址时，约 30 秒后复查一次。再次缺失或确认映射随目标变化时，退避十分钟。容易穿透的网络按 8、25、90 秒退避，其他网络按 15 秒、1 分钟、5 分钟退避。各级附加最高 20% 的随机延迟。网络变化会重置探测。
- **主动复查。** 前台直连每 15 秒检查一次，每五分钟复核签名。单次空闲回显超时后可发起一次签名检查。普通请求迟迟收不到响应头时，可提前发起独立探测，五秒内只触发一组。两次探测均慢，或原请求和独立探测同时停滞时，SDK 会验证备用路径。只有确认 Relay 当前可用且更快，才会从仍可用的直连切换过去。
- **流式输出。** 参考 [Tailscale 按会话活跃度调整心跳的方式](https://github.com/tailscale/tailscale/blob/main/wgengine/magicsock/endpoint.go)，SDK 也会关注应用事件突然停顿的情况。停顿两秒后可在直连通道上发起健康检查。持续输出会推迟检查，距离上次事件八秒后停止额外检查。探测无响应时可验证备用路径，期间恢复输出则取消这次提前切换。切到后台后停止监测停顿。
- **连接建立与恢复。** 对于唯一剩余的 Relay 路径，快照或事件流可与身份验证合并。旧 Host 仍返回独立的身份响应。客户端挂起时可保留空闲的 WebSocket 至多 60 秒，恢复时复核身份与授权。延迟读数从已认证通道提交请求开始，覆盖到 Host 的整个往返。单独记录建连和首个可用事件的耗时。
- 验证家庭 NAT、移动网络、双重 NAT、IPv6、封 UDP 办公网与网络切换。试点只统计合资格且同意的会话，记录成功比例、直连持续占比、回退时间及节省的计费量。

运行 `pnpm exec node scripts/bench-peer-relay.ts --browser --nat --direct --direct-only --answer-stun-delay=1850 --delay=300 --roam`，打开一次输出的本机地址，即可重复验证弱网场景。测试将应答 Host 的 STUN 回包延迟 1,850 毫秒，让映射在初始描述发出后才到达。WebSocket 两个方向各延迟 300 毫秒，只放行经过地址转换的候选。测试检查网络变化通知是否保留健康连接，以及文件是否只写入一次。加上 `--silent-stun --direct-delay=35 --direct-blip` 可使一个 STUN 服务不应答，给直连每个方向增加 35 毫秒延迟，并中断直连 1.8 秒。浏览器报告的恢复时间包含检查前的等待，直到成功完成一次直连读取。直连流量留在测试机内，测得的时延无法预测蜂窝网络表现。

### 分别检查初次选路和大文件读取

使用 `pnpm exec node scripts/bench-peer-relay.ts --nat --direct-only --direct-proof-delay=160` 仅延迟首次直连签名响应。加 `--slow-direct` 会让每个直连数据报都延迟 55 毫秒，该对照应继续使用 WebSocket。建连计时从允许穿透开始，不含配对和初始快照。`--await-retry` 让对照组在首次尝试失败时等候自动重试。

使用 `--nat --direct-only --repeat-direct` 时，隔离 Host 只将直连文件正文限速至 16 Mbps。测试先经 WebSocket 读取一个 768 KiB 的预览文件，再经直连读取三次，之后由客户端为下一次读取选路。使用 `--metered` 和较慢的 WebSocket（`--mbps=6`）分别对照 `routes`、`fileTimes`。Chrome 使用 `--browser --direct --repeat-direct`。[文件选路](../../../packages/client/README.zh-CN.md)利用已完成的读取，不改变命令和事件的活动路径。

## 成本和容量

按 UTC 日核对 Cloudflare 账号总量和 Relay 命名空间两组数据。至少收集连续 7 天的 Worker 请求、DO 请求计量、活跃 GB-s、SQL 读写、WebSocket 建连和中继字节，同时记录活跃设备数与使用时长。Worker 和 DO 的分析事件与账单有不同口径。Cloudflare 对入站 WebSocket 消息按 20:1 折算 DO 计算请求，建连和其他调用另计，自动应答不产生活跃时长费用。若账号采用 Workers Free，公开上限为每日 100,000 次 DO 请求、13,000 GB-s、100,000 行 SQLite 写入。产品默认 15,000 帧只是单 Host 公平额度，满额数据帧约折合 750 次 DO 计算请求，另有控制消息、建连、存储和活跃时间。 [Cloudflare 计费规则](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [指标口径](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/#websocket-metrics)

**不要把视频帧、产品配额和计费请求混用。** 中继双向二进制消息都会消耗额度，满额会拒绝接入并可能断开设备。假设每幅图恰占一条消息、无其他流量且计数完整，15,000 条在 30 FPS 下仅够 500 秒，60 FPS 仅 250 秒，0.5 FPS 约 8 小时 20 分。大图分片、反向信用、输入和其他业务会缩短时长。建议在 Host 加密前给聊天、审批和控制预留预算，临近额度先停连续媒体。DO 保留总额硬限制。批量记账需测量反复休眠、异常退出与重试后的误差。

**TURN 单独核算。** 按 [Realtime 公开价格](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)，SFU 与 TURN 每月共享首 1,000 GB，超出后每 GB 出站 0.05 美元。单个计费方向持续 4 Mbps 约 1.8 GB/小时，超额边际约 0.09 美元/小时，尚未计入协议、重传和其他方向。以实测计费出口和有效观看小时核算，设置并发、时长和月度费用上限。减少 DO 帧未必降低总账单。

| 决策 | 依据 |
| --- | --- |
| 优化现有 Cloudflare 路径 | 高峰时先看哪项接近上限。建连多就降低重连和多余探测，入站帧多就检查小消息攒批与媒体负载，存储高就定位会话分配和配额写入。建议用 70% 与 85% 两级观察线，按实际活动波动校准。 |
| 增加区域节点 | 同一批设备的首事件、交互 P95 和故障恢复有持续改善，再核算节点固定费用、带宽、健康探测和双连接成本。用「每活跃设备小时」做同口径比较。 |
| 扩大直连试点 | 同时记录尝试成功率、直连维持时长、绕过中继的业务字节和 DO 帧数。用业务字节和账单变化衡量节省。一次成功协商只表明路径曾经可用。 |

## 验收、上线与回退

### 试验顺序与停止条件

| 批次 | 隔离变量 | 初始通过标准 |
| --- | --- | --- |
| 0 观测与隐私 | 默认设置、关闭、拒绝、撤销、重新协商 | 未配对或关闭时不协商应用直连。视频需要单独同意。出现候选泄露或越权即停止。 |
| 1 控制器与队列 | 固定 80/220 ms，加独立的解码慢、带宽骤降、4 MiB 并发下载组 | 健康高 RTT 组不连续降档。拥塞解除后恢复，混合流交互 P95 改善至少 20%，下载吞吐回退不超过 10%。 |
| 2 Viewer | 同一预设、同一内容，分别开关控制器、静态补帧和 Browser 刷新 | 连续视频运动段冻结时间占比相对下降至少 30%，停稳后清晰时间 P95 改善至少 20%，小字识别率不降。基线为零的指标要求保持零。 |
| 3 路径 | 分别对照现有 WSS、区域 WSS、TURN 和授权直连 | 同档同负载比较输入到可见变化 P95、可用时长和每观看小时成本，单列 Lite 升级连续视频的体验和增量费用。 |
| 4 放量 | 测试 Host 小批量启用，每项独立开关 | 发现重复操作、卡键、跨代次旧画面、权限失效或预算超限，撤下对应能力并恢复已验证路径。 |

**可重复的负载。** 每组至少五轮交错运行。固定屏幕、缩放、编码器和预设，覆盖静止代码与中英小字、连续滚动、拖动窗口、逐键回显、缩放、大小变化、双观看者和后台返回。每轮运动至少 60 秒，另测 90 秒静止和恢复。覆盖 20/80/220 ms RTT、2/8/25 Mbps、0/1/3% 丢包和突发抖动。先单变量再组合，区分桌面、平板、手机及硬解能力。保留样本量和分位数。

**如何计时。** 用同一客户端单调时钟从输入发出分别计到 Host 确认、带测试标记的首个对应画面呈现，另记输入入队时间。测试页按输入序号切换可见标记，排除本地光标。跨端不直接相减未校时的时间戳，真实屏到屏用高速摄影抽检。连续运动中，按过去 30 帧平均间隔的三倍与平均间隔加 150 ms 两者较大值识别冻结，静止、隐藏和 Lite 另计预览新鲜度。固定源图和相同缩放，对齐文字裁片测识别率、边缘和 SSIM，并人工核对彩色小字。仅保留合成测试图。 [冻结定义](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-freezecount)

### 发布保护

1. **基线与隔离验收。** 固定相同 Host、设备和负载，记录发布版本、入口 PoP、网络类型和有效样本数。用项目隔离多 Host Relay 环境覆盖配对、连接恢复和撤销。真实网络试验额外覆盖两个网络出口、跨区、UDP 封锁、切换 Wi-Fi/蜂窝、后台恢复和中继重启。
2. **试点门槛。** 关闭打洞时首次可用 P95 回退不超过 5%。已验证的热备接管后，从断开至恢复事件的 P95 目标为 1 秒以内，首个可用画面另计。零重复命令和零越权是硬性要求。性能门槛均为试点建议，基线采集后复核。
3. **Cloudflare 上线顺序。** 先在隔离 Worker 和命名空间验证端到端，再按测试 Host 小范围放量。记录活动版本、绑定及回退版本，验证 Worker 与 DO 跨版本时协议和存储兼容。分批观察重连、错误、丢流与用量后再扩范围。独立控制区域候选和打洞试点，问题出现时先撤下候选或停用探测，再按需回滚 Worker。Cloudflare 版本回滚不会替应用恢复 DO 存储。 [DO 代码更新](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) · [Worker 版本与回滚](https://developers.cloudflare.com/workers/versions-and-deployments/)

## 待定问题

- 区域试验的第一个位置由实测 Host 和设备的分布及往返延迟决定。部署测试前确认 Cloudflare 账号套餐、当前用量和区域节点预算。
- 需决定免费档预览与连续视频的权益、TURN 费用上限及地域覆盖目标。对象迁移、独立区域节点和第二路编码分别根据试验结果决策。
