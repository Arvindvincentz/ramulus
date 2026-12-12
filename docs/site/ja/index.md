---
title: Ramulus の概要
description: 18種類以上の外部AIコーディングAgentをネイティブ接続・オーケストレーション・管理できる、デスクトップ・Web・モバイル・CLI対応のローカルファーストワークベンチです。
section: getting-started
order: 1
---

# Ramulus の概要

[English](../en/index.md)

**Ramulus**は最初の日から、枝（ramulus）のように**スマホ・タブレット・PC・自前クラウドサーバー・複数 Host・将来の公式マネージドマシン**まであらゆる端末と、**Codex・Claude Code・Antigravity・Pi・Oh My Pi（omp）など 18+ 外部 Agent**を、**ひとつの統一マルチデバイス UI**と**単一の Host ロジック**でつなぐために設計されました。

**Desktop（macOS / Windows / Linux）**・**iOS / Android**・**H5 / Web / PWA**・**CLI**に対応し、クラウド上で直接配信されるインストール不要の PWA **[`ramulus.app`](https://ramulus.app)** もすぐに起動できます。ネイティブ連携に加えて、再帰的オーケストレーション、自動化と実行過程の可視性、洗練された UI/UX、サンドボックス **Generative UI（GenUI）** を一体で備えています。

## Ramulus が選ばれる理由

- **ネイティブかつ低侵襲な Agent 統合** — **18種類の組み込み外部 Agent**（Codex、Claude Code、Antigravity、Pi、OpenCode、Gemini CLI、Grok Build、GitHub Copilot CLI、Kiro、Kimi Code、CodeBuddy、Hermes Agent、Cline、Oh My Pi、Goose、Devin、Qoder、DeepSeek Harness）に対応するファーストクラスのアダプターに加え、**Custom ACP Agents**と公式**ACP Registry**もサポートしています。Native Syncを明示的に有効化しない限り、`~/.claude`や`~/.codex`、リポジトリを勝手に書き換えることはありません。
- **単一の Host 権限境界、4つのクライアントサーフェス** — Electron Desktop、Capacitor iOS/Android Mobile、Vite PWA Web/H5、`ramulus` CLIのすべてが、同一の型付き`@ramulus/client` SDKを使い、HTTPおよびServer-Sent Events（SSE）経由で**Host**と通信します。
- **単なるチャットタブではない本格的なオーケストレーション** — `Project → Workspace / Worktree → Agent`の階層で作業を整理し、再帰的な子AgentやDAGタスクを生成できます。Coordination Graphで依存関係を可視化し、ネイティブまたはコンテキスト引き継ぎによる会話のフォーク（Fork）、さらにはPlansによる無人スケジュール実行にも対応しています。
- **内蔵ブラウザとネイティブデスクトップ操作基盤** — **Ramulus Browser**（`@eN`スナップショット、Co-Pilot、モバイルキャンバス引き継ぎ）でWebアプリを検証・自動操作でき、MITライセンスのRust製ネイティブドライバー**Ramulus Computer**を使って仮想HiDPIディスプレイ上のGUIアプリも安全に操作できます。
- **デフォルトでローカルファースト＆プライベート** — コード、会話ログ、SQLiteデータベース（`host.db`）、OSキーチェーン保護下の`SecretVault`はすべてご自身のマシンに保持されます。リモートアクセスはLAN、Tailscale、またはセルフホスト型のNoiseエンドツーエンド暗号化Relayに対応し、中継サーバーが平文トラフィックを読むことは決してありません。

## 目的別ガイド

| 目的 | 最初に読むページ |
| --- | --- |
| インストーラーの入手と npm またはソースからの起動 | [クイックスタート](getting-started/quickstart.md) |
| Host、Project、Workspace、Worktree、Agent の関係を理解する | [コアコンセプトとワークモデル](getting-started/work-model.md) |
| Claude Code、Codex、OpenCode、Custom ACP を接続する | [18+ 組み込み外部 Agent](agents/overview.md) |
| 多層 Git Worktree で複数 Agent を並列実行する | [Workbench・画面分割・Git Worktree](guides/workbench-and-worktrees.md) |
| マルチ Agent の DAG・フォーク・コンテキスト引き継ぎを設計する | [マルチ Agent オーケストレーションと会話フォーク](guides/orchestration.md) |
| スマートフォンをペアリングする／セルフホスト E2EE Relay を構築する | [マルチ Host・モバイルペアリング・セルフホスト Relay](guides/multi-host-and-relay.md) |
| CLI オプション、終了コード、Pinned Agent Mode を調べる | [CLI リファレンスと自動化コントラクト](reference/cli.md) |
| 認可レッドラインと暗号化保証を確認する | [セキュリティ・権限・プライバシーアーキテクチャ](reference/security-and-privacy.md) |

## オープンコアとプロジェクトの状況

Ramulus Coreは[GitHub（`ramulus-ai/ramulus`）](https://github.com/ramulus-ai/ramulus)にて**Apache License 2.0**でオープンソース公開されています（`native/computer/`配下のクロスプラットフォーム・ネイティブドライバーは[`trycua/cua`](https://github.com/trycua/cua)からの独立フォークで**MIT**ライセンスです）。インストール不要のWeb/H5ワークベンチは[ramulus.app](https://ramulus.app)からいつでも利用できます。署名済みインストーラーと**Ramulus Cloud**（マネージド・マルチリージョンE2EE Relay、設定不要のモバイルプッシュ通知、デバイス間E2EE同期、ホスト型サンドボックスHost）の先行案内は[ramulus.dev](https://ramulus.dev/ja/#waitlist)のウェイトリストからご登録ください。
