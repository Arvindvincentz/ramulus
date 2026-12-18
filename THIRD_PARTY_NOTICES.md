# Third-Party Notices

Ramulus is licensed under the Apache License, Version 2.0 (see [LICENSE](LICENSE)), except for the `native/computer/` Rust workspace which remains licensed under the [MIT License](native/computer/LICENSE.md). Brand assets and marks are governed separately by [TRADEMARKS.md](TRADEMARKS.md).

This repository maintains an explicit open-source license compliance policy enforced by `pnpm check:licenses` in CI. Strong copyleft (`AGPL`, `GPL`), source-available (`BSL`, `SSPL`, `FSL`), and proprietary components may not be linked or compiled into Ramulus packages.

## Computer Control (`native/computer/`)

The `native/computer/` Rust driver workspace incorporates and builds upon the MIT-licensed `libs/cua-driver/rust` core of [`trycua/cua`](https://github.com/trycua/cua) (baseline `v0.75.2`, commit `d9566517240c77bbeda2415ca0b1c1b7c0e41bfe`). It also adapts selected changes through `cua-driver-rs-v0.76.8` (`afa160b60648a5f5bca5a78b4eff3ad8cdb3ad99`).

- Batch targeting, element tokens and lookup retries — [#9425](https://github.com/trycua/cua/pull/9425), [#9556](https://github.com/trycua/cua/pull/9556), [#9649](https://github.com/trycua/cua/pull/9649).
- Browser snapshot coverage, selection counts and CSS geometry — [#9580](https://github.com/trycua/cua/pull/9580), [#9581](https://github.com/trycua/cua/pull/9581), [#9585](https://github.com/trycua/cua/pull/9585).
- Browser field replacement and typing readback — [#9593](https://github.com/trycua/cua/pull/9593), [#9605](https://github.com/trycua/cua/pull/9605).
- macOS text delivery and web element focus — [#9523](https://github.com/trycua/cua/pull/9523), [#9531](https://github.com/trycua/cua/pull/9531).
- Windows text delivery, window-scoped UI Automation, argument quoting and cursor timing — [#9516](https://github.com/trycua/cua/pull/9516), [#9534](https://github.com/trycua/cua/pull/9534), [#9537](https://github.com/trycua/cua/pull/9537), [#9699](https://github.com/trycua/cua/pull/9699).

Preserve the following MIT attributions in every source and binary distribution.

- **Cua Driver (`trycua/cua`, `libs/cua-driver`)** — MIT License, Copyright (c) 2025 Cua AI, Inc. and Copyright (c) 2026 Cua AI, Inc.
- **[Omarchy keymap patch](https://github.com/omacom/omarchy-pkgs/pull/473)** — MIT License, Copyright (c) David Heinemeier Hansson. Spencer Bull’s patch was adapted for the optional Hyprland helper.
- **trope-cua** (`https://github.com/voctory/trope-cua`) — MIT License, Copyright (c) 2026 Victor Vannara (Windows cursor overlay, background input, layered pixel-click dispatch, selected cursor-motion parameters).
- **Interface-Agent** (`https://github.com/francedot/Interface-Agent`) — MIT License, Copyright (c) 2024 Francesco Bonacci (Windows UI Automation tree walk, window enumeration, InvokePattern / ValuePattern).
- **yabai** (`https://github.com/koekeishiya/yabai`) — MIT License, Copyright (c) 2019 Åsmund Vikane (macOS SkyLight focus-without-raise sequence).
- **QuickJS-ng** (`https://github.com/quickjs-ng/quickjs`) — MIT License, Copyright (c) 2017-2026 Fabrice Bellard; (c) 2017-2024 Charlie Gordon; (c) 2023-2026 Ben Noordhuis; (c) 2023-2026 Saúl Ibarra Corretgé (embedded JavaScript engine for sandboxed scripts).
- **rquickjs** (`https://github.com/DelSkayn/rquickjs`) — MIT License, Copyright (c) 2020 Mees Delzenne; (c) 2025 Rquickjs Contributors (Rust bindings for QuickJS-ng).
- **T3 Code** (`https://github.com/pingdotgg/t3code`) — MIT License, Copyright (c) 2026 T3 Tools Inc. (Linux Wayland/GNOME capture, libei input acknowledgement, and session-bus helper improvements).

## Linux Wayland protocol

The [wayland-protocols-plasma 0.3.12](https://crates.io/crates/wayland-protocols-plasma/0.3.12) Rust crate declares MIT. The Plasma window management protocol description used to generate the Linux bindings, `plasma-window-management.xml`, carries a separate notice, Copyright (c) 2013-2014 Pier Luigi Fiorini, LGPL-2.1-or-later. Linux releases include the XML and the LGPL 2.1 text, with matching driver source and rebuild instructions at the release download location.

## Desktop tools

The release installer includes [uv and uvx](https://github.com/astral-sh/uv/tree/0.8.3) and [ripgrep](https://github.com/BurntSushi/ripgrep/tree/14.1.1). See the accompanying distribution notices for the license texts. Bun and Git for Windows are separate installations. Their respective [Bun](https://github.com/oven-sh/bun/blob/main/LICENSE.md) and [Git](https://github.com/git-for-windows/git/blob/main/COPYING) terms apply to those downloads.

## iOS dependencies

These Swift packages use the MIT text below.

- **capacitor-swift-pm 8.6.0** — Copyright (c) 2022-present Drifty Co.
- **ion-ios-camera 2.0.1** — Copyright (c) 2026 Ionic
- **ion-ios-filesystem 2.0.1** — Copyright (c) 2025 Ionic
- **OSBarcodeLib-iOS 3.0.1** — Copyright (c) 2022 OutSystems

## Android dependencies

These Android libraries use the MIT text below.

- **[ionbarcode-android 2.1.2](https://github.com/OutSystems/OSBarcodeLib-Android/blob/2.1.2/LICENSE)** — Copyright (c) 2022 OutSystems
- **[ioncamera-android 1.0.3](https://github.com/ionic-team/ion-android-camera/blob/1.0.3/LICENSE)** — Copyright (c) 2026 Ionic
- **[ionfilesystem-android 2.0.0](https://github.com/ionic-team/ion-android-filesystem/blob/2.0.0/LICENSE)** — Copyright (c) 2025 Ionic

Firebase Messaging 25.0.1 uses [Apache-2.0](LICENSE). Separate SDK terms apply to [ML Kit Barcode Scanning 17.3.0](https://developers.google.com/ml-kit/terms) and [Google Play services base](https://developer.android.com/studio/terms). Consult the Android release dependency report for the resolved versions.

## Optional models and external Agents

The model catalog links to downloads. Model weights, voices, external Agent executables and provider accounts have their own terms. Review the license of the exact model and conversion before hosting or redistributing it. In particular, [SenseVoiceSmall](https://huggingface.co/FunAudioLLM/SenseVoiceSmall) from the FunAudioLLM team uses a [separate model agreement](https://github.com/modelscope/FunASR/blob/main/MODEL_LICENSE). The catalog uses the [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models) conversion.

## Notable Transitive JavaScript Dependencies

Most JavaScript dependencies in the pnpm workspace use permissive licenses (`MIT`, `Apache-2.0`, `BSD-*`, `ISC`, `0BSD`). The following transitive dependencies carry explicit notices:

- **`elkjs`** (`https://github.com/kieler/elkjs`) — Dual-licensed under Eclipse Public License 2.0 (`EPL-2.0`) OR `GPL-3.0-or-later`; used under **EPL-2.0** as an unmodified transitive layout dependency (via Mermaid). The corresponding [elkjs 0.12.2 sources](https://github.com/kieler/elkjs/tree/4ef2a1def157aab8a5ba6ae0807f888c982f8f7d) and [Eclipse Layout Kernel v0.12.2 sources](https://github.com/eclipse-elk/elk/tree/v0.12.2) are available under EPL-2.0.
- **`mediabunny`** — Desktop uses the unmodified 1.66.5 dependency under MPL-2.0. The [corresponding source](https://github.com/Vanilagy/mediabunny/tree/52ca0157194bad6ae3f2a4238cf7cffaa7b8449a) is also in `src/` of the [published package](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.5.tgz).
- **`khroma`** (`https://github.com/fabiospampinato/khroma`) — Licensed under the **MIT License** (transitive color utility whose npm `package.json` omits the SPDX `license` field; license text is provided in its upstream repository).

## File icons and integration artwork

- **[Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme)** — MIT License, Copyright (c) 2025 Material Extensions. The 48 SVGs in `design/assets/file-icons/` and their Workbench copies correspond to the same filenames under `icons/` in [material-icon-theme 5.41.0](https://www.npmjs.com/package/material-icon-theme/v/5.41.0), with accessibility attributes added to each SVG root.
- **[Lobe Icons](https://github.com/lobehub/lobe-icons)** — MIT License, Copyright (c) 2023 LobeHub. Agent and provider SVGs match artwork or paths in [@lobehub/icons-static-svg 1.107.0](https://www.npmjs.com/package/@lobehub/icons-static-svg/v/1.107.0) and [1.80.0](https://www.npmjs.com/package/@lobehub/icons-static-svg/v/1.80.0) for Qwen. The Codex artwork uses the foreground path only. Both Claude copies match `claude-color.svg` after normalizing the SVG root and title.
- **[ACP Registry contributors](https://github.com/agentclientprotocol/registry/tree/04610330fb6ad51d21f1ada2366ba0ef7bc9f9c7)** — the registry is published under the [Apache License 2.0](LICENSE). Matching Agent icons have changes to dimensions, titles, character encoding or formatting.
- **[Paseo](https://github.com/getpaseo/paseo/blob/06cd31178e1c36ac8ec71663a2bbc9d765df5a86/LICENSE)** — Copyright (c) 2025-present Mohamed Boudra. The [Codewhale, Gajae Code and Hoplite SVGs](https://github.com/getpaseo/paseo/tree/06cd31178e1c36ac8ec71663a2bbc9d765df5a86/packages/app/src/assets/acp-provider-icons) match after removing fixed dimensions and normalizing titles. The [Oh My Pi component](https://github.com/getpaseo/paseo/blob/06cd31178e1c36ac8ec71663a2bbc9d765df5a86/packages/app/src/components/icons/omp-icon.tsx) contains the same path, rendered here as standalone SVG. Paseo uses Apache-2.0 and expressly preserves third-party components’ own licenses.
- **[Pi](https://pi.dev/)** — Copyright (c) 2026 Earendil Inc. We rescaled the three colored paths of the [light-background logo](https://pi.dev/logo-on-light.svg) to a 24-unit canvas. The [Pi code repository](https://github.com/earendil-works/pi/blob/06186461d5324db7b6f1dd987b482c912bc0c848/LICENSE) uses MIT. The website logo’s redistribution terms require separate confirmation.

The shared MIT text appears below. The source inventory at `scripts/integration-icons.tsv` records comparisons for each Agent and provider SVG. The original sources of the Workbench provider files for Azure, Fireworks, Groq, LM Studio, Magpie, Ollama, OpenRouter, SiliconFlow, Together and Volcengine remain unverified. Matches identify artwork in the cited collections. They do not establish permission to use individual brands. Third-party names and marks identify integrations and belong to their respective owners. No affiliation or endorsement is implied.

## Trademark Notice

"Cua", "Cua Spaces", "Cua Driver", and the Cua logo are trademarks of Cua AI, Inc. Ramulus is an independent open-source project and is not affiliated with or endorsed by Cua AI, Inc. Forked and modified driver components are distributed under the independent **Ramulus Computer** name.

"Ramulus" and the Ramulus brand marks are trademarks of the Ramulus project. See [TRADEMARKS.md](TRADEMARKS.md).

## MIT License (Shared Upstream Text)

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
