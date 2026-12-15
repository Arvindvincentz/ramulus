---
title: マルチ Host・モバイルペアリング・セルフホスト Relay
description: LAN、Tailscale、またはワンコマンド Docker 構築の Noise エンドツーエンド暗号化 Relay を通じて、Desktop・Mobile・Web/H5・CLI を複数の Host に接続します。
section: guides
order: 6
---

# マルチ Host・モバイルペアリング・セルフホスト Relay

[English](../../en/guides/multi-host-and-relay.md)

Ramulusは最初の日から **M:N トポロジー**を前提に設計されており、**統一マルチデバイス UI**と**単一 Host ロジック**で、スマホ・タブレット・Desktop・H5/Web/PWA・CLI と複数台の Host（ノート PC・ワークステーション・クラウドサーバー・将来の公式ホスト）をシームレスに接続します。

## スマホ・タブレット・`ramulus.app` でできること

全クライアントが同じ Host / `@ramulus/client` 契約を共有するため、モバイルアプリやインストール不要の即起動 PWA **[`ramulus.app`](https://ramulus.app)** でも、デスクトップと同等の本格操作が行えます。

- **ワンタップ承認と応答** — ネイティブ権限承認や確認質問をその場で処理。
- **ファイル閲覧** — リモート Host 上のディレクトリ構成とソースコードを直接確認。
- **リッチ描画とプレビュー** — コード、Markdown、ドキュメント、HTML / React 成果物を即座にレンダリング。
- **インタラクティブ GenUI** — Agent が生成したチャートや意思決定カードをタッチ操作で選択・送信。
- **コード差分（Diff）確認** — 仮想化 Git Diff と Worktree 変更を快適にレビュー。
- **再帰的 Orchestration Agent の起動・制御** — マルチ Agent 編排の起動・分岐・追跡に加え、必要なら Browser や Computer セッションの操作を引き継ぎ。

## 3つのトランスポート経路（自動フェイルオーバー）

ペアリング済みデバイスがリモートHostへ接続する際、Ramulusは近接性とレイテンシに基づき最適な経路を自動解決します。

1. **LAN** — 同じ Wi-Fi やローカルサブネット内の直接接続。
2. **Tailscale** — プライベートなTailnet上のWireGuardメッシュ経由の直接ルート。
3. **セルフホスト E2EE Relay（`@ramulus/relay`）** — **Noiseプロトコル**（`@ramulus/relay-transport`）を用いたパブリックインターネット越しのゼロトラスト暗号化WebSocketトンネルです。Relayは不透明な暗号化フレームを転送するだけで、平文のHTTPリクエスト、トークン、会話ログ、画面ストリームを一切閲覧できません。

Hostごとのルート優先度はいつでも切り替えられます。

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay
pnpm ramulus host use studio --route tailscale # 特定ルートに固定
```

## 別のデバイスやスマートフォンをペアリングする

すべての招待には最小権限のワークスペース範囲とケイパビリティが明示的に付与され、無制限アクセスにはなりません。

```sh
# 1. Host マシン側：スコープ付きのワンタイム招待を発行
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. 接続先デバイス側（CLI）：Host の Ed25519 フィンガープリントを確認して確定
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. 発行元 Host でいつでもペアリング済みデバイスを監査・失効可能
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

MobileまたはDesktop UIでは、**設定 › Host & Connections**からQRコードをスキャンするか、招待文字列を貼り付けてペアリングできます。

## ワンコマンドのセルフホスト Relay（Docker + 自動 HTTPS）

Caddyによる自動Let's Encrypt TLS証明書と、任意のインストール不要モバイルWeb/H5シェル（`https://relay.yourdomain.com/invite#<payload>`）を備えた独自E2EE Relayをすぐに立ち上げられます。

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **ステートレスな Ed25519 自動プロビジョニング**：データベース不要です。Hostが自身のEd25519アイデンティティ鍵で`POST /v1/provision`に署名することで決定論的な認証情報を取得でき、Relay再起動後もそのまま維持されます。
- **インストール不要の Web/H5 アクセス**：任意のブラウザーで [ramulus.app](https://ramulus.app) を開くか（または `RAMULUS_RELAY_WEB_DIST` を有効化）、HostのQRコードをスキャンするだけでSafariやChromeからNoise E2EE越しにRamulus PWAを直接開けます。Tailscaleやネイティブストアアプリの導入は不要です。
- **Ramulus Cloud Relay**：VPSやドメイン、APNs/FCMプッシュ証明書の運用を自前で行いたくない方向けに、マネージド・マルチリージョンE2EE Relayと設定不要のモバイルプッシュ通知を[Ramulus Cloud](https://ramulus.dev/ja/cloud/)で提供しています。

## クロス Host Agent 委任

オペレーター承認済みの`PeerHostBinding`（`ramulus host peer add`）を設定すると、ノートPC上のコーディネーターAgentから、ゼロトラスト許可リスト（`--allow-peer <host-id>`）を守りつつリモートビルドサーバー上のWorkspaceへタスクを委任できます。

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
