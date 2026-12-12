[简体中文](README.zh-CN.md)

# Ramulus for npm

With Node.js 24.x (24.22.2 or later) and `tar`, run [Ramulus on npm](https://www.npmjs.com/package/ramulus-ai/v/0.1.0-beta.2) to open the local Workbench in your browser. Keep the `@beta` tag. The package named `ramulus` belongs to a different project. Add `--help` to inspect the commands first.

```sh
npx --yes --ignore-scripts ramulus-ai@beta
```

One npm package covers the Workbench and server. For a persistent command, run `npm install -g --ignore-scripts ramulus-ai@beta`. Desktop includes its own CLI.

## Install the Workbench as a PWA

The installed web app opens the Workbench in its own window. Projects, terminals and Agents run on the local Host. You can also use the CLI. For the native tray, embedded browser or computer control, install [Desktop](https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1) separately.

**Published Beta 2.** Run `npx --yes --ignore-scripts ramulus-ai@beta`. In the Workbench choose **Settings → General → Install Ramulus** and confirm in the browser. Keep the terminal open if it started a foreground Host. For background operation, first stop that foreground process with Ctrl+C, run `ramulus-ai service install` using the global command above, review the target, run `ramulus-ai service apply ID` with the returned ID and open `ramulus-ai --port 14317 web` once the service is ready.

**Launchers that list `pwa` in `--help`.** Run the following command from a local terminal. With npx, append `pwa` to the matching package invocation. Beta 2 does not include this subcommand.

```sh
ramulus-ai pwa
```

1. Check the displayed Host directory and address. Type `y` to start the background Host. Pressing Enter cancels. The launcher reuses an existing verified standalone Host and leaves Desktop alone. If it reports a foreground Host, keep that Host's terminal open or stop it and repeat the command.
2. After pairing, select **Install** in the Workbench. If the browser handles installation through its menu, use [Chrome's install command](https://support.google.com/chrome/answer/9658361) or [Safari → File → Add to Dock](https://support.apple.com/104996) on macOS 14 or later. Browser confirmation is required. Keep pairing links private.
3. Once the background Host is ready you can close the terminal. Open Ramulus from its app icon. The icon needs a running Host. No login item is added. Run `ramulus-ai pwa` again after a reboot. For a new browser profile or an expired session, run `ramulus-ai pwa --pair` in the same environment.

The default standalone origin is `http://127.0.0.1:14317`. If Desktop is also installed, use `ramulus-ai --port 14317 project list` to target the PWA's Host explicitly. For another profile, put the same port before every command, for example `ramulus-ai --port 15317 pwa`. Changing the port changes both the default profile and the installed app's origin. Use the same browser profile and port on later visits.

Use `ramulus-ai service status` to check the Host. Review `ramulus-ai service stop` or `ramulus-ai service start` and confirm with `ramulus-ai service apply ID`. An explicit stop is respected until you start it again. If the result is unclear, use `ramulus-ai service original ID` before retrying. Removing the app in the browser leaves the Host and its data in place.

## Connect this computer from ramulus.app

Open [ramulus.app](https://ramulus.app) on your computer or launch its installed PWA. If your Host is already running, pair using its device invitation. To get started on this computer, run the following in a local terminal.

```sh
npx --yes --ignore-scripts ramulus-ai@beta web --pair
```

The browser opens the local Workbench. Leave the foreground Host's terminal open. On first use, add your project folder locally.

- **Published Beta 2** lets you work in that window or install the local PWA. Open **Device pairing → Create device invitation** and review permissions. On the same computer, use **Add custom address** with the local Workbench address (default `http://127.0.0.1:14317`). Create and copy the invitation, then choose **Pair a computer → Paste invite / file** in the original window.
- **Newer builds with Connect to ramulus.app** offer it under **Settings → General**. Confirm to open a one-time invitation. Review the computer and permissions, then confirm pairing. This authorizes reading and operating all current and future workspaces, including running Agents and terminals. Revoke access in **Device pairing** on the computer.

The shortcut works on the same computer. Use the same browser profile and allow local network access if prompted. If the original window does not update, refresh it or continue in the window that completed pairing. The local address and ramulus.app have separate sessions. Install just the one you want. For other devices, use a reachable LAN, Tailscale or Relay invitation.

## Commands and runtime

Run `ramulus-ai web` locally or `ramulus-ai --port 14317 serve` for an independent server. To migrate an existing server, stop the old process and keep its port and profile. On Linux without Node, use the [portable Host](#linux-over-ssh).

The standalone Host supports macOS on Apple silicon and Intel, Windows x64 and Linux x64 with glibc. If npm is unavailable, download the [Beta 2 archives](https://github.com/ramulus-ai/ramulus/releases/tag/npm-v0.1.0-beta.2), verify SHA-256 against `SHA256SUMS` and run `npm install -g --ignore-scripts ./ramulus-ai-0.1.0-beta.2.tgz`.

| Command | Effect |
| --- | --- |
| `ramulus-ai` or `ramulus-ai web` | Reuse an authenticated local Desktop Host or start an independent Host and open the Workbench in your browser. Keep the terminal open for the foreground Host. |
| `ramulus-ai web --pair` | Open the browser with a fresh one-time pairing link. |
| `ramulus-ai pwa [--pair]` | Where listed in help, reuse a standalone Host or confirm starting it in the background, then open install and connection settings. |
| `ramulus-ai serve` | Start the foreground service without opening a browser. |
| `ramulus-ai host pair` | Print a private pairing link in a second terminal. Keep it out of logs and chat. |
| `ramulus-ai app .` | Open the current directory with installed Desktop or open a verified installer. Select the folder again after installation. |
| `ramulus-ai app --download` | Download and verify the matching installer without running it. Add `--dry-run` to see the filename without downloading. |
| `ramulus-ai service install` | Stage a standalone Host and review starting the background service. Confirm with `ramulus-ai service apply ID`. This does not register a system login item. |
| `ramulus-ai service status` | Inspect the independent service. Use `service start`, `service stop` or `service restart` to review changes before applying them. |
| `ramulus-ai doctor` | Inspect the local environment. Run `ramulus-ai cli --help` for project, terminal and Agent commands. |
| `ramulus-ai update` | Check immutable npm releases on GitHub. Use `update --install` for an existing global npm install. Desktop updates separately. |

Use `ramulus-ai --port 15317 serve` to explicitly select a separate profile. Repeat the same option before other commands. Default standalone data lives at `~/.ramulus-host-preview/14317`. Use a dedicated private absolute directory in `RAMULUS_NPM_HOME` to override it. Standalone Host listens on loopback. Stop it with Ctrl+C in foreground mode. Closing an already connected client leaves an existing service running. No Agent accounts or credits are included.

The launcher downloads a matching release archive only on demand, checks size and SHA-256, and caches it under `~/.ramulus-ai`. For offline use, put matching release files in an absolute directory and set `RAMULUS_NPM_OFFLINE_DIR` to that directory. Set `RAMULUS_NPM_CACHE` to change the private cache. Use an installed system tar. Removing the npm command leaves profiles and cached runtimes intact. Stop the service before removing its runtime. Back up your profile before upgrades.

In Beta 2, `doctor` can report `runtime_missing` before the standalone Host is running. Use `ramulus-ai serve` to fetch and start it on demand. If you explicitly stopped a background service, review `ramulus-ai service start` instead.

Desktop downloads are pinned to the reviewed installer version in the package. Check the [release notes](https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1) for platform limits, including missing Apple notarization and Windows signing.

## Linux over SSH

Replace `user@server` with your SSH destination on your computer. After connecting, run the second command on a Linux x64 server with Node and tar as described above.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 serve
```

In another SSH session, run the command below. Open only the one-time link starting with `http://127.0.0.1:14317/pair#` in your own browser.

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 host pair
```

Keep the tunnel open. Leave the public port closed. Return to <http://127.0.0.1:14317> in the same browser. Keep the foreground service running until you stop it with Ctrl+C.

[Portable Linux Beta 3](https://github.com/ramulus-ai/ramulus/releases/tag/host-v0.1.0-beta.3) includes Node for glibc x64 and ARM64. After extraction, run `./ramulus-host` and use `./ramulus-host pair` in a second terminal for the first connection. The npm Beta 2 Linux package above still supports x64 only. See the [server guide](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/host/README.md).

## Developer packages

Use the [Node SDK](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/sdk) to automate a local Host or the [Relay](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/relay) to connect remote clients. Start a custom ACP Agent with the [project generator](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/create-plugin) and the [plugin SDK](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/plugin-sdk). Pin the same release across tools.
