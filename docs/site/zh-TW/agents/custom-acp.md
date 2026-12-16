---
title: 自訂 ACP Agent 與官方 ACP Registry
description: 從官方 ACP Registry 安裝經過驗證的 Agent，或連接任何本機自訂的 Agent Client Protocol（ACP v1）可執行檔。
section: agents
order: 2
---

# 自訂 ACP Agent 與官方 ACP Registry

[English](../../en/agents/custom-acp.md)

除了 21 個內建轉接器之外，Ramulus 完整實作了 **Agent Client Protocol（ACP v1）** 規格，讓你在數秒內就能連接任何相容的開源、企業內部或實驗性程式開發 Agent。

## 從官方 ACP Registry 安裝

Ramulus 直接連線至官方 ACP Registry（`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`），全程具備強制 HTTPS 傳輸、重新導向與檔案大小上限、私有 IP SSRF 防護、失敗即止（fail-closed）SHA-256 驗證，以及 zip-slip / realpath 解壓縮路徑隔離保護。

下載二進位檔案前須有上游提供的 SHA-256。使用 `custom-add --isolate-home` 可為指令建立獨立的 HOME 和 XDG 設定檔。現有自訂定義優先於相同 ID 的內建介接器。

你可以在 **設定 › Agents › ACP Registry** 或透過 CLI 瀏覽並安裝經驗證的 Agent：

```sh
# 搜尋官方 ACP Registry 目錄
pnpm ramulus agents registry "code"

# 強制重新整理目錄中繼資料
pnpm ramulus agents registry --refresh

# 透過經驗證的二進位檔、npx 或 uvx 管道安裝 Agent
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

若官方 Registry 中的項目對應到 Ramulus 21 個內建一等公民轉接器之一，系統會自動對應至功能更完整的原生轉接器，而不會建立重複的通用項目。

## 註冊本機自訂 ACP Agent

如果你打造了內部 ACP 伺服器或想測試本機編譯的 CLI，請先測試 ACP `initialize` 交握（不送出提示詞，並以 `shell: false` 杜絕 Shell 注入），通過後即可註冊：

```sh
# 1. 驗證 ACP initialize 交握而不建立實際工作階段
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. 在目前選取的 Host 上註冊自訂 ACP 執行器
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. 列出或移除自訂 ACP 執行器
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

完成註冊後，自訂 ACP Agent 會自動具備以下能力：

- 隔離環境下的模型與思考深度探索（背景預熱並快取至 `executor-cache.json`）
- 原生 ACP 權限核准提示、工具呼叫串流顯示與 MCP 伺服器轉發
- 當伺服器宣告 `sessionCapabilities.fork` 時自動啟用原生 `fork` 支援
- 完整的 `ramulus-env` 內建 Skill 感知能力（並在收到 `compaction_update` 後自動補充精簡提醒）

## 二進位執行檔路徑覆寫

針對任何內建執行器，只要在啟動 Host 前設定 `RAMULUS_AGENT_<ID>_BIN`，即可在不更動系統 `PATH` 的前提下測試自訂建置或 Nightly 版本：

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
