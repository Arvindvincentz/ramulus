---
title: CLI 參考手冊與自動化契約
description: 完整介紹 Ramulus 的 33 組 CLI 命令家族、JSON 信封格式、0–6 確定性結束代碼、Pinned Agent Mode 與 ramulus:// URI 規範。
section: reference
order: 1
---

# CLI 參考手冊與自動化契約

[English](../../en/reference/cli.md)

**`ramulus` CLI**（`@ramulus/cli`）是建立於 `@ramulus/client` 之上的一等公民用戶端，與桌面版、行動版及 Web/H5 使用完全相同的 Host HTTP/SSE 契約。它同時支援在地化的人類終端機輸出（`en` / `zh-CN`）以及專供腳本與 Agent 自我編排使用的嚴格確定性英文 JSON 信封格式。

## 使用 npm 啟動器

依照[快速入門](../getting-started/quickstart.md#npm)安裝後，將下方範例開頭的 `ramulus` 換成 `ramulus-ai cli`。npm 上名為 `ramulus` 的套件屬於其他專案。

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
```

在一個終端機執行第一個指令，在另一個終端機執行後兩個指令。請勿分享配對連結。

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### 開發者工具

- 本機自動化 · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.zh-CN.md)
- 自行部署 · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.zh-CN.md)
- 自訂 ACP Agent · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.zh-CN.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.zh-CN.md)

## 四層級說明與自我探索

不需猜測參數——每道指令皆為宣告式註冊且支援結構化自省：

```sh
ramulus --help                         # H0：頂層命令家族總覽
ramulus <family> --help                # H1：特定家族下的子命令
ramulus <family> <subcommand> --help   # H2：旗標、型別與使用範例
ramulus help <topic>                   # H3：內建概念速查指南
ramulus commands --json                # 完整機器可讀命令目錄
ramulus schema <command> --json        # 單一命令的精確 JSON Schema
ramulus completion <zsh|bash|fish>     # Shell Tab 自動補全腳本
```

## 命令家族總覽（33 組 + `vault`）

| 分類 | 命令家族 |
| --- | --- |
| **核心與自省** | `version`、`commands`、`schema`、`context`、`receipt`、`status`、`doctor`、`resolve`、`completion` |
| **專案與程式碼** | `project`（`projects`）、`workspace`、`worktree`、`git`、`terminal` |
| **Agent 與編排** | `agent`、`assignment`、`graph`、`executors`（`agents`）、`extensions`、`usage` |
| **內建能力** | `browser`、`computer`、`genui`、`plan`、`run`、`pet`、`spec`、`history` |
| **Library 與憑證** | `library`、`skills`、`profile`、`suite`、`vault` |
| **Host 與多裝置** | `host`（`status`、`review`、`apply`、`restart --when-idle`、`pair`、`invite`、`add`、`use`、`list`、`devices`、`revoke`、`peer`、`capacity`、`recommend`） |

## 確定性 JSON 信封與結束代碼

對任何命令傳入 `--json` 皆可取得穩定的機器契約輸出：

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

| 結束代碼 | 意義 | 自動化處理建議 |
| --- | --- | --- |
| `0` | 成功（包含 `--help` 與 `version`） | 正常繼續執行 |
| `1` | 執行時期、傳輸層或 Host `5xx` 錯誤 | 檢查 stderr / `error.message` |
| `2` | 引數、旗標、Schema 無效或未知命令 | 修正指令呼叫方式 |
| `3` | 認證失敗、禁止存取範圍或違反 Pinned Agent Mode | **切勿重試**，亦不要嘗試覆寫憑證 |
| `4` | 找不到資源（`404`） | 確認資源 ID 或所選 Host |
| `5` | 衝突、速率限制、配額／圍欄拒絕（`busy`、`workspace_busy`）或有限等待逾時 | 逾時時背景作業仍會繼續執行；請先檢視狀態再動作 |
| `6` | **`outcome_unknown`**（派發後遺失回應） | **重試前務必先執行 `ramulus receipt get <command-id> --json` 檢視回執** |

## Pinned Agent Mode

當 Host 在 Ramulus 內啟動外部 Agent 時，會注入 `RAMULUS_AGENT_TOKEN`，並將私有 CLI shim 插入子行程 `PATH` 的最前方。在 **Pinned Agent Mode** 下：

- CLI 會嚴格鎖定於簽發該權杖的 Host，絕不讀取本機操作者權杖。
- 傳入 `--host`、`--hosts`、`--all-hosts` 或呼叫僅限操作者的指令，會立即回傳結束代碼 `3` 失敗。
- 經授權的跨 Host 委派僅能透過簽發端 Host 驗證通過的 `PeerHostBinding` 進行路由。

## `ramulus://` URI 語法與環境變數

將任何 `ramulus://` URI 貼入 Workbench（**`⌘K`**），或傳入 `ramulus resolve <uri>` 即可直接開啟：

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

主要環境變數：

| 環境變數 | 用途 |
| --- | --- |
| `RAMULUS_HOME` | 產品資料主目錄（預設為 `~/.ramulus`） |
| `RAMULUS_HOST_URL` | 自訂本機迴環 Host 位址（例如 `http://127.0.0.1:4317`） |
| `RAMULUS_LOCALE` | 覆寫終端機介面語系（`en` 或 `zh-CN`；`--json` 維持英文） |
| `RAMULUS_AGENT_<ID>_BIN` | 覆寫特定外部 Agent 的可執行檔路徑 |
| `RAMULUS_RELAY_URL` | 自架 Relay 的 WebSocket 網址 |
