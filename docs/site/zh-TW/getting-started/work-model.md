---
title: 核心概念與工作模型
description: 了解 Ramulus 的 Host → Project → Workspace / Worktree → Agent 階層架構、生命週期狀態與本機優先交易權威。
section: getting-started
order: 3
---

# 核心概念與工作模型

[English](../../en/getting-started/work-model.md)

Ramulus 中的每一項工作流程——無論是從桌面版、行動版、Web/H5、CLI 或是 Plans 排程啟動——都遵循同一套清晰的歸屬模型：

```text
Host（本機或遠端機器）
└── Project（邏輯群組，可選跨 Host 的 CompositeProject）
    └── Workspace（單一 Host 上的一個真實目錄或 Git Worktree）
        └── Agent（持續進行的對話串與原生工作階段）
            └── Child Agent（委派至同工作區或已授權對等工作區的子任務）
```

## 五大核心實體

| 實體 | 歸屬與生命週期 | 代表意義 |
| --- | --- | --- |
| **Host** | 單一機器（預設位於 `~/.ramulus`） | 具權威性的本機服務（`@ramulus/host`），統管 SQLite 狀態庫（`host.db`）、`SecretVault`、Agent 行程、終端機、Plans 排程器、Browser 與 Computer 驅動程式。每項資源皆帶有來源限定識別 `(hostId, dataEpoch, id)`。 |
| **Project** | 邏輯容器 | 將相關聯的 Workspace 分組管理——例如同一儲存庫的主檢出目錄與其使用中的多個 Worktree，或多個微服務。內建的個人 Project 會收納你的 Home 工作區與 Companion 專屬工作區。 |
| **Workspace** | 嚴格綁定至單一 Host 與目錄 | 磁碟上的真實目錄（一般資料夾、Git 儲存庫或疊層 Git Worktree）。同一目錄只會註冊一次，重複開啟會直接跳轉至既有 Workspace。你可以將 Workspace 在不同 Project 之間移動，檔案與 Agent 歷史紀錄皆完整保留。 |
| **Agent** | 終身綁定於單一 Workspace | 由外部 Agent 轉接器（`codex`、`claude`、`opencode`、`agy` 等）驅動的持續對話。新建的 Agent 草稿在送出首則訊息前僅存於本機。 |
| **Run 與 Plan** | 歸屬於 Workspace 所屬 Host | 記錄互動對話回合與排程自動化的持久執行紀錄。即使關閉桌面版或行動版介面，Plans 仍會依排程持續觸發。 |

## Agent 生命週期狀態與關注徽章

Ramulus 誠實呈現實際執行狀態，而不是把所有狀況都簡化成轉圈載入圖示：

- **進行中狀態**：`pending`（已受理、啟動中）、`running`（正在串流輸出或呼叫工具）、`waiting`（等待子 Agent、工具權限核准或使用者回答問題）。
- **已結算狀態**：`idle`（已就緒，可進行下一輪對話）、`done`（明確完成的子 Agent / 子任務）、`paused`、`interrupted`、`failed`。
- **安全保護狀態 —— `unknown`**：當發生當機、重啟或網路回應遺失，導致 Host 無法確認外部派發是否已完成時，系統會顯示此狀態。Ramulus 絕不默默重播具歧義的副作用，而是顯示命令 ID 與恢復證據，讓你檢視後再明確解除鎖定。
- **關注徽章（Attention badges）**：`approval`（原生權限提示等待你的決定）、`question`（Agent 提出結構化問題）、`failure`（該回合發生錯誤）與 `review`（已完成的工作等待審閱）。

## Host 權威下的本機優先用戶端

1. **即時本機渲染** — 偏好設定、介面版面、草稿與 IndexedDB 投影皆保存於本機，讓桌面版、行動版與 Web/H5 啟動時立即呈現畫面，並在短暫斷線期間仍可瀏覽。
2. **Host 掌握已提交的真實狀態** — 每次寫入操作都會透過帶有由用戶端產生 `commandId` 的冪等（idempotent）Host 命令進行，並將持久化回執存入 SQLite 交易中。若回應在傳輸途中遺失，用戶端可透過 `ramulus receipt get <commandId>` 找回原始結果，避免重複執行。
3. **桌面視窗 ≠ Host 行程** — 關閉桌面版視窗時，受管理的 Host 仍會繼續於背景執行，讓長時間執行的 Agent、Plans 排程任務與已配對的手機連線保持運作。若需維護重啟，請使用 **設定 › Host** 或執行 `ramulus host restart --when-idle` 進行零中斷安全重啟。

## 分支你的工作：子 Agent 與 Fork

- **子 Agent（Child Agent / `delegation`）**：建立用於平行解決特定範圍子任務的工作者（可位於兄弟 Worktree 或已授權的遠端 Peer Host），完成後將結構化結果回報給父 Agent。
- **對話分岔（Fork / `forkOf`）**：從既有對話回合分岔出同層級的兄弟對話，讓你探索替代實作方案而不干擾原始對話串。當執行器宣告原生支援時採用協定層原生分岔，其餘執行器則無縫使用攜帶上下文分岔。
- **封存（Archive）**：已結算的 Agent 可封存至唯讀保存區，同時在 **History** 中保留完整可搜尋的歷史紀錄。正在執行或等待中的 Agent 會受到保護，避免誤封存。
