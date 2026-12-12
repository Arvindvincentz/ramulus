---
title: Мульти-Host, привязка мобильных устройств и собственный Relay
description: Подключайте Desktop, Mobile, Web/H5 и CLI к нескольким Host через LAN, Tailscale или Docker-контейнер Noise E2EE Relay одной командой.
section: guides
order: 6
---

# Мульти-Host, привязка мобильных устройств и собственный Relay

[English](../../en/guides/multi-host-and-relay.md)

С первого дня Ramulus строится вокруг **топологии M:N** с **единым адаптивным UI** и **единой логикой Host**, связывая Desktop, планшет, iOS/Android, H5/Web/PWA и CLI сразу с несколькими Host (ноутбук, рабочая станция, облачные серверы и будущие управляемые хосты).

## Что можно делать с телефона, планшета и в `ramulus.app`

Поскольку все клиенты работают поверх единого контракта Host и `@ramulus/client`, мобильное приложение и облачная PWA без установки **[`ramulus.app`](https://ramulus.app)** обеспечивают полноценный паритет с десктопом:

- **Мгновенные подтверждения и ответы** — одобряйте нативные разрешения и отвечайте на вопросы агента в одно касание.
- **Просмотр реальных файлов проекта** — открывайте дерево каталогов и исходный код напрямую с удалённого Host.
- **Богатый рендеринг и предпросмотр** — код с подсветкой, Markdown, документы и живые HTML / React артефакты.
- **Интерактивный Generative UI (`GenUI`)** — работайте с графиками, сравнениями и карточками решений прямо с сенсорного экрана.
- **Полная проверка изменений (Diff)** — ревьюите виртуализированные Git Diff и правки в Worktree на ходу.
- **Рекурсивная оркестрация агентов** — запускайте, направляйте, ветвите и контролируйте мульти-агентные задачи, а при необходимости перехватывайте Browser или Computer.

## Три маршрута передачи (автоматическое переключение)

Когда привязанное устройство подключается к удалённому Host, Ramulus автоматически выбирает маршрут в порядке близости и минимальной задержки:

1. **LAN** — прямое подключение в той же сети Wi-Fi или локальной подсети.
2. **Tailscale** — прямой маршрут через частную WireGuard-сеть tailnet.
3. **Собственный E2EE Relay (`@ramulus/relay`)** — зашифрованный WebSocket-туннель с нулевым доверием поверх публичного интернета на базе **протокола Noise** (`@ramulus/relay-transport`). Relay лишь пересылает непрозрачные шифрованные кадры и никогда не видит открытые HTTP-запросы, токены, стенограммы или видеопотоки экрана.

Переопределить приоритет маршрута для любого Host можно в любой момент:

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay
pnpm ramulus host use studio --route tailscale # Зафиксировать конкретный маршрут
```

## Привязка другого устройства или смартфона

Каждое приглашение явно ограничивается принципом наименьших привилегий — конкретными Workspace и набором разрешений, никогда «всё или ничего»:

```sh
# 1. На машине Host: выпустить одноразовое приглашение с ограниченной областью
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. На принимающей машине (CLI): проверить отпечаток Ed25519 Host и подтвердить
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. В любой момент проверить или отозвать привязанные устройства на исходном Host
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

В интерфейсе Mobile или Desktop откройте **Настройки › Host и подключения**, чтобы отсканировать QR-код или вставить приглашение напрямую.

## Развёртывание собственного Relay одной командой (Docker + автоматический HTTPS)

Запустите собственный E2EE Relay с автоматическим TLS от Let's Encrypt (через Caddy) и опциональной веб-оболочкой Mobile Web/H5 без установки приложений (`https://relay.yourdomain.com/invite#<payload>`):

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **Автовыдача без состояния по Ed25519**: база данных не требуется. Host подписывает `POST /v1/provision` своим идентификационным ключом Ed25519 и получает детерминированные учётные данные, сохраняющие силу после перезапусков Relay.
- **Веб/H5-доступ без установки**: откройте [ramulus.app](https://ramulus.app) в любом браузере (или включите `RAMULUS_RELAY_WEB_DIST`), чтобы отсканировать QR-код Host поверх Noise E2EE — без установки Tailscale или нативного приложения.
- **Ramulus Cloud Relay**: не хотите обслуживать VPS, домен и push-сертификаты APNs/FCM? Управляемый мультирегиональный E2EE Relay и мобильные push-уведомления без настройки описаны в [Ramulus Cloud](https://ramulus.dev/ru/cloud/).

## Кросс-Host делегирование Agent

После одобрения оператором связи `PeerHostBinding` (`ramulus host peer add`) Agent-координатор на вашем ноутбуке может делегировать задачи в Workspace на удалённом сервере сборки, строго соблюдая списки разрешённых узлов с нулевым доверием (`--allow-peer <host-id>`):

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
