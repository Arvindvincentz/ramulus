---
title: 21+ 組み込み外部 Agent
description: Codex、Claude Code、Antigravity、Pi、OpenCode、Gemini CLI およびその他 15 種類の ACP v1 コーディング Agent とのネイティブかつ低侵襲な統合ガイドです。
section: agents
order: 1
---

# 21+ 組み込み外部 Agent

[English](../../en/agents/overview.md)

Ramulusは外部コーディングAgentをファーストクラスの存在として扱います。各アダプターはマシンにインストール済みのCLIを直接起動し、そのAgentが本来備える構造化ワイヤプロトコルで通信するため、プロンプトキャッシュ、セッション履歴、ネイティブツール承認、推論制御、ネイティブのスラッシュコマンドをそのまま保持します。

## 組み込みアダプター一覧

| Executor ID | Agent | ワイヤプロトコル | 起動コマンド | ネイティブ機能の特長 |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | `app-server` JSON-RPC | `codex app-server` | ネイティブ権限承認、Thinking Effort、Fastティア、ネイティブHooks（6イベント）、Webアクティビティメタデータ、サブAgentトランスクリプトのページング読み取り |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | 常駐プロセスによるプロンプトキャッシュ維持、ネイティブ権限モード、モデルとEffort選択、サブAgentストリーミング、Agent別`--settings` HooksとMCP |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | ネイティブ`_meta.antigravity.systemPrompt.append`、モデルファミリー別Thinking Effort、ネイティブ`fork`、非同期サブAgentトランスクリプト相関 |
| `pi` | **Pi** | RPC | `pi --mode rpc` | モデル別思考レベル、`--tools`による厳格な読み取り専用強制、増分ツール差分出力、Streamable HTTP MCP登録 |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | プロセススコープの`OPENCODE_CONFIG_CONTENT`、分離されたThinking Effort＋Fastティア、ネイティブ`fork`、インラインサブAgent |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | Skillsおよび`AfterAgent` Hooks用のAgent専用隔離Geminiホーム拡張ビュー、ネイティブACPモデル切り替え |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | ネイティブ`_meta.rules`による指示とSkills注入、`_meta.reasoningEfforts`、`autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | `allow_all`（`off`/`auto`/`on`）権限マッピング、隔離環境でのモデルカタログ検出 |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | 隔離`KIRO_HOME`プロファイル、バックグラウンドEffortプリウォーム、`ask`/`auto`/`full`マッピング |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | 隔離`KIMI_CODE_HOME`プロファイル、インラインモデル別Effort検出、Highspeed高速ティア、ネイティブ`fork` |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | 完全な4モード権限マッピング（`read-only`/`ask`/`auto`/`full`）、隔離`CODEBUDDY_CONFIG_DIR`、カスタムAPIゲートウェイ認証注入 |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | 隔離`HERMES_HOME`プロファイル、セッションレベル`thought_level`、ネイティブ`fork`、デタッチ済みデーモンの確実な回収 |
| `cline` | **Cline** | ACP v1 | `cline --acp` | `auto_approve`マッピング、隔離モデル検出、高速バリアントの統合折りたたみ |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | `--approval-mode`マッピング、モデル別Effortプリウォーム、ネイティブ`fork` |
| `goose` | **Goose** | ACP v1 | `goose acp` | `approve`/`smart_approve`/`auto`マッピング、隔離XDG検出、インラインEffortスイープ |
| `devin` | **Devin** | ACP v1 | `devin acp` | ファミリー別Effortと速度ティア（`standard`/`fast`/`ultrafast`）の並列導出、`smart`/`bypass`モード |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | 隔離`--config-dir`検出、モデル別Effort対応、ネイティブ`fork` |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | `DSH_PERMISSION_MODE`マッピング、インラインEffort検出、Skillルーター対応 |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | 読み取りツールの許可リストとネイティブ分岐 |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | Magpie 利用時も Factory アカウントが必要 |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | リージョン別ログイン。対応環境ではターン中の追加指示と目標状態も利用可能 |

ローカルの Magpie モデル一覧を使うには、ログインウィザードで Magpie を選ぶか、`pnpm ramulus agents login <executor> --method magpie_gateway` を実行します。Kilo はゲートウェイキーに対応します。Factory Droid と MiniMax Code には Host 上のキー不要なローカルゲートウェイが必要です。

## 異なるプロトコルを横断する統一コントロール

### 4モード権限マッピング

RamulusはコンポーザーおよびCLI上の権限を4つの明確なモード（`read-only`、`ask`、`auto`、`full`）に正規化し、各外部Agentのネイティブ権限設定へ正確にマッピングします。同時に`read-only`モードでは、すべてのHost API、ターミナル、Worktree、委任ルートに対してもHost側で独立した強制ブロックを行います。

### 直交する Thinking Effort と Fast ティア

Agentごとに推論強度や速度オプションの命名規則は異なります（`effort`、`thought_level`、`thinkingLevel`、`<model>-thinking`、`<model>-fast`、`speed`など）。Ramulusはこれらを2つのすっきりした操作系に統合します。

- **Thinking Effort**：`off → auto → minimal → low → medium → on → high → xhigh → max → ultra`の順で正規化され、選択中のモデルが実際に対応している値のみを表示します。
- **Fast ティア**：選択中のモデルに高速バリアントがある場合（例：Codex Fast、OpenCode上のAnthropic Fast、Devin Fast/Ultrafast、Kimi Highspeed）、専用のトグルとして提示します。

### セッション単位の常駐プロセス管理

稼働中の各Agent会話は、専用のUnixプロセスグループ内で1つの永続CLIプロセスを維持します。これにより複数ターンにわたってプロンプトキャッシュやセッション単位の承認状態が保たれます。セッション終了時やHost停止時にはプロセスグループ全体を確実に終了させるため、孤立したサブプロセスやパイプが残ることはありません。

## ソフトウェアライフサイクル管理

Ramulusは次の厳格な優先順で外部バイナリを検出します。

1. 明示的な環境変数オーバーライド `RAMULUS_AGENT_<ID>_BIN`
2. Host 管理のサンドボックス版（`ramulus_managed`）
3. システム `PATH` および `~/.local/bin`

インストールは各Agentの公式グローバルチャネルを優先する方針（**Native Global First** — Homebrew、グローバルnpm、公式インストーラー）を採り、アップデートも検出された導入経路に従うため既存のパッケージマネージャーと競合しません。アトミックなバージョン切り替えやロールバックが必要な場合は、Host管理のサンドボックスバイナリも利用できます。

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
