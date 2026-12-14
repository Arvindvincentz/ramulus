---
title: 外観・タイポグラフィ・GenUI・履歴全文検索
description: 6種類の OKLCH パレット、Custom Theme Studio の共有コード、4ロール構成の Typography Studio、インタラクティブな GenUI カード、FTS5 履歴検索、および暗号化バックアップをカスタマイズします。
section: guides
order: 7
---

# 外観・タイポグラフィ・GenUI・履歴全文検索

[English](../../en/guides/appearance-and-personalization.md)

Ramulusは、1日8時間におよぶ長時間のエンジニアリング作業でも落ち着いて心地よく使えるよう設計されており、知覚的に調整された色彩設計と実用的な検索・ポータビリティ機能を組み合わせています。

## 6種類の厳選パレットと Custom Theme Studio

**設定 › 外観**（またはアカウントポップオーバー）からパレットを切り替えられます。

- **ライト／ダーク両対応の 6種類の OKLCH 調整済みパレット**：`neutral`（アラバスターホワイト＆オブシディアングラファイト、デフォルト）、`ramulus`（セラドンアイボリー＆ディープボタニカルパイン）、`paper`（アーカイブパーチメント＆ウォームエスプレッソ）、`rose`（カメリアアイボリー＆オブシディアンプラム）、`iris`（ミストラベンダー＆トワイライトインディゴ）、`slate`（ノルディックスチール＆ミッドナイトスレート）。
- **同心放射状のビュートランジション**：パレットや外観モードを切り替えると、クリックしたコントロールを基点に`680ms`かけて滑らかに広がります（`prefers-reduced-motion`時は即時切り替え）。
- **4段階の半透明レイヤー**：ウィンドウ枠のバイブランシーと閲覧ステージの透過度（`0–100%`）を個別に調整できます。高いコントラストを保ちつつ、`0%`設定時や`prefers-reduced-transparency`環境ではぼかしなしのクリアな表示へフォールバックします。
- **Custom Theme Studio**：3つのOKLCHシード（`base`ベース色、`accent`アクセント、`contrast`コントラスト）から最大24件のカスタムテーマを作成でき、7つのサーフェススロットの個別微調整、リアルタイムのWCAG AA/AAAコントラスト検証、ワンクリック自動補正、さらにコンパクトな`ramulus-theme:v1:...`共有コードでのテーマ共有に対応します。

## 4ロール構成の Typography Studio

**設定 › タイポグラフィ**では、クロスプラットフォームのCJKフォントと任意のNerd Font記号フォールバックを備えた4つの独立したフォントスタックを細かく調整できます。

- **UI クローム**（`--font-sans`）、**長文・ドキュメント**（`--font-prose`）、**コード・Diff**（`--font-mono`）、**ターミナル**（`--font-terminal`）。
- オーバーヘッドゼロのOSネイティブフォント、同梱のオフライン可変フォント4種（`Inter`、`Newsreader`、`JetBrains Mono`、`Fira Code`）、またはローカルシステムフォントから選択可能です。さらに5つのスタイルプリセット（`Balanced`、`Modern Studio`、`Editorial Reading`、`Engineering Dense`、`Large Comfort`）、調整可能な本文幅（`680px`–`100%`）、コードのリガチャ設定も備えています。

## インタラクティブ GenUI カード

Agentはフェンス付き`genui`ブロックを出力することで、グラフ、ビジュアルスクリーンショットショーケース、フロー図、構造化された選択カードを会話内にインライン表示できます。パッケージ化されたDesktopビルドでは、信頼できないプレビュースクリプトは独立したカスタムプロトコル`ramulus-sandbox://frame/<token>`内で厳格に隔離され、バイパス不可能な上限CSP（`connect-src 'none'; object-src 'none'; frame-src 'none'`）のもとで実行されます。

## フルスタック履歴検索（FTS5 + マルチ Host）

**History**はSQLiteのプロモートインデックスと外部コンテンツ方式の**FTS5**ハイブリッド検索を組み合わせ、Ramulus内の会話とストリーミング読み取りしたネイティブAgentセッションの双方を横断検索できます。

```sh
# キーワード、ワークスペース、ブランチ、エグゼキューター、変更ファイルで会話を検索
pnpm ramulus history search "relay provisioning" --executor codex --file remote-access.ts

# マスキング済みセッショントランスクリプトを表示または Markdown / JSON へエクスポート
pnpm ramulus history show <session-key-or-agent-id>
pnpm ramulus history export <session-key-or-agent-id> --format markdown --out summary.md
```

## 暗号化バックアップ（`.ramulus-backup`）

**設定 › システムとデータ**から、Host状態、設定、Library、Companionの記憶を**AES-256-GCM**で暗号化した`.ramulus-backup`スナップショットとして保護できます。ローカルでの定期スケジュール実行に加え、任意の**WebDAV**サーバーへの同期にも対応しています。
