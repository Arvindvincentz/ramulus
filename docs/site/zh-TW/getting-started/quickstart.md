---
title: 快速開始
description: 專案和 Agent 都在你連接的電腦上執行。
section: getting-started
order: 2
---

# 快速開始

[English](../../en/getting-started/quickstart.md)

可以[用 npm 啟動本機 PWA](#npm)，也可以先開啟 [ramulus.app](https://ramulus.app) 連接電腦，或下載桌面版。

## npm

備妥 Node.js 24.x（最低 24.22.2）和 `tar` 後，執行 [npm 啟動器](https://www.npmjs.com/package/ramulus-ai) 即可在瀏覽器開啟工作台。

```sh
npx --yes --ignore-scripts ramulus-ai
```

啟動器會沿用已連線的本機 Host，或視需要下載並驗證對應平台的 Host。支援 macOS（arm64 或 x64）、Windows x64 和使用 glibc 的 Linux（arm64 或 x64）。Host 在前景執行時，請保持終端機開啟。

**安裝本機 PWA**。在「設定 → 一般」選擇「安裝 Ramulus」，依瀏覽器提示確認。之後請使用相同的瀏覽器設定檔和連接埠。若要在背景執行，請先按 Ctrl+C 停止前景 Host，再執行 `npx --yes --ignore-scripts ramulus-ai pwa`，核對位址後確認。

在指令末尾加上 `serve` 可只啟動服務。加上 `app .` 可用桌面版開啟目前的資料夾，若尚未安裝則開啟安裝程式。

## 從 ramulus.app 開始

在瀏覽器開啟 [ramulus.app](https://ramulus.app)，也可以先安裝為 PWA。已有邀請時選擇「配對電腦」。第一次在這台電腦上使用時，複製下方指令並在本機終端機執行。

```sh
npx --yes --ignore-scripts ramulus-ai pwa --pair
```

核對 Host 位址，依提示確認在背景啟動。若沿用前景 Host，請保持原終端機開啟。在本機視窗加入專案資料夾。配對後，選擇「安裝 Ramulus」即可安裝已連線的應用程式或查看瀏覽器操作說明。

- 如果「設定 → 一般」有「連接 ramulus.app」，可直接點選，核對所有工作區的存取權限後確認配對。瀏覽器詢問時，請允許存取區域網路。
- 也可以使用裝置邀請。在「裝置配對 → 建立裝置邀請」中確認權限。僅連接本機時，選擇「新增自訂位址」，輸入本機工作台位址（預設 `http://127.0.0.1:14317`）。建立並複製邀請，回到原視窗選擇「配對電腦 → 貼上邀請碼 / 檔案」。

兩個網址分別儲存登入狀態，選一個安裝即可。使用相同的瀏覽器設定檔時，若原視窗未更新，請重新整理。手機與平板請[配對可連線的 Host](../guides/multi-host-and-relay.md)。

## 下載桌面版或 Android 版

依作業系統和處理器選擇 [安裝檔][desktop]。桌面版已內含本機 Host 和命令列工具。

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`
- [Android][android] · 已簽署的 `.apk` · 需與電腦上的 Host 配對

未經 Apple 公證的 macOS 版本或未簽署的 Windows 安裝檔可能在首次啟動時遭系統攔截。請在 [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) 查看對應版本的說明和校驗碼。

## Linux 可攜版 Host

使用 glibc 的 Linux 伺服器可下載內含 Node 的[可攜版 Host][linux]。依處理器選擇 `.tar.gz` 壓縮檔和同一版本的 `.sha256` 校驗檔，將兩個檔案放入空目錄後執行下方指令。

- [ARM64 (aarch64)][linux-arm64] · `ramulus-ai-host-linux-arm64-gnu-*.tar.gz` · [SHA-256][linux-arm64.sha256]
- [x64 (x86_64)][linux-x64] · `ramulus-ai-host-linux-x64-gnu-*.tar.gz` · [SHA-256][linux-x64.sha256]

```sh
sha256sum -c *.tar.gz.sha256 && tar -xzf ./*.tar.gz && cd ramulus-host && ./ramulus-host
```

用下方 SSH 指令轉送 14317 連接埠。首次連線時，在另一個 SSH 終端機進入解壓縮目錄執行 `./ramulus-host pair`，在自己的電腦開啟私密連結。可以略過 npm 步驟。

[伺服器指南](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/host/README.md)

[desktop]: https://ramulus.dev/zh-TW/download/
[android]: https://ramulus.dev/zh-TW/download/#mobile
[linux]: https://ramulus.dev/zh-TW/download/#portable-linux
[linux-arm64]: https://releases.ramulus.dev/download/stable/portable-linux-arm64
[linux-arm64.sha256]: https://releases.ramulus.dev/download/stable/portable-linux-arm64.sha256
[linux-x64]: https://releases.ramulus.dev/download/stable/portable-linux-x64
[linux-x64.sha256]: https://releases.ramulus.dev/download/stable/portable-linux-x64.sha256

## 透過 SSH 連線至 Linux

在電腦上將 `user@server` 換成 SSH 目標。登入後，在已安裝上述 Node 和 tar 的 Linux（arm64 或 x64） 伺服器執行第二個指令。

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 serve
```

在另一個 SSH 終端機執行下列指令。在自己的瀏覽器中只開啟以 `http://127.0.0.1:14317/pair#` 開頭的一次性連結。

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 host pair
```

保持通道開啟，無須開放公網連接埠。之後用同一瀏覽器前往 <http://127.0.0.1:14317>。按 Ctrl+C 即可停止前景服務。

## 環境需求

**從原始碼啟動**須符合下列環境需求並執行步驟 1。若已啟動 Ramulus，請直接前往步驟 2。

| 需求項目 | 建議版本 | 說明 |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Host 執行時期與建置工具鏈所需 |
| **pnpm** | `10.28.1` | Monorepo 套件管理工具（可執行 `corepack enable` 啟用） |
| **Git** | `2.40+` | 多層級 Worktree 與 Diff 工作流程所需 |
| **外部 Agent CLI** | 至少 1 個 | 例如 `claude`、`codex`、`opencode`、`gemini`、`pi` 或任何 ACP v1 CLI |
| **Rust 工具鏈** *（選用）* | Stable | 僅在需要從原始碼重新建置原生 `ramulus-computer` 驅動程式時才需要 |

## 1. 安裝相依套件並啟動

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# 安裝工作區相依套件
pnpm install --frozen-lockfile

# 啟動桌面版並自動啟動本機 Host（支援行程內 HTTP 熱替換）
pnpm dev
```

依據你的環境選擇常用啟動模式：

| 指令 | 啟動內容 |
| --- | --- |
| `pnpm dev` | 啟動 Electron 桌面版並連接受管理的本機 Host。 |
| `pnpm dev:all` | 同時啟動雙層熱重載 Host 與桌面版（加上 `--web` 可一併啟動 Web/H5；加上 `--takeover` 可接管閒置中的受管 Host）。 |
| `pnpm host` | 在前景獨立執行本機 Host 服務而不開啟桌面版（特別適合無頭 Linux 伺服器）。 |
| `pnpm start:web` | 建置 Web/H5 PWA 套件並由 Host 直接提供服務。接著執行 `pnpm ramulus host pair` 取得一次性瀏覽器配對連結。 |
| `pnpm ramulus status` | 驗證本機 Host 是否可連線，並列出已授權的工作區。 |

## 2. 完成初次啟動引導（Onboarding）

在 [ramulus.app](https://ramulus.app) 的連線頁面，輸入執行 Ramulus 的電腦上的 Host 位址和「設定 › 裝置配對」中產生的 8 碼配對碼。也可以貼上邀請或選擇稍後配對。手機版會略過導覽列配置。

在電腦上，首次啟動時或日後可視需要檢查下列設定。

- **外觀與排版** — 選擇淺色或深色外觀、從六套 OKLCH 調色盤（`neutral`、`ramulus`、`paper`、`rose`、`iris`、`slate`）中擇一，並挑選閱讀排版預設（`Balanced`、`Modern Studio`、`Editorial Reading`、`Engineering Dense`、`Large Comfort`）。
- **目的地導覽列與版面** — 決定是否持續顯示 `54px` 目的地導覽列，以及要釘選哪些常用入口（`Workbench`、`Computer`、`History`、`Plans`、`Spec`、`Library`、`Companion`）。
- **Agent 自動探索** — Ramulus 會自動偵測你的 `PATH` 與標準安裝路徑中受支援的外部 Agent CLI，過程中絕不修改任何原有的設定檔。
- **系統權限（macOS / Linux）** — 若計畫使用 Ramulus Computer、語音聽寫或區域網路探索，可依需求檢視並授予螢幕錄製、輔助使用、區域網路與麥克風權限。

## 3. 連接你的第一個外部 Agent

如果你平時已經在終端機中使用 Claude Code、Codex、OpenCode、Gemini CLI 或其他受支援的 CLI，**不需要任何額外登入**——Ramulus 會自動接續使用你的原生認證狀態。

你可以在 **設定 › Agents** 中檢查、安裝或登入 Agent。如果已複製原始碼，也可在儲存庫目錄中執行下列指令。

```sh
# 列出所有偵測到的執行器、版本與登入就緒狀態
pnpm ramulus agents

# 檢查官方最新版本，並透過其原生官方管道安裝執行器
pnpm ramulus agents check
pnpm ramulus agents install codex

# 啟動統一登入流程，或綁定 SecretVault 憑證
pnpm ramulus agents login claude
```

## 4. 開啟專案並執行首輪對話

1. 按下 **`⌘O`**（macOS）或 **`Ctrl+O`**（Windows/Linux）匯入資料夾、掃描父目錄中的 Git 儲存庫，或直接從 GitHub 複製（Clone）。
2. 按下 **`⌘T`** 在該 Workspace 內開啟新的 Agent 草稿。在你送出第一則提示詞前，不會對 Host 寫入任何資料。
3. 選擇 **執行器（Executor）** 標籤、**模型**、**思考深度（Thinking Effort）/ 高速檔位（Fast tier）** 與 **權限模式**（`唯讀`、`每次詢問`、`自動` 或 `完整權限`）。
4. 送出提示詞。外部 Agent 發出的工具權限請求、澄清問題或原生執行計畫都會內嵌顯示於對話串中，並透過該 Agent 的原生協定直接將你的決定回傳。

## 下一步

- 前往 [核心概念與工作模型](work-model.md) 了解 Host、Project、Workspace、Worktree 與 Agent 如何協同運作。
- 前往 [21+ 內建外部 Agent](../agents/overview.md) 探索全部 21 個內建轉接器與 Custom ACP。
- 前往 [多 Host、行動裝置配對與自架 Relay](../guides/multi-host-and-relay.md) 配對你的手機或另一台筆電。
