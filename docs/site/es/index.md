---
title: Introducción a Ramulus
description: Entorno de trabajo local-first para conectar, orquestar y gestionar de forma nativa más de 18 Agents externos de programación con IA en escritorio, web, móvil y CLI.
section: getting-started
order: 1
---

# Introducción a Ramulus

[English](../en/index.md)

**Ramulus** nació desde el primer día para ramificarse y conectar **todos tus dispositivos**—móvil, tablet, portátil, servidores en la nube, múltiples Hosts y futuros equipos gestionados—con **Codex, Claude Code, Antigravity, Pi, Oh My Pi (omp) y más de 18 Agents externos** mediante **una interfaz multidispositivo unificada** y **una única lógica Host**.

Funciona en **Desktop (macOS / Windows / Linux)**, **iOS y Android**, **H5 / Web / PWA** y **CLI**, además de la PWA instantánea alojada en la nube **[`ramulus.app`](https://ramulus.app)** sin instalación. Combina integración nativa con orquestación recursiva de agentes, automatización y visibilidad completa, cuidado UI/UX y tarjetas interactivas **Generative UI (GenUI)**.

## Por qué Ramulus

- **Integración nativa y de baja intrusión** — Adaptadores de primera clase para **18 Agents externos integrados** (Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI, Grok Build, GitHub Copilot CLI, Kiro, Kimi Code, CodeBuddy, Hermes Agent, Cline, Oh My Pi, Goose, Devin, Qoder y DeepSeek Harness), además de **Custom ACP Agents** y el **ACP Registry** oficial. Ramulus nunca modifica `~/.claude`, `~/.codex` ni tus repositorios a menos que actives explícitamente Native Sync.
- **Una única autoridad de Host, cuatro superficies cliente** — Todos los clientes (Electron Desktop, Capacitor iOS/Android Mobile, Vite PWA Web/H5 y el CLI `ramulus`) se comunican con el **Host** a través del mismo SDK tipado `@ramulus/client` sobre HTTP y Server-Sent Events (SSE).
- **Orquestación real, no pestañas de chat** — Organiza el trabajo con la estructura `Project → Workspace / Worktree → Agent`, crea Agents hijos recursivos y grafos DAG, visualiza dependencias en el Coordination Graph, bifurca conversaciones de forma nativa o con transferencia de contexto, y programa ejecuciones desatendidas en Plans.
- **Superficies de ejecución integradas** — Inspecciona y automatiza aplicaciones web con **Ramulus Browser** (instantáneas `@eN`, Co-Pilot y transferencia de lienzo móvil) y controla aplicaciones GUI nativas en pantallas virtuales HiDPI con el controlador Rust **Ramulus Computer** con licencia MIT.
- **Local-first y privado por defecto** — Tu código, historiales, base de datos SQLite (`host.db`) y `SecretVault` respaldado por el llavero del sistema operativo permanecen en tu equipo. El acceso remoto funciona sobre LAN, Tailscale o un Relay autoalojado con cifrado de extremo a extremo mediante Noise, donde el servidor Relay nunca ve tráfico en texto plano.

## Elige tu punto de partida

| Objetivo | Comienza aquí |
| --- | --- |
| Descargar Ramulus o ejecutarlo con npm o desde el código fuente | [Inicio rápido](getting-started/quickstart.md) |
| Comprender Host, Project, Workspace, Worktree y Agent | [Conceptos fundamentales y modelo de trabajo](getting-started/work-model.md) |
| Conectar Claude Code, Codex, OpenCode o Custom ACP | [Más de 18 Agents externos integrados](agents/overview.md) |
| Ejecutar varios Agents en paralelo sobre Git Worktrees apilados | [Workbench, paneles divididos y Git Worktrees](guides/workbench-and-worktrees.md) |
| Coordinar DAGs multi-Agent, bifurcaciones y paquetes de contexto | [Orquestación multi-Agent y bifurcación de contexto](guides/orchestration.md) |
| Emparejar tu teléfono o desplegar un Relay E2EE autoalojado | [Multi-Host, emparejamiento móvil y Relay autoalojado](guides/multi-host-and-relay.md) |
| Consultar indicadores de CLI, códigos de salida y Pinned Agent Mode | [Referencia del CLI y contrato de automatización](reference/cli.md) |
| Revisar líneas rojas de autorización y garantías de cifrado | [Arquitectura de seguridad, permisos y privacidad](reference/security-and-privacy.md) |

## Open Core y estado del proyecto

Ramulus Core es código abierto en [GitHub (`ramulus-ai/ramulus`)](https://github.com/ramulus-ai/ramulus) bajo la licencia **Apache License 2.0** (con el controlador nativo multiplataforma en `native/computer/` bajo licencia **MIT**, fork de [`trycua/cua`](https://github.com/trycua/cua)). Puedes abrir el Workbench Web/H5 sin instalación en [ramulus.app](https://ramulus.app), o unirte a la lista de espera en [ramulus.dev](https://ramulus.dev/es/#waitlist) para instaladores firmados y **Ramulus Cloud** (Relay E2EE multirregión gestionado, notificaciones push móviles sin configuración, sincronización E2EE entre dispositivos y Hosts sandbox alojados).
