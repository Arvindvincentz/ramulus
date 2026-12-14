---
title: Apariencia, tipografía, GenUI y búsqueda en History
description: Personaliza 6 paletas OKLCH, códigos compartibles de Custom Theme Studio, Typography Studio en cuatro roles, tarjetas GenUI interactivas, búsqueda FTS5 en History y copias de seguridad cifradas.
section: guides
order: 7
---

# Apariencia, tipografía, GenUI y búsqueda en History

[English](../../en/guides/appearance-and-personalization.md)

Ramulus está diseñado para resultar sereno y realmente agradable durante jornadas de ocho horas de ingeniería, combinando colorimetría perceptual con herramientas prácticas de búsqueda y portabilidad.

## Seis paletas curadas y Custom Theme Studio

Abre **Ajustes › Apariencia** (o cambia de paleta directamente desde el menú emergente de tu cuenta):

- **Seis paletas calibradas en OKLCH** en modo claro y oscuro: `neutral` (blanco alabastro y grafito obsidiana, predeterminada), `ramulus` (marfil celadón y pino botánico profundo), `paper` (pergamino de archivo y espresso cálido), `rose` (marfil camelia y ciruela obsidiana), `iris` (lavanda bruma e índigo crepuscular) y `slate` (acero nórdico y pizarra nocturna).
- **Transición visual radial concéntrica**: Al cambiar de paleta o modo de apariencia, la transición se expande suavemente desde el control pulsado durante `680ms` (de forma instantánea con `prefers-reduced-motion`).
- **Translucidez en cuatro niveles**: Ajusta de forma independiente la vibrancia del marco de ventana y la translucidez del área de lectura (`0–100%`), manteniendo contraste nítido y respaldo sin desenfoque al `0%` o bajo `prefers-reduced-transparency`.
- **Custom Theme Studio**: Crea hasta 24 temas personales a partir de tres semillas OKLCH (tinte `base`, `accent` y `contrast`), afina 7 superficies individuales con auditoría de contraste WCAG AA/AAA en vivo y corrección automática en un clic, y comparte temas mediante códigos compactos `ramulus-theme:v1:...`.

## Typography Studio en cuatro roles

Abre **Ajustes › Tipografía** para configurar cuatro pilas tipográficas independientes con soporte CJK multiplataforma y símbolos opcionales de Nerd Font:

- **Interfaz UI** (`--font-sans`), **Prosa y documentación** (`--font-prose`), **Código y diffs** (`--font-mono`) y **Terminal** (`--font-terminal`).
- Elige entre pilas nativas del sistema operativo sin sobrecarga, cuatro fuentes variables integradas sin conexión (`Inter`, `Newsreader`, `JetBrains Mono`, `Fira Code`) o fuentes locales del sistema, combinadas con 5 estilos predefinidos (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`), anchos de lectura ajustables (`680px`–`100%`) y control de ligaduras de código.

## Tarjetas interactivas GenUI

Los Agents pueden emitir bloques delimitados `genui` para renderizar gráficos enriquecidos, galerías visuales de capturas, diagramas de flujo y tarjetas interactivas estructuradas de selección directamente en la conversación. En compilaciones empaquetadas de Desktop, los scripts de vista previa no confiables se ejecutan estrictamente dentro del protocolo personalizado aislado `ramulus-sandbox://frame/<token>` con una política CSP máxima no eludible (`connect-src 'none'; object-src 'none'; frame-src 'none'`).

## Búsqueda integral en History (FTS5 + Multi-Host)

El destino **History** combina índices promovidos de SQLite con búsqueda híbrida **FTS5** de contenido externo tanto sobre conversaciones de Ramulus como sobre sesiones nativas transmitidas por los Agents:

```sh
# Buscar conversaciones por palabras clave, Workspace, rama, ejecutor o archivo modificado
pnpm ramulus history search "relay provisioning" --executor codex --file remote-access.ts

# Inspeccionar o exportar a Markdown o JSON una transcripción censurada de sesión
pnpm ramulus history show <session-key-or-agent-id>
pnpm ramulus history export <session-key-or-agent-id> --format markdown --out summary.md
```

## Copias de seguridad cifradas (`.ramulus-backup`)

Protege el estado del Host, tus preferencias, Library y la memoria de Companion mediante instantáneas `.ramulus-backup` cifradas con **AES-256-GCM**, programadas localmente o sincronizadas con cualquier servidor **WebDAV** en **Ajustes › Sistema y datos**.
