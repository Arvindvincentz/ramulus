[简体中文](README.zh-CN.md)

# Ramulus for npm

With Node.js 24.x (24.22.2 or later) and `tar`, run [Ramulus on npm](https://www.npmjs.com/package/ramulus-ai) to open the local Workbench in your browser. Use `@beta` only if you want prerelease builds. The package named `ramulus` belongs to a different project. Add `--help` to inspect the commands first.

```sh
npx --yes --ignore-scripts ramulus-ai
```

One npm package covers the Workbench and server. For a persistent command, run `npm install -g --ignore-scripts ramulus-ai`. Desktop includes its own CLI.

## Install the Workbench as a PWA

The installed web app opens the Workbench in its own window. Projects, terminals and Agents run on the local Host. You can also use the CLI. For the native tray or embedded browser, install [Desktop](https://github.com/ramulus-ai/ramulus/releases) separately.

Choose **Settings → General → Install Ramulus** in the Workbench and confirm in the browser. Keep the terminal open while the Host runs in the foreground.

For background operation, stop the foreground Host with Ctrl+C and run the command below. With a global install you can also run `ramulus-ai pwa`.

```sh
npx --yes --ignore-scripts ramulus-ai pwa
```

1. Check the displayed Host directory and address. Type `y` to start the background Host. Pressing Enter cancels. The launcher reuses an existing verified standalone Host and leaves Desktop alone. If it reports a foreground Host, keep that Host's terminal open or stop it and repeat the command.
2. After pairing, select **Install** in the Workbench. If the browser handles installation through its menu, use [Chrome's install command](https://support.google.com/chrome/answer/9658361) or [Safari → File → Add to Dock](https://support.apple.com/104996) on macOS 14 or later. Browser confirmation is required. Keep pairing links private.
3. Once the background Host is ready you can close the terminal. Open Ramulus from its app icon. The icon needs a running Host. No login item is added. Run `ramulus-ai pwa` again after a reboot. For a new browser profile or an expired session, run `ramulus-ai pwa --pair` in the same environment.

The default standalone origin is `http://127.0.0.1:14317`. If Desktop is also installed, use `ramulus-ai --port 14317 project list` to target the PWA's Host explicitly. For another profile, put the same port before every command, for example `ramulus-ai --port 15317 pwa`. Changing the port changes both the default profile and the installed app's origin. Use the same browser profile and port on later visits.

Use `ramulus-ai service status` to check the Host. Review `ramulus-ai service stop` or `ramulus-ai service start` and confirm with `ramulus-ai service apply ID`. An explicit stop is respected until you start it again. If the result is unclear, use `ramulus-ai service original ID` before retrying. Removing the app in the browser leaves the Host and its data in place.

## Connect this computer from ramulus.app

Open [ramulus.app](https://ramulus.app) on your computer or launch its installed PWA. If your Host is already running, pair using its device invitation. To get started on this computer, run the following in a local terminal.

```sh
npx --yes --ignore-scripts ramulus-ai pwa --pair
```

Review the Host directory and address, then confirm background startup if prompted. If the launcher reuses a foreground Host, keep its terminal open. Add your project folder in the local Workbench.

- If available, choose **Settings → General → Connect to ramulus.app**. Confirm to open a one-time invitation. Review the computer and permissions, then confirm pairing. This authorizes reading and operating all current and future workspaces, including running Agents and terminals. Revoke access in **Device pairing** on the computer.
- To pair by invitation, open **Device pairing → Create device invitation** and review permissions. On the same computer, use **Add custom address** with the local Workbench address (default `http://127.0.0.1:14317`). Create and copy the invitation, then choose **Pair a computer → Paste invite / file** in the original window.

The shortcut works on the same computer. Use the same browser profile and allow local network access if prompted. If the original window does not update, refresh it or continue in the window that completed pairing. The local address and ramulus.app have separate sessions. After pairing, choose **Install Ramulus** to install the connected web app or see instructions for your browser. Install just the one you want. For other devices, use a reachable LAN, Tailscale or Relay invitation.

For [Web maintenance](../../docs/en/architecture/host-continuity.md#web-host-maintenance), use a managed standalone service. Stop a foreground Host in its terminal first. Keep the same port and profile, run `ramulus-ai service install`, review the target and confirm with `ramulus-ai service apply ID`. Enable maintenance for the paired device on the computer. Web updates change the selected native service and its bundled Workbench for that profile. The global npm launcher and ramulus.app update independently.

For a managed service use `ramulus-ai service patches status`, `ramulus-ai service patches on` or `ramulus-ai service patches off`. Fresh service installations enable idle patches by default. Existing profiles keep their choice. The launcher checks signed CLI eligibility again before `update --install` replaces an existing global install. Project dependencies and one-off invocations stay under your package manager’s control.

The native Host archive can also serve a compatible Desktop installation when `channels.json` declares a matching `desktopHostProtocol` ([release scopes](../../docs/en/engineering/releases.md#release-scopes)). An archive without a Desktop protocol match remains available to the standalone updater only.

## Commands and runtime

Run `ramulus-ai web` locally or `ramulus-ai --port 14317 serve` for an independent server. To migrate an existing server, stop the old process and keep its port and profile. On Linux without Node, use the [portable Host](#linux-over-ssh).

The standalone Host supports macOS on Apple silicon and Intel, Windows x64 and glibc Linux on ARM64 or x64. If the npm registry is unavailable, get `ramulus-ai-<version>.tgz` from the unified `v*` release on [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) (or `https://releases.ramulus.dev/channels.json`). Verify SHA-256 against `SHA256SUMS` from that release, then run `npm install -g --ignore-scripts ./FILE` with the downloaded filename in place of `FILE`.

| Command | Effect |
| --- | --- |
| `ramulus-ai` or `ramulus-ai web` | Reuse an authenticated local Desktop Host or start an independent Host and open the Workbench in your browser. Keep the terminal open for the foreground Host. |
| `ramulus-ai web --pair` | Open the browser with a fresh one-time pairing link. |
| `ramulus-ai pwa [--pair]` | Where listed in help, reuse a standalone Host or confirm starting it in the background, then open install and connection settings. |
| `ramulus-ai onboard` | Choose a Linux workstation or development server and pair a client. Run `ramulus-ai connect` to invite another device in a private terminal. |
| `ramulus-ai setup [--browser] [--wlroots] [--install]` | On Linux, fetch the verified Host runtime and check virtual desktop requirements. Add `--browser` to include browser detection. Use `--wlroots` to target an existing Sway session. Only `--install` requests system packages on Debian and Ubuntu. |
| `ramulus-ai serve` | Start the foreground service without opening a browser. |
| `ramulus-ai host pair` | Print a private pairing link in a second terminal. Keep it out of logs and chat. |
| `ramulus-ai app .` | Open the current directory with installed Desktop or open a verified installer. Select the folder again after installation. |
| `ramulus-ai app --download` | Download and verify the matching installer without running it. Add `--dry-run` to see the filename without downloading. |
| `ramulus-ai service install` | Stage a standalone Host and review starting the background service. Confirm with `ramulus-ai service apply ID`. This does not register a system login item. |
| `ramulus-ai service status` | Inspect the independent service. Use `service start`, `service stop` or `service restart` to review changes before applying them. |
| `ramulus-ai doctor` | Inspect the local environment. Run `ramulus-ai cli --help` for project, terminal and Agent commands. |
| `ramulus-ai update` | Check `releases.ramulus.dev/channels.json` (with immutable GitHub Releases fallback). Use `update --install` for an existing global npm install. Desktop updates separately. |

Use `ramulus-ai --port 15317 serve` to explicitly select a separate profile. Repeat the same option before other commands. Default standalone data lives at `~/.ramulus-host-preview/14317`. Use a dedicated private absolute directory in `RAMULUS_NPM_HOME` to override it. Standalone Host listens on loopback. Stop it with Ctrl+C in foreground mode. Closing an already connected client leaves an existing service running. No Agent accounts or credits are included.

The launcher downloads a matching release archive only on demand, checks size and SHA-256, and caches it under `~/.ramulus-ai`. For offline use, put matching release files in an absolute directory and set `RAMULUS_NPM_OFFLINE_DIR` to that directory. Set `RAMULUS_NPM_CACHE` to change the private cache. Use an installed system tar. Removing the npm command leaves profiles and cached runtimes intact. Stop the service before removing its runtime. Back up your profile before upgrades.

If `doctor` reports `runtime_missing`, check whether the standalone Host is running. Use `ramulus-ai serve` to fetch and start it on demand. If you explicitly stopped a background service, review `ramulus-ai service start` instead.

Desktop downloads verify exact SHA-256 digests from `releases.ramulus.dev/channels.json` (falling back to the pinned release assets in the package). On Windows without Node, `irm https://releases.ramulus.dev/install.ps1 | iex` also downloads and SHA-256-verifies the per-user installer directly without browser Mark-of-the-Web prompts. Check the [release notes](https://github.com/ramulus-ai/ramulus/releases) for Apple notarization and Windows signing status.

## Linux over SSH

Replace `user@server` with your SSH destination on your computer. After connecting, run the second command on a glibc Linux server (ARM64 or x64) with Node and tar as described above.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 serve
```

In another SSH session, run the command below. Open only the one-time link starting with `http://127.0.0.1:14317/pair#` in your own browser.

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 host pair
```

Keep the tunnel open. Leave the public port closed. Return to <http://127.0.0.1:14317> in the same browser. Keep the foreground service running until you stop it with Ctrl+C.

On Linux x64 or ARM64, the standalone Host includes Computer. Run from a local X11 session to use that desktop. For a headless server, run `ramulus-ai setup --install` on Debian or Ubuntu and append `--virtual-desktop` to the `serve` command above. In Computer, select the display to operate desktop applications.

[Portable Linux Host](https://github.com/ramulus-ai/ramulus/releases) includes Node for glibc x64 and ARM64. After extraction, run `./ramulus-host` and use `./ramulus-host pair` in a second terminal for the first connection. See the [server guide](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/host/README.md).

## Developer packages

Use the [Node SDK](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/sdk) to automate a local Host or the [Relay](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/relay) to connect remote clients. Start a custom ACP Agent with the [project generator](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/create-plugin) and the [plugin SDK](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/plugin-sdk). Pin the same release across tools.
