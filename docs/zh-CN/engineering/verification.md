# 验证

[English](../../en/engineering/verification.md) · [文档](../index.md) · [Nightly 构建与更新](nightly-builds.md)

编码 Agent 在本地分层开发时使用 [ramulus-dev](../../../.agents/skills/ramulus-dev/SKILL.md)，产品验收时使用 [ramulus-acceptance](../../../.agents/skills/ramulus-acceptance/SKILL.md)，提交、推送与跟进线上正式 CI 时使用 [ramulus-ci](../../../.agents/skills/ramulus-ci/SKILL.md)。

## 本地聚焦分层 vs 线上正式验证

Ramulus 严格区分**本地快速聚焦验证**与**线上正式全量 CI**。日常本地开发只测实际改动涉及的文件、包、crate 和验收层级——**一般不需要**在本地跑全仓 `pnpm verify`、全仓 `knip` + 全图类型 Biome、全端打包或全工作区 `cargo test --workspace`。跨包传递回归、多平台矩阵、正式打包体积门禁、冷缓存全量测试与依赖安全审计统一交给 GitHub Actions 兜底。

| 层级 | 触发时机 | 执行位置 | 聚焦范围（跑什么） | 明确不在本层执行（交给上层） | 目标耗时 |
| --- | --- | --- | --- | --- | --- |
| **L0 · 编码循环** | 改代码/调试过程中 | 本地 | 单文件测试（`pnpm --filter @ramulus/<pkg> test <file>`）、大包快单测子集（`test:unit` / `test:related`）或单个 Rust crate（`pnpm computer:test -p <crate> -- <filter>`）。 | 大包全套测试、Knip、全仓类型图 Biome、客户端打包、跨 OS 检查。 | `< 10s` |
| **L1 · 本地快速检查** | 检查当前未提交改动 | 本地 | `pnpm verify:fast` —— 仅对改动文件跑快速 Biome（`biome.fast.json`，约 0.3s）+ 直接改动包 `typecheck` + 文件级 `vitest --related` + 自动命中专项检查（`docs-i18n`、CI 契约、许可证、直接改动 Rust crate）。 | 全仓类型感知 Biome（`noFloatingPromises`）、Knip 全仓死代码、传递依赖方包、完整 `host`/`workbench-ui` 套件。 | `5 – 20s` |
| **L1.5 · 提交/推送前聚焦检查** | `git commit` / 推送分支前 | 本地 | `pnpm verify:changed`（改 `packages/core` 等宽影响共享包时可加 `--direct`，把 16 包传递回归留给 PR CI）—— 增量 Biome + `lint:arch`（改动清单或删文件时自动加跑 Knip）+ 受影响 Turbo `typecheck`/`test` + 自动补跑命中的专项契约（文档/CI/许可证/Rust 增量 crate）。 | 无关端打包（`pnpm build`）、本地全仓 `pnpm verify`、Rust 全工作区测试与 `--release`、其他 OS 运行时。 | `30s – 2m` |
| **L2 · 本地产品验收（`T1–T5`）** | 改 UI、全链路、原生壳、Agent 或恢复逻辑时 | 本地 | 默认仅用 `pnpm accept:env up`（隔离 Host + 开发态 H5）验证改动链路与多视口/双主题截图；**仅当真正触及对应边界时**升级 `--mode prod-h5`、`desktop`、`multi-host`、`accept:mobile` 或受控单回合真实 Agent。 | 无改动时拉起桌面/模拟器/多 Host；拿单测或 DOM 冒充视觉与端到端证据。 | `2 – 10m` |
| **L3 · PR 线上门禁** | 向 `main` 或 `release/*` 提/更新 PR | 线上 CI（`ci.yml`） | 轻量 `plan` → 策略/密钥/全仓类型感知 Biome/Knip/许可证/契约（`check`）+ 读缓存受影响包 `typecheck`/`test` + `host`（×3）与 `workbench-ui`（×4）分片（带 GitHub 注解与失败 JUnit 报告）+ 受影响端构建与体积预算门禁 + Linux Xvfb Electron 启动与 preload 冒烟 + 隔离 Host/H5/无头浏览器/平板 CDP/多 Host 冒烟（失败保留日志产物）+ 自动发现全部 15 crate 的 `cargo-nextest` + Windows 运行时/迁移防线（贴 `test-cross-platform` 标签按需加跑 macOS）+ 命中的 iOS/Android 检查 → `CI gate`。 | 未触及的平台/移动端任务；每日冷缓存全矩阵与依赖漏洞审计。 | `5 – 12m` |
| **L4 · 主干/热修集成验证** | 合并推送至 `main` / `release/*` | 线上 CI（`ci.yml`） | 全历史密钥扫描、全工作区回归（并回写共享 Turbo 缓存）、三端构建与体积预算 + Linux Xvfb Electron 冒烟、完整 Host/H5/平板/多 Host 冒烟，产出可供发版的 `CI gate` 证据。 | 每日冷缓存跨端全量与依赖安全审计。 | `10 – 15m` |
| **L5 · 夜间正式全量 & 发版预演** | 每日 `Nightly`（新加坡时间 03:23，前一日 UTC 19:23）或手动触发 | 线上 CI（`nightly.yml`） | 变更感知：主干无新提交时仅跑依赖漏洞审计；主干前进时（或 `force=true`）执行冷缓存全工作区测试、三端构建与体积门禁 + Electron Xvfb 冒烟、完整 Dev-H5 + **Prod-H5 `/pair#<code>` 配对 Cookie 与刷新持久化** + 平板 CDP + 多 Host/Relay 冒烟 + 媒体管线性能基准摘要、Linux/macOS/Windows 全 crate `cargo-nextest`、Win+Mac 运行时/迁移/Desktop 打包预检、Android APK 与 iOS 模拟器启动，以及 npm + RustSec/OSV 安全审计（失败自动告警，恢复自动关闭）。 | 不阻塞日常 PR 合并。 | `25 – 40m` |

