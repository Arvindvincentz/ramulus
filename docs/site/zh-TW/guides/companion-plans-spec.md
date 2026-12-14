---
title: Companion、Plans（排程與 Webhook）與 Spec
description: 透過 Companion 將真實 Host 狀態化為富表現力的協同夥伴、用 Plans 自動化執行定期或 Webhook 觸發的工作，並用 Spec 俐落審閱變更規格。
section: guides
order: 4
---

# Companion、Plans（排程與 Webhook）與 Spec

[English](../../en/guides/companion-plans-spec.md)

除了互動式程式開發對話之外，Ramulus 內建三個一等公民目的地分區，讓專案在編碼前、編碼中與兩次工作階段之間都能井然有序。

## Companion —— 紮根於真實狀態的活潑夥伴

預設的 Companion 名為 **Ramulus**。它不是花俏的裝飾品，而是持續觀察真實 Host 與 Agent 活動、擁有專屬個人 Workspace（`role: companion`）的協同夥伴，能幫你整理進度更新、提醒待處理的核准，或代表你協調背景後續作業。

- **源自真實狀態的表情**：Companion 精靈狀態直接反映實際的 Host 執行情況——沉靜待命、專注工作、等待關注或離線。
- **嚴格的信任邊界**：Companion 回合在明確的 `companion_turn` 主體下執行，具備不可信內容隔離，並對敏感動作套用僅限人類的核准閘門。
- **引導式建立與自訂**：透過引導式 Companion 精靈個人化設定 Companion 的性格、記憶摘要、觸發條件與外觀。

## Plans —— 排程自動化與 Webhook

**Plans** 讓你的 Host 即使在桌面版視窗關閉後，仍可持續執行定期或事件驅動的工程工作流程：

- **支援 IANA 時區的排程週期**：設定每小時、每日、平日或每週執行的排程，可指向既有 Agent 或在特定 Workspace 中建立全新 Agent 範本。日光節約時間切換皆採確定性處理（重複的當地時間取第一次時刻；不存在的當地時間則略過）。
- **休眠復原策略**：決定當 Host 從睡眠喚醒時，是要略過錯過的排程次數，還是補執行最近一次符合條件的排程。
- **公開 Webhook 入口**：搭配自架 Relay（或即將推出的 Ramulus Cloud）時，可公開具權限範圍限制的 `POST /hooks/:publicHookId` Webhook，將 GitHub、CI 或監控事件直接橋接回你的本機 Host，無需暴露家庭網路 IP。
- **共享執行槽位與誠實的 Run 歷史**：互動式回合與排程任務乾淨地共享 Host 執行槽位，並分別留存佇列、受理與原生執行結果紀錄。

```sh
# 透過 CLI 檢視 Plans，並觸發或查閱 Runs
pnpm ramulus plan list --json
pnpm ramulus run list --limit 20 --json
```

## Spec —— 輕量與進階規格工作流程

**Spec** 銜接模糊構想與乾淨 Pull Request 之間的落差：

- **雙模式儲存**：將個人或跨專案的 Spec 存放在全域空間，或將專案專屬 Spec 直接存放在程式碼儲存庫內，讓團隊成員與多個 Agent 共享單一事實來源。
- **Planning Boundary 行內審閱**：在明確的 `spec` 範圍圍欄下與 Agent 共同起草或修訂 Spec——在授權修改實作程式碼之前，先於行內檢視提議的需求、架構取捨與任務清單。
- **知識晉升機制**：經過驗證的設計決策在 Host 權威下維持人類核准機制，確保未經審閱的草稿絕不會默默覆寫既定規範。
