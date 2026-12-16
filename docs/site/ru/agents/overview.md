---
title: 21+ встроенных внешних Agent
description: Нативная интеграция с минимальным вмешательством для Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI и ещё 15 агентов программирования с поддержкой ACP v1.
section: agents
order: 1
---

# 21+ встроенных внешних Agent

[English](../../en/agents/overview.md)

Ramulus относится к внешним агентам программирования как к полноправным участникам системы. Каждый адаптер запускает ваш установленный CLI напрямую и общается по его собственному структурированному протоколу — сохраняя кэш промптов, историю сессий, нативные одобрения инструментов, параметры рассуждения и встроенные слеш-команды.

## Матрица встроенных адаптеров

| ID исполнителя | Agent | Протокол обмена | Команда | Нативные особенности |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | `app-server` JSON-RPC | `codex app-server` | Нативные разрешения, глубина рассуждения, быстрый режим, нативные хуки (6 событий), метаданные веб-активности, постраничное чтение логов субагентов |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | Долгоживущий процесс с прогретым кэшем промптов, нативные режимы разрешений, модель и effort, потоковый вывод субагентов, хуки и MCP на уровне Agent через `--settings` |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | Нативный `_meta.antigravity.systemPrompt.append`, глубина рассуждения по семействам, нативный `fork`, асинхронная корреляция транскриптов субагентов |
| `pi` | **Pi** | RPC | `pi --mode rpc` | Уровни рассуждения по моделям, строгий read-only режим через `--tools`, инкрементальные дельты инструментов, регистрация Streamable HTTP MCP |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | Изолированный по процессу `OPENCODE_CONFIG_CONTENT`, раздельные effort и fast-режим, нативный `fork`, встроенные субагенты |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | Изолированное представление расширений Gemini для каждого Agent под Skill и хуки `AfterAgent`, нативное переключение модели по ACP |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | Нативные инструкции и Skill в `_meta.rules`, `_meta.reasoningEfforts`, `autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | Сопоставление разрешений `allow_all` (`off`/`auto`/`on`), изолированное обнаружение каталога моделей |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | Изолированные профили `KIRO_HOME`, фоновый прогрев уровней effort, маппинг `ask`/`auto`/`full` |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | Изолированные профили `KIMI_CODE_HOME`, встроенное определение effort по моделям, ускоренный режим Highspeed, нативный `fork` |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | Полный 4-режимный маппинг разрешений (`read-only`/`ask`/`auto`/`full`), изолированный `CODEBUDDY_CONFIG_DIR`, подстановка кастомного API-шлюза |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | Изолированные профили `HERMES_HOME`, `thought_level` на уровне сессии, нативный `fork`, чистое завершение отсоединённых демонов |
| `cline` | **Cline** | ACP v1 | `cline --acp` | Маппинг `auto_approve`, изолированное обнаружение моделей, свёртка быстрых вариантов |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | Маппинг `--approval-mode`, прогрев уровней effort по моделям, нативный `fork` |
| `goose` | **Goose** | ACP v1 | `goose acp` | Маппинг `approve`/`smart_approve`/`auto`, изолированное XDG-обнаружение, встроенный опрос effort |
| `devin` | **Devin** | ACP v1 | `devin acp` | Параллельное определение effort и скорости по семействам (`standard`/`fast`/`ultrafast`), режимы `smart`/`bypass` |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | Изолированное обнаружение через `--config-dir`, effort по моделям, нативный `fork` |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | Маппинг `DSH_PERMISSION_MODE`, встроенное определение effort, поддержка роутера Skill |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | Список разрешённых инструментов чтения и нативное ветвление |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | Даже с Magpie нужна учётная запись Factory |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | Вход по регионам, уточнения во время хода и статус цели при поддержке среды |

Для локального каталога Magpie выберите Magpie в мастере входа или выполните `pnpm ramulus agents login <executor> --method magpie_gateway`. Kilo поддерживает ключ шлюза. Для Factory Droid и MiniMax Code нужен локальный шлюз без ключа на Host.

## Единые элементы управления поверх разных протоколов

### Четырёхрежимный маппинг разрешений

Ramulus нормализует разрешения к четырём понятным режимам в редакторе запроса и CLI (`read-only`, `ask`, `auto`, `full`) и транслирует каждый режим в нативный эквивалент внешнего Agent, одновременно независимо обеспечивая режим `read-only` во всех API Host, терминалах, Worktree и маршрутах делегирования.

### Независимые глубина рассуждения и быстрый режим

Разные Agent называют настройки рассуждения несовместимыми способами (`effort`, `thought_level`, `thinkingLevel`, `<model>-thinking`, `<model>-fast`, `speed`). Ramulus сводит их к двум аккуратным элементам управления:

- **Thinking Effort (Глубина рассуждения)**: упорядоченная шкала `off → auto → minimal → low → medium → on → high → xhigh → max → ultra` (отображаются только значения, поддерживаемые выбранной моделью).
- **Fast Tier (Быстрый режим)**: отдельный переключатель везде, где у модели есть ускоренный вариант (например, Codex Fast, Anthropic Fast в OpenCode, Devin Fast/Ultrafast или Kimi Highspeed).

### Один долгоживущий процесс на сессию

Каждый активный диалог Agent удерживает один постоянный CLI-процесс в собственной группе процессов Unix, благодаря чему кэш промптов между ходами и сессионные разрешения остаются прогретыми. При закрытии сессии или остановке Host Ramulus чисто завершает всю группу процессов, не оставляя осиротевших дочерних процессов и каналов.

## Управление жизненным циклом ПО

Ramulus ищет внешние бинарники в строгом порядке приоритета:

1. Явное переопределение `RAMULUS_AGENT_<ID>_BIN`
2. Изолированная версия под управлением Host (`ramulus_managed`)
3. Системный `PATH` и `~/.local/bin`

Установка по умолчанию использует официальный глобальный канал каждого Agent (**Native Global First** — Homebrew, глобальный npm или официальный установщик), а обновления следуют обнаруженному источнику установки, чтобы Ramulus никогда не конфликтовал с вашим пакетным менеджером. Изолированные управляемые бинарники остаются доступными, если вам нужны атомарное переключение версий или откат:

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
