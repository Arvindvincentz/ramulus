---
title: Ramulus 簡介
description: 本機優先的 AI Agent 協同工作台：原生連接、編排並管理 18+ 外部程式開發 Agent，跨桌面版、Web/H5、行動版與 CLI 統一協作。
section: getting-started
order: 1
---

# Ramulus 簡介

[English](../en/index.md)

**Ramulus** 從第一天起的目標，就是像「枝杈（ramulus）」一樣**把你的全部裝置與所有程式開發 Agent 連成一體**——無論是你的**手機、平板、電腦、自有雲端主機、多台 Host，還是後續規劃中的官方託管機器**，皆透過**一套統一的多端適配 UI** 與**一套權威 Host 邏輯**流暢協作。

全面支援 **Desktop（macOS / Windows / Linux）**、**iOS & Android**、**H5 / Web / PWA** 與 **CLI**，也可直接開啟官方雲端託管的即開即用 PWA **[`ramulus.app`](https://ramulus.app)**，免安裝即刻上手。原生接入並遞迴式調度 **Codex、Claude Code、Antigravity、Pi、Oh My Pi（omp）等 18+ 外部 Agent**，兼具 Agent 自動化與全程可視性、細膩 UI/UX 與沙箱 **Generative UI（GenUI）** 互動體驗。

## 為什麼選擇 Ramulus

- **原生、低侵入的外部 Agent 整合** — 內建 **18 個主流外部 Agent 的一等公民轉接器**（Codex、Claude Code、Antigravity、Pi、OpenCode、Gemini CLI、Grok Build、GitHub Copilot CLI、Kiro、Kimi Code、CodeBuddy、Hermes Agent、Cline、Oh My Pi、Goose、Devin、Qoder 與 DeepSeek Harness），並支援 **Custom ACP Agents** 與官方 **ACP Registry**。除非你明確啟用 Native Sync，否則 Ramulus 絕不會改動 `~/.claude`、`~/.codex` 或你的程式碼儲存庫。
- **單一 Host 權威，四端統一介面** — Electron 桌面版、Capacitor iOS/Android 行動版、Vite PWA Web/H5 與 `ramulus` CLI 全部透過同一套強型別 `@ramulus/client` SDK，經由 HTTP 與 Server-Sent Events（SSE）與 **Host** 通訊。
- **真正的多 Agent 編排，而不只是聊天分頁** — 以 `Project → Workspace / Worktree → Agent` 組織工作，支援遞迴派生子 Agent 與 DAG 任務相依圖、透過 Coordination Graph 視覺化相依拓樸、原生或攜帶上下文分岔（Fork）對話，以及使用 Plans 排程無人值守的自動化執行。
- **內建瀏覽器與原生桌面執行介面** — 透過 **Ramulus Browser**（`@eN` 快照、Co-Pilot、行動版畫布接管）檢視並自動化操作 Web 應用程式；透過 MIT 授權的 Rust 原生驅動程式 **Ramulus Computer** 在虛擬 HiDPI 顯示器上安全控制原生 GUI 應用程式。
- **預設本機優先與隱私保護** — 你的程式碼、對話紀錄、SQLite 資料庫（`host.db`）以及由作業系統鑰匙圈保護的 `SecretVault` 全部留在你自己的機器上。遠端存取支援區域網路（LAN）、Tailscale 或自架的 Noise 端到端加密 Relay，中繼伺服器永遠看不到任何明文流量。

## 選擇你的起點

| 目標 | 從這裡開始 |
| --- | --- |
| 下載安裝程式、透過 npm 啟動或從原始碼執行 | [快速開始](getting-started/quickstart.md) |
| 了解 Host、Project、Workspace、Worktree 與 Agent | [核心概念與工作模型](getting-started/work-model.md) |
| 連接 Claude Code、Codex、OpenCode 或自訂 ACP | [18+ 內建外部 Agent](agents/overview.md) |
| 在多層級疊層 Git Worktree 中平行執行多個 Agent | [Workbench、多窗格分割與 Git Worktree](guides/workbench-and-worktrees.md) |
| 編排多 Agent DAG、分岔對話與上下文引用包 | [多 Agent 編排與對話分岔](guides/orchestration.md) |
| 配對手機或部署自架端到端加密 Relay | [多 Host、行動裝置配對與自架 Relay](guides/multi-host-and-relay.md) |
| 查閱 CLI 參數、結束代碼與 Pinned Agent Mode | [CLI 參考手冊與自動化契約](reference/cli.md) |
| 檢視權限紅線與加密安全保證 | [安全、權限與隱私架構](reference/security-and-privacy.md) |

## Open Core 與專案現況

Ramulus Core 已於 [GitHub（`ramulus-ai/ramulus`）](https://github.com/ramulus-ai/ramulus) 採用 **Apache License 2.0** 授權開源（跨平台原生驅動程式 `native/computer/` 基於 [`trycua/cua`](https://github.com/trycua/cua) 獨立 Fork 並維持 **MIT** 授權）。你可以隨時開啟免安裝 Web/H5 網頁工作台 [ramulus.app](https://ramulus.app)，或前往 [ramulus.dev](https://ramulus.dev/zh-TW/#waitlist) 加入候補名單，搶先體驗簽署版安裝檔與 **Ramulus Cloud**（託管多區域端到端加密 Relay、零設定行動推播、跨裝置端到端加密同步與雲端託管沙盒 Host）。
