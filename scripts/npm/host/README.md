[简体中文](README.zh-CN.md)

# Ramulus Host

This platform-specific package includes the local Host, Web workbench, CLI, terminal and search tools. Use native Node 24.x from 24.22.2 on the indicated system and architecture. Desktop and third-party Agent accounts are separate.

1. Run `ramulus-host serve` in a personal terminal. It runs in the foreground on loopback port 14317 by default.
2. In another terminal run `ramulus-host pair`. Open the private one-time link in your own browser. Keep it out of chat, logs and shared terminals.
3. Run `ramulus-host cli status` to check this Host. Use Ctrl+C in the server terminal to stop it.

Set `RAMULUS_NPM_PORT` or pass `--port 15321` before the command in **both** terminals to use another port. The port must be 1024–65535 excluding Desktop's 4317. Each port uses its own persistent profile at `~/.ramulus-host-preview/<port>`. To keep a fixed profile, set `RAMULUS_HOME` in both terminals to an absolute, private directory separate from Desktop. Back up that directory before updates. Uninstalling leaves it intact.

The Host respects your saved LAN and Relay settings. A new profile starts locally. See [legal](legal/) for dependency and runtime notices.
