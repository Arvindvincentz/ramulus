# @ramulus/relay-transport

[English](README.md)

`createDirectFetch` 在有序、可靠的 WebRTC 二进制数据通道上，使用 Relay 适配器的设备密钥和固定的 Host 公钥独立完成 Noise XX 握手。`SocketStream` 在该通道把加密输出分成 16 KiB 的消息，并保留有界队列和流控。原 WebSocket 留作回退，Client SDK 负责发现、验证与切换。

`prepareRelayFetch` 只完成共享的 Noise 握手。调用方可以在向 Host 发送请求前复查其他路径，再决定是否合并首次读取。

短暂挂起时，`suspendRelayFetch` 只保留空闲的认证连接并停止心跳。恢复时会复查过期时间，即使后台计时器被冻结也生效。`closeRelayFetch` 会立即关闭连接，包括仍在进行的握手。`getRelayResponseTime` 从向已认证的 Mux 提交请求计时至收到 Host 响应头，包含排队和处理时间。

已配对设备与所属 Host 之间的端到端 HTTP 与事件流传输层。

`RelayMux` 在 Noise 加密前按流轮转发送，保留每条流内部的先后顺序。大流等待时最多优先发送八条不超过 4 KiB 的记录。相邻的已调度记录会合并为有界的 16 KiB Noise 写入，借鉴 DERP 的小型缓冲写入方式，同时仍保证控制帧优先。单帧载荷上限固定为 58 KiB。每条流从 512 KiB 信用窗口开始，在完整窗口排空后向有界接收缓冲上限自适应扩展，慢速消费者仍保持隔离。套接字背压窗口从 128 KiB 起步，快速排空时逐步增加到配置上限，慢速排空时恢复短突发。取消单条请求不会解除共享连接的背压。

`RelayMux.getStats()` 会报告当前客户端流和 Host 流中最大的自适应信用窗口以及合并写入次数，便于在队列与 RTT 实验中区分流控扩展、套接字背压和小写入合并。Peer Relay 数据腿在底层通道达到有界缓冲后会拒绝写入并关闭配对桥接，不会继续积累无界的不透明数据包。`PeerRelayDatagramChannel` 为 Native UDP 或 WebTransport adapter 复用签名 hello、ready 确认、有序序列校验和有界发送策略。

`createRelayFetch` 接收 Relay 端点、Host ID 以及 Host 固定的 Ed25519 公钥；若调用方提供了设备密钥则直接使用，否则在 fetch 适配器的生命周期内临时生成一对密钥。在 `ramulus-relay-v2` 协议下，它仅建立一条持久 Device WebSocket 并完成一次 libp2p Noise XX 鉴权，随后通过内置流多路复用器（`RelayMux`）在同一加密会话内并发承载多个 HTTP 请求与长连 SSE 事件流，支持小包单帧内联（<= 54 KiB）、客户端发起的 `"ping"` -> `"pong"` 保活（兼容 Cloudflare Durable Objects 零唤醒休眠）以及被动边缘 RTT 遥测（`getRelayFetchTelemetry`）。单条请求取消仅复位对应流，不影响同连接上的其他请求或事件流。

`startRelayHost` 维护一条持久出站 Host WebSocket（`role=host`），通过 4 字节 `sid` 前缀在同一连接上为每台设备解复用独立的 Noise XX 会话（`MuxedHostSessionStream`）。传输层在上游写入后转发响应块。注入的处理函数接收 Fetch API 请求及经 Noise 鉴权的设备公钥，Host 对其施加与直连相同的权限校验。最后一条请求完成或取消后，Device WebSocket 默认可在 10 分钟内复用。连接中断时，客户端沿用命令和事件恢复流程。

`generateRelayKey` 返回无填充 base64url 编码的 Ed25519 密钥；私钥应存放在所属平台的凭据存储中。私钥包含 64 字节原始数据，公钥包含 32 字节。`relayPublicKey` 从已保存的私钥推导公钥固定值。`signRelayProvisionRequest` 与 `verifyRelayProvisionRequest` 用于签发和验证经 Ed25519 认证的无状态 Host 配给请求（`POST /v1/provision`）。`unwrapEd25519Spki`、`wrapEd25519Spki`、`verifyEd25519Spki` 与 `generateAndSignEd25519Spki` 提供纯 JS 的 RFC 8410 SPKI 验签与临时设备证明签名回退，用于 `crypto.subtle` 不支持 Ed25519 的 Android/旧版 WebView 或局域网明文 HTTP 场景。Relay 注册令牌与访问令牌与上述密钥及 Host 签发凭据相互独立。

- 入口：`src/index.ts`
- Workspace 依赖：无

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
