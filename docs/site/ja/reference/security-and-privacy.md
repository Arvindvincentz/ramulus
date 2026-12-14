---
title: セキュリティ・権限・プライバシーアーキテクチャ
description: ローカルファーストなデータ所有、アクター分離、読み取り専用レッドライン、OS キーチェーン保護の SecretVault、Noise エンドツーエンド暗号化リレーの仕組みを解説します。
section: reference
order: 2
---

# セキュリティ・権限・プライバシーアーキテクチャ

[English](../../en/reference/security-and-privacy.md)

Ramulusはローカルリポジトリ、ターミナル、AI Agent、ブラウザ、ネイティブデスクトップ操作を統合的に扱うため、UIの警告やLLMへのプロンプト任せにせず、**Host境界**そのものでセキュリティを強制する設計になっています。

## プライバシーに関する基本方針

1. Ramulus Core はアカウントも強制的な計測も不要です。選択した Host にプロジェクトと会話を保存し、ペアリングした端末にもコピーが残る場合があります。外部 Agent は入力、コード、ファイル、画像、ツール出力を設定先の事業者に送信できます。個人情報や機密を送る前に提供先の方針をご確認ください。
2. **許可なくホームディレクトリを書き換えない**：組み込みSkill（`ramulus-env`）、ユーザーLibraryのステージング、隔離された検出プローブはすべてHost専用ディレクトリ（`<RAMULUS_HOME>/...`）内に配置されます。Native Syncを明示的に有効化したりGit操作を実行したりしない限り、`~/.claude`、`~/.codex`、`~/.agents`やGitリポジトリを変更することはありません。
3. **エンドツーエンド暗号化されたリモートアクセス**：セルフホストRelay（`@ramulus/relay`）経由の接続では、すべてのHTTPリクエスト、SSEストリーム、トークン、メディアフレームが**Noiseプロトコル**で暗号化され、Hostのピン留め済み**Ed25519**公開鍵で検証されます。仮にRelayサーバーが侵害されても通信内容を復号することはできません。
4. 提供中のクラウド機能はログインメール、アカウント・端末 ID、接続 Host、使用量を扱います。中継には接続情報が見えます。暗号化同期と共有では暗号文を保存しますが、実行先のホストは平文を処理できます。完全な共有リンクの所持者は閲覧・保存できます。 音声は選択した Host またはシステムの音声認識サービスに送られます。通知を有効にすると接続先 Host に端末トークンと設定が送られ、ゲートウェイや APNs、FCM がトークンと最小限の通知内容を処理します。設定で無効にできます。

## アクターモデルと最小限のハードレッドライン制御

Hostへ届くすべてのリクエストは、次の5種類の明示的アクターのいずれかとして認証されます。

- **`local-operator`**：Hostマシン上の人間オペレーターが所有するローカル・ループバックトークン。
- **`browser`**：ペアリング済みWeb/H5セッション（特権操作には追加のステップアップ認証が必要）。
- **`device`**：スコープ限定の`DeviceGrant`（ワークスペース許可リスト＋明示的なケイパビリティフラグ）を保持するリモートペアリング済みのDesktop、Mobile、またはCLIデバイス。
- **`agent`**：セッションに紐付く`Ramulus-Agent`トークン。実行時の権限はAgentレコード（`permissionMode`、`allowedPeerHostIds`、任意の`scopeFence`）から直接導出されます。
- **`companion_turn`**：信頼できないコンテンツを隔離するための専用低信頼Companion実行プリンシパル。

Skillは手順のガイドを提供するだけで、**権限は一切付与しません**。LLMがCLIへ何を要求したとしても、Hostは次のハードレッドラインを強制します。

- **人間限定のコントロールプレーン**：外部Agentのネイティブ権限確認への応答（`agent.answer`）、Hookおよびスケジュール実行のガバナンス、Library設定とNative Sync、ナレッジ昇格／Spec承認、`project.delete`、Computerの`emergencyStop`／ハンドオフ再開／安全設定、さらにHost Vault／Peer／Device管理は、Agentトークンからは**一切呼び出せません**。
- **厳格な `read-only` 強制**：`read-only`モードでは、各外部Agentへ最も厳格な読み取り専用フラグを渡すだけでなく、Host側でもすべての書き込み系API、ターミナル、Worktree変更、子Agent生成をブロックします。
- **委任階層と権限** 子 Agent の `permissionMode` は親の権限を超えず、`allowedPeerHostIds` も親に許可された範囲に限られます。
- **プロセスとサンドボックスの封じ込め**：Electronのmain/preloadブリッジはメインフレームオリジンを検証し、内蔵ブラウザのゲストはNodeなしの隔離パーティションで動作します。GenUI iframeは`ramulus-sandbox://frame/<token>`配下で`connect-src 'none'; object-src 'none'; frame-src 'none'`のもとで実行され、CLIランナーはシェル補間を排除（`shell: false`）しています。

## シークレット保護と自動マスキング

- `SecretVault`のマスター暗号鍵はOSキーチェーン（`dev.ramulus.host.vault`）に保管されます。
- 登録済みのシークレット値は、ログ、コマンドエラー詳細、エクスポートされたトランスクリプト、History検索インデックス、およびモバイルプッシュ通知ペイロードから自動的に除去されます。

## セキュリティ脆弱性の報告

**公開 Issue やディスカッションで脆弱性を報告しないでください。**

- [脆弱性を非公開で報告](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
- 影響を受けるバージョン、再現手順、影響範囲をお知らせください。
- 非公開の報告には**72時間以内**の初動確認を目指し、責任ある情報開示（Responsible Disclosure）を協調して進めます。
