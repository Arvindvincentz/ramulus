---
title: 安全、權限與隱私架構
description: 深入了解 Ramulus 如何落實本機優先資料歸屬、主體隔離、唯讀硬紅線、作業系統鑰匙圈 SecretVault 與 Noise 端到端加密中繼。
section: reference
order: 2
---

# 安全、權限與隱私架構

[English](../../en/reference/security-and-privacy.md)

由於 Ramulus 負責協調本機程式碼儲存庫、終端機、AI Agent、瀏覽器與原生桌面控制，所有安全邊界皆設計並強制執行於 **Host 邊界**，而非依賴介面提示或大型語言模型自覺遵守指令。

## 核心隱私承諾

1. Ramulus Core 無須註冊 Ramulus 帳號，也無強制遙測。專案與對話儲存在你選擇的 Host，配對裝置可能保留副本。外部 Agent 可將提示詞、程式碼、檔案、圖片及工具輸出傳送給你設定的供應商。分享個資或機密前請先確認對方的隱私權政策。
2. **零未經授權之家目錄改動**：內建 Skill（`ramulus-env`）、使用者 Library 暫存檔與隔離式探索偵測均存放於 Host 私有目錄（`<RAMULUS_HOME>/...`）。除非你明確啟用 Native Sync 或執行 Git 操作，否則 Ramulus 絕不修改 `~/.claude`、`~/.codex`、`~/.agents` 或你的 Git 儲存庫。
3. **端到端加密遠端存取**：透過自架 Relay（`@ramulus/relay`）連線時，所有 HTTP 請求、SSE 串流、權杖與媒體影格均封裝於 **Noise 協定** 加密中，並對照 Host 釘選的 **Ed25519** 公鑰進行驗證。即使 Relay 伺服器遭入侵，攻擊者也無法解密任何流量。
4. 已開放的雲端功能會處理登入信箱、帳號與裝置識別碼、綁定的 Host 及用量。中繼可見連線中繼資料。加密同步與分享儲存密文，執行工作的託管 Host 可讀取明文。持有完整分享連結者可閱讀和儲存副本。 語音可傳至所選 Host 或系統語音服務。開啟推播後，已連線的 Host 會收到裝置權杖與通知偏好。閘道及 APNs 或 FCM 可能處理權杖和精簡通知。可在設定中關閉推播。

## 主體模型與最小硬紅線攔截

抵達 Host 的每筆請求都會明確驗證為以下五種主體之一：

- **`local-operator`**：由 Host 機器上人類操作者持有的本機迴環權杖。
- **`browser`**：已配對的 Web/H5 工作階段，進行特權變更時須經額外階梯式權限提升驗證。
- **`device`**：持有受範圍限制 `DeviceGrant`（工作區白名單 + 明確能力旗標）的遠端已配對桌面版、行動版或 CLI 裝置。
- **`agent`**：工作階段綁定的 `Ramulus-Agent` 權杖，其即時權限直接衍生自 Agent 紀錄（`permissionMode`、`allowedPeerHostIds` 與選用 `scopeFence`）。
- **`companion_turn`**：專屬低信任 Companion 執行主體，強制實行不可信內容隔離。

Skill 僅提供指引，**授予零權限**。無論 LLM 要求 CLI 執行什麼動作，Host 都會堅守硬性安全紅線：

- **僅限人類的控制面**：回覆外部 Agent 原生權限請求（`agent.answer`）、Hook 與排程執行治理、Library 設定與 Native Sync、知識晉升與 Spec 核准、`project.delete`、Computer 緊急停止（`emergencyStop`）／人工交接恢復／安全設定，以及 Host Vault／Peer／裝置管理**絕不可**由 Agent 權杖呼叫。
- **硬性 `read-only` 強制執行**：在 `read-only` 模式下，除了傳遞各外部 Agent 最嚴格的唯讀旗標之外，Host 也會全面封鎖所有寫入型 API、終端機、Worktree 修改與子 Agent 建立。
- **委派層級與權限** 子 Agent 的權限等級不得高於父 Agent，跨主機派發範圍也僅限於父 Agent 獲准存取的主機。
- **行程與沙盒隔離**：Electron main/preload 橋接器嚴格驗證主框架來源；內嵌瀏覽器訪客執行於無 Node 權限的隔離分區；GenUI iframe 運行於 `ramulus-sandbox://frame/<token>` 並受限於 `connect-src 'none'; object-src 'none'; frame-src 'none'`；CLI 執行器全面避免 Shell 字串插值（`shell: false`）。

## 機密保護與自動遮罩

- `SecretVault` 的主加密金鑰儲存於作業系統原生的鑰匙圈（`dev.ramulus.host.vault`）。
- 已註冊的機密數值會自動從紀錄檔、指令錯誤詳情、匯出的對話紀錄、History 搜尋索引與遮罩後的行動推播酬載中清除。

## 回報安全弱點

**請勿在公開 Issue 或討論區披露安全弱點。**

- [私下回報安全漏洞](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
- 請附上受影響的版本、重現步驟與影響範圍。
- 我們的目標是在 **72 小時內** 回覆私密回報，並共同協調負責任的揭露流程。
