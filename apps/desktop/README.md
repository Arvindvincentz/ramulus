# @ramulus/desktop

[简体中文](README.zh-CN.md) · [Releases and app updates](../../docs/en/engineering/releases.md)

Desktop ships license and copyright notices in `Resources/legal/` (`resources/legal/` on Windows and Linux). Release installers include uv, uvx and ripgrep. Use an existing Bun or Git installation, or install Bun and Windows MinGit on demand through runtime management. Initial downloads require a network connection.

Native media and attachment I/O (`src/main/file-io.ts`) exposes trusted-renderer-only `saveFile`, `copyFile`, `copyImage`, and `revealPath` bridges: saving defaults to atomic deduplicated writes into OS Downloads (with an actionable Reveal toast) and supports **Save as…** via native dialogs, copying local files and attachments writes OS file pasteboard references (`text/uri-list` → macOS `NSFilenamesPboardType` / Windows `CF_HDROP`) plus composite PNG bitmaps for images, local workspace files bypass HTTP/renderer memory via verified `realpath` containment, remote direct Hosts stream strictly from allowlisted `/media-stream/` tickets, and **Reveal in file manager** works for registered local workspace files, Companion workspace files, and session-saved downloads while blocking symlink escapes and untrusted paths.

The embedded browser keeps a weak reference to the selected node in the owned guest's isolated world. The capture dock reads live bounds there, and the Desktop clipboard bridge writes captured text directly from the trusted Workbench renderer without transferring focus.

Ramulus Desktop runs on Electron.

### Passkey sign-in

