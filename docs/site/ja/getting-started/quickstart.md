---
title: クイックスタート
description: プロジェクトと Agent は接続したパソコンで動作します。
section: getting-started
order: 2
---

# クイックスタート

[English](../../en/getting-started/quickstart.md)

[npm でローカル PWA を起動](#npm)するか、[ramulus.app](https://ramulus.app) でパソコンを接続するか、デスクトップ版をダウンロードします。

## npm

Node.js 24.x（24.22.2 以降）と `tar` を用意し、[npm ランチャー](https://www.npmjs.com/package/ramulus-ai) を実行すると、ブラウザーでワークベンチが開きます。

```sh
npx --yes --ignore-scripts ramulus-ai
```

接続済みのローカル Host があれば再利用し、なければ対応する Host をダウンロードして検証します。対応環境は macOS（arm64 または x64）、Windows x64、glibc 版 Linux（arm64 または x64） です。Host がフォアグラウンドで動作している間は、ターミナルを開いたままにしてください。

**ローカル PWA のインストール**。「設定 → 一般 → Ramulus をインストール」を選び、ブラウザーで確認します。次回も同じブラウザープロファイルとポートを使用してください。バックグラウンドで実行するには、Ctrl+C でフォアグラウンドの Host を停止し、`npx --yes --ignore-scripts ramulus-ai pwa` を実行して、表示されたアドレスを確認してから承認します。

コマンドの末尾に `serve` を付けると、ブラウザーを開かずに起動します。`app .` を付けるとデスクトップ版で現在のフォルダーを開き、未インストールの場合はインストーラーを起動します。

## ramulus.app から始める

[ramulus.app](https://ramulus.app) をブラウザーまたはインストール済みの PWA で開きます。招待がある場合は「パソコンをペアリング」を選びます。このパソコンで初めて使う場合は次のコマンドをターミナルで実行します。

```sh
npx --yes --ignore-scripts ramulus-ai pwa --pair
```

Host のアドレスを確認し、求められたらバックグラウンドでの起動を承認します。フォアグラウンドの Host を再利用する場合は元のターミナルを開いたままにしてください。ローカルの画面でプロジェクトフォルダーを追加します。ペアリング後に Ramulus をインストールするか、ブラウザーでの手順を確認できます。

- 「設定 → 一般」に「ramulus.app に接続」があれば、それを選んで全ワークスペースの権限を確認し、ペアリングを承認します。必要に応じてローカルネットワークへのアクセスを許可します。
- 招待でペアリングするには、「デバイスのペアリング → デバイス招待を作成」で権限を確認します。同じパソコンの場合は「カスタムアドレスを追加」でローカルのワークベンチのアドレス（既定は `http://127.0.0.1:14317`）を入力します。招待を作成してコピーし、元の画面で「パソコンをペアリング → 招待 / ファイルを貼り付け」を選択します。

アドレスごとにセッションが異なるため、インストールは一方で十分です。同じブラウザープロファイルで元の画面を必要に応じて再読み込みします。スマートフォンやタブレットでは[接続可能な Host とペアリング](../guides/multi-host-and-relay.md)します。

## デスクトップ版または Android 版をダウンロード

OS とプロセッサに合う [インストーラー][desktop] を選んでください。デスクトップ版にはローカル Host と CLI が含まれています。

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`
- [Android][android] · 署名済みの `.apk` · パソコン上の Host とペアリング

Apple の公証がない macOS 版や未署名の Windows インストーラーは、初回起動時にブロックされる場合があります。チェックサムとリリースノートは [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) にあります。

## Linux ポータブル版 Host

glibc を使う Linux サーバーでは Node 同梱の[ポータブル版 Host][linux] を利用できます。CPU に合う `.tar.gz` と対応する `.sha256` を同じリリースから空のディレクトリにダウンロードし、以下を実行します。

- [ARM64 (aarch64)][linux-arm64] · `ramulus-ai-host-linux-arm64-gnu-*.tar.gz` · [SHA-256][linux-arm64.sha256]
- [x64 (x86_64)][linux-x64] · `ramulus-ai-host-linux-x64-gnu-*.tar.gz` · [SHA-256][linux-x64.sha256]

```sh
sha256sum -c *.tar.gz.sha256 && tar -xzf ./*.tar.gz && cd ramulus-host && ./ramulus-host
```

下の SSH コマンドでポート 14317 を転送します。初回のみ別の SSH セッションで展開先に移動し、`./ramulus-host pair` を実行します。手元のパソコンで非公開リンクを開きます。npm の手順は不要です。

[サーバーガイド](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/host/README.md)

[desktop]: https://ramulus.dev/ja/download/
[android]: https://ramulus.dev/ja/download/#mobile
[linux]: https://ramulus.dev/ja/download/#portable-linux
[linux-arm64]: https://releases.ramulus.dev/download/stable/portable-linux-arm64
[linux-arm64.sha256]: https://releases.ramulus.dev/download/stable/portable-linux-arm64.sha256
[linux-x64]: https://releases.ramulus.dev/download/stable/portable-linux-x64
[linux-x64.sha256]: https://releases.ramulus.dev/download/stable/portable-linux-x64.sha256

## SSH 経由で Linux に接続

手元の端末で `user@server` を SSH の接続先に置き換えます。接続後、上記の Node と tar が入った Linux（arm64 または x64） サーバーで 2 行目を実行します。

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 serve
```

別の SSH セッションで次のコマンドを実行します。自分のブラウザで `http://127.0.0.1:14317/pair#` から始まる使い捨てリンクだけを開きます。

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 host pair
```

トンネルを維持し、外部にポートを公開しないでください。次回から同じブラウザで <http://127.0.0.1:14317> を開きます。Ctrl+C でフォアグラウンドサービスを停止できます。

## 動作要件

**ソースから起動する場合**は以下の動作要件を確認して手順 1 に進みます。すでに Ramulus が起動している場合は手順 2 に進んでください。

| 要件 | 推奨バージョン | 備考 |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Host ランタイムおよびビルドツールチェーンに必要 |
| **pnpm** | `10.28.1` | モノレポ用パッケージマネージャー（`corepack enable`で有効化） |
| **Git** | `2.40+` | 多層 Worktree および差分（Diff）ワークフローに必要 |
| **外部 Agent CLI** | 1つ以上 | 例：`claude`、`codex`、`opencode`、`gemini`、`pi`、または任意の ACP v1 CLI |
| **Rust ツールチェーン** *（任意）* | Stable | ネイティブの`ramulus-computer`ドライバーをソースから再ビルドする場合のみ必要 |

## 1. 依存関係のインストールと起動

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# ワークスペースの依存関係をインストール
pnpm install --frozen-lockfile

# デスクトップ版を起動し、ローカル Host を自動起動（プロセス内 HTTP ホットスワップ対応）
pnpm dev
```

用途に応じた主な起動モードは次のとおりです。

| コマンド | 起動される内容 |
| --- | --- |
| `pnpm dev` | マネージドなローカル Host に接続された Electron Desktop を起動します。 |
| `pnpm dev:all` | 2層ホットリロード対応の Host と Desktop を同時起動します（`--web`で Web/H5 も同時起動、`--takeover`で待機中のマネージド Host を引き継ぎます）。 |
| `pnpm host` | Desktop を開かずにローカル Host サービスをフォアグラウンド起動します（ヘッドレス Linux サーバーに最適です）。 |
| `pnpm start:web` | Web/H5 PWA バンドルをビルドし、配信機能付きで Host を起動します。続けて`pnpm ramulus host pair`を実行するとワンタイムのブラウザペアリングリンクを取得できます。 |
| `pnpm ramulus status` | ローカル Host への到達性を確認し、認可済みのワークスペース一覧を表示します。 |

## 2. 初回オンボーディングの完了

[ramulus.app](https://ramulus.app) の接続画面で、Ramulus を実行中のパソコンの Host アドレスと「設定 › デバイスのペアリング」で発行した 8 文字のコードを入力します。招待を貼り付けるか、後でペアリングすることもできます。スマートフォンではナビゲーションのレイアウト設定は省略されます。

パソコンでは初回起動時または後で必要に応じて以下の設定を確認してください。

- **外観とタイポグラフィ** — ライト／ダーク外観、6種類のOKLCHパレット（`neutral`、`ramulus`、`paper`、`rose`、`iris`、`slate`）、およびリーディングプリセット（`Balanced`、`Modern Studio`、`Editorial Reading`、`Engineering Dense`、`Large Comfort`）を選択します。
- **デスティネーションレールとレイアウト** — `54px`のデスティネーションレールを常時表示するか、どの機能（`Workbench`、`Computer`、`History`、`Plans`、`Spec`、`Library`、`Companion`）をピン留めするかを設定します。
- **Agent の自動検出** — Ramulusは`PATH`および標準インストール先から対応済みの外部Agent CLIを自動検出します。既存の設定ファイルを書き換えることはありません。
- **システム権限（macOS / Linux）** — Ramulus Computer、音声入力、ローカルネットワーク検出を利用する場合は、画面収録・アクセシビリティ・ローカルネットワーク・マイク権限を任意で確認・許可できます。

## 3. 最初の外部 Agent を接続する

すでにターミナルでClaude Code、Codex、OpenCode、Gemini CLIなどの対応CLIを利用している場合、**追加のログイン作業は不要です**。Ramulusが既存のネイティブ認証をそのまま自動で認識します。

**設定 › Agents** で Agent の確認、インストール、ログインができます。ソースをクローンした場合は、リポジトリ内で次のコマンドも使えます。

```sh
# 検出されたすべてのエグゼキューター、バージョン、ログイン準備状況を表示
pnpm ramulus agents

# 公式の最新リリースを確認し、ネイティブ配布チャネルからインストール
pnpm ramulus agents check
pnpm ramulus agents install codex

# 統合ログインフローを起動、または SecretVault 認証情報を紐付け
pnpm ramulus agents login claude
```

## 4. プロジェクトを開いて初回ターンを実行する

1. **`⌘O`**（macOS）または**`Ctrl+O`**（Windows/Linux）を押し、ローカルフォルダのインポート、親ディレクトリ配下のGitリポジトリ一括スキャン、またはGitHubからの直接クローンを行います。
2. **`⌘T`**を押してWorkspace内に新しいAgent下書きを作成します。最初のプロンプトを送信するまでHostには何も書き込まれません。
3. **エグゼキューター（Executor）**チップ、**モデル**、**Thinking Effort / Fast ティア**、および**権限モード**（`Read-only`、`Always ask`、`Auto`、`Full access`）を選択します。
4. プロンプトを送信します。外部Agentが発行するツール実行許可プロンプト、確認質問、ネイティブ計画はすべて会話スレッド内にインライン表示され、あなたの判断がAgentのネイティブプロトコル経由で直接返されます。

## 次のステップ

- Host、Project、Workspace、Worktree、Agentの全体構造は[コアコンセプトとワークモデル](work-model.md)をご覧ください。
- 21種類の組み込みアダプターとCustom ACPの詳細は[21+ 組み込み外部 Agent](../agents/overview.md)を参照してください。
- スマートフォンや別マシンとのペアリングは[マルチ Host・モバイルペアリング・セルフホスト Relay](../guides/multi-host-and-relay.md)で解説しています。