### 速查表（“我改了 X → 本地跑什么、线上 CI 兜什么？”）

| 改动面 | 本地运行（L0 / L1 / L1.5） | 本地是否升级 L2？ | 线上 CI 自动兜底（L3–L5） |
| --- | --- | --- | --- |
| 单个 UI 组件 / 样式（`packages/workbench-ui`） | `pnpm verify:fast`（或 `pnpm --filter @ramulus/workbench-ui test:unit`）→ `pnpm verify:changed` | `T1`：`pnpm accept:env` + `pnpm accept:tablet` / 看图 | 4 分片全量 UI 测试、三端构建与体积门禁、平板 CDP 几何巡检、Electron Xvfb 冒烟 |
| Host 逻辑 / 路由 / SQLite（`apps/host`） | `pnpm --filter @ramulus/host test <file>` 或 `test:unit` → `pnpm verify:fast` → `pnpm verify:changed` | `T2`/`T5`：`pnpm accept:env`（涉及持久/多 Host 时测 `restart-host` / `--mode multi-host`） | 3 分片全量 Host 测试、Win/Mac SQLite WAL 与迁移防线、Host/H5/多 Host 冒烟 |
| 宽影响共享契约（`packages/core`、`client`、`i18n`） | `pnpm verify:fast` → `pnpm verify:changed --direct`（本地跳过 16 包扩散，交给 PR CI） | 仅验收受影响的具体产品表面 | 全 19 包传递回归、全分片与全端构建 |
| Relay / 传输协议（`apps/relay`、`packages/relay-transport`） | `pnpm --filter @ramulus/relay-transport test` + `pnpm --filter @ramulus/relay test` → `pnpm verify:changed` | `T5`：改路由/协议时跑 `--mode multi-host --relay` | `relay-transport` 跨语言黄金向量对齐 + 多 Host/Relay CI 冒烟 |
| 文档 / README / 双语文案（`docs/`、`README*.md`） | `pnpm verify:fast`（自动跑 `docs-i18n.test.ts`） | 不需要（`T0`） | 仅跑策略 `check` + `docs-i18n.test.ts`（不触发构建和分片） |
| CI / 发版 / 验证脚本（`scripts/`、`.github/`） | `pnpm verify:fast`（自动跑 `node --test scripts/ci/*.test.mjs ...`） | 对改动脚本做 dry-run / 实测 | 全套策略与契约单测 + 命中的工作流验证 |
| Rust 驱动 / 媒体 / 中继（`native/computer/`） | `pnpm computer:test --changed --direct`（或 `-p <crate>`）→ `pnpm computer:test --changed` | 仅改 daemon/IPC/OS 后端时升级 `T3` debug `pnpm computer:build` + 实机测试 | Linux/macOS/Windows 三端自动发现全部 15 个 crate 并以 `cargo-nextest` 执行 + fmt/clippy/许可证 |
| Electron / Mobile 原生壳（`apps/desktop`、`apps/mobile`） | `pnpm verify:fast` → `pnpm verify:changed` | `T3`：`--mode desktop` 或 `pnpm accept:mobile` | Linux Xvfb Electron 启动冒烟、Win/Mac Desktop 打包预检、Android APK + iOS 模拟器启动 |

## 日常流程

