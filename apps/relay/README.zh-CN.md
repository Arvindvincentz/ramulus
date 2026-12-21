# @ramulus/relay

[English](README.md)

运行在设备与 Host 之间的自托管中继服务（Relay）。它通过带容量限制的 per-device 写入队列、背压与缓冲区，在 WebSocket 上转发不透明的 Noise 加密记录。Host HTTP、凭据与事件流均在两端之间端到端加密，因此 Relay 永远看不到明文请求、令牌或屏幕流。

它还可以可选地以零安装远程 Host 模式托管已构建的 `@ramulus/web` 静态资源包（`https://<relay>/invite#<payload>`），让手机浏览器无需 Tailscale 或原生客户端，扫码即可经由端到端加密 Relay 连接 Host。

## 认证模式

1. **无状态自动签发（推荐，零数据库）**：
   - 将 `RAMULUS_RELAY_MASTER_SECRET` 设为至少 32 个字符的随机密钥（例如 `openssl rand -base64 36 | tr '+/' '-_' | tr -d '='`）。
   - 可选设置 `RAMULUS_RELAY_ENROLLMENT_KEY`，仅允许持有接入密钥的 Host 注册。
   - Host 使用自身的 Ed25519 Relay 密钥签名调用 `POST /v1/provision`，获取与公钥绑定的确定性 `registrationToken` 与 `accessToken` 凭据。服务重启后无需数据库或路由文件即可保留全部已配对 Host 与设备。
2. **静态路由文件（`RAMULUS_RELAY_ROUTES_FILE`）**：
   - 将 `RAMULUS_RELAY_ROUTES_FILE` 指向一份私有 JSON 文件，为每个持久化 Host ID 映射彼此独立的随机 32 字节 base64url `registrationToken` 与 `accessToken`（并可选择固定 `hostPublicKey`）。
   - 两种模式可同时启用。

## 一键 Docker 部署（含自动 HTTPS/WSS 与移动端 Web/H5）

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="optional-private-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

Caddy 通过 Let's Encrypt 自动终结 TLS，无缓冲透传 WebSocket，并在日志中自动脱敏 `Sec-WebSocket-Protocol` 与 `Authorization` 请求头。

## 裸 Node 启动

```sh
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_WEB_DIST=auto \
pnpm --filter @ramulus/relay start
```

服务默认监听 `127.0.0.1:4318`。可通过 `RAMULUS_RELAY_HOST` 与 `RAMULUS_RELAY_PORT` 选择监听地址，通过 `RAMULUS_RELAY_PUBLIC_URL` 覆盖对外通告的邀请源地址（如 `https://relay.yourdomain.com`）。若不经过反向代理而直接提供网络 TLS，请传入 `RAMULUS_RELAY_TLS_CERT` 与 `RAMULUS_RELAY_TLS_KEY`。务必在代理日志中排除 `Sec-WebSocket-Protocol` 请求头。服务端对外仅接受 `wss:`，在回环地址上允许使用 `ws:` 进行本地检查。

## 端点一览

- `GET /healthz`：进程存活探针（`200 ok`）。
- `GET /v1/info`：能力发现（`protocol`、`provisioning`、`enrollmentKeyRequired`、`webAppAvailable`、`webAppUrl`）。
- `POST /v1/provision`：基于 Ed25519 签名的无状态 Host 凭据签发。
- `WS /v1/relay`：`ramulus-relay-v2` 协议的 Noise 加密不透明多路复用 Host / 设备会话（取消 bridge 二次建连，支持客户端发起 `ping` -> `pong` 休眠保活）。
- `WS /v1/peer-relay`：由 descriptor 绑定的 source/target 不透明 packet bridge。两条腿都需要 Host access token 以及 Host 签发的单次 Peer Relay descriptor。Relay 不构造 Host HTTP，也不解密应用载荷。
- 可选的原生 UDP Peer Relay：设置 `RAMULUS_RELAY_PEER_UDP_PORT`，也可以设置 `RAMULUS_RELAY_PEER_UDP_HOST`。在 Host 进程设置 `RAMULUS_RELAY_PEER_UDP_ENDPOINT=udp://<public-host>:<port>`，已认证的 proof 才会公布 endpoint。它只接受 `transport: "udp"` 的签名 descriptor，为 source/target 流保留有界状态，同时保留 WSS 作为回退路径。
- `GET /push/health`、`POST /push/send`：无状态脱敏 APNs/FCM 推送网关。
- `POST /hooks/:publicHookId`：面向已连接 Host 桥接的公开 Webhook 入口。
- `GET /`、`/invite`、`/app`：配置 `RAMULUS_RELAY_WEB_DIST` 后提供的零安装 Web/H5 外壳。

`pnpm --filter @ramulus/relay test` 会实测真实回环套接字、无状态签发、Noise 身份校验、静态 Web 外壳托管、二进制响应体以及事件流取消。

- 入口：`src/main.ts`
- 工作区依赖：`@ramulus/relay-transport`

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
