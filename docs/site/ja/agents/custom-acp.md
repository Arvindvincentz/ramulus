---
title: カスタム ACP Agent と公式 ACP Registry
description: 公式 ACP Registry から検証済み Agent をインストールしたり、任意のローカル Agent Client Protocol（ACP v1）実行ファイルを接続したりできます。
section: agents
order: 2
---

# カスタム ACP Agent と公式 ACP Registry

[English](../../en/agents/custom-acp.md)

21種類の組み込みアダプターに加えて、Ramulusは**Agent Client Protocol（ACP v1）**仕様を完全実装しています。互換性のあるオープンソース、社内専用、あるいは実験的なコーディングAgentを数秒で接続できます。

## 公式 ACP Registry からのインストール

Ramulusは公式ACP Registry（`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`）に直接接続します。HTTPS専用通信、リダイレクト回数・サイズ上限、プライベートIPへのSSRF対策、フェイルクローズなSHA-256検証、およびzip-slip／realpath展開封じ込めを備えています。

バイナリのダウンロードには配布元の SHA-256 が必要です。`custom-add --isolate-home` で HOME と XDG の独立したプロファイルを作成できます。既存のカスタム定義は同じ ID の組み込みアダプターより優先されます。

**設定 › Agents › ACP Registry**またはCLIから検証済みAgentを検索してインストールできます。

```sh
# 公式 ACP Registry カタログを検索
pnpm ramulus agents registry "code"

# カタログのメタデータを強制更新
pnpm ramulus agents registry --refresh

# 検証済みバイナリ、npx、または uvx 経由でインストール
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

Ramulusの21種類の組み込みファーストクラスアダプターに該当するレジストリ項目は、汎用エントリを重複生成するのではなく、より高機能なネイティブアダプターへ自動的にマッピングされます。

## ローカルのカスタム ACP Agent を登録する

社内で開発したACPサーバーやローカルビルドしたCLIを試す場合は、まずプロンプト送信なしのACP `initialize`ハンドシェイクを検証し（`shell: false`でシェル展開なし）、問題なければ登録します。

```sh
# 1. セッションを開始せずに ACP initialize ハンドシェイクを検証
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. 選択中の Host にカスタム ACP エグゼキューターを登録
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. カスタム ACP エグゼキューターの一覧表示または削除
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

登録したカスタムACP Agentには、次の機能が自動で備わります。

- 隔離環境でのモデル・Thinking Effort自動検出（バックグラウンドでプリウォームし`executor-cache.json`にキャッシュ）
- ネイティブACP権限プロンプト、ツール呼び出しストリーミング、MCPサーバー転送
- サーバーが`sessionCapabilities.fork`を宣言している場合のネイティブ`fork`サポート
- 組み込み`ramulus-env` Skillルーターの完全サポート（`compaction_update`受信時のコンパクトな再通知を含む）

## バイナリパスのオーバーライド

任意の組み込みエグゼキューターについて、Host起動前に`RAMULUS_AGENT_<ID>_BIN`を指定すると、システムの`PATH`を変更せずにカスタムビルドやNightly版を検証できます。

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