1. **首次或换环境先体检。** 运行 `pnpm doctor:dev` 检查钉死的 Node/pnpm 与可选工具链（Rust、Chrome、Android SDK、Xcode simctl），再按[本地开发指南](../../../README.zh-CN.md#本地开发)启动项目。
2. **在 L0/L1 聚焦迭代。** 改代码期间优先跑单文件测试（`pnpm --filter @ramulus/host test src/host.test.ts`）或 `pnpm verify:fast`，不要每次修改都跑全仓验证。
3. **推送前执行 L1.5 + 对应 L2 验收。** 运行 `pnpm verify:changed`（改宽影响共享契约时加 `--direct` 让 PR CI 跑全量传递消费方；确需本地跑全仓 Knip + 类型感知 Biome 时再加 `--full-check`），并按改动边界完成[对应验收](#验收分级)。本地全量 `pnpm verify` 仅保留给跨层大重构或离线无 CI 兜底场景。
4. **检查提交内容。** 先看 `git status --short`，只暂存本次改动，再运行 `git diff --cached` 和 `git diff --cached --check`。不要提交本地会话、日志和凭据。
5. **推送短期任务分支，向 `main`（热修向 `release/*`）提交 PR。** 创建或更新 PR 时会启动 [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml)。记录运行链接、待验收项，并在适用时附带脱敏的视觉证据（见 [UI 验证](#ui-验证)：涉及动画、复杂交互、多步交互流程或动态视觉效果时最好附短视频；涉及前端或样式改动时最好附截图或前后对比；图片有助于理解时也建议配图）。同时按尽力而为原则填写 `AI disclosure` 小节，列出本次 PR 涉及的已知 Agent/运行时、模型与思考强度（`thinking effort`）——包括可能用到的编排图（graph）、工作流（workflow）、子 Agent 或中途切换（涉及多 Agent 编排时优先附 Mermaid 流程图，其次用表格；简写或省略也可，但若 AI 有实质参与则不建议，且无需穷尽每一次细小或临时调用；见 [CONTRIBUTING.md](../../../CONTRIBUTING.md#ai-disclosure)）。合并后，确认目标提交已通过 `CI gate`，再按[发版指南](releases.md)操作。

### CI 覆盖范围

每个任务使用独立分支，多人或多个 Agent 同时写代码时各用独立工作区。分支尚未提交 PR 时依靠本地聚焦检查。作者负责提供 CI 无法替代的本地验收证据（视觉质感、真实 Agent 回合、原生交互手感），线上 CI 负责正式、可审计的全量回归。

| 触发时机 | 执行内容与证据 |
| --- | --- |
| [向 `main` 或 `release/*` 提交 PR](../../../.github/workflows/ci.yml) | 先运行无需 `pnpm install` 的轻量 `plan` 任务，随后并行展开策略校验（`check`：PR 增量 gitleaks 密钥扫描、全仓零警告类型感知 Biome、架构边界、Knip 死代码与依赖审计、许可证、CI/发布/本地验证/运行时钉死契约和双语链接）、受影响包验证（只读恢复 Turbo 缓存）、Host（×3）与 Workbench（×4）分片测试（输出 GitHub Actions 注解并在失败时上传 JUnit 报告）、受影响的 Linux 产物构建与体积预算门禁、Linux Xvfb Electron 启动与 preload 冒烟（触及桌面端时）、隔离 Host/H5 恢复 + 无头浏览器挂载 + 独立 CDP 平板几何巡检 + 多 Host/Relay 冒烟（失败时自动上传日志产物）、自动发现 15 crate 的 Rust `cargo-nextest` 检查、命中的移动原生专项检查；当改动触及 Host 存储/启动、CLI、Desktop 主进程/打包、`host-service`、npm launcher 或锁文件时自动触发 [Windows 运行时与迁移防线](../../../.github/workflows/ci-platform.yml)（为 PR 贴 `test-cross-platform` 标签可按需同时启用 Windows 与 macOS）。新版本取代上次 PR 检查。 |
| 推送 `main` 或 `release/*` | 执行全历史密钥扫描、全工作区回归（并回写共享 Turbo 缓存）、三端构建与体积门禁 + Linux Xvfb Electron 冒烟、完整 Host/H5/平板/多 Host 冒烟以及适用的 Rust/移动原生检查。凡在 `main` 或 `release/*` 上通过 `CI gate` 的提交均可供 `release.yml` 发版，不受后续新提交打断。 |
| [独立 Nightly](../../../.github/workflows/nightly.yml) 每日新加坡时间 03:23（前一日 UTC 19:23）或手动触发 | 独立定时工作流并自带变更感知（`scripts/ci/nightly-plan.mjs`）：若 `main` 相比上次绿灯 Nightly 无新提交，仅执行随时间变化的 npm 与 RustSec/OSV 依赖漏洞审计（输出 Markdown 摘要）；若有新提交（或手动 `force=true`），则执行冷缓存全工作区测试、三端构建与体积预算门禁 + Linux Xvfb Electron 启动冒烟、完整隔离 Dev-H5 + **Prod-H5 `/pair#<code>` 配对 Cookie 与刷新持久化** + 平板 CDP + 多 Host/Relay 冒烟 + 媒体管线性能基准摘要、Linux/macOS/Windows 三端全 crate `cargo-nextest` 检查、[Windows 与 macOS 运行时、SQLite 迁移与 Desktop 打包预检](../../../.github/workflows/ci-platform.yml)以及双端移动原生任务，并将 macOS 任务错峰串联（`rust` → `platform_macos` → `ios`）避免托管 runner 排队超时。[夜间失败告警](../../../.github/workflows/ci-nightly-alert.yml)仅监听 `main` 上的 `Nightly`，自动区分 runner 缺货与代码失败并在恢复后关闭 Issue；每周 [CodeQL](../../../.github/workflows/codeql.yml) 与 [Dependabot](../../../.github/dependabot.yml)（7 天冷静期）补齐静态安全扫描与分组依赖更新。 |

[验证范围计算脚本](../../../scripts/ci/plan.mjs)无需安装依赖即可对 PR 使用基准 SHA、对主干推送使用推送前的提交，同时检查文件重命名的新旧路径，并直接基于 `package.json` 清单解析受影响包及传递依赖方（与 Turbo 的 `transit` 测试/README 边界保持一致）。共享 Core、包清单、测试夹具、内置资源或未分类的根目录输入变化时，扩大到整个工作区。无法确定差异时运行全部检查。只改文档或 CI/本地验证规则测试时，仅运行范围计算、基础检查和最终门禁。只改 Web 时执行 Web 测试、Web 构建和 Host/H5 + 平板 CDP 冒烟；修改 Workbench 还会构建其他消费端并跑 Electron Xvfb 启动冒烟；改动 Relay 或 `relay-transport` 自动触发多 Host/Relay 冒烟。可运行 `pnpm verify:changed --dry=json` 查看本地任务选择。

[Host/H5 冒烟](../../../scripts/accept-env.ts)使用临时数据目录，验证 WebSocket 来源、离线与恢复、重启后工作区数据保留，并通过 `--browser-smoke` 启动系统无头 Chromium 验证首屏挂载、零未捕获异常与零控制台错误，按需叠加独立 CDP 平板几何巡检（`--tablet-cdp`）、多 Host + 回环 Relay 重启恢复（`--multi-host`）以及构建态 Prod-H5 `/pair#<code>` Cookie 持久化（`--prod-h5`）。[Electron 冒烟](../../../scripts/ci/smoke-electron.mjs)在无头 Xvfb 下启动构建出的桌面端二进制连接隔离 Host，断言 `window.ramulusDesktop` preload 桥暴露、`#root` 挂载且零控制台/未捕获异常。[Rust CI](../../../.github/workflows/ci-rust.yml)跨 Linux、macOS 和 Windows 强制检查许可证、格式化（`cargo fmt --check`）、Clippy（`-D warnings`）、守护进程编译、Linux 驱动源码归档，并通过 `node scripts/computer-test.mjs --ci --locked --runner nextest --profile ci` 自动发现并运行全部 15 个工作区 crate 中与当前 OS 兼容的测试（涵盖 `ramulus-computer`、`ramulus-computer-linux`、`ramulus-computer-runtime`、`ramulus-media-*` 与 `ramulus-relay-core`）。

平台专属改动分别触发 [iOS 模拟器启动](../../../.github/workflows/ci-ios.yml)或 [Android 调试 APK 检查](../../../.github/workflows/ci-android.yml)。共享移动端工具或 Capacitor 配置变化时，两端使用同一份移动端资源包并行验证。iOS 模拟器冷启动最多等待六分钟，安装、启动和关闭都使用启动时返回的同一设备标识。PR 检查不接入签名密钥、个人运行器或真实模型凭据。界面渲染、平台交互手感、外部 Agent、升级与持久化恢复仍按[验收分级](#验收分级)在本地另行验证。

Rust、运行时和 iOS 模拟器的 macOS 检查默认使用 Apple 芯片（`macos-15`）。[运行器选择任务](../../../.github/workflows/ci-macos-runner.yml)会从最近十次失败记录中筛选本仓库的 CI 和 Nightly 任务。为覆盖长时间构建中的后续推送，同一分支回看两小时，其他分支回看一小时。如果发现 macOS 任务被取消、没有分配运行器且没执行任何步骤，下次检查会改用另一个托管资源池（Intel 为 `macos-15-intel`）。查询失败时仍使用默认池。Intel 执行相同检查，只能验证 x86_64。测试失败仍会阻止合并，发布流程不受影响。

如果本次检查也未分配到机器，重跑对应的 **Select macOS runner** 任务及其下游任务。选择任务会读取上一次尝试的记录。单独重跑失败的 macOS 任务会沿用之前的选择。

### 合并规则与故障恢复

[主干规则集](../../../.github/rulesets/main-ci.json)与[热修分支规则集](../../../.github/rulesets/release-branches.json)要求通过 PR 合并，分支须同步最新目标分支、解决审查对话并通过唯一必需的 GitHub Actions 检查 `CI gate`；[发布标签规则集](../../../.github/rulesets/release-tags.json)防止删除或篡改已公开的 `v*` 标签。该检查逐项对照计划与结果，缺少证据、取消、失败或意外跳过都会阻止合并。默认无需人工批准。授权、存储迁移、工作流和发布相关变更请熟悉该领域的维护者复核。首次贡献者的 fork PR 可能需要维护者先核对工作流和构建脚本，才能运行只读 CI。签名和发布另走[发版指南](releases.md)。

按[生效的主干规则](https://github.com/ramulus-ai/ramulus/rules/29388277)核对 PR 提交和必需检查。如果主干前进，在 GitHub 更新分支或在本地合并最新主干并重新推送。重新审核新提交并等待检查通过。获准压缩合并后，将 `PR` 设为编号，`SHA` 设为审核过的完整分支提交。

```sh
gh pr checks "$PR" --required --watch &&
  gh pr merge "$PR" --squash --match-head-commit "$SHA"
```

确认 PR 状态为 `MERGED` 后，按最终主干 SHA 查找推送触发的 CI。如果检查一直待定，核对 PR 最新提交、工作流审批、合并冲突和 PR 触发器。基础设施故障可在同一提交重跑。日常合并不使用管理员绕过。

首次启用规则前，先让工作流在主干上运行成功。管理员在干净的主干提交上用 `node scripts/ci/protect-main.mjs` 预览，首次启用时运行 `node scripts/ci/protect-main.mjs --apply`。脚本对已有规则集只做展示。修改已有规则时，在 GitHub 审查变更，用 `gh api repos/{owner}/{repo}/rules/branches/main` 核对生效规则。触发器损坏且阻塞所有修复时，管理员可暂时仅停用 **Require tested integration on main**，修复工作流、确认主干通过后重新启用。保留原有历史与发布标签保护。

| 本地专项检查 | 命令 |
| --- | --- |
| 开发环境体检 | `pnpm doctor:dev` |
| Web 测试 | `pnpm --filter @ramulus/web test` |
| Host 快单测 vs 重集成测试 | `pnpm --filter @ramulus/host test:unit` / `test:integration` |
| Workbench 快单测 vs 重性能/审计测试 | `pnpm --filter @ramulus/workbench-ui test:unit` / `test:heavy` |
| Relay Rust↔TS 黄金向量对齐 | `pnpm --filter @ramulus/relay-transport test` |
| 文档双语一致 | `pnpm --filter @ramulus/i18n test src/docs-i18n.test.ts` |
| CI、本地验证规划与分发契约 | `pnpm exec node --test scripts/ci/*.test.mjs scripts/release*.test.mjs scripts/distribution-notices.test.mjs scripts/npm/*/*.test.mjs` |
| 传输、重启、无头挂载、平板 CDP 与多 Host | `pnpm accept:env smoke --skip-screenshots --browser-smoke --tablet-cdp --multi-host --json` |
| Electron 桌面端无头启动与 preload 冒烟 | `node scripts/ci/smoke-electron.mjs --json`（无头 Linux 前置 `xvfb-run -a`） |

任务失败时，先查看失败上传的 JUnit 报告或 `accept-smoke-logs` / `electron-smoke-logs` 产物，并在同一提交上复现失败命令。遇到超时，先单跑相关文件，再降低并发重跑完整套件，例如 `VITEST_MAX_WORKERS=2 pnpm verify --concurrency=1`。记录两次结果。修改代码后，核对新提交的 CI。

## 代码检查

| 检查 | 层级 | 命令 |
| --- | --- | --- |
| 编码循环快检（改动文件快 Biome、直接包 typecheck、`vitest --related`、自动专项） | L1（改代码首选） | `pnpm verify:fast` |
| 提交/推送前聚焦检查（分支 diff 增量检查、受影响 Turbo `typecheck`+`test`、自动专项） | L1.5（提交/推送前首选） | `pnpm verify:changed`（改 `core` 等可加 `--direct`；仅查暂存区加 `--staged`；跑全仓 Biome+Knip 加 `--full-check`） |
| 全工作区检查，不含构建（本地罕用，线上 CI 负责全量） | 全量兜底 | `pnpm verify` |
| 改动文件快 Biome + 架构边界 | L0/L1 | `pnpm check:fast` |
| 全仓零警告类型感知 Biome、架构边界与 Knip 死代码 | CI / `--full-check` | `pnpm check` |
| 工作区检查加许可证和集成图标检查 | CI `check` | `pnpm check:ci` |
| 类型检查 | L0 | `pnpm typecheck`，或 `pnpm --filter @ramulus/<name> typecheck` |
| 单元 / 集成 / 相关文件测试 | L0 | `pnpm --filter @ramulus/<name> test <file>`、`test:unit`、`test:related` 或 `pnpm test` |
| 仅检查 lint 规则 | L0 | `pnpm lint` |
| 跨文件死代码与未使用依赖 | CI / `--with-deadcode` | `pnpm lint:deadcode` |

`pnpm verify:fast` 对比未提交与未跟踪改动相对 `HEAD` 的差异（工作树干净时自动回退对比 `origin/main` / `main` 的 merge-base），仅对改动文件跑 `biome.fast.json`（约 0.3s，把两条全仓项目图 nursery 规则留给 CI）、只对直接改动包跑 `typecheck`、用 `vitest related --run` 只跑与改动文件有依赖关系的测试，并自动按需补跑 `docs-i18n`、CI 契约、许可证或直接改动 Rust crate 测试。

`pnpm verify:changed` 将工作树与 `origin/main`（或本地 `main`，可用 `--base <ref>`、`--staged` 或 `TURBO_SCM_BASE` 覆盖）的合并基点比较。默认采用快速 Biome + `lint:arch`，当包清单/配置/删除文件变动时自动加跑 Knip（改动根目录 lint/TS 配置或显式传 `--full-check` 时升级全仓 `pnpm check`），再通过 Turbo 执行受影响包 `typecheck` + `test`（传 `--direct` 可在本地跳过传递消费方扩散），并自动补跑命中的专项检查。追加 `--dry-run` 或 `--dry=json` 可预览任务选择。

Turbo 按包缓存成功的检查结果，并把传递依赖的工作区源码纳入任务输入。共享契约变化时，相关依赖包的结果会重新验证。用 `pnpm verify --force` 强制重新执行已缓存的任务，或用 `--concurrency=2` 在资源有限的设备上降低并行度。

多个工作树共用一台机器时，可在 `~/.config/ramulus-build/serialize` 中写入正整数，设置同一用户的 Workbench 前端构建并发上限。例如，写入 `2` 允许两份构建并行，第三份等待；空文件表示一个名额。使用项目 Vite 配置的 Web（含 fixtures）、移动端和桌面渲染进程构建跨工作树共享名额。构建完成或进程退出时会释放名额。开发服务器和预览独立运行。删除该文件即可对后续构建关闭限制。

在 macOS 上，可在 `serialize` 旁创建空文件 `memory-pressure`，按系统内存压力自动调整并发。压力正常时使用配置的上限；出现警告时，已有前端构建全部结束后才启动下一份；压力严重时暂停启动。无法读取压力时按一个名额处理。等待中的构建每两秒复查一次，已运行的构建继续执行。

有测试套件的包均声明 `test` 脚本（`@ramulus/host` 另提供 `test:unit`、`test:integration`、`test:related`；`@ramulus/workbench-ui` 另提供 `test:unit`、`test:heavy`、`test:related`）。单文件验证可用 `pnpm --filter @ramulus/host test src/host.test.ts`。已安装 Agent 的握手检查需要显式开启，用 `RAMULUS_LIVE_AGENTS=1 pnpm --filter @ramulus/agents test src/live.test.ts` 在 Turbo 缓存之外运行。

### Rust 原生驱动（`native/computer/`）

`native/computer/Cargo.toml` 是包含 **15 个 crate** 的工作区（约 5,000 条单元测试，涵盖 `ramulus-computer-*`、`ramulus-media-*` 与 `ramulus-relay-core`），且 `[profile.release]` 开启了 `lto = "fat"` 与 `codegen-units = 1`。纯 TS 改动运行 `pnpm verify:fast` / `pnpm verify:changed` 绝不触发 Cargo；改动 `native/computer/` 时统一使用基于 `cargo metadata`（并自动优先 `cargo-nextest`）的 `pnpm computer:test`，本地严格聚焦，线上 CI 全覆盖：

| 改动范围 | 本地最小检查 / 构建 | 日常本地避免执行 | 线上 CI（`ci-rust.yml`） |
| --- | --- | --- | --- |
| 仅改 TS 层 Computer 代码（`apps/host/src/computer/`、`apps/desktop/src/main/computer.ts`、`packages/client/`、`packages/workbench-ui/`，未改动 `native/computer/`） | `pnpm verify:fast` / `pnpm verify:changed` 与对应 TS `computer*.test.ts(x)`；如需 T2/T3 联调直接复用已有二进制（`RAMULUS_COMPUTER_BIN` / `--skip-cargo`） | `pnpm computer:build`、`pnpm computer:test`、`pnpm computer:check-licenses`、`cargo test` | 完全跳过 `ci-rust.yml` |
| 仅改 Rust 纯逻辑 / 契约 / 媒体 / 中继 / 渲染（`ramulus-computer-contract`、`core`、`motion`、`overlay`、`ramulus-media-*`、`ramulus-relay-core` 或 `uia` 策略库） | `pnpm computer:test --changed --direct`（或 `pnpm computer:test -p <crate> -- <filter>`，会自动附带 `cargo check -p ramulus-computer`） | 不带 `-p` 的 `cargo test` / `--workspace`、`cargo build --release`、重型 T3 串流实测 | 三端运行 `computer-test.mjs --ci --locked --runner nextest` 全覆盖本平台兼容 crate |
| 改动 Rust 依赖或清单（`native/computer/Cargo.toml`、`crates/*/Cargo.toml`、`Cargo.lock`、`deny.toml`） | `pnpm computer:check-licenses` + `pnpm computer:test --changed` | 在纯 TS 改动时跑许可扫描，或无故触发 `--release` | 强制 `check-licenses.mjs`、`cargo fmt`、`clippy -D warnings` 与全平台 `nextest` |
| 改动 daemon 入口、IPC/媒体通道、运行时或平台后端（`ramulus-computer`、`ramulus-computer-runtime`、`ramulus-computer-macos`/`windows`/`linux`、`helpers/`） | 本机 OS 下跑 `pnpm computer:test --changed` → debug 版 `pnpm computer:build` → T3 实机验证（仅按需加跑命中的 `-- --ignored <name>` 硬件用例） | 跑其他 OS crate 测试、全量 `cargo test --workspace`、`cargo build --release` | 平台专属 crate 仅触发对应 OS runner，共享改动触发三端 |
| 跨 crate 重构、Rust 工具链/工作区共享依赖升级或发版打包 | `pnpm computer:test --ci`（本机平台）与/或 `cargo build --release`、`prepare:bundle`、发版多平台矩阵 | 普通功能或缺陷修复验收 | 三端完整 `ci-rust.yml` + `release.yml` 签名构建 |

## 验收分级

代码检查只是底线，不等于产品验收。验收深度按改动触及的边界分级，**各级别可叠加组合**：

| 级别 | 改动范围 | 最低验收要求 |
| --- | --- | --- |
| **T0 · 纯逻辑与契约** | 纯规则、Schema、模型、`i18n`、`native/computer/` 纯逻辑 crate | TS 迭代跑 `pnpm verify:fast`、推送前跑 `pnpm verify:changed`；Rust 跑 `pnpm computer:test --changed`，补齐受影响消费方的边界/回归单测。 |
| **T1 · 前端样式与 UI** | Workbench CSS、Token、主题、组件、布局、动效 | T0 + 真实渲染的多状态/多视口/多主题截图，逐张视觉核验，发现问题修复后复截（涉及动画、复杂交互、多步交互流程或动态视觉效果时建议补录短视频）。 |
| **T2 · 全链路功能** | UI / CLI ↔ Client SDK ↔ Host ↔ SQLite / FS / Git / SSE | T0（涉及 UI 时叠加 T1）+ 隔离真机实例端到端实测：真实入口操作、核验 UI/CLI 反馈与 Host 落盘/回执/SSE、刷新/重启持久化，以及至少一条负向或恢复路径。 |
| **T3 · 原生壳边界** | Electron main/preload/毛玻璃/`<webview>`/本地服务管控、`native/computer` daemon/IPC/平台后端、Capacitor 插件 | 仅在改动确实触及原生壳边界时升级；必须在目标原生运行时实测（隔离 `--mode desktop` 优先由外层 `ramulus computer` 在已确认的测试窗口中操作，必要时回退 Cua；改动 `native/computer/` 时重编 debug 版 `ramulus-computer` 实测，仅改 TS 层则复用已有二进制；Mobile 使用项目内置 `pnpm accept:mobile` 驱动 Android 模拟器 / iOS 模拟器）；浏览器不能替代。 |
| **T4 · 外部 Agent 与真实回合** | Agent 适配器、流式回合、权限/提问转发、Fork、Skill+CLI、Worktree、编排、Native Sync | 确定性协议夹具、改动探测/目录时跑 `RAMULUS_LIVE_AGENTS=1` 握手，且在环境具备授权运行时与模型时跑通至少一次受控真实隔离回合。 |
| **T5 · 恢复、多 Host 与 Relay** | SQLite 事务、命令回执、崩溃恢复、Worktree 围栏、设备配对/撤权、Relay/弱网 | 真实存储/进程切点中断恢复实测；仅在触及多 Host 配对/撤权、路由切换、跨 Host 调度或 Relay 故障恢复时升级使用 `--mode multi-host [--peers N] [--relay]`。 |

## 全链路实测

当改动跨越进程、存储、网络或外部运行时边界时，必须在真实隔离实例上跑通闭环，不能仅依赖 Mock 或合成夹具：

- **默认隔离验收环境（`pnpm accept:env`）**：绝大多数 T1/T2/T4/T5 验收通过 `pnpm accept:env up --name <task> --root <temp-root> --json` 一键拉起独立测试端口 Host + 开发态 H5（Vite HMR、回环鉴权 HTTP/SSE/WebSocket 代理、`/fixtures.html`、仅开发态生效的 `?skipOnboarding=1&appearance=...&locale=...` 验收直达参数、实时弱网/断流故障注入 `pnpm accept:env fault`、一键端到端巡检 `pnpm accept:env smoke` [可选 `--browser-smoke`、`--tablet-cdp`、`--prod-h5`、`--multi-host`]、预置临时 Git 工作区、`<envDir>/bin/inner-ramulus` CLI 封装与自动超时清理看门狗）。**只有非常有必要时**（改动确实触及 Web 生产构建/配对 Cookie、Electron 主进程/毛玻璃/`<webview>`/服务管控、多 Host 路由/Relay 转发或 Capacitor 原生桥）才升级到 `--mode prod-h5 --build`、`--mode desktop`、`--mode multi-host [--peers N] [--relay]` 或项目内置 `pnpm accept:mobile` 模拟器验收（含 Android 调试 WebView CDP `webview-eval`/`webview-console` 与 iOS 模拟器 `ramulus computer` 交互桥接）。
- **外层驱动与内层被测严格分离**：在 Ramulus 会话（`RAMULUS_AGENT_TOKEN`）中验收时，外层 `"$RAMULUS_CLI_BIN"` 仅用于驱动自动化工具（`browser`、`computer`、`genui`）；所有针对被测 Host 的查询与变更都通过 `<envDir>/bin/inner-ramulus`（或 `pnpm accept:env cli --name <task> -- ...`）执行，避免外层绑定凭据误连主 Host。
- **确认源码一致性**：确保启动的 Host、CLI、Web/Desktop 构建产物或 `ramulus-computer` 二进制与当前改动源码及独享端口一致。测试刚用 `pnpm computer:build` 编出的 debug 版 `ramulus-computer` 时，需显式传入 `--computer isolated --computer-bin "$PWD/native/computer/target/debug/ramulus-computer"`（或设置 `RAMULUS_COMPUTER_BIN`），因为默认查找顺序优先命中 `target/release`。
- **彻底隔离状态**：使用任务独享的 `RAMULUS_HOME`（会自动将个人空间、Companion 与托管 Worktree 隔离在 `<RAMULUS_HOME>/spaces` 下；按需可用 `RAMULUS_SPACES_DIR` / `RAMULUS_PERSONAL_DIR` 覆盖）、非默认 `--port`（严禁 `4317`），以及放在仓库之外的临时工作区或隔离原生 Agent 配置目录（如 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`）。不得触碰用户真实的 `~/.ramulus`、`~/Ramulus`、常驻托管 Host 或真实工作区。
- **双向核验与持久化**：从真实用户入口触发流程，同时核验前端/CLI 表现与 Host 权威状态（`inner-ramulus ... --json`、回执、SQLite/文件/Git、SSE/WebSocket 推送），并通过刷新页面或执行 `pnpm accept:env restart-host --name <task> --json` 确认持久化正确且无重复副作用。
- **覆盖负向边界与运行期卫生**：至少验证一条相关的校验失败、越权拒绝、取消中断或原 `commandId` 回执恢复路径；确认无未捕获 Console 报错、异常失败请求/SSE 重连死循环、未处理 Host 异常或残留子进程，完成后通过 `pnpm accept:env down --name <task> --json` 清理。

各表面的隔离启动与清理配方见 [e2e-recipes.md](../../../.agents/skills/ramulus-acceptance/references/e2e-recipes.md)。

## UI 验证

| 目标 | 在 Ramulus 内首选（自举验收） | 回退方案（非 Ramulus 会话、CI 或外层驱动不可用/自测时） |
| --- | --- | --- |
| 开发态/生产态 H5（`pnpm accept:env`）、`fixtures.html`、DOM/CSS/布局 | 外层 `"$RAMULUS_CLI_BIN" browser`（`ramulus-browser`） | `agent-browser` 或独立 CDP（`pnpm accept:tablet --driver cdp`、`smoke --browser-smoke`） |
| 隔离 Electron 桌面端（`--mode desktop`，仅 T3 必要时）：毛玻璃、`<webview>`、原生焦点/IME/弹窗 | 外层 `"$RAMULUS_CLI_BIN" computer` 在指定的测试窗口中后台操作（`ramulus-computer`） | Cua（`cua-driver`，后台优先）；无头启动/preload 冒烟用 `scripts/ci/smoke-electron.mjs` |
| Capacitor 原生移动能力（`apps/mobile`，仅 T3 必要时） | 项目内置 `pnpm accept:mobile`（Android 模拟器 `adb`/`emulator` 与 iOS 模拟器 `xcrun simctl`，直连 `pnpm accept:env`） | 直接 `adb` / `xcrun simctl` / 真机 |

当外观、布局、响应式、主题或交互体验属于结论的一部分时，必须实际查看渲染截图或实时画面，不能只凭 DOM 或无障碍树断言下结论：

- **覆盖真实改动状态**：进入受影响的页面、向导步骤、弹窗、浮层、抽屉或 Inspector，按需覆盖正常有数据、空态、加载/流式态、长文案/多条滚动溢出态、错误/恢复态、焦点/按压态，以及打开/关闭/中断过渡。
- **覆盖受影响视口**：局部改动至少覆盖受影响的桌面（`1440 × 900`）、手机（`390 × 844`）及相关的横屏平板；涉及 Shell、导航栏、顶栏、侧栏、Composer、浮层或多栏布局时，需覆盖 Ramulus 全部四档布局并**同时覆盖横屏与竖屏平板**（`wide`：桌面 `1440 × 900` 与横屏平板 PWA `1180 × 820` / `1024 × 768`；`medium-dock`：横屏平板 H5 `1024 × 640` / `860 × 640`；`medium-sheet`：竖屏平板 `820 × 1180`；`mobile`：手机 `390 × 844`），必要时补测宽屏内窄分屏（`≤ 600px`）与手机短横屏（`≤ 900 × ≤ 500`）。横屏平板 H5/PWA 须重点核查粗指针热区（`≥ 44 × 44px`）、受限竖向高度（`600–768px`）下左下角菜单与浮层的完整呈现，以及 `rail=off` / `rail=on` 双态表现——CI 中由 `tablet-landscape-audit.test.tsx` 与 `pnpm accept:tablet --driver cdp` 自动守门，实机可对任意隔离 `accept:env` 一键运行 `pnpm accept:tablet --env <name> --json` 自动断言并截图复核。
- **覆盖主题、材质与双语**：同时核查浅色与深色模式；修改配色或玻璃 Token 时抽检非默认色板与 `--tl: 0` / `prefers-reduced-transparency` 降级表现；涉及文案、顶栏或固定 `54px` 导航栏时检查 `zh-CN` 与 `en` 下的排版溢出。
- **区分合成数据与真实页面**：`fixtures.html`（`pnpm --filter @ramulus/web build:fixtures`）适合高效覆盖多状态视觉矩阵，但只要涉及真实数据接线或 Electron 外观，仍须在真实 Host + Web/H5 或 Desktop 上复核。
- **看图、修复、复截闭环**：对照 [DESIGN.zh-CN.md](../../../DESIGN.zh-CN.md) 与 [visual-checklist.md](../../../.agents/skills/ramulus-acceptance/references/visual-checklist.md) 逐张细看截图；发现视觉瑕疵立即修复并重新截图确认。
- **直接附带视觉证据（验收与 PR）**：按改动性质选择合适的视觉载体，不要只给文字结论，并确保内容已脱敏：
  - **动画、复杂交互、多步交互流程或动态视觉效果**：最好录制并附带短视频或交互回放（实录或带标注的采帧回放；先正常倍速，必要时补慢放；若环境无法录制则说明原因并改附关键帧截图）。
  - **前端、布局、主题或样式改动（静态视觉）**：最好附带关键最终截图（修复视觉缺陷时附修复前后对比）。
  - **有助于增进理解的场景**：即使不限于纯样式改动，只要截图、标注图或示意图能帮助审阅者或用户更快理解流程、问题复现或方案差异，也建议顺手附图。
  - 在 Ramulus 会话内优先使用 `ramulus-genui`（`data-rm-video` / `data-rm-showcase` / `data-rm-compare` / `data-rm-img`，传入精确绝对路径）展示视频与多图；若其他对话环境明确支持内联 HTML 渲染，按其规范直接内联发出；否则在支持直接展示媒体的环境中直接贴出，仅在纯文本环境中退回提供可读的仓库外文件路径（且不要在汇报前删除被引用的媒体文件）。

### 移动端原生 T3 验收矩阵（`apps/mobile`）

当改动涉及移动端壳布局、主题配色、浮层毛玻璃、系统栏、软键盘、边缘手势或 Capacitor 插件时，除运行 `pnpm verify:changed`（含 `mobile-parity-audit.test.ts` 与 `native-contract.test.ts`）外，还需基于当前工作树重新打包并在 Android 模拟器/真机或 iOS 模拟器上完成以下 8 项核验：

1. **冷启动与启动屏**：浅色与深色系统模式下启动无白屏闪屏、无首屏安全区跳变。
2. **系统栏与边到边沉浸**：切换全部 6 套色板与浅/深外观时，顶部状态栏和底部导航/手势条的图标极性与底层画布颜色同步一致。
3. **系统字体抗变形**：系统字体放大至 130% 时，WebView 控件不发生双重放大，顶栏、底栏与胶囊不截断不变形。
4. **软键盘同构手感**：在 Composer、BottomSheet 与搜索框弹出和收起输入法时，无双重顶起、无 `100dvh` 重排抖动。
5. **边缘手势不冲突**：详情页与设置页左滑返回不与 Android 系统边缘返回手势撞车。
6. **视觉质感拉齐**：单 Host 正常连接时卡片、工作区选择与详情顶栏保持清爽（仅多 Host 或连接异常时展示 Host 徽章），浮层毛玻璃质感正常且尊重 `prefers-reduced-transparency`。
7. **原生桥实测可用**：触感点按（selection）、语音录音、多图相册选择、文件导出分享表与外链 OAuth（`Browser.open`）端到端可用。
8. **产物版本确认**：**设置 › 关于**中显示的构建 SHA 与当前源码一致。

## 证据边界

不得拿弱证据冒充强结论：

- `typecheck`、`lint` 和单元/`happy-dom` 测试不能证明视觉无误或真实端到端可用。
- DOM 或无障碍树查询不能证明视觉对齐、同心圆角、对比度、玻璃层次或无裁切。
- `fixtures.html` 合成数据不能证明真实 Host API、鉴权、SQLite 持久化或 SSE 传输正常。
- Web/H5 浏览器验证不能证明 Electron 原生壳（`preload`、毛玻璃、`<webview>`、本地服务管控）或 Capacitor 原生插件可用。
- Fake Agent 适配器与 `RAMULUS_LIVE_AGENTS=1` 握手（不发送 prompt）不能证明真实 Agent 对话执行、流式输出、权限转发或取消生效。
- Rust 的 `cargo check` 与 `pnpm computer:test -p <crate>` 不能证明真实 `ramulus-computer` daemon 的 IPC/媒体串流、系统权限、后台输入投递或 Host/Desktop 集成正常。
- 在非目标 OS 上编译或测试平台 crate（如在 macOS 上编测 `ramulus-computer-linux` 或 `ramulus-computer-windows`）只验证了 stub，不能代表对应操作系统的原生验收。

## 报告

报告需包含改动面与命中的验收级别、被测源码与隔离环境、本地 L0–L2 和线上 L3–L5 分别执行的命令与结果、全链路实测观测、视觉覆盖矩阵（表面 × 视口 × 主题 × 状态）、看图结论与关键视觉证据——涉及动画、复杂交互、多步交互流程或动态视觉效果时附交互短视频，涉及前端与样式改动时附关键最终截图或前后对比，图片有助于理解时也建议配图（在 Ramulus 内优先通过 `ramulus-genui` 展示，其他环境明确支持内联 HTML 渲染时按其规范内联发出，支持直接发图/视频时直接贴出，否则给出可读的仓库外文件路径）——以及所有未运行或受阻项。合成夹具、仅浏览器、桌面原生、移动原生与真实 Agent 的证据必须严格分开说明。
