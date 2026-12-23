---
title: Ramulus 簡介
description: "Ramulus 是以本機為優先的開源開發工作台，支援跨裝置分割畫面、管理工作區與協調多個 Agent。"
section: getting-started
order: 1
---

# Ramulus 簡介

[English](../en/index.md)

## 能用手機指派工作給程式開發 Agent 嗎？

可以。將手機與執行 Ramulus Host 的電腦配對，讓 [Codex 和 Claude Code](agents/overview.md) 在各自的 Git 工作樹中[平行處理任務](guides/orchestration.md)，再用手機檢視程式碼差異、核准指令。

## 程式碼在哪裡執行？

Agent 的命令列工具和終端機在 Host 電腦上執行。請讓電腦保持連線且不要休眠。Agent 可能會將提示詞、程式碼和工具輸出傳給[你設定的模型供應商](reference/security-and-privacy.md)。

## 如何開始使用？

可以[用 npm 啟動本機 PWA](getting-started/quickstart.md#npm)，也可以先開啟 [ramulus.app](https://ramulus.app) 連接電腦，或下載桌面版。

## 工作台功能

- **任務編排**　Agent 可跨工作區逐層委派任務。編排圖譜依相依關係排程，獨立分支可平行執行。
- **專案樹**　左側欄依專案列出工作區與 Git 工作樹。展開 Agent 可查看子 Agent、瀏覽器工作階段與終端機。
- **分割畫面**　對話、程式碼差異和測試輸出可同時顯示。手機直向時兩個窗格上下排列，橫向且寬度足夠時左右並排。
- **原生整合**　透過原生 CLI 和通訊協定整合 Codex、Claude Code、Gemini CLI 等至少 21 款 Agent，沿用既有帳號和核准流程。
- **擴充功能範圍**　內建技能預設從工作階段的私有目錄載入。資源庫中的技能、MCP 伺服器和指示可依工作區和 Agent 指派。
- **原生同步**　預設開啟，會將受管理的項目寫入原生設定檔。支援預覽指派結果、檢查衝突、還原備份與關閉同步。
- **瀏覽器與 Computer Use**　Agent 可檢查網頁、操作獲授權的桌面視窗。使用者可以隨時接手。
- **生成式介面（GenUI）**　對話中的沙箱卡片支援互動式圖表、比較表和表單。

## 選擇你的起點

| 目標 | 從這裡開始 |
| --- | --- |
| 下載安裝程式、透過 npm 啟動或從原始碼執行 | [快速開始](getting-started/quickstart.md) |
| 了解 Host、Project、Workspace、Worktree 與 Agent | [核心概念與工作模型](getting-started/work-model.md) |
| 連接 Claude Code、Codex、OpenCode 或自訂 ACP | [21+ 內建外部 Agent](agents/overview.md) |
| 在多層級疊層 Git Worktree 中平行執行多個 Agent | [Workbench、多窗格分割與 Git Worktree](guides/workbench-and-worktrees.md) |
| 編排多 Agent DAG、分岔對話與上下文引用包 | [多 Agent 編排與對話分岔](guides/orchestration.md) |
| 配對手機或部署自架端到端加密 Relay | [多 Host、行動裝置配對與自架 Relay](guides/multi-host-and-relay.md) |
| 查閱 CLI 參數、結束代碼與 Pinned Agent Mode | [CLI 參考手冊與自動化契約](reference/cli.md) |
| 檢視權限紅線與加密安全保證 | [安全、權限與隱私架構](reference/security-and-privacy.md) |

## 開放原始碼與自行部署

Ramulus 整套系統的原始碼都公開在 [GitHub](https://github.com/ramulus-ai/ramulus)。Host、用戶端和中繼服務採用 [Apache 2.0](https://github.com/ramulus-ai/ramulus/blob/main/LICENSE) 授權，原生電腦操作驅動程式從 [Cua](https://github.com/trycua/cua) 分支而來，沿用 [MIT](https://github.com/ramulus-ai/ramulus/blob/main/native/computer/LICENSE.md) 授權。你可以透過區域網路、Tailscale 或自架的端對端加密中繼服務連接多台電腦。
