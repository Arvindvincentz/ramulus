# Ramulus

[简体中文](README.zh-CN.md) · [Website](https://ramulus.dev) · [Docs](https://ramulus.dev/docs/) · [Open ramulus.app](https://ramulus.app) · [Cloud](https://ramulus.dev/cloud/) · [Architecture](ARCHITECTURE.md) · [Design](DESIGN.md)

**Your coding Agents, on every device.**

Start a task on your laptop, review the changes on your tablet, and approve the next step from your phone. Ramulus is a local-first workbench for Codex, Claude Code, Gemini CLI and more.

## Get started

- **npm + local PWA** — Run the command below to open the local Workbench. Choose **Settings → General → Install Ramulus** and confirm in the browser to launch it from its own icon.
- **[ramulus.app](https://ramulus.app) + npm** — Open the web app or install its PWA first. Then [start and connect this computer with npm](scripts/npm/README.md#connect-this-computer-from-ramulusapp). If Ramulus is already running, choose **Pair a computer** and use its invitation.
- **[Download Desktop or Android](https://ramulus.dev/download/)** — Desktop includes the Host and CLI. Android pairs with your computer.

Run this on a computer with Node.js 24.x (24.22.2 or later) and `tar`.

```sh
npx --yes --ignore-scripts ramulus-ai
```

Keep the terminal open while the Host runs in the foreground. Projects, terminals and Agents run on your computer.

[PWA and background setup](scripts/npm/README.md#install-the-workbench-as-a-pwa) · [Headless Linux](https://ramulus.dev/download/#portable-linux) · [Run from source](#develop-locally) · [Browser demo](https://ramulus.app/?demo=1)

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-connected-obsidian.webp" />
    <img src="design/assets/brand/ramulus-connected-alabaster.webp" alt="A sprout links coding Agents and the terminal to Ramulus on a laptop, tablet and phone." width="100%" />
  </picture>
</p>

**One task can branch into many.**

One Agent coordinates a release. Two child Agents handle testing and release notes. The testing Agent can delegate again, one Agent per platform. [Follow every branch](docs/en/product/work-model.md) in the same workbench.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-branches-obsidian.webp" />
    <img src="design/assets/brand/ramulus-branches-alabaster.webp" alt="One Ramulus window branches into two smaller windows. One of those branches again." width="100%" />
  </picture>
</p>

## Why Ramulus

- **Pick up where you left off.** Use the desktop app on macOS, Windows or Linux, the mobile app on iOS or Android, the browser or PWA at [ramulus.app](https://ramulus.app), or the CLI. Each connects to the same Host. Review diffs, browse files, respond to approvals and interact with GenUI cards on any screen. [Clients](docs/en/architecture/clients.md)
- **Native, low-intrusion integration with 21+ Agents.** Attaches directly to each external CLI's native wire protocol (`Codex`, `Claude Code`, `Antigravity`, `Pi`, `Oh My Pi (omp)`, `OpenCode`, `Gemini CLI`, `Kimi Code`, `Copilot CLI`, `Kilo`, `Factory Droid`, `MiniMax Code`, and Custom ACP / ACP Registry) without hijacking your subscriptions, prompt caches, or `~/.claude` / `~/.codex`. [Agent integration](docs/en/architecture/agent-integration.md)
- **Recursive Agent orchestration, automation & visibility.** Organize parallel engineering under **Project → Workspace / Worktree → Agent** with recursive child delegation, DAG dependencies visualized live in the Coordination Graph, cross-Host delegation, unattended **Plans** & webhooks, plus built-in **Browser** and MIT-licensed Rust **Computer** control for existing windows and displays—keeping every tool call, approval, diff, and run trace transparent. [Work model](docs/en/product/work-model.md) · [Skill + CLI & orchestration](docs/en/architecture/skill-cli-system.md)
- **Crafted UI/UX & Generative UI (GenUI) exploration.** Calm Alabaster & Obsidian themes, 6 OKLCH palettes, responsive touch & desktop choreography, and inline sandboxed **Generative UI (`GenUI`)** cards so Agents can present interactive charts, comparisons, and decision controls directly inside conversations across desktop, tablet, and mobile. [Product design](DESIGN.md)
- **Fast E2EE multi-Client × multi-Host today, Cloud scheduling ahead.** Connect multiple clients and multiple Hosts right now via **LAN (Bonjour)**, **Tailscale**, or a one-command self-hosted **Noise E2EE Relay** (zero plaintext at the relay). Optional [Ramulus Cloud](https://ramulus.dev/cloud/) removes VPS/TLS/push setup and is planning managed cloud scheduling and always-on hosted Hosts.

## Status

Phase 1 is in active development. The authoritative Host, Client SDK, CLI, shared multi-device Workbench (Desktop, Mobile, Web/H5/PWA), 21 built-in external Agent adapters, Custom ACP Agent support, recursive orchestration & Coordination Graph, Plans/Spec/Companion/Library, Browser & MIT Rust Computer control, and sandboxed GenUI cards are implemented. The built-in `ramulus` Agent harness (`packages/engine`) is currently disconnected from all product surfaces and preserved in-repo as a dormant package for potential future reactivation. The [Phase 1 scope](docs/en/product/phase-1.md) covers each client surface and the native capabilities available on each Agent.

Desktop, Mobile, Web/H5/PWA and CLI can pair with multiple Hosts and connect through LAN, Tailscale and a self-hosted Relay. Desktop manages the local Host independently of its Workbench window. Plans and run history reside on the Host that executes the work. [Host connections](docs/en/architecture/clients.md#desktop-and-cli-host-connections) · [Scheduling](apps/host/README.md#scheduling)

Ramulus is a public open-source project maintained for the long term by a community of contributors and maintainers. [Contributions are welcome](CONTRIBUTING.md). We favor compatible changes to published interfaces, configuration and data. Breaking changes need an impact assessment, migration instructions and recovery steps. Since schema `v17`, Host upgrades migrate `host.db` sequentially with WAL-consistent rolling backups.

## Develop locally

Use Node 24.22.2 and pnpm 10.28.1.

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus
pnpm install --frozen-lockfile
pnpm dev
```

| Command | Result |
| --- | --- |
| `pnpm dev` | Open Desktop and connect to the local Host. Desktop starts the Host if needed (with in-process HTTP/command hot-swap in dev). |
| `pnpm dev:all` | Start the two-tier hot-reloading Host together with Desktop (pass `--web` for Web/H5, `--takeover` to replace an idle managed Host). |
| `pnpm host` | Start the Host in the foreground. |
| `pnpm dev:host` | Start the Host with two-tier hot reload (in-process L1 route/command hot-swap + L2 graceful restart with warm executor cache). |
| `pnpm dev:web` | Start the Web/H5 development server with hot reload. Run a Host in another terminal. |
| `pnpm start:web` | Build Web/H5 and start the Host that serves it. Then run `pnpm ramulus host pair` and open the one-time link in your browser. |
| `pnpm build` | Build Desktop and Web/H5 with the local build cache. |
| `pnpm ramulus status` | Check the running Host. |

See the [Host README](apps/host/README.md) for the default directories and listen options.

### From development to release

1. Run `pnpm verify:changed` locally and exercise the affected workflow. Use the [verification guide](docs/en/engineering/verification.md#daily-workflow) to choose additional tests or run the full workspace locally.
2. Push a task branch and open a PR to `main` (or `release/*` for hotfixes) to start [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml). Keep the branch current, resolve review threads and wait for `CI gate`. [CI scope and merge policy](docs/en/engineering/verification.md#what-ci-covers)
3. For a release, follow the [publication review](docs/en/engineering/publication.md) and [release guide](docs/en/engineering/releases.md). Maintainers preview versions with `pnpm release plan beta` or `pnpm release plan stable`. Actions builds the unified release train (`vX.Y.Z`: Desktop, 5-platform Host, Portable Linux, and all 5 npm packages) into a GitHub Draft Release with SLSA provenance; clicking **Publish release** seals the immutable release, publishes npm via OIDC (`--provenance`), and syncs `releases.ramulus.dev/channels.json` and `ramulus.dev`.

## Repository map

| Path | Contents |
| --- | --- |
| [apps/](apps) | Runnable entries: `host`, `cli`, `desktop`, `mobile`, `web`, `relay` |
| [packages/](packages) | Reusable workspace packages |
| [builtins/](builtins) | Built-in self-contained Skills, Profiles, Suites, topic docs, and native helper bridges |
| [native/](native) | MIT cross-platform native drivers (Rust `computer` driver forked from [`trycua/cua`](https://github.com/trycua/cua) & platform helpers) |
| [docs/](docs) | User-facing website docs (`site/`) and developer/Agent engineering docs (`en/`, `zh-CN/`) |
| [design/](design) | Product visuals, brand and Agent assets |
| [scripts/](scripts) | Repository build, check, package, test and verification scripts |
| [lint/](lint) | Custom Biome GritQL architecture lint rules |
| [fixtures/](fixtures) | Shared test fixtures |

See [source organization](docs/en/architecture/source-organization.md) for every package.

## Community & security

- [Ask a question or share an idea](https://github.com/ramulus-ai/ramulus/discussions) · [Report a bug](https://github.com/ramulus-ai/ramulus/issues/new/choose)
- [Official website (`ramulus.dev`)](https://ramulus.dev) · [Online user docs](https://ramulus.dev/docs/) · [Instant Web / PWA (`ramulus.app`)](https://ramulus.app) · [Ramulus Cloud](https://ramulus.dev/cloud/)
- [Developer & architecture docs](docs/en/index.md) · [Contributing guide](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md)
- [Security policy](SECURITY.md) — report vulnerabilities privately instead of opening public issues
- [Brand policy](TRADEMARKS.md) · [Independent builds](docs/en/engineering/publication.md#independent-builds) — commercial use and self-hosting are welcome. Use your own brand for independent distribution.

## License

[Apache-2.0](LICENSE) · Native driver under [`native/computer/`](native/computer) is an independent [MIT](THIRD_PARTY_NOTICES.md) fork of [`trycua/cua`](https://github.com/trycua/cua) (`libs/cua-driver/rust`) · [Third-party notices](THIRD_PARTY_NOTICES.md)
