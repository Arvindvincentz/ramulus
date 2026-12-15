---
title: Ramulus Browser e Controle de Computer
description: Automatize páginas da web com o Ramulus Browser e controle janelas e telas existentes com o Ramulus Computer.
section: guides
order: 5
---

# Ramulus Browser e Controle de Computer

[English](../../en/guides/browser-and-computer.md)

Agents de programação não param nos testes de terminal. O Ramulus integra o **Ramulus Browser** e o **Ramulus Computer** diretamente ao Host para que tanto você quanto seus Agents possam inspecionar interfaces ao vivo, reproduzir bugs visuais, validar layouts em diferentes viewports e transferir logins ou caixas de diálogo nativas do sistema sem atrito.

## Ramulus Browser

O Host usa um dos dois mecanismos de navegador a seguir:

- **`desktop_bridge`** — Guests `<webview>` do Electron em sandbox dentro do Desktop (partições `persist:ramulus-browser-*`, preloads de guest removidos, sem acesso ao Node) com DevTools, inspeção de elementos ao vivo, descoberta local de dev-servers e importação de cookies/favoritos.
- **`headless_cdp`** — Sessões Chromium CDP rápidas e isoladas para servidores headless, verificações automatizadas de interface, telemetria de DOM/console/rede e capturas de tela.

Principais capacidades disponíveis tanto na interface do Workbench quanto na CLI `ramulus browser`:

- **Snapshots interativos compactos `@eN`** e ações em lote (`click`, `type`, `select`, `wait`, `screenshot`, captura de console e rede).
- **Co-Pilot e Handoff de Canvas Mobile**: Acompanhe um Agent navegando em tempo real ou assuma o controle suavemente pelo Desktop ou Mobile quando um login interativo, 2FA ou checagem visual exigir ação humana.

## Ramulus Computer (Driver Nativo Rust MIT)

O **Ramulus Computer** (`native/computer/`, licença MIT, fork independente do núcleo `libs/cua-driver/rust` de [`trycua/cua`](https://github.com/trycua/cua)) oferece aos Agents e dispositivos remotos pareados controle estruturado e seguro sobre aplicações nativas no macOS, Windows e Linux:

- **Escolha o destino**: execute `ramulus computer targets --json` e verifique o aplicativo, o título e o ID da janela. Selecione uma tela somente quando precisar compartilhar todo o conteúdo dela.
- **Entrada de Acessibilidade (AX) em Segundo Plano Primeiro**: Inspecione árvores nativas de acessibilidade e aja por meio de tokens vinculados ao snapshot, menus ou geometria exata da janela antes de recorrer à entrada em primeiro plano.
- **Streaming de Mídia ao Vivo em Três Caminhos**: Acompanhe e interaja com uma janela ou tela em até 120 FPS (H.264 / WebSocket / ABR HTTP) pelo Desktop, Web/H5 ou celular com um **cursor de gestos mobile** dedicado.
- **Barreiras Rígidas de Segurança**:
  - Controle humano/Agent baseado em lease (`ramulus computer control take` / `release`) com travas de `geometryEpoch`.
  - Bloqueio automático de campos de senha/dados sensíveis e cortina de privacidade do monitor físico (alternância exclusivamente humana).
  - **Parada de Emergência (Emergency Stop)** instantânea e retomada de **Human Handoff** estritamente reservadas a operadores humanos.
  - Gravação de sessão em MP4 para verificação auditável de automação GUI.

### Atribuição Open Source

O driver nativo Rust em `native/computer/` origina-se de um fork independente sob licença MIT de [`trycua/cua`](https://github.com/trycua/cua) (`libs/cua-driver/rust`, Copyright (c) 2025 Cua AI, Inc.), sobre o qual o Ramulus integra suas camadas de streaming, controle por lease e Workbench. Todos os avisos MIT originais são preservados em [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md). O Ramulus é um projeto independente e não é afiliado nem endossado pela Cua AI, Inc.
