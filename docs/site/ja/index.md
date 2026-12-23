---
title: Ramulus の概要
description: "Ramulus は複数の端末からコーディングエージェント、ワークスペース、Git ワークツリーを管理できるオープンソースの開発環境です。"
section: getting-started
order: 1
---

# Ramulus の概要

[English](../en/index.md)

## スマートフォンからエージェントに作業を頼めますか？

はい。Ramulus Host を実行するパソコンとペアリングすると、[Codex と Claude Code](agents/overview.md) に別々の Git ワークツリーで[並行して作業を依頼](guides/orchestration.md)できます。スマートフォンで差分を確認し、コマンドの実行を承認できます。

## コードはどこで実行されますか？

エージェントの CLI とターミナルは Host 側で動きます。接続を保ち、スリープを解除しておいてください。エージェントはプロンプト、コード、ツールの出力を[設定したモデル提供元](reference/security-and-privacy.md)に送信する場合があります。

## どうすれば始められますか？

[npm でローカル PWA を起動](getting-started/quickstart.md#npm)するか、[ramulus.app](https://ramulus.app) でパソコンを接続するか、デスクトップ版をダウンロードします。

## ワークベンチの機能

- **タスクの編成**　ワークスペースをまたいでタスクを再帰的に委任できます。オーケストレーション図で依存関係を設定し、独立したタスクを並列実行できます。
- **プロジェクトツリー**　左側にはワークスペースと Git ワークツリーがプロジェクトごとに並びます。各エージェントの下に子エージェント、ブラウザーセッション、ターミナルが表示されます。
- **分割表示**　会話、差分、テスト結果を同時に表示できます。スマートフォンでは縦向きで上下に、横向きで幅が十分なら左右に二分割できます。
- **ネイティブ連携**　Codex、Claude Code、Gemini CLI など 21 種類以上のエージェントに各ツールの CLI やプロトコルで接続し、既存のアカウントと承認手順を利用します。
- **拡張機能の範囲**　組み込みスキルは既定でセッション専用のディレクトリから読み込まれます。ライブラリではワークスペースとエージェントごとにスキル、MCP サーバー、指示を割り当てられます。
- **ネイティブ同期**　既定で有効です。管理対象の項目を各ツールの設定ファイルに書き込みます。割り当てのプレビュー、競合の確認、バックアップの復元、同期の無効化が可能です。
- **ブラウザーと Computer Use**　エージェントは Web ページの検証や許可されたウィンドウの操作ができます。ユーザーは途中で操作を引き継げます。
- **生成 UI（GenUI）**　会話内のサンドボックスで動作するカードにグラフ、比較表、入力フォームを表示できます。

## 目的別ガイド

| 目的 | 最初に読むページ |
| --- | --- |
| インストーラーの入手と npm またはソースからの起動 | [クイックスタート](getting-started/quickstart.md) |
| Host、Project、Workspace、Worktree、Agent の関係を理解する | [コアコンセプトとワークモデル](getting-started/work-model.md) |
| Claude Code、Codex、OpenCode、Custom ACP を接続する | [21+ 組み込み外部 Agent](agents/overview.md) |
| 多層 Git Worktree で複数 Agent を並列実行する | [Workbench・画面分割・Git Worktree](guides/workbench-and-worktrees.md) |
| マルチ Agent の DAG・フォーク・コンテキスト引き継ぎを設計する | [マルチ Agent オーケストレーションと会話フォーク](guides/orchestration.md) |
| スマートフォンをペアリングする／セルフホスト E2EE Relay を構築する | [マルチ Host・モバイルペアリング・セルフホスト Relay](guides/multi-host-and-relay.md) |
| CLI オプション、終了コード、Pinned Agent Mode を調べる | [CLI リファレンスと自動化コントラクト](reference/cli.md) |
| 認可レッドラインと暗号化保証を確認する | [セキュリティ・権限・プライバシーアーキテクチャ](reference/security-and-privacy.md) |

## オープンソースとセルフホスティング

Ramulus の全コンポーネントのソースコードを [GitHub](https://github.com/ramulus-ai/ramulus) で公開しています。Host、クライアント、リレーは [Apache 2.0](https://github.com/ramulus-ai/ramulus/blob/main/LICENSE)、[Cua](https://github.com/trycua/cua) からフォークしたネイティブドライバーは [MIT](https://github.com/ramulus-ai/ramulus/blob/main/native/computer/LICENSE.md) ライセンスです。LAN、Tailscale、または自前のエンドツーエンド暗号化リレーで複数のマシンを接続できます。
