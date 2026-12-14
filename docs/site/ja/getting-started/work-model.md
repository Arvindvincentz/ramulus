---
title: コアコンセプトとワークモデル
description: Ramulus の Host → Project → Workspace / Worktree → Agent 階層、ライフサイクル状態、およびローカルファーストなトランザクション権限モデルを理解します。
section: getting-started
order: 3
---

# コアコンセプトとワークモデル

[English](../../en/getting-started/work-model.md)

Ramulusにおけるすべてのワークフローは、Desktop、Mobile、Web/H5、CLI、あるいはPlansのスケジュール実行のいずれから開始されても、一貫した所有モデルに従います。

```text
Host（ローカルまたはリモートマシン）
└── Project（論理グループ。複数 Host にまたがる CompositeProject も構成可能）
    └── Workspace（単一 Host 上の実ディレクトリまたは Git Worktree）
        └── Agent（継続する会話スレッドとネイティブセッション）
            └── Child Agent（同一または認可済みピア Workspace へ委任されたサブタスク）
```

## 5つのコアエンティティ

| エンティティ | 所有範囲とライフサイクル | 役割 |
| --- | --- | --- |
| **Host** | 1台のマシン（デフォルトは`~/.ramulus`） | SQLite状態（`host.db`）、`SecretVault`、Agentプロセス、ターミナル、Plansスケジューラー、BrowserおよびComputerドライバーを統括するローカル権威サービス（`@ramulus/host`）です。すべてのリソースはソース修飾識別子`(hostId, dataEpoch, id)`を持ちます。 |
| **Project** | 論理コンテナ | 関連する複数のWorkspace（例：リポジトリのメインチェックアウトと稼働中のWorktree群、複数のマイクロサービスなど）をまとめます。組み込みの個人Projectには、HomeワークスペースとCompanion専用ワークスペースが格納されます。 |
| **Workspace** | 単一の Host とディレクトリに厳密に紐付け | ディスク上の実ディレクトリ（通常フォルダ、Gitリポジトリ、多層Git Worktree）です。同一ディレクトリは1回のみ登録され、再度開くと既存のWorkspaceへジャンプします。ファイルやAgent履歴を失うことなくProject間を移動できます。 |
| **Agent** | 生涯を通じて単一の Workspace に紐付け | 外部Agentアダプター（`codex`、`claude`、`opencode`、`agy`など）によって駆動される継続的な会話です。新規Agentの下書きは最初のメッセージを送信するまでローカルに留まります。 |
| **Run と Plan** | Workspace が属する Host が所有 | 対話ターンと定期自動化の永続的な実行履歴です。DesktopやMobileのUIを閉じていても、Plansはスケジュールどおりに稼働し続けます。 |

## Agent ライフサイクル状態とアテンションバッジ

Ramulusはすべてを単一のスピナーに丸め込むのではなく、実行状態を正直に可視化します。

- **アクティブ状態**：`pending`（受理済み・起動中）、`running`（出力ストリーミング中またはツール呼び出し中）、`waiting`（子Agent、権限承認、またはユーザーへの質問の回答待ち）。
- **確定状態（Settled）**：`idle`（次のターンを受け付け可能）、`done`（明示的に完了したサブAgent／タスク）、`paused`、`interrupted`、`failed`。
- **安全保護状態 — `unknown`**：クラッシュ、再起動、またはネットワーク応答の欠落により、外部ディスパッチの完了をHost側で確認できない場合に表示されます。Ramulusは曖昧な副作用を黙って再実行せず、コマンドIDと復旧根拠を提示して、ユーザーが確認のうえ明示的にロックを解除できるようにします。
- **アテンションバッジ**：`approval`（判断待ちのネイティブ権限プロンプト）、`question`（Agentからの構造化された質問）、`failure`（ターンエラー）、`review`（確認待ちの完了作業）。

## Host 権威下におけるローカルファーストクライアント

1. **即時のローカル描画** — 設定、UIレイアウト、入力下書き、IndexedDBプロジェクションはローカルに保持されるため、Desktop・Mobile・Web/H5は起動直後に瞬時に描画され、一時的な切断中でも閲覧を継続できます。
2. **確定状態の正本は Host が所有** — すべての書き込みはクライアント生成の`commandId`を伴うべき等（idempotent）なHostコマンドとして実行され、SQLiteトランザクション内に永続レシートが記録されます。通信途中で応答が失われても、クライアントは作業を重複実行せず`ramulus receipt get <commandId>`で元の結果を取得できます。
3. **Desktop UI ≠ Host プロセス** — Desktopウィンドウを閉じてもマネージドHostはバックグラウンドで稼働し続けるため、長時間稼働中のAgent、Plansの定期タスク、ペアリング済みモバイル接続は途切れません。無停止メンテナンスには**設定 › Host**または`ramulus host restart --when-idle`を使用してください。

## 作業の分岐：子 Agent と Fork

- **子 Agent（Child Agent / `delegation`）**：範囲を限定したサブタスクを並列に解決するために生成します（兄弟Worktreeや認可済みのリモートPeer Host上でも実行可能）。完了すると構造化された結果を親Agentへ報告します。
- **フォーク（Fork / `forkOf`）**：既存ターンから兄弟会話を分岐させ、元のスレッドを汚さずに別アプローチを検証できます。プロトコル側がネイティブフォークを宣言している場合はネイティブフォークを使い、それ以外ではシームレスなコンテキスト引き継ぎフォークを行います。
- **アーカイブ（Archive）**：確定状態のAgentは読み取り専用ストレージへアーカイブでき、**History**から全文検索可能な状態を維持できます。稼働中または待機中のAgentは誤アーカイブから保護されます。
