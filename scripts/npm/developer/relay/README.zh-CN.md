[English](README.md)

# @ramulus-ai/relay

通过 Node 24.22.2 或更高版本自建 WebSocket 中继，无需托管账户或桌面端。此包仅包含中继服务。

```sh
npm install -g --ignore-scripts @ramulus-ai/relay@beta
```

1. 生成并安全保存两个不同的随机值，每个至少 32 个字符。通过 `RAMULUS_RELAY_MASTER_SECRET` 和 `RAMULUS_RELAY_ENROLLMENT_KEY` 提供。主密钥只保存在中继上，仅向可信的 Host 提供注册密钥。也可以通过 `RAMULUS_RELAY_ROUTES_FILE` 指定私有的静态路由文件。
2. 安装后运行 `ramulus-relay`。默认监听 `127.0.0.1:4318`。检查 `/healthz` 和 `/v1/info`。用 Ctrl+C 停止。重启时沿用原有密钥。
3. 在同一台电脑上使用 TLS 反向代理，日志中隐藏凭据和 WebSocket 子协议头，并转发 WebSocket 升级。直连非回环地址时必须设置 `RAMULUS_RELAY_TLS_CERT` 和 `RAMULUS_RELAY_TLS_KEY`。通过 `RAMULUS_RELAY_HOST` 和 `RAMULUS_RELAY_PORT` 修改监听地址。需要提供 Web 界面时，请将 `RAMULUS_RELAY_WEB_DIST` 设为可信的 Web 构建目录。

详见[中继部署指南](https://github.com/ramulus-ai/ramulus/blob/main/apps/relay/README.zh-CN.md)。此 npm 入口要求动态注册必须使用注册密钥，即使监听回环地址也一样。
