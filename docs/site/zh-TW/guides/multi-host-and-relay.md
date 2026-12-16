---
title: 多 Host、行動裝置配對與自架 Relay
description: 透過區域網路（LAN）、Tailscale 或一鍵 Docker 部署的 Noise 端到端加密 Relay，將桌面版、行動版、Web/H5 與 CLI 連接至多台 Host。
section: guides
order: 6
---

# 多 Host、行動裝置配對與自架 Relay

[English](../../en/guides/multi-host-and-relay.md)

從第一天起，Ramulus 即以 **M:N 多端多主機拓樸**為核心：用**一套統一的多端適配 UI** 與**一套權威 Host 邏輯**，連接你的**桌面版、平板、手機（iOS/Android）、H5/Web/PWA 與 CLI** 以及多台執行 **Codex、Claude Code、Antigravity、Pi、Oh My Pi（omp）等 21+ Agent** 的電腦與雲端主機。

## 在手機、平板與 `ramulus.app` 上你能做什麼

因為全端共享同一套權威 Host 與 `@ramulus/client` 契約，開啟手機 App 或免安裝即開即用的雲端託管 PWA **[`ramulus.app`](https://ramulus.app)**，依然擁有高度等同的完整工作台：

- **秒級核准與提問回覆** — 外部 Agent 申請工具權限或需要釐清時，原生核准卡直達指尖。
- **直接瀏覽工作區檔案** — 隨時檢視遠端 Host 上的目錄結構與原始碼。
- **多格式渲染與即時預覽** — 瀏覽程式碼高亮、Markdown、文件以及沙箱內的 HTML / React 產物。
- **互動式 Generative UI（GenUI）** — 在手機與平板上直接點選並提交 Agent 輸出的圖表與決策卡片。
- **完整審閱程式碼變更（Diff）** — 觸控最佳化的虛擬化 Git Diff 與 Worktree 改動對比。
- **隨時調度遞迴式 Orchestration Agent** — 直接發起、接續、分岔並追蹤多 Agent 編排任務，必要時接管瀏覽器或電腦工作階段。

## 三種傳輸路由（自動容錯切換）

當已配對的裝置連線至遠端 Host 時，Ramulus 會依據網路就近性與延遲自動解析路由順序：

1. **LAN（區域網路）** — 同 Wi-Fi 或區域網路下的私有內網直連。
2. **Tailscale** — 經由你私有的 WireGuard 網狀網路直接連線。
3. **自架端到端加密 Relay（`@ramulus/relay`）** — 透過 **Noise 協定**（`@ramulus/relay-transport`）在網際網路上建立零信任加密 WebSocket 通道。Relay 僅轉發不透明的加密影格，永遠看不到任何明文 HTTP 請求、權杖、對話紀錄或螢幕串流畫面。

你隨時可以針對單一 Host 覆寫路由偏好：

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay
pnpm ramulus host use studio --route tailscale # 固定使用特定路由
```

## 配對其他裝置或手機

每份邀請都明確限定最小權限的工作區與能力範圍，絕非全開或全關：

```sh
# 1. 在 Host 機器上：簽發限定範圍的一次性邀請
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. 在接收裝置（CLI）：檢視 Host Ed25519 指紋並確認
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. 隨時在簽發端 Host 上稽核或撤銷已配對裝置
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

在行動版或桌面版介面中，開啟 **設定 › Host 與連線** 即可掃描 QR Code 或直接貼上邀請內容完成配對。

## 一鍵自架 Relay（Docker + 自動 HTTPS）

使用自動 Let's Encrypt TLS（透過 Caddy）與選用的零安裝行動版 Web/H5 外殼（`https://relay.yourdomain.com/invite#<payload>`），一鍵部署屬於你自己的端到端加密 Relay：

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **無狀態 Ed25519 自動佈建**：不需部署資料庫。Host 以其 Ed25519 身分金鑰簽署 `POST /v1/provision` 即可取得確定性憑證，即使 Relay 重啟仍持續有效。
- **零安裝 Web/H5 網頁存取**：在任意瀏覽器開啟 [ramulus.app](https://ramulus.app)（或在自架 Relay 啟用 `RAMULUS_RELAY_WEB_DIST`），掃描 Host 的 QR Code 即可透過 Noise 端到端加密開啟 Ramulus PWA，無須安裝 Tailscale 或原生商店版應用程式。
- **Ramulus Cloud Relay**：不想自行維運 VPS、網域或 APNs/FCM 推播憑證？託管多區域端到端加密 Relay 與零設定行動推播盡在 [Ramulus Cloud](https://ramulus.dev/zh-TW/cloud/)。

## 跨 Host Agent 委派

透過操作者核准的 `PeerHostBinding`（`ramulus host peer add`），你筆電上的協調者 Agent 即可在遵守零信任白名單（`--allow-peer <host-id>`）的前提下，將工作委派至遠端建置伺服器上的 Workspace：

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
