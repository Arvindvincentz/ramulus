# General-User Usability, Managed Runtimes, and Cross-Platform Remediation Plan

[简体中文](../../zh-CN/architecture/usability-and-cross-platform.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md) · [Product design](../../../DESIGN.md) · [Clients](clients.md) · [Agent integration](agent-integration.md)

> **Release scope.** D2 below describes the offline provisioning goal. Current installers ship uv, uvx and ripgrep. Bun and Windows MinGit remain separate installs until matching redistribution materials can accompany each build. See [Releases](../engineering/releases.md).

This document consolidates a benchmark survey of consumer-facing built-ins across leading desktop AI apps (ChatGPT Desktop, Claude Desktop / Cowork, Cherry Studio, LM Studio, Raycast, and Perplexity) alongside a line-verified audit of Ramulus across all packages and shells. It defines the architecture, remediation tracks, wave-by-wave rollout plan, and verification gates needed to resolve every identified pain point cleanly within this iteration.

Four outcomes define completion:

1. **Works out of the box on a clean machine (zero terminal setup):** Introduce a Managed Runtime Layer and fix every packaging and `ELECTRON_RUN_AS_NODE` break so non-technical users on macOS, Windows, or Linux without preinstalled Node.js, Python, `uv`, `git`, or external Agent CLIs can install the app and immediately use the built-in engine, MCP servers, Skills, document workflows, Browser/Computer surfaces, and GenUI rendering.
2. **Frictionless, wakeable multi-device experience:** Unify Web, Mobile, and Desktop pairing with LAN discovery, ship real native Capacitor iOS/Android projects with APNs/FCM background push alerts, enable offline send queues and cross-device continuity, and bring Windows and Linux to first-class desktop parity with signed installers and auto-updates.
3. **General-purpose built-in engine and document pipeline:** Upgrade `@ramulus/engine` from a coding-only executor to a dual-mode (Everyday + Coding) assistant with built-in web search/URL fetch, end-to-end document extraction (PDF/DOCX/XLSX/PPTX/CSV/Audio), an isolated Python/script sandbox, OS-level execution fencing, and automatic non-Git turn checkpoints with one-click undo.
4. **Low-friction consumer ergonomics with zero dead stubs or locale leaks:** Deliver quick global desktop entry and tray residency, arbitrary message edit/resend, full-text conversation search (bringing `History` to life), human-readable approval cards, an aggregate usage dashboard, one-click diagnostics export, and complete removal of hardcoded Chinese strings in English mode.

---

## Design principles and architectural invariants

All work adheres to [ARCHITECTURE.md](../../../ARCHITECTURE.md) and [DESIGN.md](../../../DESIGN.md):

