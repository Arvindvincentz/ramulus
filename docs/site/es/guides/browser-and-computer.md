---
title: Ramulus Browser y control con Ramulus Computer
description: Automatiza páginas web con Ramulus Browser y controla ventanas y pantallas existentes con Ramulus Computer.
section: guides
order: 5
---

# Ramulus Browser y control con Ramulus Computer

[English](../../en/guides/browser-and-computer.md)

Los Agents de programación no terminan en las pruebas de terminal. Ramulus integra **Ramulus Browser** y **Ramulus Computer** directamente en el Host para que tanto tú como tus Agents puedan inspeccionar interfaces reales, reproducir fallos visuales, verificar diseños en distintos tamaños de pantalla y traspasar inicios de sesión o diálogos nativos del sistema con total fluidez.

## Ramulus Browser

El Host utiliza uno de estos dos motores de navegador:

- **`desktop_bridge`** — Invitados Electron `<webview>` aislados dentro de Desktop (particiones `persist:ramulus-browser-*`, preloads de invitado eliminados, sin acceso a Node) con DevTools, inspección de elementos en vivo, descubrimiento de servidores locales de desarrollo e importación de cookies y marcadores.
- **`headless_cdp`** — Sesiones rápidas y aisladas de Chromium CDP para servidores sin interfaz gráfica, comprobaciones automáticas de interfaz, telemetría de DOM/consola/red y capturas de pantalla.

Capacidades clave disponibles tanto en la interfaz de Workbench como en el CLI `ramulus browser`:

- **Instantáneas interactivas compactas `@eN`** y acciones en lote (`click`, `type`, `select`, `wait`, `screenshot`, captura de consola y red).
- **Co-Pilot y transferencia de lienzo móvil**: Observa en tiempo real cómo un Agent maneja una página o toma el control al instante desde Desktop o Mobile cuando un inicio de sesión interactivo, 2FA o verificación visual requiere intervención humana.

## Ramulus Computer (controlador nativo Rust con licencia MIT)

**Ramulus Computer** (`native/computer/`, licencia MIT, fork independiente del núcleo `libs/cua-driver/rust` de [`trycua/cua`](https://github.com/trycua/cua)) ofrece a los Agents y dispositivos remotos emparejados control estructurado y seguro sobre aplicaciones nativas de macOS, Windows y Linux:

- **Selecciona el destino**: Ejecuta `ramulus computer targets --json` y verifica la aplicación, el título y el ID de la ventana. Elige una pantalla solo si necesitas compartir todo su contenido.
- **Entrada de accesibilidad (AX) en segundo plano primero**: Inspecciona árboles nativos de accesibilidad y actúa mediante tokens vinculados a instantáneas, menús o geometría exacta de ventanas antes de recurrir a entrada en primer plano.
- **Transmisión multimedia en vivo por tres vías**: Observa e interactúa con una ventana o pantalla hasta a 120 FPS (H.264 / WebSocket / ABR HTTP) desde Desktop, Web/H5 o teléfono con un **cursor gestual móvil** dedicado.
- **Salvaguardas de seguridad estrictas**:
  - Control por concesión entre humano y Agent (`ramulus computer control take` / `release`) con guardas `geometryEpoch`.
  - Bloqueo automático en campos de contraseña o datos sensibles y cortina de privacidad para pantallas físicas (interruptor exclusivo para humanos).
  - **Parada de emergencia (Emergency Stop)** instantánea y reanudación tras **traspaso humano (Human Handoff)** reservadas estrictamente a operadores humanos.
  - Grabación de sesiones en MP4 para verificación auditable de automatizaciones GUI.

### Atribución de código abierto

El controlador Rust multiplataforma en `native/computer/` parte de un fork independiente bajo licencia MIT de [`trycua/cua`](https://github.com/trycua/cua) (`libs/cua-driver/rust`, Copyright (c) 2025 Cua AI, Inc.), sobre el cual Ramulus integra su streaming de baja latencia, control por concesiones y capas de Workbench. Todos los avisos MIT originales se conservan en [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md). Ramulus es un proyecto independiente y no está afiliado ni respaldado por Cua AI, Inc.