The embedded browser uses [Electron WebAuthn](https://www.electronjs.org/docs/latest/api/app/#appconfigurewebauthnoptions-macos). When Electron requests an account or authenticator choice, the main process shows a native dialog for the focused browser tab and checks its frame again before returning the choice. Cancel is the default. Credential IDs stay out of the Workbench.

On macOS, development runs and ordinary local builds leave platform authenticators disabled. For a provisioned build, embed the matching profile at `Contents/embedded.provisionprofile` and sign the main app with `com.apple.application-identifier` set to `<TEAM_ID>.dev.ramulus.desktop`. The main process reads the signed entitlements before opening the first window.

- For device-bound Touch ID, authorize `<TEAM_ID>.dev.ramulus.desktop.webauthn` in `keychain-access-groups`. Each Electron partition has its own credentials.
- For system passkeys, provision `webcredentials:<domain>` in Associated Domains and list the app ID in that site's Apple App Site Association file. This covers associated relying parties only. Access as a browser for other sites requires separate [Apple authorization](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.web-browser.public-key-credential). System credential providers can share passkeys across partitions.

On secure pages on macOS, an isolated listener can recognize a trusted click on a labeled passkey control. Only the guest ID reaches the Workbench. The listener leaves the site's credential calls and form values alone. Use **Browser menu → Passkey sign-in** for unrecognized controls or embedded frames. [Sign-in options](../../docs/en/architecture/browser.md#passkey-sign-in)

### Browser pages and profiles

The main process keeps named login windows, POST targets and script-created blank windows in the opener’s sandboxed session. A focused tab can have one child window. Its title follows the current origin. Regular web links open in Workbench tabs. The native page menu operates on the originating page, and macOS users can open Passwords from an editable field when the app is installed. Ramulus does not extract credentials or supply password autofill.

Site decisions live in private per-profile files under `browser-permissions/`. File access asks for the requested path each time. Standard upload fields and file drop targets use Chromium’s native handling. Downloads use Electron’s save dialog. Only the main process holds download paths, retry URLs and native handles. The manager keeps recent transfers for the current run. Clearing records leaves downloaded files on disk.

### Desktop integration

Desktop attempts to register `CommandOrControl+Shift+Space` for Live. If available, this shortcut opens the Guide target picker or focuses the active capsule's text field. The shortcut never selects a screen or starts the microphone. Capsule presentation uses an inactive window. Explicit text entry temporarily enables focus. Submission, dismissal, blur and stop relinquish it. Typed instructions and microphone actions go only to the owning Workbench renderer for the current run. The emergency shortcut remains independent.

During sharing, click the prompt to type or the microphone to speak. If the session needs an Agent, click **Choose an Agent** to return to the matching Workbench pane. The context line under the prompt shows the mode and shared window. Click it for Guide, Act or Move to Background. The menu opens above the capsule, or below it near the top edge of the screen. The prompt, window name and Stop button stay in place. While typing, press Esc to close the menu and return to your draft. A confirmed stop briefly shows the result. If confirmation is missing, the retry action stays available.

The capsule starts near the bottom of the display and tries to avoid a local shared window. Drag its grip to move it. The capsule and its menu follow the active palette and the light or dark **Translucency** setting. Their tint keeps controls legible over other windows. Zero translucency and Reduce Transparency use solid fills.

Submitting text waits for a matching receipt from the owning Workbench. A newer edit survives an earlier acknowledgement. If delivery is uncertain, return to Workbench to check it. The draft and pending receipt belong to the current Live run.

![Live capsule showing a shared sample window in Guide mode with the microphone muted](docs/live-capsule.png)

The capsule stops only its displayed session. The separate global emergency shortcut stops all open sessions on the local Host, including background sessions. The main process dispatches both actions even if the Workbench cannot respond. It checks the current device grant for paired sessions and never redirects a failed stop to another Host.

The desktop client uses `@ramulus/workbench-ui`. Only its own renderer's main frame can invoke the preload bridge. Sandboxed GenUI and scripted HTML preview iframes are served over a dedicated main-process `ramulus-sandbox://frame/<token>` custom protocol (`src/main/sandbox-frame.ts`) with unguessable 192-bit tokens, bounded LRU memory, active-token `will-frame-navigate` allowlisting, and a non-bypassable ceiling CSP (`connect-src 'none'; object-src 'none'; frame-src 'none'`) so untrusted preview scripts and `<base href>` work in packaged builds without weakening the main renderer's strict `script-src 'self'; base-uri 'none'` CSP. The bridge provides a local Host connection, narrow local service management operations, the system folder picker, Finder reveal for registered local Workspace directories, HTTP(S) links, allowlisted macOS Privacy & Notification settings panes (`microphone` / `camera` / `screen_recording` / `accessibility` / `full_disk_access` / `automation` / `local_network` / `notifications`) via the `systemPermissions` inspection/request/LAN-probe bridge (`src/main/system-permissions.ts`), paired with an embedded native SwiftUI/AppKit floating drag-to-authorize helper (`native/macos/permission-guide/main.swift`, `src/main/permission-guide.ts`, built on macOS via `scripts/build-permission-guide.ts` and signed as `dev.ramulus.desktop.permission-guide`) that docks beneath macOS System Settings for Accessibility, Screen Recording, and Full Disk Access without requiring prior OS grants, plus embedded Computer daemon management and refresh (`refreshComputerRuntime`, `src/main/computer.ts`) and clean app relaunch, bilingual (`en` / `zh-CN`) native chrome across the Application Menu (`src/main/menu.ts`, keeping `⌘W`/`⌘R`/`⌘+`/`⌘-`/`⌘0` under Workbench ownership without hijacking custom bindings), multi-DPI adaptive tray icons (`ramulus-tray*-template.png` / `@2x.png` on macOS, light/dark adaptive icons + Taskbar `setOverlayIcon` / `flashFrame` on Windows, AppIndicator menu on Linux) paired with a left-click Tier-4 frosted glass Tray Popover (`src/main/tray-panel.ts`), right-click localized native context menu (`src/main/tray.ts`), floating Quick Entry companion window (`src/main/quick-entry.ts`), native dialogs, and updater status (pre-resolved in the main process via `app.getPreferredSystemLanguages()` / `app.getLocale()`, synced live with the Workbench locale, and backed by localized macOS permission usage descriptions in `build/en.lproj/InfoPlist.strings` and `build/zh-Hans.lproj/InfoPlist.strings`), native display scaling via `webFrame.setZoomFactor` paired with main-process macOS traffic-light re-centering (`ramulus:set-window-zoom`, pre-applied on boot before mount), persisted multi-display window bounds (`src/main/window-bounds.ts`), native system notifications with tag deduplication, urgent attention bounce/flash, and click-to-focus Agent/Companion/Plans deep-linking, and a hardened embedded Browser controller (`src/main/browser.ts`) that locks down sandboxed `<webview>` guests (`persist:ramulus-browser-*` partitions, stripped guest preloads, no Node access, owned-guest IPC checks, and controlled non-editing shortcut forwarding back to the Workbench) for live page capture, isolated-world element inspection, appearance emulation, cookie/extension management, and local server discovery.

Run `pnpm dev` from the repository root (enables in-process L1 HTTP/command hot-swap on the dev-managed Host). For full L1 + L2 Host auto-reload alongside Desktop, run `pnpm dev:all` (or `pnpm dev:all --takeover` to replace an idle managed Host).

The left-click Tray Popover follows the current translucency (default `30%`) with native macOS `under-window` vibrancy. At `0%` or with reduced transparency it uses solid palette colors. It syncs all six Workbench palettes and Light/Dark appearance, and renders bundled Workbench executor artwork, living status indicators, relative timestamps, and project context without network access. On macOS, the menu bar icon stays the pure Ramulus silhouette while idle or running and only adds a refined attention dot when items require user action (or dims when offline).

Desktop mounts independently of the local Host. Packaged Desktop runs the supervisor and managed Host with Electron’s bundled Node. Shell tools and external Agents keep the user's PATH. Desktop exit leaves the managed Host running. Settings offers review, confirmation, and original operation lookup. A deliberate stop suppresses future automatic startup until an explicit start succeeds. A separately started Host is available to the Workbench as an external instance.

In Settings → Host & connections, a packaged Desktop can [update its managed Host independently](../../docs/en/architecture/host-continuity.md#independent-host-updates). The supervisor uses Electron’s bundled Node to check and run a compatible native Host from the private service directory. The signed application and its renderer stay in place. Earlier Desktop builds need a one-time signed upgrade to support this path.

On macOS, Desktop checks the managed supervisor’s login session at startup and on system resume or screen unlock. When the session has expired, Desktop waits for active and queued Agents and background jobs to finish before replacing the supervisor and Host. Wake checks run even when automatic build upgrades are disabled and respect a deliberate Host stop.

With **Keep running in menu bar / tray on close** enabled (the default), closing the main window or choosing **Close Workbench** (`⌘Q` on macOS, `Ctrl+Q` on Windows and Linux) releases the Workbench renderer. The native tray menu stays available to reopen the Workbench, Settings, or Quick Entry. Live activity counts and desktop notifications resume when the Workbench reopens. **Quit Ramulus Desktop** exits the tray and Desktop process. To stop the managed Host, use its service controls in Settings.

For a different port, set `RAMULUS_HOST_URL` to the matching loopback HTTP origin. Set `RAMULUS_HOME` to the same home as the Host when reusing a running instance. Desktop authenticates the loopback listener before requesting Host data with the local operator credential.

The local Host service owns Desktop and CLI pairing records. Desktop reads the shared connections on startup and revalidates them when the window returns to focus. New pairings connect immediately. Replacing a pairing preserves its connection switch, alias, and an available preferred route.

Managed Host listens on loopback by default. Set `RAMULUS_HOST_LISTEN=0.0.0.0` with an IPv4 local origin, or `RAMULUS_HOST_LISTEN=::` with an IPv6 local origin, to listen on local network interfaces. Configure advertised HTTPS LAN or Tailscale origins separately on the Host.

The account menu and Settings › General use the main window's native full-screen control. The shared Workbench follows native enter and leave events, including changes initiated from the system menu.

An installed build must provide the Node-compatible Host entry through `RAMULUS_HOST_ENTRY` when it is not available at the repository-relative location.

The packaged CLI keeps its `cli/main.mjs` entry together with its `cli/chunks/` modules under Desktop resources. The Host-managed shim points to the entry.

## Software updates

In **Settings › About & Updates**, **Check for updates** only looks for a release, even during a seven-day pause or in Automatic mode. Review the version, notes and package size when available, then choose **Download**. Save edited files before restarting. The managed Host stays up when Desktop exits and upgrades separately when idle.

New profiles default to **Notify me**. Desktop checks in the background and offers the update immediately. **Automatic** downloads releases found by scheduled checks and installs on quit. **Manual** only checks on request. Existing saved modes are respected. **Later** silences the reminder for that channel, version and urgency and prevents installation on quit. The release remains available in Settings. The tray opens the same page.

A first background check can run one minute after launch. Successful checks are normally four hours apart on Stable and two hours apart on Beta. A failed check retries after 15 minutes. A pending release is checked again on launch. Checking a release manually keeps its download under your control on subsequent polls.

Vite bundles the Desktop dependencies into `out/`. Before packaging, the electron-builder hook checks the entries and their imports, then skips copying the workspace dependency tree into `app.asar`. The Host loads its native modules from `resources/host/node_modules`.

Packaged Host resources include the supervisor and the WAL checkpoint worker. The Host build manifest fingerprints both entries, and the checkpoint worker loads the SQLite addon staged with the Host.

The [release workflow](../../docs/en/engineering/releases.md) stamps a proposed `vMAJOR.MINOR.PATCH` or `vMAJOR.MINOR.PATCH-beta.N` into Desktop, the bundled Host and CLI, and Web. Prefix the one-line summary with `[important] ` for a high-impact update. Candidates require signed and notarized macOS builds. Windows signing is optional. Check the release notes for the installer’s signing status. After maintainer approval the workflow creates the annotated tag and publishes the verified files. Mac updates use a ZIP for each architecture. The signed DMG has its own notarization ticket. Finder displays the app and an Applications link over [scalable artwork](build/dmg-background.svg) rendered at 1× and 2× during packaging. Linux app updates use AppImage. Upgrade DEB and RPM installations through the package manager.

### Local macOS previews

Build with `pnpm --filter @ramulus/desktop package:local`, then run `pnpm --filter @ramulus/desktop launch:local --home <isolated-directory> --port 14317`. Reuse that directory and bundle output across builds. The launcher uses LaunchServices, verifies the Desktop executable and authenticates the loopback Host using the isolated home's credentials. It checks the running Computer driver for Accessibility and Screen Recording. The preview uses the Host name as its window title so you can distinguish it from the installed app when sharing a window. It skips automatic update checks, URL handler registration and login item changes. It leaves Live model credentials separate unless you explicitly request `--inherit-live-creds`. Use `--dry-run` to inspect the launch arguments.

If you need a local signing certificate, run `pnpm --filter @ramulus/desktop setup:mac-cert` once. Packaging honors `APPLE_SIGNING_IDENTITY` or `CSC_NAME` first and supports an explicit `APPLE_TEAM_ID`. Otherwise a rebuild keeps the previous output's exact trusted `Ramulus Local` certificate when available. For a new output it prefers the installed app's matching Developer ID Application certificate with Hardened Runtime, then `Ramulus Local`, then ad hoc. Ad hoc signatures can change with every build.

macOS decides whether an existing grant applies to the app’s [signing identity](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/). Keep one identity when switching between the installed app and previews. If Live reports missing permissions, grant them to the intended app in System Settings → Privacy & Security, then return to Live for an automatic recheck. The launcher never resets permissions.

The `systemPermissions` bridge uses short-lived probes for Accessibility, Screen Recording and Full Disk Access. It tracks signing and version changes, checks for mDNS replies from LAN peers and offers an explicit reset for supported permissions on the packaged app.

Electron stores its profile and session data in the `desktop` directory under `RAMULUS_HOME` (`~/.ramulus` by default). For an isolated trial, set `RAMULUS_HOME` to a directory owned by that trial (which also isolates user spaces under `<RAMULUS_HOME>/spaces`; pass `RAMULUS_SPACES_DIR` or `RAMULUS_PERSONAL_DIR` only when overriding their location separately).

On macOS, the main window defaults to `30%` translucency in both appearances with a `10%` stage. The live desktop shows through by default. Four optional ambient tints add soft gradients. Settings › Appearance › Ambient backdrop › Photo blends one device-local image over the desktop. Its opacity and blur are independent of window and stage translucency. Removing it restores the live desktop. Nonzero frame or stage translucency enables native `sidebar` vibrancy through `ramulus:set-translucency`. The material stays stable across focus changes with `visualEffectState: "active"`. The renderer tints the frame and stage independently and skips CSS backdrop blur on overlays. When both sliders return to `0%` or macOS Reduce Transparency is enabled, `setVibrancy(null)` restores a solid palette canvas that persists across launches. Visible windows keep animating when focus moves elsewhere. The main process sends `ramulus:window-activity` on hide or minimize to pause animations and throttle clocks, and on show or restore to resume them. The Desktop Browser Live Bridge (`src/main/browser-bridge.ts`) launches offscreen automation `BrowserWindow`s with `backgroundThrottling: true`, unthrottling only during active commands with a 1.5s trailing cooldown and capping idle pools at 3 windows / 3 minutes.

- Main entry: `src/main/index.ts`
- Workspace dependencies: `@ramulus/core`, `@ramulus/client`, `@ramulus/host-service`, `@ramulus/workbench-ui`, `@ramulus/i18n`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)

## Linux containers and Android UserLAnd

The native Desktop requires a Linux environment that can start Chromium's process sandbox. If startup exits with a zygote error or `SIGTRAP`, run the matching stock Electron executable with `--version` in the same session. If it also fails, the runtime cannot start before Ramulus loads. Keep the sandbox enabled. In this environment, use [the standalone Host and Web Workbench](../host/README.md#run-from-the-repository). The Host can also start [the standalone Linux Computer daemon](../../docs/en/architecture/computer-control.md#runtime-ownership-and-os-permissions) in a graphical session.
