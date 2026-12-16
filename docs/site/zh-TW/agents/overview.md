---
title: 21+ 內建外部 Agent
description: 原生、低侵入整合 Codex、Claude Code、Antigravity、Pi、OpenCode、Gemini CLI 與另外 15 個 ACP v1 程式開發 Agent。
section: agents
order: 1
---

# 21+ 內建外部 Agent

[English](../../en/agents/overview.md)

Ramulus 將外部程式開發 Agent 視為一等公民。每個轉接器都會直接啟動你本機已安裝的 CLI，並透過其內建的結構化傳輸協定溝通——完整保留提示詞快取、工作階段歷史、原生工具權限核准、推理深度控制與原生斜線指令。

## 內建轉接器矩陣

| 執行器 ID | Agent | 傳輸協定 | 啟動指令 | 原生能力亮點 |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | `app-server` JSON-RPC | `codex app-server` | 原生權限核准、思考深度、高速檔位、原生 Hooks（6 種事件）、Web 活動中繼資料、子 Agent 分頁紀錄讀取 |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | 長駐行程維持提示詞快取溫熱、原生權限模式、模型與思考深度、子 Agent 串流輸出、獨立 `--settings` Hooks 與 MCP |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | 原生 `_meta.antigravity.systemPrompt.append`、按模型家族區分的思考深度、原生 `fork`、非同步子 Agent 紀錄關聯 |
| `pi` | **Pi** | RPC | `pi --mode rpc` | 依模型區分的思考層級、`--tools` 嚴格唯讀強制執行、增量工具差異輸出、Streamable HTTP MCP 註冊 |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | 行程範圍 `OPENCODE_CONFIG_CONTENT`、解耦思考深度與高速檔位、原生 `fork`、內嵌子 Agent |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | 獨立 Agent 專屬 Gemini 家目錄擴充檢視以承載 Skills 與 `AfterAgent` Hooks、原生 ACP 模型切換 |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | 原生 `_meta.rules` 指令與技能注入、`_meta.reasoningEfforts`、`autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | `allow_all`（`off`/`auto`/`on`）權限對應、隔離環境模型目錄探索 |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | 隔離式 `KIRO_HOME` 設定檔、背景思考深度預熱、`ask`/`auto`/`full` 對應 |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | 隔離式 `KIMI_CODE_HOME` 設定檔、同工作階段單模型思考深度探索、Highspeed 高速檔位、原生 `fork` |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | 完整四模式權限對應（`read-only`/`ask`/`auto`/`full`）、隔離式 `CODEBUDDY_CONFIG_DIR`、自訂 API 閘道動態載入 |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | 隔離式 `HERMES_HOME` 設定檔、工作階段層級 `thought_level`、原生 `fork`、乾淨回收背景常駐程序 |
| `cline` | **Cline** | ACP v1 | `cline --acp` | `auto_approve` 對應、隔離式模型探索、高速變體折疊整合 |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | `--approval-mode` 對應、依模型預熱思考深度、原生 `fork` |
| `goose` | **Goose** | ACP v1 | `goose acp` | `approve`/`smart_approve`/`auto` 對應、隔離式 XDG 探索、即時思考深度掃描 |
| `devin` | **Devin** | ACP v1 | `devin acp` | 平行推導模型家族思考深度與速度檔位（`standard`/`fast`/`ultrafast`）、`smart`/`bypass` 模式 |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | 隔離式 `--config-dir` 探索、依模型區分的思考深度、原生 `fork` |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | `DSH_PERMISSION_MODE` 對應、即時思考深度探索、Skill 路由器支援 |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | 唯讀工具允許清單與原生分支 |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | 使用 Magpie 時仍需 Factory 帳號 |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | 分區登入，依執行環境提供回合中引導與目標狀態 |

若要使用本機 Magpie 模型目錄，請在 Agent 登入精靈中選擇 Magpie，或執行 `pnpm ramulus agents login <executor> --method magpie_gateway`。Kilo 支援閘道金鑰。Factory Droid 和 MiniMax Code 需要 Host 上免金鑰的本機閘道。

## 跨協定的統一控制項

### 四模式權限對應

Ramulus 在輸入區與 CLI 中將權限標準化為四種清晰模式（`read-only`、`ask`、`auto`、`full`），並將各模式精準對應到每個外部 Agent 的原生機制；同時在 Host 層獨立強制執行 `read-only` 限制，涵蓋所有 Host API、終端機、Worktree 與子 Agent 委派路徑。

### 正交的思考深度（Thinking Effort）與高速檔位（Fast Tier）

不同 Agent 以互不相容的名稱公開推理控制參數（`effort`、`thought_level`、`thinkingLevel`、`<model>-thinking`、`<model>-fast`、`speed`）。Ramulus 將它們統一整合為兩個簡潔的輸入控制項：

- **思考深度（Thinking Effort）**：依序排列 `off → auto → minimal → low → medium → on → high → xhigh → max → ultra`（僅顯示目前所選模型支援的檔位）。
- **高速檔位（Fast Tier）**：當所選模型提供高速變體時（例如 Codex Fast、OpenCode 上的 Anthropic Fast、Devin Fast/Ultrafast 或 Kimi Highspeed），顯示專屬切換開關。

### 單一工作階段單一長駐行程

每個使用中的 Agent 對話都在各自的 Unix 行程群組（process group）內維護一個常駐 CLI 行程，讓多輪對話的提示詞快取與工作階段層級核准保持溫熱。當工作階段關閉或 Host 結束時，Ramulus 會乾淨終止整個行程群組，絕不遺留孤兒背景程序或管線。

## 軟體生命週期管理

Ramulus 依照嚴格的優先順序尋找外部執行檔：

1. 明確環境變數覆寫 `RAMULUS_AGENT_<ID>_BIN`
2. Host 受管沙盒版本（`ramulus_managed`）
3. 系統 `PATH` 與 `~/.local/bin`

安裝作業預設優先採用各 Agent 的官方全域管道（**Native Global First** —— Homebrew、全域 npm 或官方安裝程式），升級則依循偵測到的安裝來源執行，確保 Ramulus 不會與你既有的套件管理工具衝突。當你需要原子切換版本或還原回舊版時，仍可使用受管的沙盒二進位檔：

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
