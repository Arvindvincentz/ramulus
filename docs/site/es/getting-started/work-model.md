---
title: Conceptos fundamentales y modelo de trabajo
description: Comprende la jerarquía Host → Project → Workspace / Worktree → Agent de Ramulus, los estados del ciclo de vida y la autoridad transaccional local-first.
section: getting-started
order: 3
---

# Conceptos fundamentales y modelo de trabajo

[English](../../en/getting-started/work-model.md)

Todo flujo de trabajo en Ramulus —ya se inicie desde Desktop, Mobile, Web/H5, CLI o un Plan programado— sigue un único modelo claro de propiedad:

```text
Host (máquina local o remota)
└── Project (grupo lógico, opcionalmente CompositeProject entre varios Hosts)
    └── Workspace (un directorio real o Git Worktree en un único Host)
        └── Agent (una conversación continua y su sesión nativa)
            └── Child Agent (subtarea delegada en el mismo Workspace o en un Host par)
```

## Las cinco entidades fundamentales

| Entidad | Propiedad y ciclo de vida | Qué representa |
| --- | --- | --- |
| **Host** | Una máquina (`~/.ramulus` por defecto) | El servicio local autoritativo (`@ramulus/host`) que posee el estado SQLite (`host.db`), `SecretVault`, los procesos de Agent, los terminales, el planificador de Plans y los controladores de Browser y Computer. Cada recurso lleva una identidad calificada por origen `(hostId, dataEpoch, id)`. |
| **Project** | Contenedor lógico | Agrupa Workspaces relacionados, como la copia principal de un repositorio junto con sus Worktrees activos o varios microservicios. Un Project personal integrado contiene tu Workspace principal y el Workspace de tu Companion. |
| **Workspace** | Vinculado exactamente a un Host y un directorio | Un directorio real en disco (carpeta normal, repositorio Git o Git Worktree apilado). Cada directorio se registra una sola vez; volver a abrirlo lleva al Workspace existente. Puedes mover un Workspace entre Projects sin perder archivos ni historial de Agents. |
| **Agent** | Vinculado a un Workspace durante toda su vida | Una conversación continua respaldada por un adaptador de Agent externo (`codex`, `claude`, `opencode`, `agy`, etc.). Los borradores de nuevos Agents permanecen en local hasta que se envía el primer mensaje. |
| **Run & Plan** | Propiedad del Host del Workspace | Registros de ejecución duraderos tanto para turnos interactivos como para automatizaciones programadas. Plans continúa disparándose según su calendario incluso con la interfaz Desktop o Mobile cerrada. |

## Estados del ciclo de vida de un Agent e insignias de atención

Ramulus expone el estado de ejecución con transparencia en lugar de reducirlo todo a un indicador giratorio:

- **Estados activos**: `pending` (admitido, iniciando), `running` (transmitiendo salida o llamadas a herramientas), `waiting` (esperando a un Agent hijo, a una aprobación de permiso o a una respuesta del usuario).
- **Estados estabilizados**: `idle` (listo para el siguiente turno), `done` (subagente o tarea completada explícitamente), `paused`, `interrupted`, `failed`.
- **Estado de seguridad — `unknown`**: Se muestra cuando un fallo, un reinicio o la pérdida de una respuesta de red impiden que el Host confirme si una invocación externa se completó. Ramulus nunca repite en silencio efectos secundarios ambiguos; en su lugar muestra el ID del comando y la evidencia de recuperación para que puedas inspeccionarlo y liberar explícitamente el bloqueo.
- **Insignias de atención**: `approval` (solicitud nativa de permiso pendiente de tu decisión), `question` (pregunta estructurada formulada por el Agent), `failure` (error de turno) y `review` (trabajo finalizado listo para revisión).

## Clientes local-first bajo la autoridad del Host

1. **Renderizado local instantáneo** — Las preferencias, el diseño de la interfaz, los borradores y las proyecciones en IndexedDB se guardan en local para que Desktop, Mobile y Web/H5 se muestren al instante al abrirse y sigan siendo legibles durante desconexiones breves.
2. **El Host posee la verdad confirmada** — Cada escritura pasa por un comando idempotente del Host con un `commandId` generado por el cliente y un recibo duradero almacenado dentro de transacciones SQLite. Si una respuesta se pierde en tránsito, el cliente recupera el resultado exacto original con `ramulus receipt get <commandId>` en lugar de duplicar trabajo.
3. **La interfaz Desktop ≠ el proceso del Host** — Cerrar la ventana de Desktop mantiene en ejecución al Host gestionado para que los Agents de larga duración, los Plans programados y las conexiones móviles emparejadas sigan activos. Usa **Ajustes › Host** o `ramulus host restart --when-idle` para realizar mantenimiento sin interrupciones.

## Ramificar el trabajo: Agents hijos frente a bifurcaciones (Forks)

- **Agent hijo** (`delegation` / subagente): Se crea para resolver una subtarea acotada en paralelo (opcionalmente en un Worktree hermano o en un Host par autorizado) y devuelve resultados estructurados a su Agent padre.
- **Fork** (`forkOf`): Conversación hermana bifurcada a partir de un turno existente para explorar una implementación alternativa sin contaminar el hilo original. Admite bifurcación nativa de protocolo cuando el ejecutor la anuncia y bifurcación con transferencia de contexto en el resto de casos.
- **Archivado**: Los Agents estabilizados pueden archivarse en almacenamiento de solo lectura conservando todo su historial consultable en **History**. Los Agents activos o en espera están protegidos contra el archivado accidental.
