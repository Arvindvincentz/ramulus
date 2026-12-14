---
title: 疑難排解、常見問題與發展藍圖
description: 解決 macOS TCC 權限、Linux 沙盒、Agent PATH 偵測、unknown 回合回執恢復等問題，以及 Open-Core 與 Ramulus Cloud 常見問答。
section: reference
order: 3
---

# 疑難排解、常見問題與發展藍圖

[English](../../en/reference/troubleshooting.md)

## 快速健康檢查

進行任何問題診斷前，請先在 **設定 › 系統診斷與資料** 或終端機執行內建系統診斷工具：

```sh
pnpm ramulus doctor --json
pnpm ramulus status --json
pnpm ramulus agents
```

## 常見問題與排解方式

### 1. 偵測不到外部 Agent CLI 或版本過舊

- 確認該可執行檔可在你的登入 Shell 中存取（`which claude`、`which codex`、`which opencode`）。
- 透過 `pnpm ramulus agents refresh` 強制重新進行探索偵測。
- 若你將 CLI 安裝在標準 `PATH` 或 `~/.local/bin` 以外的自訂路徑，請透過 `RAMULUS_AGENT_<ID>_BIN=/path/to/binary` 直接指定。

### 2. macOS 系統權限（輔助使用、螢幕錄製、區域網路）

- 在桌面版中開啟 **設定 › 系統權限**，即可檢視即時的 macOS TCC 權限狀態並直接跳轉至對應的系統設定面板。
- 在本機從原始碼自行建置封裝時，請在 `package:local` 前先執行一次 `pnpm --filter @ramulus/desktop setup:mac-cert`，確保多次重新建置後 macOS TCC 權限與鑰匙圈 ACL 維持穩定，不必每次重新提示授權。

### 3. Linux 桌面版 Electron 沙盒錯誤（`zygote` / `SIGTRAP`）

- 在精簡版 Linux 容器或不支援 Chromium 使用者命名空間的環境中，請勿停用 Electron 沙盒；改用獨立 Host + Web/H5 工作流程（`pnpm start:web` + `pnpm ramulus host pair`）即可。

### 4. Agent 顯示 `unknown` 狀態或 CLI 回傳結束代碼 `6`

- 結束代碼 `6`（`outcome_unknown`）表示指令已經派發出去，但在收到確認回應前連線中斷。
- **切勿盲目重新執行**寫入指令。請先檢視原始的持久化回執：

```sh
pnpm ramulus receipt get <command-id> --json
```

- 確認 Host 上實際發生的結果後，再透過 Workbench 恢復橫幅或 CLI 安全解除安全鎖定。

### 5. 跨版本升級本機 `host.db`

- 從 Schema 基線 `v17`（目前為 `v27`）開始，Host 在套用循序前向遷移前都會自動透過 `VACUUM INTO` 建立 WAL 一致性的滾動預遷移備份，若任一步驟失敗將自動原子回溯。升級時不需手動清除 `~/.ramulus`。

## 常見問題（FAQ）

### 使用 Ramulus 需要雲端帳號或付費訂閱嗎？

不需要。Ramulus Core 是 **Apache-2.0 開源專案**（`native/computer/` 為 **MIT** 授權），可 100% 在本機運行，搭配你既有的外部 Agent CLI、LAN、Tailscale 以及自架 Docker Relay，無需任何雲端帳號。

### Ramulus Core 與 Ramulus Cloud 有何差別？

- **Ramulus Core（免費開源）**：完整的桌面版、行動版、Web/H5、CLI、18+ Agent 轉接器、Custom ACP、Worktree、多 Agent 編排、Companion、Plans、Spec、Library、Browser、Computer、本機 Host 以及單實例自架端到端加密 Relay。
- **Ramulus Cloud（即將推出的託管服務）**：全球多區域端到端加密 Relay 叢集（免自行架設 VPS 與網域）、官方零設定 APNs/FCM 行動推播通知、帳號層級自動 Host 探索與跨裝置端到端加密同步／備份、全天候雲端託管沙盒 Host，以及企業級 SSO／RBAC／稽核控管。

### Ramulus 會儲存我的程式碼或提示詞，或拿去訓練模型嗎？

Ramulus Core 無須註冊 Ramulus 帳號，也無強制遙測。專案與對話儲存在你選擇的 Host，配對裝置可能保留副本。外部 Agent 可將提示詞、程式碼、檔案、圖片及工具輸出傳送給你設定的供應商。分享個資或機密前請先確認對方的隱私權政策。 [安全、權限與隱私架構](security-and-privacy.md)

## 下載與支援

- [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) · [下載桌面版或從原始碼啟動](../getting-started/quickstart.md)
- [提問與討論](https://github.com/ramulus-ai/ramulus/discussions) · [GitHub Issues](https://github.com/ramulus-ai/ramulus/issues)
- [私下回報安全漏洞](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
