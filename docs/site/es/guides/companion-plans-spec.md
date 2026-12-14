---
title: Companion, Plans (programaciones y webhooks) y Spec
description: Convierte el estado en vivo del Host en un acompañante expresivo con Companion, automatiza tareas periódicas o por webhook en Plans y revisa cambios con claridad mediante Spec.
section: guides
order: 4
---

# Companion, Plans (programaciones y webhooks) y Spec

[English](../../en/guides/companion-plans-spec.md)

Más allá de los hilos interactivos de programación, Ramulus incluye tres destinos de primera clase que mantienen tus proyectos organizados antes, durante y entre sesiones de desarrollo.

## Companion — Un acompañante vivo basado en el estado real

El Companion predeterminado se llama **Ramulus**. En lugar de ser un adorno decorativo, Companion observa la actividad real del Host y de los Agents, dispone de un Workspace personal dedicado (`role: companion`) y puede clasificar novedades, recordarte aprobaciones pendientes o coordinar seguimientos en segundo plano por ti.

- **Expresiones basadas en estado real**: Los estados del sprite de Companion reflejan la ejecución real del Host: reposo sereno, trabajo enfocado, espera de atención o sin conexión.
- **Límite estricto de confianza**: Los turnos de Companion se ejecutan bajo un actor explícito `companion_turn` con aislamiento de contenido no confiable y puertas de aprobación exclusivamente humanas para acciones sensibles.
- **Creación guiada y personalización**: Ajusta la personalidad, el resumen de memoria, los disparadores y la apariencia de Companion mediante el asistente guiado de Companion.

## Plans — Automatizaciones programadas y webhooks

**Plans** permite que tu Host ejecute flujos de trabajo de ingeniería recurrentes o impulsados por eventos incluso con la ventana de Desktop cerrada:

- **Cadencias con zonas horarias IANA**: Programa ejecuciones cada hora, diarias, en días laborables o semanales dirigidas a un Agent existente o a una plantilla de Agent nuevo dentro de un Workspace concreto. Los cambios de horario de verano se manejan de forma determinista (las horas locales repetidas usan el primer instante y las inexistentes se omiten).
- **Políticas de recuperación tras inactividad**: Elige si un Host que despierta tras una suspensión omite las ejecuciones perdidas o ejecuta la ocurrencia elegible más reciente.
- **Entrada pública de webhooks**: Al emparejarse con un Relay autoalojado (o con el próximo Ramulus Cloud), expón webhooks acotados `POST /hooks/:publicHookId` que envían eventos de GitHub, CI o monitorización directamente a tu Host local sin exponer tu IP doméstica.
- **Ranuras compartidas e historial honesto de ejecuciones**: Los turnos interactivos y las ejecuciones programadas comparten limpiamente las ranuras de ejecución del Host, con registros separados para cola, admisión y resultado nativo.

```sh
# Inspeccionar Plans y lanzar o revisar Runs desde el CLI
pnpm ramulus plan list --json
pnpm ramulus run list --limit 20 --json
```

## Spec — Flujo de especificaciones ligero y ampliado

**Spec** tiende un puente entre ideas iniciales y Pull Requests bien definidos:

- **Almacenamiento en modo dual**: Guarda Specs personales o transversales de forma global, o almacena Specs específicos de proyecto directamente dentro de tu repositorio para que compañeros y Agents compartan una única fuente de verdad.
- **Revisión en línea con Planning Boundary**: Redacta o revisa un Spec junto con un Agent bajo una barrera de alcance explícita `spec`, revisando en línea requisitos propuestos, compromisos arquitectónicos y tareas antes de autorizar cambios en el código de implementación.
- **Promoción de conocimiento**: Las decisiones de diseño verificadas permanecen bajo aprobación humana y autoridad del Host para que borradores sin revisar nunca sobrescriban silenciosamente convenciones establecidas.
