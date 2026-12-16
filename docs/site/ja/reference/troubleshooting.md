---
title: トラブルシューティング・FAQ・ロードマップ
description: macOS の TCC 権限、Linux サンドボックス、Agent の PATH 検出、unknown ターンのレシート復旧、およびオープンコア版と Ramulus Cloud の違いに関する解決ガイドです。
section: reference
order: 3
---

# トラブルシューティング・FAQ・ロードマップ

[English](../../en/reference/troubleshooting.md)

## クイックヘルスチェック

問題診断の第一歩として、**設定 › システム診断とデータ**またはターミナルから組み込みのシステム診断を実行してください。

```sh
pnpm ramulus doctor --json
pnpm ramulus status --json
pnpm ramulus agents
```

## よくある問題と対処法

### 1. 外部 Agent CLI が検出されない、または古いままになる

- ログインシェル上で該当コマンドが利用可能か確認してください（`which claude`、`which codex`、`which opencode`）。
- `pnpm ramulus agents refresh`を実行して再検出を強制してください。
- 標準の`PATH`や`~/.local/bin`以外のカスタムパスにCLIをインストールしている場合は、`RAMULUS_AGENT_<ID>_BIN=/path/to/binary`で直接指定してください。

### 2. macOS のシステム権限（アクセシビリティ・画面収録・ローカルネットワーク）

- Desktopの**設定 › システム権限**を開くと、macOS TCCの権限状態をリアルタイムで確認し、該当するシステム設定パネルへ直接移動できます。
- ローカルでソースからパッケージビルドを行う場合は、`package:local`の前に一度`pnpm --filter @ramulus/desktop setup:mac-cert`を実行してください。これにより再ビルドのたびにmacOSのTCC権限やキーチェーンACLがリセットされるのを防げます。

### 3. Linux Desktop での Electron サンドボックスエラー（`zygote` / `SIGTRAP`）

- Chromiumのユーザー名前空間が利用できない最小構成のLinuxコンテナなどの環境では、Electronのサンドボックスを無効化するのではなく、スタンドアロンHost＋Web/H5構成（`pnpm start:web` + `pnpm ramulus host pair`）をご利用ください。

### 4. Agent が `unknown` 状態になる、または CLI が終了コード `6` を返す

- 終了コード`6`（`outcome_unknown`）は、コマンドがディスパッチされたものの、確認応答を受け取る前に通信が途絶したことを意味します。
- 書き込みコマンドを**むやみに再実行しないでください**。まず元の永続レシートを確認します。

```sh
pnpm ramulus receipt get <command-id> --json
```

- Host側で実際に何が起きたかを確認したうえで、Workbenchの復旧バナーまたはCLIから安全ロックを解除してください。

### 5. バージョンをまたいだローカル `host.db` のアップグレード

- スキーマベースライン`v17`（現在`v27`）以降、Hostは順次フォワードマイグレーションを適用する前に、WAL整合性を保った事前バックアップ（`VACUUM INTO`）を自動作成します。いずれかのステップが失敗した場合はアトミックにロールバックされるため、アップグレード時に`~/.ramulus`を削除する必要はありません。

## よくある質問（FAQ）

### Ramulus の利用にクラウドアカウントやサブスクリプションは必要ですか？

いいえ、不要です。Ramulus Coreは**Apache-2.0オープンソース**（`native/computer/`は**MIT**）であり、ご自身の外部Agent CLI、LAN、Tailscale、セルフホストDocker Relayを使って100%ローカルで動作します。

### Ramulus Core と Ramulus Cloud の違いは何ですか？

- **Ramulus Core（無料・オープンソース）**：Desktop、Mobile、Web/H5、CLI、21+のAgentアダプター、Custom ACP、Worktree、オーケストレーション、Companion、Plans、Spec、Library、Browser、Computer、ローカルHost、および単一インスタンスのセルフホストE2EE Relayをすべて含みます。
- **Ramulus Cloud（提供予定のマネージドサービス）**：グローバル・マルチリージョンE2EE Relayクラスター（VPSやドメイン設定不要）、公式の設定不要APNs/FCMプッシュ通知、アカウント単位の自動Host検出とデバイス間E2EE同期／バックアップ、24時間稼働のクラウドホスト型サンドボックスHost、およびエンタープライズ向けSSO／RBAC／監査統制を提供します。

### Ramulus が私のコードやプロンプトを保存したり、モデル学習に使ったりすることはありますか？

Ramulus Core はアカウントも強制的な計測も不要です。選択した Host にプロジェクトと会話を保存し、ペアリングした端末にもコピーが残る場合があります。外部 Agent は入力、コード、ファイル、画像、ツール出力を設定先の事業者に送信できます。個人情報や機密を送る前に提供先の方針をご確認ください。 [セキュリティ・権限・プライバシーアーキテクチャ](security-and-privacy.md)

## ダウンロードとサポート

- [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) · [デスクトップ版の入手とソースからの起動](../getting-started/quickstart.md)
- [質問とアイデア](https://github.com/ramulus-ai/ramulus/discussions) · [GitHub Issues](https://github.com/ramulus-ai/ramulus/issues)
- [脆弱性を非公開で報告](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
