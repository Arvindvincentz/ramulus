---
title: Introducción a Ramulus
description: "Ramulus es un entorno de desarrollo de código abierto para gestionar agentes de programación, espacios de trabajo y árboles de Git en varios dispositivos."
section: getting-started
order: 1
---

# Introducción a Ramulus

[English](../en/index.md)

## ¿Puedo dirigir a los agentes desde el móvil?

Sí. Empareja el móvil con el ordenador que ejecuta Ramulus Host. Asigna [tareas en paralelo](guides/orchestration.md) a [Codex y Claude Code](agents/overview.md) en árboles de trabajo de Git distintos. Desde el móvil puedes revisar cambios y aprobar comandos.

## ¿Dónde se ejecuta mi código?

Las CLI de los agentes y las terminales se ejecutan en el Host. Mantenlo conectado y sin suspender. Un agente puede enviar instrucciones, código y resultados de herramientas al [proveedor del modelo elegido](reference/security-and-privacy.md).

## ¿Cómo empiezo?

Puedes [iniciar una PWA local con npm](getting-started/quickstart.md#npm), conectar un ordenador desde [ramulus.app](https://ramulus.app) o descargar la aplicación de escritorio.

## Funciones del entorno de trabajo

- **Orquestación** — Los agentes pueden delegar tareas de forma recursiva entre espacios de trabajo. El grafo de orquestación determina el orden según las dependencias. Las ramas independientes pueden ejecutarse en paralelo.
- **Árbol de proyectos** — La barra lateral izquierda agrupa los espacios y los árboles de trabajo de Git por proyecto. Cada agente muestra sus subagentes, sesiones de navegador y terminales.
- **Vista dividida** — La conversación, los cambios y los resultados de las pruebas pueden verse a la vez. En el móvil, los dos paneles se apilan en vertical y se colocan uno junto al otro en horizontal si hay espacio suficiente.
- **Integraciones nativas** — Ramulus admite al menos 21 agentes, entre ellos Codex, Claude Code y Gemini CLI, mediante sus interfaces de línea de comandos y protocolos. Se conservan las cuentas y los procesos de aprobación.
- **Extensiones** — Las habilidades integradas se cargan por defecto desde directorios privados de cada sesión. La biblioteca permite asignar habilidades, servidores MCP e instrucciones por agente y espacio de trabajo.
- **Sincronización nativa** — Está activada por defecto y escribe las entradas gestionadas en los archivos de configuración de las herramientas. Se pueden previsualizar las asignaciones, revisar conflictos, restaurar copias de seguridad y desactivar la sincronización.
- **Navegador y Computer Use** — Los agentes pueden comprobar páginas web y manejar ventanas autorizadas. El usuario puede asumir el control.
- **Interfaz generativa (GenUI)** — Las tarjetas interactivas se ejecutan en un entorno aislado y muestran gráficos, comparaciones y formularios en la conversación.

## Elige tu punto de partida

| Objetivo | Comienza aquí |
| --- | --- |
| Descargar Ramulus o ejecutarlo con npm o desde el código fuente | [Inicio rápido](getting-started/quickstart.md) |
| Comprender Host, Project, Workspace, Worktree y Agent | [Conceptos fundamentales y modelo de trabajo](getting-started/work-model.md) |
| Conectar Claude Code, Codex, OpenCode o Custom ACP | [Al menos 21 Agents externos integrados](agents/overview.md) |
| Ejecutar varios Agents en paralelo sobre Git Worktrees apilados | [Workbench, paneles divididos y Git Worktrees](guides/workbench-and-worktrees.md) |
| Coordinar DAGs multi-Agent, bifurcaciones y paquetes de contexto | [Orquestación multi-Agent y bifurcación de contexto](guides/orchestration.md) |
| Emparejar tu teléfono o desplegar un Relay E2EE autoalojado | [Multi-Host, emparejamiento móvil y Relay autoalojado](guides/multi-host-and-relay.md) |
| Consultar indicadores de CLI, códigos de salida y Pinned Agent Mode | [Referencia del CLI y contrato de automatización](reference/cli.md) |
| Revisar líneas rojas de autorización y garantías de cifrado | [Arquitectura de seguridad, permisos y privacidad](reference/security-and-privacy.md) |

## Código abierto y alojamiento propio

Todo el código de Ramulus está disponible en [GitHub](https://github.com/ramulus-ai/ramulus). El Host, los clientes y el servicio de retransmisión usan la licencia [Apache 2.0](https://github.com/ramulus-ai/ramulus/blob/main/LICENSE). El controlador nativo deriva de [Cua](https://github.com/trycua/cua) y conserva la licencia [MIT](https://github.com/ramulus-ai/ramulus/blob/main/native/computer/LICENSE.md). Conecta varios equipos por red local, Tailscale o un servidor de retransmisión propio con cifrado de extremo a extremo.
