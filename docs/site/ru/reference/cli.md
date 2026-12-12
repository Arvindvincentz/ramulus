---
title: Справочник CLI и контракт автоматизации
description: Полный обзор 33 семейств команд CLI Ramulus, JSON-конверта, детерминированных кодов возврата 0–6, Pinned Agent Mode и URI ramulus://.
section: reference
order: 1
---

# Справочник CLI и контракт автоматизации

[English](../../en/reference/cli.md)

**CLI `ramulus`** (`@ramulus/cli`) — полноправный клиент поверх `@ramulus/client`, использующий точно такой же HTTP/SSE-контракт Host, как Desktop, Mobile и Web/H5. Он поддерживает как локализованный вывод для чтения в терминале (`en` / `zh-CN`), так и строго детерминированные англоязычные JSON-конверты для скриптов и самооркестрации Agent.

## Запуск через npm

После [установки](../getting-started/quickstart.md#npm) замените `ramulus` в начале примеров ниже на `ramulus-ai cli`. Пакет npm с именем `ramulus` принадлежит другому проекту.

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
```

Выполните первую команду в одном терминале, а остальные две в другом. Не передавайте ссылки для сопряжения третьим лицам.

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### Пакеты для разработчиков

- Локальная автоматизация · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.md)
- Размещение на своём сервере · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.md)
- Собственные агенты ACP · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.md)

## Четырёхуровневая справка и самообнаружение

Флаги не нужно угадывать — каждая команда зарегистрирована декларативно и доступна для интроспекции:

```sh
ramulus --help                         # H0: Семейства команд верхнего уровня
ramulus <family> --help                # H1: Подкоманды внутри семейства
ramulus <family> <subcommand> --help   # H2: Флаги, типы и примеры
ramulus help <topic>                   # H3: Встроенные концептуальные руководства
ramulus commands --json                # Полный машиночитаемый каталог команд
ramulus schema <command> --json        # Точная JSON Schema для одной команды
ramulus completion <zsh|bash|fish>     # Скрипты автодополнения для оболочки
```

## Семейства команд (33 семейства + `vault`)

| Группа | Семейства команд |
| --- | --- |
| **Ядро и интроспекция** | `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion` |
| **Проекты и код** | `project` (`projects`), `workspace`, `worktree`, `git`, `terminal` |
| **Agent и оркестрация** | `agent`, `assignment`, `graph`, `executors` (`agents`), `extensions`, `usage` |
| **Встроенные возможности** | `browser`, `computer`, `genui`, `plan`, `run`, `pet`, `spec`, `history` |
| **Library и учётные данные** | `library`, `skills`, `profile`, `suite`, `vault` |
| **Host и мультиустройства** | `host` (`status`, `review`, `apply`, `restart --when-idle`, `pair`, `invite`, `add`, `use`, `list`, `devices`, `revoke`, `peer`, `capacity`, `recommend`) |

## Детерминированный JSON-конверт и коды возврата

Передайте `--json` любой команде, чтобы получить стабильный машинный контракт:

```json
{
  "ok": true,
  "schemaVersion": 1,
  "command": "status",
  "hostId": "h-local",
  "dataEpoch": 1,
  "data": {}
}
```

| Код возврата | Значение | Рекомендация для автоматизации |
| --- | --- | --- |
| `0` | Успех (включая `--help` и `version`) | Продолжайте в штатном режиме |
| `1` | Ошибка среды выполнения, транспорта или `5xx` от Host | Проверьте stderr / `error.message` |
| `2` | Неверные аргументы, флаги, схема или неизвестная команда | Исправьте вызов команды |
| `3` | Ошибка аутентификации, запрещённая область или нарушение Pinned Agent Mode | **Не повторяйте запрос** и не пытайтесь переопределить учётные данные |
| `4` | Ресурс не найден (`404`) | Проверьте ID ресурса или выбранный Host |
| `5` | Конфликт, ограничение частоты, отказ по квоте/ограничителю (`busy`, `workspace_busy`) или таймаут ограниченного ожидания | Фоновая работа продолжается после таймаута; проверьте состояние перед действием |
| `6` | **`outcome_unknown`** (ответ потерян после отправки) | **Всегда сначала проверяйте `ramulus receipt get <command-id> --json` перед повтором** |

## Pinned Agent Mode

Когда Host запускает внешний Agent внутри Ramulus, он передаёт `RAMULUS_AGENT_TOKEN` и добавляет приватную обёртку CLI в начало `PATH` дочернего процесса. В режиме **Pinned Agent Mode**:

- CLI жёстко привязан к выдавшему токен Host и никогда не читает локальные операторские токены.
- Передача `--host`, `--hosts`, `--all-hosts` или команд, доступных только оператору, немедленно завершается с кодом `3`.
- Авторизованное кросс-Host делегирование идёт исключительно через проверенную привязку `PeerHostBinding` исходного Host.

## Грамматика URI `ramulus://` и переменные окружения

Вставьте любой URI `ramulus://` в Workbench (`⌘K`) или передайте его в `ramulus resolve <uri>`:

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

Основные переменные окружения:

| Переменная | Назначение |
| --- | --- |
| `RAMULUS_HOME` | Домашний каталог продукта (`~/.ramulus` по умолчанию) |
| `RAMULUS_HOST_URL` | Пользовательский loopback-адрес Host (например, `http://127.0.0.1:4317`) |
| `RAMULUS_LOCALE` | Переопределение локали терминального UI (`en` или `zh-CN`; `--json` остаётся на английском) |
| `RAMULUS_AGENT_<ID>_BIN` | Переопределение пути к исполняемому файлу конкретного внешнего Agent |
| `RAMULUS_RELAY_URL` | WebSocket URL собственного Relay |
