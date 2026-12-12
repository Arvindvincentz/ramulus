---
title: Multi-Host, emparejamiento móvil y Relay autoalojado
description: Conecta Desktop, Mobile, Web/H5 y CLI a varios Hosts mediante LAN, Tailscale o un Relay Docker E2EE con Noise en un solo comando.
section: guides
order: 6
---

# Multi-Host, emparejamiento móvil y Relay autoalojado

[English](../../en/guides/multi-host-and-relay.md)

Desde el primer día, Ramulus adopta una **topología M:N** con **una UI multidispositivo unificada** y **una lógica Host común**, conectando Desktop, Tablet, iOS/Android, H5/Web/PWA y CLI con múltiples Hosts (portátil, estación de trabajo, servidores cloud y futuros Hosts gestionados).

## Qué puedes hacer desde Móvil, Tablet y `ramulus.app`

Al compartir el mismo contrato Host y `@ramulus/client`, abrir la app móvil o la PWA instantánea **[`ramulus.app`](https://ramulus.app)** ofrece paridad real de ingeniería:

- **Aprobaciones y preguntas al instante** — Confirma permisos nativos y responde al agente con un toque.
- **Explora archivos reales** — Navega árboles de directorios y código fuente directamente en tu Host remoto.
- **Renderizado y vistas previas** — Lee código, Markdown, documentos y artefactos HTML / React en vivo.
- **Generative UI (`GenUI`) interactivo** — Usa gráficos, comparativas y tarjetas de decisión directamente en pantalla táctil.
- **Revisa cambios (Diff)** — Inspecciona Git Diffs virtualizados y cambios de Worktree en cualquier lugar.
- **Orquestación recursiva de Agents** — Lanza, guía, bifurca y supervisa flujos multi-agente, e incluso toma el control de Browser o Computer.

## Tres rutas de transporte (conmutación automática)

Cuando un dispositivo emparejado se conecta a un Host remoto, Ramulus resuelve las rutas automáticamente por orden de cercanía y latencia:

1. **LAN** — Conexión directa en la misma red Wi-Fi o subred local privada.
2. **Tailscale** — Ruta directa en malla WireGuard a través de tu tailnet privada.
3. **Relay E2EE autoalojado (`@ramulus/relay`)** — Túnel WebSocket cifrado de confianza cero sobre internet público mediante el **protocolo Noise** (`@ramulus/relay-transport`). El Relay solo reenvía tramas cifradas opacas y nunca ve solicitudes HTTP en texto plano, tokens, transcripciones ni transmisiones de pantalla.

Puedes anular la preferencia de ruta por Host en cualquier momento:

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay
pnpm ramulus host use studio --route tailscale # Fijar una ruta específica
```

## Emparejar otro dispositivo o teléfono móvil

Cada invitación limita explícitamente los Workspaces y capacidades bajo el principio de mínimo privilegio, nunca todo o nada:

```sh
# 1. En la máquina Host: emitir una invitación acotada de un solo uso
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. En el dispositivo receptor (CLI): verificar la huella Ed25519 del Host y confirmar
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. Auditar o revocar dispositivos emparejados en cualquier momento desde el Host emisor
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

En la interfaz Mobile o Desktop, abre **Ajustes › Host y conexiones** para escanear el código QR o pegar directamente una invitación.

## Relay autoalojado en un comando (Docker + HTTPS automático)

Despliega tu propio Relay E2EE con TLS automático de Let's Encrypt (mediante Caddy) y acceso opcional Web/H5 móvil sin instalación (`https://relay.yourdomain.com/invite#<payload>`):

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **Aprovisionamiento automático Ed25519 sin estado**: No requiere base de datos. Los Hosts firman `POST /v1/provision` con su clave de identidad Ed25519 para recibir credenciales deterministas que sobreviven a los reinicios del Relay.
- **Acceso Web/H5 sin instalación**: Abre [ramulus.app](https://ramulus.app) desde cualquier navegador (o activa `RAMULUS_RELAY_WEB_DIST` en tu Relay propio) para escanear el código QR de un Host sobre Noise E2EE, sin instalar Tailscale ni aplicaciones de tienda.
- **Ramulus Cloud Relay**: ¿Prefieres no administrar un VPS, un dominio ni certificados push APNs/FCM? Conoce el Relay E2EE multirregión gestionado y push móvil sin configuración en [Ramulus Cloud](https://ramulus.dev/es/cloud/).

## Delegación de Agents entre Hosts

Con un `PeerHostBinding` aprobado por el operador (`ramulus host peer add`), un Agent coordinador en tu portátil puede delegar tareas a un Workspace en un servidor de compilación remoto respetando listas blancas de confianza cero (`--allow-peer <host-id>`):

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
