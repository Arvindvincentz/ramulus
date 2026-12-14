---
title: 外觀、排版工作室、GenUI 與歷史全文檢索
description: 自訂 6 套 OKLCH 調色盤、Custom Theme Studio 分享碼、四角色排版工作室、互動式 GenUI 卡片、FTS5 歷史全文檢索與加密備份。
section: guides
order: 7
---

# 外觀、排版工作室、GenUI 與歷史全文檢索

[English](../../en/guides/appearance-and-personalization.md)

Ramulus 專為長達八小時的日常工程專注時段打造，讓介面保持沉靜且賞心悅目——將感知校準的色彩工藝與實用的檢索及資料可攜工具融為一體。

## 六套精選調色盤與 Custom Theme Studio

開啟 **設定 › 外觀**（或直接從帳號彈出選單切換調色盤）：

- **六套 OKLCH 校準調色盤**（皆提供淺色與深色模式）：`neutral`（雪花石膏暖白與黑曜石墨，預設）、`ramulus`（青瓷象牙與深松針綠）、`paper`（典藏羊皮紙與濃郁義式濃縮）、`rose`（山茶象牙與絲絨梅黑）、`iris`（霧薰衣草與暮光靛藍）以及 `slate`（北歐鋼藍與午夜板岩）。
- **同心徑向檢視轉場動畫**：切換調色盤或明暗模式時，新主題從點擊的控制項於 `680ms` 內俐落向外展開（在 `prefers-reduced-motion` 下則瞬時切換）。
- **四層次半透明質感**：獨立微調視窗外框通透感與閱讀舞台半透明度（`0–100%`），在 `0%` 或系統啟用 `prefers-reduced-transparency` 時仍保有清晰對比與零模糊備援呈現。
- **Custom Theme Studio**：以三顆 OKLCH 種子（`base` 底色、`accent` 強調色、`contrast` 對比度）創作多達 24 套個人主題，支援微調 7 個獨立表面色槽、即時 WCAG AA/AAA 對比度檢查與一鍵自動修正，並透過精簡的 `ramulus-theme:v1:...` 分享碼分享主題。

## 四角色排版工作室（Typography Studio）

開啟 **設定 › 排版**，為四種獨立角色量身訂製字型堆疊，內建跨平台 CJK 支援與選用的 Nerd Font 符號支援：

- **介面框架（UI Chrome）**（`--font-sans`）、**長文與文件（Prose & Docs）**（`--font-prose`）、**程式碼與差異檢視（Code & Diffs）**（`--font-mono`）與 **終端機（Terminal）**（`--font-terminal`）。
- 可自由選擇零額外開銷的原生作業系統字型堆疊、四套內建離線可變字型（`Inter`、`Newsreader`、`JetBrains Mono`、`Fira Code`）或本機系統字型——搭配 5 套風格預設（`Balanced`、`Modern Studio`、`Editorial Reading`、`Engineering Dense`、`Large Comfort`）、可調閱讀寬度（`680px`–`100%`）與程式碼連字開關。

## 互動式 GenUI 卡片

Agent 可輸出圍欄式 `genui` 區塊，直接在對話串內嵌入圖表、視覺截圖展示廊、流程圖與結構化互動選擇卡片。在封裝版桌面應用程式中，不可信的預覽腳本會嚴格隔離於自訂協定 `ramulus-sandbox://frame/<token>` 內執行，並套用不可繞過的頂層 CSP（`connect-src 'none'; object-src 'none'; frame-src 'none'`）。

## 全堆疊歷史全文檢索（FTS5 + 多 Host）

**History** 目的地結合 SQLite 提升索引與外部內容 **FTS5** 混合搜尋引擎，同時涵蓋 Ramulus 對話與串流掃描的原生 Agent 工作階段：

```sh
# 依關鍵字、工作區、分支、執行器或異動檔案搜尋對話
pnpm ramulus history search "relay provisioning" --executor codex --file remote-access.ts

# 檢視或匯出已遮罩機密的工作階段紀錄為 Markdown 或 JSON
pnpm ramulus history show <session-key-or-agent-id>
pnpm ramulus history export <session-key-or-agent-id> --format markdown --out summary.md
```

## 加密備份（`.ramulus-backup`）

在 **設定 › 系統與資料** 中，透過 **AES-256-GCM** 加密的 `.ramulus-backup` 快照保護你的 Host 狀態、偏好設定、Library 與 Companion 記憶——支援本機排程備份或同步至任何 **WebDAV** 伺服器。