1. **Single Host authority and one-way dependencies:** Managed runtime orchestration, document extraction, execution sandboxing, global FTS5 indexing, push registration, and turn checkpoints belong behind Host application ports. Every client (Desktop, Mobile, Web/H5, CLI) continues to talk to the Host exclusively through the Client SDK.
2. **Isolated managed runtimes with zero host-environment pollution:** Bundled or on-demand `bun`, `uv`, `rg`, `git`, and `ffmpeg` binaries live strictly inside `<RAMULUS_HOME>/runtimes/` and are injected into child-process `PATH` values. Ramulus never edits `~/.zshrc`, system `PATH`, or global OS package managers silently.
3. **One supported path with no legacy shims:** Unify Web and Mobile pairing flows, replace the ad-hoc macOS-only packaging script with one cross-platform build pipeline, and resolve all remaining placeholder surfaces (materializing `History`, retiring standalone `Extensions` into `Library`, and removing dead `tab.context` placeholders) so no dead tabs remain.
4. **Direct access to developer workflows:** Worktrees, Suites, Permissions, Protocols, Terminals, Browser, Computer, Spec, and Library remain first-class.
5. **Honest security boundaries and visual cohesion:** New onboarding, pairing, doctor, and approval UIs strictly follow [DESIGN.md](../../../DESIGN.md#interaction-surfaces-and-guided-flow-grammar) (generous concentric geometry, 4-tier translucency, and `Wizard.tsx` primitives). Security claims (sandboxing, OS keychains, redacted push payloads, remote scopes) are verified against real runtimes.

---

## Benchmark gap matrix (complete remediation scope)

### Target architecture

```mermaid
flowchart TB
    subgraph Clients["Four Clients (Shared Client SDK)"]
        D["Desktop (macOS / Win / Linux)\nInstallers · Auto-Update · Tray · Quick Entry\nDeep Links · Dock Badge · Screen Snap · Embedded Chromium"]
        M["Mobile (Capacitor iOS / Android)\nNative Projects · APNs/FCM Push · Offline Outbox\nQR/Camera · Voice STT · Share Extension · Biometrics"]
        W["Web / H5 (PWA)\nLAN QR Pair · HTTPS Guide · Step-Up Admin"]
    end

    subgraph Connect["Zero-Friction Multi-Device Layer"]
        Pair["QR Code and Invitation Pairing"]
        Route["Visual Remote Routing (LAN TLS / Tailscale / Relay)"]
        Push["Redacted Push Gateway (APNs / FCM)"]
    end

    subgraph Host["Authoritative Host (apps/host)"]
        RT["Managed Runtime Layer\nbun · uv/uvx · rg · git · ffmpeg\nEnvironment Doctor"]
        Eng["Upgraded Built-in Engine (Everyday + Coding)\nWeb Search · URL Fetch · Python/JS Sandbox\nDoc Ingestion · Image/Audio Bridges"]
        Doc["Document & Media Extraction Pipeline\nPDF/DOCX/XLSX/PPTX/CSV/Audio\nContent-Addressed Cache · Preserved Extensions"]
        Safe["Safety & Recovery Layer\nOS Sandbox (Seatbelt/bwrap/JobObject)\nNon-Git Turn Checkpoints & Undo\nWin DPAPI / macOS Keychain / libsecret"]
        Search["Search & Data\nConversation items_fts · Usage Dashboard\nImport/Export"]
    end

    Clients --> Connect --> Host
    Host --> RT
    Host --> Eng
    Host --> Doc
    Host --> Safe
    Host --> Search
```

### Complete code-verified gap inventory

| ID | Gap area | Current codebase evidence | Priority | Track |
| :-: | :--- | :--- | :-: | :--- |
| **G1** | 4 clean-machine breaks in `ELECTRON_RUN_AS_NODE` | `apps/host/src/util/cli-shim.ts` omits `ELECTRON_RUN_AS_NODE=1`; `apps/host/src/application/library/mcp-router.ts` strips env and `bundle-computer.ts` does not bundle `mcp-code-worker.ts`; `packages/host-service/src/client.ts` skips `.exe`/`PATHEXT` on Windows; Electron lacks `npm`, disabling `ramulus_managed` staging in `packages/agents/src/distribution/npm.ts` | **P0** | Track A |
| **G2** | Missing managed runtimes (`uv`/`bun`/`rg`/`git`/`ffmpeg`) | `packages/mcp-client/src/stdio.ts`, `apps/host/src/application/library/skills-source.ts`, `apps/host/src/workspace/changes.ts`, and `apps/host/src/application/knowledge/git-store.ts` assume system `npx`/`uvx`/`python`/`git` on PATH; no `rg`; no `.mcpb` one-click bundle support; no Environment Doctor | **P0** | Track A |
| **G3** | HTML/PDF export and managed Browser rendering ignore Electron's bundled Chromium | Standalone rendering and browser probes searched for external Chrome/Edge binaries (missing Windows `Program Files` paths) instead of reusing Desktop's bundled Chromium and managed Browser stack (`apps/host/src/browser/`) | **P0** | Track A |
| **G4** | Built-in engine is coding-only and drops non-image files | `packages/engine/src/index.ts` hardcodes a coding-agent system prompt, sets `fileAttachment: false` (dropping all non-image attachments), and omits `cliShimDir` from `PATH`; `packages/engine/src/tools.ts` has only 7 tools (no web search, URL fetch, Python sandbox, image gen, or audio) | **P0** | Track D |
| **G5** | Restrictive attachments and zero backend document extraction | `apps/host/src/storage/attachments.ts` caps files at 2 MB and saves non-text binaries as `<sha256>.bin` (losing extensions); `packages/documents` handles Markdown only; zero backend PDF/DOCX/XLSX/PPTX/CSV/audio extraction or OCR | **P0** | Track D |
| **G6** | High-friction multi-device pairing defaulting to `503` | Host listens on `127.0.0.1:4317` by default; `Settings.tsx` shows a CLI command `ramulus host pair` instead of calling `POST /api/pair-codes`; remote routes exist only as env vars (`relay-runtime.ts`) with no UI (causing `503 invitation_unavailable`); plain HTTP LAN breaks secure-context browser APIs; `DeviceGrant` expires hard after 30 days | **P0** | Track C |
| **G7** | No tri-platform installers, notarization, or auto-updater | Only a macOS-only ad-hoc script (`apps/desktop/scripts/bundle-computer.ts`, no Apple notarization); no `electron-builder`, no Windows/Linux installers, no `.ico`, no `electron-updater`, no CI release pipeline | **P0** | Track B |
| **G8** | Severe Windows and Linux desktop parity gaps | `apps/host/src/security/vault.ts` has no Windows DPAPI/Credential Manager (falls back to plaintext hex `vault.key`); `browser.ts` `lsof` returns `[]` on Windows; `shell-env.ts` is a no-op on Windows; `ramulus_managed` and most vendor scripts lack Windows support; Linux `node-pty` lacks prebuilds and permission copy hardcodes macOS | **P0** | Track B |
| **G9** | Mobile is a web shell without push alerts + fallback bugs | `apps/mobile` has zero `@capacitor/*` plugins installed and no `ios/` or `android/` native projects; **no APNs/FCM background push**; no offline send queue, voice, share extension, or biometrics; `apps/mobile/src/main.ts` `scanQrCode`/`pickMedia` stubs swallow web fallbacks | **P1** | Track C |
| **G10** | Missing OS-level resident and quick-entry desktop built-ins | No system tray/menu bar, close-to-tray, launch at login, global Quick Entry companion window, Composer screen snap, Desktop `ramulus://` deep links or single-instance lock, Dock badge, file associations, or diagnostics export; main window blanket-denies mic/camera permissions | **P1** | Track B |
| **G11** | Web/H5 & remote capability cliffs + local-only state | Web cookie sessions hit 403 on accounts/auth/agent software/pairing; `scope.ts` blocks `pet.*`, `project.create`, `schedule.*`, `library.*`, and `worktree.*` on paired devices; open tabs and scroll positions (memory-only) do not sync across devices | **P1** | Track C |
| **G12** | No OS execution sandbox or non-Git undo checkpoints | `packages/engine/src/tools.ts` runs unsandboxed host shell commands; non-Git workspaces cannot undo AI file edits (`changes.ts` errors with `not_git_repo`) | **P1** | Track D |
| **G13** | First-run and conversation ergonomics | Missing edit-and-resend, voice STT/TTS, rich-text copy, thread export (MD/HTML/PDF), and live GenUI / React/JSX artifact preview inside `InlineHtmlCard` | **P1** | Track E |
| **G14** | Missing global chat search and usage UI | `items` table is not FTS5-indexed; `History` is a disabled stub; `turn_usage` has no aggregate analytics page; no ChatGPT/Claude import or backup | **P1/P2** | Track F |
| **G15** | Developer-raw approvals, error recovery, stubs, and i18n leaks | ACP/Codex approvals dump raw JSON/commands; no `rate_limited` turn failure code or switch-model CTA; no in-app help/changelog/feedback; `Extensions` and `tab.context` are placeholders; ~230+ hardcoded Chinese strings leak into English locale | **P1/P2** | Track E / F |

---

## Architecture and implementation tracks

### Track A: Managed Runtime Layer and clean-machine fixes

#### A1. Fix all 4 `ELECTRON_RUN_AS_NODE=1` clean-machine breaks
1. **CLI Shim (`apps/host/src/util/cli-shim.ts`):** Resolve Node.js dynamically at invocation time (`RAMULUS_NODE_BIN` → live `PATH` → stable non-versioned toolchain paths → packaged Electron fallback) instead of hardcoding version-pinned Node install paths (Homebrew Cellar, pnpm `nodejs/<ver>`, nvm, fnm, mise, asdf, Volta, Scoop) that break after Node or shared-library upgrades; when running under Electron-as-Node (`Boolean(process.versions.electron)`), emit `ELECTRON_RUN_AS_NODE=1` on POSIX and Windows with a dynamic system-Node fallback so Agent invocations never spawn a stray GUI window.
2. **MCP Router Code Worker (`apps/host/src/application/library/mcp-router.ts` & packaging):** Bundle `mcp-code-worker.ts` as a dedicated esbuild output (`Resources/host/mcp-code-worker.mjs`), resolve `.mjs`/`.ts` cleanly at runtime, and preserve `ELECTRON_RUN_AS_NODE: "1"` inside the worker's strict env allowlist (or run via managed `bun`/`node`).
3. **Windows executable resolution (`packages/host-service/src/client.ts`):** Share cross-platform `PATHEXT` resolution (`.exe`, `.cmd`, `.bat`, `.com`) with `packages/agents/src/internal/process.ts` so `"node"` resolves `node.exe` reliably on Windows.
4. **Cross-platform `ramulus_managed` staging (`packages/agents/src/distribution.ts`, `distribution/npm.ts`):** Drive private lockfile + `sha512`-verified Agent installs through managed `bun` (or bundled `npm` shim) instead of requiring system `npm`, and add `win32` (`x64`/`arm64`) platform support.

#### A2. Managed Runtime Manager (`packages/core/src/runtime.ts`, `apps/host/src/runtime/`)
Establish `<RAMULUS_HOME>/runtimes/` with a unified `<RAMULUS_HOME>/runtimes/bin/` shim directory:

| Runtime | Provisioning strategy (locked) | Approximate footprint | Problems solved |
| --- | --- | --- | --- |
| **`bun`** | **Bundled directly in installer** (`Contents/Resources/runtimes/` / `resources/runtimes/`) + `npx`/`bunx` shims | ~30–40 MB compressed | Runs JS/TS MCP servers, handles `npx` commands, powers `ramulus_managed` installs |
| **`uv` / `uvx`** | **Bundled directly in installer** (single binary) | ~12–15 MB compressed | Zero-setup Python MCP servers, on-demand isolated Python interpreters & venvs, built-in data/office script execution |
| **`rg` (ripgrep)** | **Bundled directly in installer** (single binary) | ~2 MB | Fast search backend replacing pure-Node recursive grep in `packages/engine/src/tools.ts` |
| **`git`** | System-first on macOS/Linux (with managed fallback); **portable MinGit bundled directly in Windows installer** | ~25 MB (Win) | Guarantees Workspace diffs, Worktrees, Spec Git snapshots, and GitHub Skills installs offline on clean Windows machines |
| **`ffmpeg`** | On-demand SHA-256 verified download (with mirror support) into `<RAMULUS_HOME>/runtimes/ffmpeg/` | On demand | Windows/Linux Computer recording and audio/media transcoding without OS sudo package managers |

**Environment injection rules:**
- `RuntimeManager.resolveEnv(baseEnv)` builds child-process `PATH` in deterministic precedence (`explicit override` > `healthy system binary` > `<RAMULUS_HOME>/runtimes/bin`, with optional managed-first policy for `uv`/`bun`/`rg`).
- Wired uniformly into `packages/mcp-client/src/stdio.ts`, `packages/agents/src/internal/process.ts`, `packages/agents/src/software/runner.ts`, `apps/host/src/application/library/skills-source.ts`, `apps/host/src/workspace/{changes,worktree}.ts`, `apps/host/src/application/knowledge/git-store.ts`, and `packages/engine/src/tools.ts`.
- All on-demand downloads use atomic temp extraction, SHA-256 verification, resumable retry, and inherited proxy env vars (`HTTP_PROXY`/`HTTPS_PROXY`).

#### A3. Reuse Electron's Chromium for Browser, GenUI & PDF exports
- Expose Electron's bundled Chromium (Desktop Browser host & offscreen `webContents.printToPDF` / `capturePage` bridge) to the local Host so managed Browser automation (`apps/host/src/browser/`), GenUI surfaces, and thread HTML/PDF exports work on Desktop with **zero external browser dependency**.
- For standalone Host deployments without Desktop, add Windows `Program Files` / `LocalAppData` Chrome and Edge discovery paths plus clear Environment Doctor diagnostics.

#### A4. Retired `.mcpb` / `.dxt` Desktop Extension bundles
- `.mcpb` / `.dxt` desktop extension bundles were retired in favor of standard MCP servers in `Library › MCP` and `Library › Market` (powered by the Official MCP Registry, curated OAuth MCP entries, and managed `bun`/`uv` runtimes).

#### A5. In-app Environment Doctor
- Add `GET /api/system/doctor` and `POST /api/system/runtime/install` on Host to inspect runtimes, keychains, disk space, network/Relay reachability, and OS permissions.
- Render a clear status view in `Settings › System` with 1-click "Install / Repair", and intercept `ENOENT` failures from MCP servers, Skills, or Agent installers with an inline remediation CTA.

---

### Track B: Tri-platform packaging, auto-update, Win/Linux parity, and OS desktop built-ins

#### B1. Unified tri-platform installers and auto-updater
- Replace the macOS-only bundle assembly inside [bundle-computer.ts](../../../apps/desktop/scripts/bundle-computer.ts) with a shared `prepare-bundle.ts` prebuild + **`electron-builder`** configuration and CI matrix (with signing, notarization, Authenticode, and push credential placeholders wired so unsigned verifiable builds work locally and production signing activates as soon as secrets are supplied):
  - **macOS (`arm64`, `x64`):** `ramulus.icns`, Hardened Runtime, explicit `entitlements.mac.plist`, Developer ID signing, and **Apple `notarytool` notarization & stapling** → `.dmg` + `.zip`.
  - **Windows (`x64`, `arm64`):** multi-size `ramulus.ico`, per-user **NSIS installer** (no UAC admin required by default), staged `ramulus-computer.exe` + `ramulus-computer-uia.exe`, and Authenticode signing.
  - **Linux (`x64`, `arm64`):** **AppImage + `.deb` + `.rpm`** with prebuilt ABI-matched `node-pty` and `better-sqlite3` artifacts.
- Integrate **`electron-updater`** (`stable`/`beta` channels, signature verification, background download, subtle in-app update banner, graceful managed-Host handoff on restart).

#### B2. Windows and Linux parity fixes
1. **Windows SecretVault protection (`apps/host/src/security/vault.ts`):** Add native Windows DPAPI / Credential Manager master-key protection so Windows no longer falls back to plaintext hex `vault.key`.
2. **Windows runtime parity:**
   - Replace Unix-only `lsof` in `apps/desktop/src/main/browser.ts` with cross-platform Windows TCP listener/process inspection.
   - Implement Windows env/PATH enrichment in `packages/host-service/src/shell-env.ts` (including Git Bash / WSL / managed runtime discovery).
   - Enable Windows 11 `backgroundMaterial: "mica"` with graceful opaque fallback in `apps/desktop/src/main/index.ts`.
   - Complete Windows install paths in `packages/agents/src/registry.ts` (cross-platform `ramulus_managed` + vendor PowerShell recipes).
3. **OS-accurate permission guidance:** Branch `apps/host/src/extensions/computer.ts` and `ComputerWizard.tsx` by `process.platform` (macOS TCC, Windows UIPI/UIA, Linux X11/Wayland Portal).

#### B3. OS-level resident and quick-entry desktop built-ins
1. **System Tray / Menu Bar Residency (`apps/desktop/src/main/tray.ts`):** Adaptive macOS Template Icon & Win/Linux tray icon showing running/attention indicator, quick menu (Quick Entry, Open Window, Pending Approvals, Host Status, Settings, Quit), close-to-tray preference (default on), and Launch at Login (`app.setLoginItemSettings`).
2. **Global Hotkey Quick Entry Companion (`apps/desktop/src/main/quick-entry.ts`):** Configurable global shortcut (`Option+Space` on macOS, `Alt+Space` on Windows/Linux) summoning a compact Tier-4 frosted floating companion window (`--radius-dialog`) with instant chat, voice dictation, screen snap, quick model/Pet target selector, and 1-click "Continue in main window".
3. **Instant Screen / Window Capture ("Snap to Composer"):** Add region/window capture triggers in Composer and global shortcuts (backed by `ramulus-computer` / Electron `desktopCapturer`) that attach directly into the active draft.
4. **Desktop Deep Links, Single-Instance Lock, File Associations & Dock Badge:**
   - Wire `app.requestSingleInstanceLock()`, `setAsDefaultProtocolClient("ramulus")`, macOS `open-url`, Win/Linux `second-instance`, `open-file` (folders open as Workspace; files attach to active draft), and `WorkbenchPlatform.consumePendingDeepLinks`.
   - Sync aggregate `unread + needsAttention` count to `app.dock.setBadge()` / `app.setBadgeCount()`.
5. **Scoped Media Permissions & Diagnostics Export:**
   - Replace the blanket media deny in `apps/desktop/src/main/index.ts` with a scoped allowlist for trusted Workbench origin (`microphone` for voice input) plus macOS `Info.plist` usage descriptions.
   - Enable local-first Electron `crashReporter` and add `Settings › System › Export Diagnostics Bundle (.zip)` collecting `SecretRedactor`-scrubbed Desktop/Host/Supervisor/Computer logs and Doctor output.

---

### Track C: Zero-friction multi-device connectivity, native mobile app, and continuity

#### C1. Unified pairing and remote access
1. **Desktop UI One-Click QR Pairing:** Redesign `Settings › Connect Devices` using `Wizard.tsx`:
   - One-click **Allow LAN Devices** toggle (dynamic listener bind/reload without touching CLI flags) wired directly to `POST /api/pair-codes` and `HostInvitation` QR generation.
   - Pair another device by scanning the Host's QR code or opening its invitation link.
2. **Visual Remote Routing & Optional Official Managed Relay:** Persist `lanOrigin`, `tailscaleOrigin` (with automatic `tailscale status --json` detection and Tailscale Serve helper), and `relay` settings in Host storage with a dedicated `Settings › Host › Remote Access` UI (env vars remain read-only overrides), supporting both an optional official managed Relay and full self-hosted Relay configuration.
3. **Secure-Context Fallback & Sliding Grant Renewal:**
   - Bundle a pure-JS QR decoder fallback (`jsqr` / WASM ZXing) so QR camera & photo scanning work on Safari/iOS WebKit and Firefox without `BarcodeDetector`.
   - Provide a guided local HTTPS setup (Tailscale HTTPS first, plus local cert guidance) to avoid the plain-HTTP Web/H5 secure-context cliff.
   - Extend `DeviceGrant.expiresAt` on active `POST /api/host/session/rotate` calls (sliding window bounded by configurable `maxLifetime` and instant operator revocation) so phones stop silently breaking every 30 days.

#### C2. Production-ready native Mobile app (`apps/mobile`)
1. **Native Capacitor Projects & Plugins:**
   - Install and pin Capacitor 8 core and native plugins (`app`, `camera`, `filesystem`, `haptics`, `keyboard`, `local-notifications`, `network`, `preferences`, `push-notifications`, `share`, `splash-screen`, `status-bar`, barcode scanner, secure storage, biometrics, speech recognition, share target).
   - Generate and maintain `apps/mobile/ios/` and `apps/mobile/android/` projects with `ramulus://` URL schemes, Universal/App Links, permission usage strings, adaptive icons, and build/signing docs.
   - **Fix bridge fallback bugs:** Update `apps/mobile/src/main.ts`, `HostConnections.tsx`, and `Composer.tsx` so unavailable native plugins cleanly fall back to browser camera (with JS QR decode) and `<input type="file">`.
2. **APNs / FCM Background Push Notifications (Official Stateless Push Gateway + Self-Hostable):**
   - Add `device_push_tokens` table + `POST /api/devices/push-token` on Host.
   - Ship a lightweight stateless official Push Gateway (overridable with a self-hosted endpoint; production APNs/FCM secrets wired via CI/deploy placeholders). When an Agent enters `needs_approval`, `needs_answer`, `completed`, or `failed` while a paired device has no live foreground SSE stream, the Host dispatches a **zero-content-leakage redacted push alert** (short status title + `hostId`/`agentId` deep link, never raw conversation prose or code) through the gateway. Tapping wakes the app directly to the relevant approval card or result.
3. **Mobile Native Ergonomics:**
   - **Offline Send Outbox Queue:** Remove the hard offline send block in [Composer.tsx](../../../packages/workbench-ui/src/workbench/Composer.tsx) and allow composing and submitting while offline into an IndexedDB outbox ("Queued — will send when online", editable/cancellable) that auto-delivers via existing idempotent `commandId` receipts upon reconnect.
   - **OS Share Extension / Android `SEND` Intent:** Accept text, URLs, images, and PDFs shared from other mobile apps into an active conversation or Personal Space.
   - **Biometric App Lock:** Optional Face ID / Touch ID / BiometricPrompt gate protecting remote Host controls.

#### C3. Web/H5 & remote capability parity + cross-device continuity
1. **Granular Remote Capabilities (`apps/host/src/connections/scope.ts`):** Add explicit opt-in capabilities for `pet`, `plans`, `library`, `projects`, and `worktrees` with clear invitation presets ("My Phone — Full Control", "Monitor Only", "Scoped Project").
2. **Web/H5 Safe Step-Up Administration:** Allow loopback or step-up-verified Web/H5 sessions (short-lived step-up code / local operator confirmation) to manage Accounts, Agents, and Pairing without weakening cross-origin CSRF protection.
3. **Cross-Device State Sync:**
   - Persist `lastReadTurnId` on Host via `agent.markRead` so switching between phone and laptop resumes reading position.
   - Store a lightweight "Recent tabs across devices" snapshot on Host for 1-tap continuity.

---

### Track D: General-purpose built-in engine, document ingestion pipeline, and safe sandbox

#### D1. Dual-mode built-in `@ramulus/engine` (Everyday + Coding)
1. **Mode-aware prompting & environment parity (`packages/engine/src/index.ts`, `apps/host/src/host.ts`):** Support `assistantMode: "general" | "coding"` (auto-defaulting from Personal Space vs Git repo, toggleable in Composer), and inject `cliShimDir` + managed `runtimes/bin` into engine child processes just like external agents.
2. **Built-in general-purpose tools (`packages/engine/src/tools.ts`):**
   - **`web_search`:** Pluggable search tool (zero-key default provider + optional Tavily / Brave / Exa / SearXNG keys configured in Accounts).
   - **`fetch_url`:** SSRF-hardened fetcher (blocks loopback/private/link-local/metadata IPs) with Readability-to-Markdown conversion and bounded response size/timeouts.
   - **`run_python` (isolated data & document tool):** Powered by managed `uv` ephemeral/cached venvs with `pandas`, `matplotlib`, `pypdf`, `python-docx`, `openpyxl`, `python-pptx`, and `pillow` so everyday users can analyze spreadsheets, plot charts, merge PDFs, and author formatted Word/PowerPoint/Excel deliverables directly inside their workspace.
   - **`generate_image`:** Connects to configured OpenAI Images / Gemini Imagen / compatible endpoints and saves outputs as previewable attachments.
   - **Upgraded `grep_search`:** Uses bundled `rg --json` first with pure-Node fallback.
3. **Local-First Offline Voice Engine (Multi-Model STT Manager & Local TTS — No Cloud API Required):**
   - Expose unified local STT/TTS ports on Host (`apps/host/src/voice/` + `Settings › Voice & Models`):
     - **Offline-first STT (zero cloud API dependency):**
       - Zero-footprint native OS dictation on macOS, iOS, and Android.
       - Built-in local ASR runtime (`whisper.cpp` + optional ONNX/Sherpa-ONNX backend using Apple Silicon Metal/CoreML, Windows DirectML/Vulkan, and Linux Vulkan/CPU acceleration) with an in-app **Model Options & Download Manager** offering selectable tiers — e.g. **Fast & Light** (`Whisper Tiny / Base`, ~75–145 MB), **Balanced** (`Whisper Small`, ~460 MB), **High-Accuracy Multilingual** (`Whisper Large-v3-Turbo q5_0`, ~550 MB), and **CN/EN Optimized** (`SenseVoice-Small INT8`, ~230 MB) — stored under `<RAMULUS_HOME>/models/stt/` with resumable downloads, SHA-256 verification, mirror selection, and one-click delete/switch.
     - **Local-first TTS:** High-quality native OS / Web Speech read-aloud with speed and paragraph controls, plus optional downloadable local voice models (e.g. Kokoro / Piper).

#### D2. End-to-end document and media ingestion (`packages/documents`, `apps/host/src/storage/attachments.ts`)
1. **Attachment storage upgrade:** Raise file cap to **50 MB** (images 20 MB, configurable) and **preserve allowlisted sanitized file extensions** on disk (`<sha256>.pdf`, `.docx`, `.xlsx`, `.pptx`, `.csv`, `.mp3`, etc. instead of `.bin`).
2. **Deterministic Host Document Extractor (`apps/host/src/storage/document-extractor.ts`):**
   - Cache results in SQLite `attachment_extractions` keyed by `(content_sha256, extractor_version)`.
   - Extract structured text/Markdown/tables for **PDF** (page-by-page text + scanned-page image fallback), **DOCX**, **XLSX/CSV/TSV**, **PPTX** (slides + speaker notes), **Audio** (transcribed via the user's downloaded local offline STT model, with a 1-click prompt to pick/download a model if none is installed), and **ZIP** (safe manifest listing with zip-bomb caps).
3. **LLM delivery upgrade:**
   - Enable **`fileAttachment: true`** in `@ramulus/engine`: pass native PDF/document parts where supported, inject budgeted extracted text for Office/data/long docs, and expose a `read_attachment_section` tool for targeted deep reads of large files.
   - Pass real-extension paths plus compact metadata/summary hints to external Agent adapters.

#### D3. OS execution sandbox and universal non-Git turn checkpoints
1. **OS-level sandboxing (`apps/host/src/security/sandbox.ts`):**
   - Enforce workspace-root path fencing on built-in file tools (outside-workspace access requires explicit approval).
   - Wrap `run_command` and `run_python` under `ask`/`auto` modes in platform-native sandboxes: **macOS `sandbox-exec` (Seatbelt)**, **Linux `bubblewrap` (`bwrap`)**, and **Windows Job Objects + Restricted Token / path fencing**, restricting writes to workspace + temp dir and blocking reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, browser credential stores, and `<RAMULUS_HOME>/vault.*`.
2. **Universal Turn Checkpoints & 1-Click Undo (`apps/host/src/workspace/checkpoints.ts`):**
   - Generalize Ramulus's content-addressed human-edit protection and checkpoint model across all workspaces (including non-Git folders like `~/Ramulus/Personal` or Documents): capture content-addressed pre-turn file snapshots into `turn_checkpoints` before AI mutations, enabling an **"Undo AI changes from this turn"** button with human-edit conflict detection.

---

### Track E: Everyday mental model, conversational ergonomics, and UX polish

#### E1. Streamlined onboarding and Agent creation
1. **3-step Desktop Onboarding:** Condense 6–7 steps into `Welcome & Connect AI (auto-detected local Ollama/Magpie/CLI, Sign In, or API Key)` → `Look & Pet` → `Start Chatting`, deferring folder/worktree/remote pairing until invoked.
2. **New Agent:** The [new conversation page](../../../packages/workbench-ui/src/workbench/NewAgent.tsx) shows Suite, Profile, and Permission controls in every workspace, alongside the workspace target and native session import.

#### E2. Everyday conversational ergonomics and interactive Artifacts
1. **Edit & Resend on any turn:** Built on Ramulus's existing `agent.fork` and turn-truncation machinery with an inline `< 1 / 2 >` branch switcher so rewriting never destroys history.
2. **Voice STT, Screen Snap & TTS Read-Aloud:** Inline mic dictation and screen-capture buttons in Composer; read-aloud playback control (pause/speed) on assistant messages.
3. **Rich-Text Copy & Thread Export:** Copy writes `text/html` + `text/plain` `ClipboardItem` (with secondary "Copy Markdown") so pasting into Word/Notion/Notes keeps formatting; thread menu adds Export (`.md`, standalone `.html`, `.pdf`, `.json`).
4. **Interactive GenUI & React/JSX Artifacts:**
   - Render live interactive GenUI cards (`ramulus-genui`) and sandboxed offline React/JSX interactive component previews inside [InlineHtmlCard.tsx](../../../packages/workbench-ui/src/workbench/rich/InlineHtmlCard.tsx) within [Conversation.tsx](../../../packages/workbench-ui/src/workbench/Conversation.tsx).

#### E3. Human-readable approvals and rate-limit recovery
1. **Structured Approval Cards (`packages/core/src/approval.ts`, `Thread.tsx`, `packages/agents/src/*`):** Map raw ACP JSON and Codex shell commands into risk-tiered cards (`Read` / `Modify Files` / `Run Command` / `External or High-Risk`), plain-language summary, file diff preview, and collapsible "Technical details".
2. **Rate-Limit Turn Recovery (`packages/agents/src/internal/errors.ts`, `Thread.tsx`):** Classify `rate_limited` turn failures with `retryAfterSec`, rendering a calm countdown auto-retry card plus "Retry now" and "Switch model/provider" actions.

---

### Track F: Global search (`History`), usage analytics, placeholders, and i18n hygiene

#### F1. Global conversation FTS5 search and real `History` destination
- Add `items_fts` (SQLite FTS5 `trigram`) indexing user messages, assistant prose, tool summaries, and attachment names alongside rebuild support and `GET /api/search/global`.
- Replace the disabled placeholder in [history.tsx](../../../packages/workbench-ui/src/destinations/history.tsx) with a live full-text History & Search hub (highlighted turn snippets jumping straight to that turn, date/executor/project/star filters, batch archive/export) and surface message hits in `⌘K` Command Palette.

#### F2. Import/Export/Backup, Usage Dashboard, placeholder cleanup, and i18n enforcement
1. **Import & Backup:** Importers for ChatGPT (`conversations.json`) and Claude official exports; encrypted `.ramulus-backup` export/restore in `Settings › Data` with optional WebDAV/local folder backup.
2. **Usage & Cost Dashboard (`Settings › Usage`):** Aggregate existing `turn_usage` rows into daily/monthly token, cache-savings, and USD charts by Executor, Model, and Project with optional budget alerts.
3. **Retire All Placeholders & Add Help Surfaces:**
   - Retire the standalone `Extensions` rail destination, `.mcpb`/`.dxt` desktop bundles, and the separate Connector abstraction — converging curated OAuth MCP servers (GitHub, Notion, Linear, Slack, Figma, Sentry, Google Drive, Google Calendar) directly into `Library › Market` / `Library › MCP` and `Pet › Market`, while keeping `Library › Plugins` for Claude Code / Codex / Pi native plugin bundles; remove dead `tab.context` `LaterPlaceholder`.
   - Bind Shortcuts Cheatsheet to both `?` (outside text inputs) and `⌘/`; add About, Changelog, Help Guide, and Export Diagnostics entries.
4. **Zero Hardcoded Chinese in English Mode:** Migrate ~230+ hardcoded Chinese lines in `workbench-ui` and convert Host/Adapter user-facing strings (default Personal Space names, Market descriptions, local service labels, approval copy) into locale-neutral keys rendered via `@ramulus/i18n`. Add a static check in `pnpm check` preventing regressions outside catalog files.

---

## Wave-by-wave execution plan

| Wave | Focus | Gaps closed | Key deliverables | Exit gate |
| :-: | :--- | :--- | :--- | :--- |
| **Wave 1** | **Clean-machine foundation & Managed Runtimes** | G1, G2, G3, G8 (partial) | Fix 4 `ELECTRON_RUN_AS_NODE` breaks; bundle core runtimes directly in installers (`bun`/`uv`/`rg` + portable Windows `git`) + on-demand `ffmpeg` + Environment Doctor; reuse Electron Chromium for Browser & PDF export; fix Windows Vault DPAPI, `lsof`, and `shell-env` | On clean macOS & Windows VMs with zero system Node/Python/Git: managed Host, CLI shim, built-in engine, `npx`/`uvx` MCP, Git Skills, and Browser/PDF export all pass end to end |
| **Wave 2** | **General-purpose engine, doc pipeline & safety undo** | G4, G5, G12 | 50 MB extension-preserving attachments + PDF/DOCX/XLSX/PPTX/CSV extraction cache; dual-mode engine + `fileAttachment: true` + zero-key default `web_search` + `fetch_url` + managed `uv` `run_python`; OS sandbox (Seatbelt/bwrap/JobObject); universal non-Git Turn Checkpoints | With zero external CLIs installed: drop real PDF + XLSX, analyze, web-verify, generate chart/document; undo non-Git edits in 1 click; verify sandbox blocks `~/.ssh` & vault reads |
| **Wave 3** | **Tri-platform packaging, auto-update & OS quick entry** | G7, G8 (full), G10 | `electron-builder` installers (macOS DMG, Win NSIS, Linux AppImage/deb with signing/notarization CI secret placeholders) + `electron-updater`; Tray/menu bar, close-to-tray, launch at login; Global Quick Entry window; Composer screen snap; Desktop `ramulus://` deep links, single-instance lock, Dock badge; diagnostics bundle | Tri-platform builds produce installable artifacts; Tray, Quick Entry, screen snap, deep link, and diagnostics export verified live on Desktop |
| **Wave 4** | **Zero-friction multi-device & native Mobile app** | G6, G9, G11 | Desktop UI 1-click QR pairing + visual remote route config (with optional official managed Relay & self-hosted) + sliding `DeviceGrant` renewal; real Capacitor `ios/` & `android/` projects + plugins; fix QR/media fallback bugs; **official stateless Push Gateway + APNs/FCM redacted push (credential placeholders)**; offline send outbox; Share Extension & biometrics; remote scope parity & cross-device read positions | Native mobile build pairs over LAN by QR code; backgrounded/locked phone receives push alert for approval/completion and deep-links to Agent; offline messages queue and auto-send on reconnect |
| **Wave 5** | **Everyday UX, local voice, search & polish** | G13, G14, G15 | 3-step onboarding; edit/resend, **local multi-model offline STT download manager & local TTS**, rich-text copy, thread export, GenUI & React Artifact preview; human-readable approvals & rate-limit recovery; `items_fts` + live `History`; **unified Library MCP Marketplace (retiring standalone `Extensions`/Connectors/`.mcpb`)**; Usage dashboard + import/backup + i18n zero-leak check | Full consumer end-to-end journey passes across `zh-CN` and `en` on Desktop, Tablet, and Phone viewports in light and dark themes |

---

## Verification and evidence boundaries

Every wave must satisfy [Verification](../engineering/verification.md) and `ramulus-acceptance` before completion is claimed:

1. **Clean-environment acceptance (T5):** Waves 1 and 3 must be verified inside isolated clean VMs/containers with no system Node, Python, Git, or external Agent CLIs installed, proving zero `ENOENT` failures, zero stray Electron GUI spawns, and real OS keychain/DPAPI protection.
2. **Real end-to-end & native device evidence (T4/T5):** Wave 2 requires real PDF/DOCX/XLSX attachments against live providers; Wave 4 requires real macOS + iOS/Android device or simulator runs covering QR pairing, background push wakeups, and offline queue delivery.
3. **Multi-viewport & multi-theme visual inspection (T3):** Inspect rendered screenshots across `1440×900`, `820×1180`, and `390×844` in light and dark themes for all new and updated UI surfaces (3-step onboarding, New Agent page, Quick Entry companion, Environment Doctor, human-readable approval cards, History search hub, Library › Market / MCP, Browser / Computer / GenUI surfaces, and Usage dashboard), verifying concentric geometry, 4-tier glass degradation, and `prefers-reduced-motion`.
4. **Security boundary verification:** Confirm sandbox blocks `~/.ssh` and `<RAMULUS_HOME>/vault.enc`, confirm diagnostics exports and push payloads contain zero secrets or raw conversation prose, and confirm Web/H5 step-up actions remain CSRF-safe.

---

## Locked product and engineering decisions

All six scoping decisions are confirmed by the owner and govern implementation across Waves 1–5:

| # | Decision area | Locked direction |
| :-: | :--- | :--- |
| **D1** | **Push Gateway & optional managed Relay** | **Included in scope:** Provide a lightweight stateless official Push Gateway (forwarding redacted wake signals for iOS APNs / Android FCM) and an optional managed Relay, while keeping full self-hosted deployment and custom endpoint configuration. |
| **D2** | **Managed runtime bundling** | **Bundled inside installers:** Embed core single binaries (`bun`, `uv`/`uvx`, `rg`, plus portable Windows `git`) directly inside the desktop installers for offline zero-wait startup; lazy-download `ffmpeg`, Python packages, and local voice model weights with mirror support. |
| **D3** | **Default built-in `web_search`** | **Zero-key default enabled:** Ship a zero-API-key default search fallback out of the box, with optional upgrades to Tavily, Brave, Exa, or SearXNG in `Settings › Accounts`. |
| **D4** | **Offline local STT** | **Local-first, no cloud API dependency:** Combine native OS dictation with a built-in local ASR runtime (`whisper.cpp` / ONNX) and an in-app multi-model download/switch/delete manager offering speed, balanced, high-accuracy, and CN/EN-optimized local model tiers. |
| **D5** | **`Extensions` rail destination** | **Converged into `Library` (retired):** Remove the top-level `Extensions` (`Plugins`) rail tab, `.mcpb`/`.dxt` desktop bundles, and the separate Connector abstraction; manage all OAuth and stdio MCP servers directly in `Library › Market` / `Library › MCP` and `Pet › Market`, while keeping `Library › Plugins` for Claude Code / Codex / Pi plugin bundles. |
| **D6** | **Signing, notarization & store push secrets** | **CI secret placeholders:** Wire full signing, Apple notarization, Windows Authenticode, mobile build, and APNs/FCM pipelines with secret placeholders; builds without production secrets emit locally verifiable unsigned artifacts and activate release publishing as soon as credentials are populated. |

## Open questions

None blocking implementation at this time; any new scope or trade-off questions discovered during execution will be recorded here for owner approval.
