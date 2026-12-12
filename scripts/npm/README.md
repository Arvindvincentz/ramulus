[简体中文](README.zh-CN.md)

# Ramulus for npm

With Node.js 24.x (24.22.2 or later) and `tar`, run [Ramulus on npm](https://www.npmjs.com/package/ramulus-ai/v/0.1.0-beta.2) to open the local Workbench in your browser. Keep the `@beta` tag. The package named `ramulus` belongs to a different project. Add `--help` to inspect the commands first.

```sh
npx --yes --ignore-scripts ramulus-ai@beta
```

For a persistent command, choose one installation. Desktop already includes its own CLI.

- **Workbench and CLI** · `npm install -g --ignore-scripts ramulus-ai@beta` provides the `ramulus-ai` command used below.
- **Server** · `npm install -g --ignore-scripts @ramulus-ai/host@beta` provides `ramulus-host`, which defaults to `serve`.

Both commands use the same launcher and standalone Host. Choose `ramulus-ai` to work with Desktop or use the browser locally. Choose `@ramulus-ai/host` for an independent server. On a bare Linux machine, the [portable Host](#linux-over-ssh) also includes Node and the Web assets for offline startup.

The standalone Host supports macOS on Apple silicon and Intel, Windows x64 and Linux x64 with glibc. If npm is unavailable, download the [Beta 2 archives](https://github.com/ramulus-ai/ramulus/releases/tag/npm-v0.1.0-beta.2), verify SHA-256 against `SHA256SUMS` and run `npm install -g --ignore-scripts ./ramulus-ai-0.1.0-beta.2.tgz`.

| Command | Effect |
| --- | --- |
| `ramulus-ai` or `ramulus-ai web` | Reuse an authenticated local Desktop Host or start an independent Host and open the Workbench in your browser. Keep the terminal open for the foreground Host. |
| `ramulus-ai web --pair` | Open the browser with a fresh one-time pairing link. |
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
npx --yes --ignore-scripts @ramulus-ai/host@beta
```

In another SSH session, run the command below. Open only the one-time link starting with `http://127.0.0.1:14317/pair#` in your own browser.

```sh
npx --yes --ignore-scripts @ramulus-ai/host@beta host pair
```

Keep the tunnel open. Leave the public port closed. Return to <http://127.0.0.1:14317> in the same browser. Keep the foreground service running until you stop it with Ctrl+C.

[Portable Linux Beta 3](https://github.com/ramulus-ai/ramulus/releases/tag/host-v0.1.0-beta.3) includes Node for glibc x64 and ARM64. After extraction, run `./ramulus-host` and use `./ramulus-host pair` in a second terminal for the first connection. The npm Beta 2 Linux package above still supports x64 only. See the [server guide](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/host/README.md).

## Developer packages

Use the [Node SDK](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/sdk) to automate a local Host or the [Relay](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/relay) to connect remote clients. Start a custom ACP Agent with the [project generator](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/create-plugin) and the [plugin SDK](https://github.com/ramulus-ai/ramulus/tree/main/scripts/npm/developer/plugin-sdk). Pin the same release across tools.
