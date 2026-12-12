---
title: Введение в Ramulus
description: Local-first рабочая среда для нативного подключения, оркестрации и управления более чем 18 внешними ИИ-агентами программирования на десктопе, в вебе, на мобильных устройствах и в CLI.
section: getting-started
order: 1
---

# Введение в Ramulus

[English](../en/index.md)

**Ramulus** с первого дня создан, чтобы объединить **все ваши устройства**—телефон, планшет, ноутбук, рабочую станцию, собственные облачные серверы, несколько Host и будущие управляемые машины—с **Codex, Claude Code, Antigravity, Pi, Oh My Pi (omp) и ещё 18+ внешними Agent** на базе **единого адаптивного UI** и **единой логики Host**.

Поддерживает **Desktop (macOS / Windows / Linux)**, **iOS и Android**, **H5 / Web / PWA** и **CLI**, а также мгновенную облачную PWA без установки **[`ramulus.app`](https://ramulus.app)**. Сочетает нативное подключение агентов, рекурсивную оркестрацию, автоматизацию и прозрачность исполнения, продуманный UI/UX и интерактивные карточки **Generative UI (GenUI)**.

## Почему Ramulus

- **Нативная интеграция Agent с минимальным вмешательством** — первоклассные адаптеры для **18 встроенных внешних Agent** (Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI, Grok Build, GitHub Copilot CLI, Kiro, Kimi Code, CodeBuddy, Hermes Agent, Cline, Oh My Pi, Goose, Devin, Qoder и DeepSeek Harness), а также **пользовательские ACP Agent** и официальный **ACP Registry**. Ramulus никогда не изменяет `~/.claude`, `~/.codex` или ваши репозитории, если вы явно не включите Native Sync.
- **Один авторитетный Host, четыре клиентские поверхности** — каждый клиент: Electron Desktop, Capacitor iOS/Android Mobile, Vite PWA Web/H5 и CLI `ramulus` — взаимодействует с **Host** через один и тот же типизированный SDK `@ramulus/client` по HTTP и Server-Sent Events (SSE).
- **Настоящая оркестрация, а не вкладки с чатами** — организуйте работу по модели `Project → Workspace / Worktree → Agent`, запускайте рекурсивные дочерние Agent и DAG-графы, отслеживайте зависимости в Coordination Graph, создавайте форки бесед нативно или с переносом контекста и планируйте автономные запуски в Plans.
- **Встроенные среды исполнения** — инспектируйте и автоматизируйте веб-приложения с помощью **Ramulus Browser** (снимки `@eN`, Co-Pilot, перехват холста с мобильного) и управляйте нативными GUI-приложениями на виртуальных HiDPI-дисплеях через Rust-драйвер **Ramulus Computer** под лицензией MIT.
- **Local-first и приватность по умолчанию** — ваш код, стенограммы, база SQLite (`host.db`) и хранилище `SecretVault` на базе системной связки ключей остаются на вашей машине. Удалённый доступ работает по LAN, Tailscale или через самостоятельно развёрнутый Relay со сквозным шифрованием Noise, где сервер ретрансляции никогда не видит открытый трафик.

## Выберите свой путь

| Задача | С чего начать |
| --- | --- |
| Скачать Ramulus или запустить через npm либо из исходного кода | [Быстрый старт](getting-started/quickstart.md) |
| Разобраться с Host, Project, Workspace, Worktree и Agent | [Базовые концепции и рабочая модель](getting-started/work-model.md) |
| Подключить Claude Code, Codex, OpenCode или свой ACP | [18+ встроенных внешних Agent](agents/overview.md) |
| Запускать агентов параллельно в многоуровневых Git Worktree | [Workbench и Git Worktree](guides/workbench-and-worktrees.md) |
| Координировать многоагентные DAG, форки и пакеты контекста | [Многоагентная оркестрация](guides/orchestration.md) |
| Подключить телефон или развернуть свой E2EE Relay | [Мульти-Host и собственный Relay](guides/multi-host-and-relay.md) |
| Изучить флаги CLI, коды возврата и Pinned Agent Mode | [Справочник CLI](reference/cli.md) |
| Проверить жёсткие границы авторизации и гарантии шифрования | [Безопасность, разрешения и приватность](reference/security-and-privacy.md) |

## Open Core и статус проекта

Ramulus Core имеет открытый исходный код на [GitHub (`ramulus-ai/ramulus`)](https://github.com/ramulus-ai/ramulus) под лицензией **Apache License 2.0** (кроссплатформенный нативный драйвер в `native/computer/` — независимый форк [`trycua/cua`](https://github.com/trycua/cua) под лицензией **MIT**). Веб/H5-версия Workbench без установки доступна в любое время на [ramulus.app](https://ramulus.app); запишитесь в лист ожидания на [ramulus.dev](https://ramulus.dev/ru/#waitlist), чтобы получить ранний доступ к подписанным установщикам и **Ramulus Cloud** (управляемый мультирегиональный E2EE Relay, мобильные push-уведомления без настройки, E2EE-синхронизация между устройствами и облачные песочницы Host).
