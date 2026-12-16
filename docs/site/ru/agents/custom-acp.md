---
title: Пользовательские ACP Agent и ACP Registry
description: Устанавливайте проверенных агентов из официального ACP Registry или подключайте любой локальный исполняемый файл с поддержкой Agent Client Protocol (ACP v1).
section: agents
order: 2
---

# Пользовательские ACP Agent и ACP Registry

[English](../../en/agents/custom-acp.md)

Помимо 21 встроенных адаптеров, Ramulus реализует полную спецификацию **Agent Client Protocol (ACP v1)**, позволяя за считаные секунды подключить любой совместимый open-source, внутренний или экспериментальный Agent программирования.

## Установка из официального ACP Registry

Ramulus подключается напрямую к официальному ACP Registry (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) исключительно по HTTPS с жёсткими ограничениями на перенаправления и размер ответов, SSRF-защитой от приватных IP, fail-closed проверкой SHA-256 и защитой от zip-slip / realpath при распаковке.

Для скачивания двоичного файла нужна сумма SHA-256 от поставщика. Параметр `custom-add --isolate-home` позволяет создать отдельные профили HOME и XDG. Существующие пользовательские определения имеют приоритет перед встроенными адаптерами с тем же ID.

Искать и устанавливать проверенные Agent можно в **Настройки › Agents › ACP Registry** или через CLI:

```sh
# Поиск по официальному каталогу ACP Registry
pnpm ramulus agents registry "code"

# Принудительно обновить метаданные каталога
pnpm ramulus agents registry --refresh

# Установить агента через проверенный бинарник, npx или uvx
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

Записи каталога, соответствующие одному из 21 встроенных первоклассных адаптеров Ramulus, автоматически сопоставляются с более функциональным нативным адаптером вместо создания дублирующей универсальной записи.

## Регистрация локального пользовательского ACP Agent

Если вы разработали внутренний ACP-сервер или хотите протестировать локальную сборку CLI, сначала проверьте рукопожатие ACP `initialize` (без промптов и без shell-интерполяции через `shell: false`), а затем зарегистрируйте исполнитель:

```sh
# 1. Проверить рукопожатие ACP initialize без запуска сессии
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. Зарегистрировать пользовательский ACP-исполнитель на выбранном Host
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. Просмотреть список или удалить пользовательские ACP-исполнители
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

После регистрации пользовательские ACP Agent автоматически получают:

- Изолированное обнаружение моделей и уровней рассуждения (с фоновым прогревом и кэшированием в `executor-cache.json`)
- Нативные запросы разрешений ACP, потоковую передачу вызовов инструментов и проброс серверов MCP
- Нативную поддержку `fork`, если сервер объявляет `sessionCapabilities.fork`
- Полную осведомлённость о встроенных Skill из `ramulus-env` (плюс компактные напоминания после компактификации контекста по `compaction_update`)

## Переопределение пути к бинарному файлу

Для любого встроенного исполнителя задайте переменную `RAMULUS_AGENT_<ID>_BIN` перед запуском Host, чтобы протестировать кастомную или nightly-сборку без изменения системного `PATH`:

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
