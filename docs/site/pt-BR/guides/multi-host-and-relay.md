---
title: Multi-Host, Pareamento Mobile e Relay Auto-Hospedado
description: Conecte Desktop, Mobile, Web/H5 e CLI a múltiplos Hosts via LAN, Tailscale ou um Relay E2EE com Noise em Docker com um único comando.
section: guides
order: 6
---

# Multi-Host, Pareamento Mobile e Relay Auto-Hospedado

[English](../../en/guides/multi-host-and-relay.md)

Desde o primeiro dia, o Ramulus usa uma **topologia M:N** com **uma UI unificada multidispositivo** e **uma única lógica Host**, conectando Desktop, Tablet, iOS/Android, H5/Web/PWA e CLI a múltiplos Hosts (notebook, estação de trabalho, servidores na nuvem e futuros Hosts gerenciados).

## O que você faz pelo Celular, Tablet e `ramulus.app`

Como todos os clientes compartilham o mesmo contrato Host e `@ramulus/client`, o app mobile ou a PWA instantânea **[`ramulus.app`](https://ramulus.app)** entregam paridade real de trabalho:

- **Aprovações e respostas rápidas** — Confirme permissões nativas e responda perguntas dos agentes com um toque.
- **Navegação real de arquivos** — Explore diretórios e leia código-fonte diretamente no Host remoto.
- **Renderização e previews ricos** — Veja código, Markdown, documentos e artefatos HTML / React ao vivo.
- **Generative UI (`GenUI`) interativo** — Interaja com gráficos, comparativos e formulários de decisão direto na tela sensível ao toque.
- **Revisão completa de alterações (Diff)** — Audite Git Diffs virtualizados e mudanças de Worktree em qualquer lugar.
- **Orquestração recursiva de Agents** — Inicie, guie, faça fork e acompanhe fluxos multi-agente, podendo até assumir Browser ou Computer.

## Três Rotas de Transporte (Failover Automático)

Quando um dispositivo pareado se conecta a um Host remoto, o Ramulus resolve as rotas automaticamente em ordem de proximidade e menor latência:

1. **LAN** — Conexão direta na mesma rede Wi-Fi ou sub-rede local privada.
2. **Tailscale** — Rota direta em malha WireGuard pela sua tailnet privada.
3. **Relay E2EE Auto-Hospedado (`@ramulus/relay`)** — Túnel WebSocket criptografado de confiança zero pela internet pública usando o **protocolo Noise** (`@ramulus/relay-transport`). O Relay apenas encaminha quadros cifrados opacos e nunca vê requisições HTTP em texto claro, tokens, transcrições ou transmissões de tela.

Altere a preferência de rota por Host a qualquer momento:

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay
pnpm ramulus host use studio --route tailscale # Fixar uma rota específica
```

## Pareando Outro Dispositivo ou Celular

Todo convite tem escopo explícito de privilégio mínimo com Workspaces e capacidades definidas — nunca tudo ou nada:

```sh
# 1. Na máquina do Host: emitir um convite único com escopo definido
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. Na máquina receptora (CLI): conferir a impressão digital Ed25519 do Host e confirmar
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. Auditar ou revogar dispositivos pareados a qualquer momento no Host emissor
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

Na interface Mobile ou Desktop, abra **Configurações › Host e Conexões** para escanear o código QR ou colar um convite diretamente.

## Relay Auto-Hospedado em Um Comando (Docker + HTTPS Automático)

Implante seu próprio Relay E2EE com TLS automático via Let's Encrypt (usando Caddy) e shell opcional Mobile Web/H5 sem instalação (`https://relay.yourdomain.com/invite#<payload>`):

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **Provisionamento automático Ed25519 sem estado**: Nenhum banco de dados é necessário. Os Hosts assinam `POST /v1/provision` com sua chave de identidade Ed25519 para receber credenciais determinísticas que sobrevivem a reinicializações do Relay.
- **Acesso Web/H5 sem instalação**: Abra [ramulus.app](https://ramulus.app) em qualquer navegador (ou habilite `RAMULUS_RELAY_WEB_DIST`) para escanear o código QR de um Host sobre Noise E2EE — sem instalar Tailscale nem aplicativo nativo.
- **Ramulus Cloud Relay**: Não quer gerenciar VPS, domínio nem certificados push APNs/FCM? Conheça o Relay E2EE gerenciado multirregião e push mobile sem configuração em [Ramulus Cloud](https://ramulus.dev/pt-BR/cloud/).

## Delegação de Agents Entre Hosts

Com um `PeerHostBinding` aprovado pelo operador (`ramulus host peer add`), um Agent coordenador no seu notebook pode delegar trabalho para um Workspace em um servidor remoto de build respeitando listas de permissão de confiança zero (`--allow-peer <host-id>`):

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
