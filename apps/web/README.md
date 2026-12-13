# @ramulus/web

[简体中文](README.zh-CN.md) · [Releases and app updates](../../docs/en/engineering/releases.md)

The production build writes project licenses, brand terms, third-party notices and dependency and font grants to `dist/legal/`. Preserve this directory when deploying and check that `/legal/dependencies.txt` returns the original text.

A same-origin `/pair#…` launch waits for the cookie exchange before starting observation. It skips saved-target prefetch and previous cache hints. Each pairing link opens a fresh projection and SSE namespace. Only a successful exchange publishes that namespace for future visits. The key contains no pairing code. Remote Relay and conversation views load on demand. The build records extra dependencies for offline installation separately from first-load modules.

Browser Web/H5 build of the shared Workbench.

One build: desktop browsers get Web, phone browsers get H5. No native privileges. See [Clients](../../docs/en/architecture/clients.md).

Supports two automatic boot modes:
- **Same-origin Host mode**: when served directly by the Host (`/` or `/pair#<code>`), connects to that Host over same-origin HTTP/SSE.
- **Zero-install Remote Relay mode**: when served by `@ramulus/relay` (`<meta name="ramulus-web-mode" content="remote">`), built with `VITE_RAMULUS_WEB_MODE=remote`, or opened via a universal invite URL (`/invite#<payload>`), mounts `createHostDirectoryStore` + `defaultRouteFetch` (`@ramulus/relay-transport`) in the browser and communicates end-to-end encrypted over LAN, Tailscale, or Relay without installing Tailscale or a native mobile app. The empty Workbench offers PWA installation, account sign-in, a local npm command on computers, pairing, Desktop download and a demo. The demo loads fixtures on demand and stores sample data in memory.

For hot reload, run `pnpm dev:web` alongside `pnpm host` or `pnpm dev:host` (or `pnpm accept:env up` for an isolated test-port stack). Set `RAMULUS_HOST_URL` and `RAMULUS_HOME` on the Web server to match a Host using a custom port or home. The Vite development proxy authenticates local, same-origin HTTP, SSE, and WebSocket requests with the Host token, and honors `RAMULUS_ACCEPT_FAULT_FILE` in dev mode for live weak-network/offline/SSE/WebSocket fault injection (`pnpm accept:env fault`). When a Host replacement interrupts an SSE response, the proxy closes the browser stream so the client can reconnect immediately. In Vite dev mode and `fixtures.html` only (`import.meta.env.DEV`), URL query parameters `?skipOnboarding=1&appearance=light|dark|system&locale=zh-CN|en|system&palette=...` pre-seed client display preferences before first paint; production builds ignore them completely.

Open the account menu or **Settings › General** to switch full screen or install Ramulus. Full-screen controls follow browser fullscreen change events. Installation uses the browser's prompt when available, with instructions for the browser menu on other devices. On a plain HTTP remote address, Ramulus offers a one-time per-device HTTPS setup dialog (dismissed permanently on that device once rejected until reopened manually from **Settings › General**), listing configured or Tailscale Serve HTTPS addresses and plain LAN HTTP fallback. Pair once at the HTTPS origin before installing. [Host HTTPS setup](../host/README.md#device-access)

In builds with `pwa`, the [npm launcher](../../scripts/npm/README.md#install-the-workbench-as-a-pwa) commands `pwa` and `web --pair` open `/?shortcut=install` or `/pair?shortcut=install#<code>` on the local Host. The Workbench consumes the shortcut once and opens the install control in General settings. A click requests the browser prompt. This visit leaves first-run onboarding available for the next normal launch.

On a top-level loopback page, choosing **Connect to ramulus.app** and confirming creates a single-use device invitation. Only the current loopback route is retained in the official `/invite#…` link. The remote page reviews the Host and the read/operate grant for all workspaces. Browser session credentials stay on their original origin. An empty page where the user copied the command watches for up to ten minutes. Once the same browser profile commits the device grant, that page loads the saved connection in place without registering again. The two origins have independent installations and sessions.

Run `pnpm --filter @ramulus/web test` for the browser client suites. Workspace verification and CI run the declared `test` script. Use [isolated acceptance](../../docs/en/engineering/verification.md#full-chain-verification) for browser behavior and real Host connections.

Run `pnpm start:web` to check the built client and browser pairing on the Host. To build the synthetic fixture page, run `pnpm --filter @ramulus/web build:fixtures`. It writes `dist-fixtures/`, which you can serve explicitly with `RAMULUS_WEB_DIST` set to its absolute path.

Production HTML preloads core modules and the selected locale. On an ordinary same-origin visit it starts one speculative snapshot read with a 30 s deadline where supported. The stored validator must match both the query and the current pairing scope. Remote pages, shares, pairing, invitations and URLs with fragments skip that read.

The service worker checks the exact build marker on the HTML. It installs the entry and offline dependencies for the remote shell and existing conversations in batches of six, reusing identical hashed assets from the previous cache. A failed install discards the incomplete cache. The worker serves cached root navigations while checking for an update in the background. The active locale and the editor and new Agent modules with their static dependencies can warm after activation when data saver is off. Other lazy chunks cache on first use. API, pairing and invitation requests bypass the worker.

The new worker activates after the old tabs close or when a user selects Refresh. Only the tab requesting activation reloads. The worker keeps the previous shell cache available for already-cached hashed JS and CSS while other tabs finish using the earlier build.

The update card reads the waiting worker’s release version, optional summary and importance directly. Tagged builds link to their GitHub release and unversioned builds link to the release list. Later hides that build across tabs while Settings › About & updates keeps the refresh action. The page also checks for new workers every 12 hours while visible and online. Users can check manually from Settings. Activation times out after ten seconds and the user can retry.

- Entry: `src/main.tsx`. Before mounting, it consumes PWA `manifest.webmanifest` app shortcuts (`/?shortcut=new|pet|attention`) and Web Share Target intents (`/?share_title|text|url=...`), enables multi-tab shared SSE (`sharedSseKey` / `sharedSse: true`), starts `store.start()` and prefetches the saved active Agent or Pet conversation (via `readSavedActiveTarget`) in parallel with lazy locale hydration (`resolveSavedLocale` + `loadCatalog` from `@ramulus/i18n/runtime`, reading `ramulus.workbench.remote.v1` in Remote Relay mode or `ramulus.workbench.v1` in Same-origin Host mode) so first paint and message loading overlap with zero flash. In Remote Relay mode (`src/remote-shell.ts`), browser `navigator.connection` network hints forward into `store.directory.setNetworkType()`; on non-loopback origins and Remote Relay sessions, hiding the tab for 25 seconds triggers soft `store.suspend()` and returning to foreground immediately calls `store.resume()` to avoid half-open mobile SSE stalls. The document paints the palette-matched branch while modules load, fades on the first Workbench commit, and offers reload if startup fails.
- Workspace dependencies: `@ramulus/core`, `@ramulus/client`, `@ramulus/workbench-ui`, `@ramulus/i18n`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
