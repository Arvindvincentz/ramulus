---
title: Ramulus Browser と Computer デスクトップ制御
description: Ramulus Browser でウェブページを自動化し、Ramulus Computer で既存のウィンドウやディスプレイを操作します。
section: guides
order: 5
---

# Ramulus Browser と Computer デスクトップ制御

[English](../../en/guides/browser-and-computer.md)

コーディングAgentの検証はターミナル上のテストだけでは完結しません。Ramulusは**Ramulus Browser**と**Ramulus Computer**をHostへ直接統合しており、ユーザーとAgentの双方が実際のUIを確認し、表示崩れを再現し、複数ビューポートでレイアウトを検証し、ログインやOSネイティブダイアログをスムーズに引き継げます。

## Ramulus Browser

Host は環境に応じて次の 2 つのブラウザーバックエンドを使い分けます。

- **`desktop_bridge`** — Desktop内のサンドボックス化されたElectron `<webview>`ゲスト（独立した`persist:ramulus-browser-*`パーティション、ゲストpreload除去、Nodeアクセスなし）。DevTools、ライブ要素インスペクション、ローカル開発サーバー自動検出、Cookie／ブックマーク取り込みに対応します。
- **`headless_cdp`** — ヘッドレスサーバー、自動UIチェック、DOM／コンソール／ネットワークテレメトリ、スクリーンショット取得向けの高速・隔離Chromium CDPセッションです。

Workbench UIと`ramulus browser` CLIの双方で次の機能を利用できます。

- **コンパクトな `@eN` インタラクティブスナップショット**とバッチアクション（`click`、`type`、`select`、`wait`、`screenshot`、コンソール＆ネットワーク取得）。
- **Co-Pilot とモバイルキャンバス引き継ぎ**：Agentがページを操作する様子をリアルタイムで見守りつつ、対話ログイン・2FA・目視確認が必要な場面ではDesktopまたはMobileから即座に操作を引き継げます。

## Ramulus Computer（MIT ライセンス Rust ネイティブドライバー）

**Ramulus Computer**（`native/computer/`、[`trycua/cua`](https://github.com/trycua/cua) の `libs/cua-driver/rust` コアをベースにした独立 MIT フォーク）は、macOS・Windows・Linuxのネイティブアプリケーションに対して、Agentとペアリング済みリモートデバイスから構造化された安全な制御を提供します。

- **対象を選択**：`ramulus computer targets --json` を実行し、アプリ、タイトル、ID でウィンドウを確認します。画面全体の共有が必要な場合のみディスプレイを選択します。
- **バックグラウンド優先のアクセシビリティ（AX）入力**：フォアグラウンド入力を使う前に、ネイティブのアクセシビリティツリーを取得し、スナップショット紐付けトークン、メニュー呼び出し、正確なウィンドウ座標による操作を優先します。
- **3経路の低遅延ライブストリーミング**：Desktop、Web/H5、または専用の**モバイルジェスチャーカーソル**を備えたスマートフォンから、最大120 FPS（H.264 / WebSocket / ABR HTTP）でウィンドウやディスプレイを視聴・操作できます。
- **厳格な安全ガードレール**：
  - `geometryEpoch`ガードを伴うリース制の人間／Agent制御権管理（`ramulus computer control take` / `release`）。
  - パスワード／機密入力欄の自動ブロックと、人間のみが切り替えられる物理ディスプレイのプライバシーカーテン。
  - 人間のオペレーターのみが操作できる即時の**緊急停止（Emergency Stop）**および**ハンドオフ再開**。
  - 監査可能なGUI自動化検証のためのMP4セッション録画。

### アップストリーム・オープンソース謝辞

`native/computer/` 配下のクロスプラットフォーム Rust ドライバーは、[`trycua/cua`](https://github.com/trycua/cua)（`libs/cua-driver/rust`、MIT License、Copyright (c) 2025 Cua AI, Inc.）からの独立した MIT フォークを基盤とし、その上に Ramulus の低遅延ストリーミング・リース制御・Workbench 層を構築しています。すべてのアップストリーム MIT 著作権表示は [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md) に保持されています。Ramulus は独立したオープンソースプロジェクトであり、Cua AI, Inc. との提携や推奨関係はありません。
