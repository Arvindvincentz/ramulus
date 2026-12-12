---
title: CLI リファレンスと自動化コントラクト
description: Ramulus の 33 グループの CLI コマンドファミリー、JSON エンベロープ、決定論的な終了コード 0〜6、Pinned Agent Mode、および ramulus:// URI の仕様を網羅しています。
section: reference
order: 1
---

# CLI リファレンスと自動化コントラクト

[English](../../en/reference/cli.md)

**`ramulus` CLI**（`@ramulus/cli`）は`@ramulus/client`上に構築されたファーストクラスのクライアントであり、Desktop・Mobile・Web/H5とまったく同じHost HTTP/SSEコントラクトを使用します。人間向けのローカライズ済みターミナル出力（`en` / `zh-CN`）と、スクリプトやAgent自身のオーケストレーション向けの厳密かつ決定論的な英語JSONエンベロープの両方に対応しています。

## npm ランチャーの使い方

[クイックスタート](../getting-started/quickstart.md#npm)に従ってインストールしたら、以下の例の先頭にある `ramulus` を `ramulus-ai cli` に置き換えてください。npm の `ramulus` は別のプロジェクトです。

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
```

最初のコマンドを実行したまま、別のターミナルで残りの 2 つを実行します。ペアリングリンクは共有しないでください。

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### 開発者向けパッケージ

- ローカルの自動化 · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.md)
- セルフホスト · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.md)
- カスタム ACP エージェント · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.md)

## 4段階ヘルプと自己ディスカバリー

フラグを推測する必要はありません。すべてのコマンドは宣言的に登録されており、構造的に照会できます。

```sh
ramulus --help                         # H0：トップレベルのコマンドファミリー一覧
ramulus <family> --help                # H1：ファミリー配下のサブコマンド一覧
ramulus <family> <subcommand> --help   # H2：フラグ、型、使用例
ramulus help <topic>                   # H3：組み込みコンセプトガイド
ramulus commands --json                # 機械可読な全コマンドカタログ
ramulus schema <command> --json        # 単一コマンドの厳密な JSON Schema
ramulus completion <zsh|bash|fish>     # シェルのタブ補完スクリプト生成
```

## コマンドファミリー一覧（33 ファミリー + `vault`）

| グループ | コマンドファミリー |
| --- | --- |
| **コアとイントロスペクション** | `version`、`commands`、`schema`、`context`、`receipt`、`status`、`doctor`、`resolve`、`completion` |
| **プロジェクトとコード** | `project`（`projects`）、`workspace`、`worktree`、`git`、`terminal` |
| **Agent とオーケストレーション** | `agent`、`assignment`、`graph`、`executors`（`agents`）、`extensions`、`usage` |
| **組み込み機能** | `browser`、`computer`、`genui`、`plan`、`run`、`pet`、`spec`、`history` |
| **Library と認証情報** | `library`、`skills`、`profile`、`suite`、`vault` |
| **Host とマルチデバイス** | `host`（`status`、`review`、`apply`、`restart --when-idle`、`pair`、`invite`、`add`、`use`、`list`、`devices`、`revoke`、`peer`、`capacity`、`recommend`） |

## 決定論的 JSON エンベロープと終了コード

どのコマンドでも`--json`を付けると安定した機械向けコントラクトが出力されます。

```json
{
  "ok": true,
  "schemaVersion": 1,
  "command": "status",
  "hostId": "h-local",
  "dataEpoch": 1,
  "data": {}
}
```

| 終了コード | 意味 | 自動化時の対処指針 |
| --- | --- | --- |
| `0` | 成功（`--help`および`version`を含む） | 通常どおり続行します |
| `1` | ランタイム、通信、または Host `5xx` エラー | stderr または `error.message` を確認します |
| `2` | 引数・フラグ・スキーマ不正、または不明なコマンド | コマンド呼び出しを修正します |
| `3` | 認証失敗、許可されないスコープ、または Pinned Agent Mode 違反 | **再試行しないでください**（認証情報の上書きも試みないでください） |
| `4` | リソースが見つからない（`404`） | リソース ID または選択中の Host を確認します |
| `5` | 競合、レート制限、クォータ／フェンス拒否（`busy`、`workspace_busy`）、または待機タイムアウト | タイムアウトしてもバックグラウンド処理は継続します。状態を確認してから次の操作を行ってください |
| `6` | **`outcome_unknown`**（ディスパッチ後に応答が欠落） | **再試行する前に必ず `ramulus receipt get <command-id> --json` で元の結果を確認してください** |

## Pinned Agent Mode

HostがRamulus内で外部Agentを起動するとき、`RAMULUS_AGENT_TOKEN`を注入し、子プロセスの`PATH`の先頭にプライベートCLIシムを配置します。**Pinned Agent Mode**では次の制約が働きます。

- CLIは発行元のHostに厳密に固定され、ローカルオペレーターのトークンを読み込むことはありません。
- `--host`、`--hosts`、`--all-hosts`の指定や、オペレーター専用コマンドの呼び出しは終了コード`3`で即座に失敗します。
- 認可済みのクロスHost委任は、発行元Hostで検証された`PeerHostBinding`経由でのみルーティングされます。

## `ramulus://` URI 文法と環境変数

任意の`ramulus://` URIをWorkbench（**`⌘K`**）へ貼り付けるか、`ramulus resolve <uri>`に渡して直接開くことができます。

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

主な環境変数：

| 環境変数 | 用途 |
| --- | --- |
| `RAMULUS_HOME` | 製品ホームディレクトリ（デフォルトは`~/.ramulus`） |
| `RAMULUS_HOST_URL` | カスタムのループバック Host オリジン（例：`http://127.0.0.1:4317`） |
| `RAMULUS_LOCALE` | ターミナル UI ロケールの上書き（`en`または`zh-CN`、`--json`は常に英語） |
| `RAMULUS_AGENT_<ID>_BIN` | 特定の外部 Agent の実行ファイルパスを上書き |
| `RAMULUS_RELAY_URL` | セルフホスト Relay の WebSocket URL |
