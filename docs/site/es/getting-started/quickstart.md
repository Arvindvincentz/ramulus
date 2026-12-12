---
title: Inicio rápido
description: Puedes iniciar una PWA local con npm, conectar un ordenador desde ramulus.app o descargar la aplicación de escritorio. Los proyectos y los Agents se ejecutan en el ordenador que conectes.
section: getting-started
order: 2
---

# Inicio rápido

[English](../../en/getting-started/quickstart.md)

Puedes [iniciar una PWA local con npm](#npm), conectar un ordenador desde [ramulus.app](https://ramulus.app) o descargar la aplicación de escritorio. Los proyectos y los Agents se ejecutan en el ordenador que conectes.

## npm

Con Node.js 24.x (a partir de 24.22.2) y `tar`, ejecuta el [lanzador de la beta 2](https://github.com/ramulus-ai/ramulus/releases/tag/npm-v0.1.0-beta.2) para abrir el entorno de trabajo en el navegador.

```sh
npx --yes --ignore-scripts ramulus-ai@beta
```

El lanzador reutiliza un Host local conectado o descarga y verifica la versión adecuada para macOS (arm64 o x64), Windows x64 o Linux x64 con glibc. Mantén abierta la terminal mientras el Host se ejecute en primer plano.

**Instala la PWA local.** Elige **Ajustes → General → Instalar Ramulus** y confirma en el navegador. Vuelve a usar el mismo perfil y puerto. Si `--help` muestra `pwa`, `ramulus-ai pwa` permite iniciar el Host en segundo plano tras tu confirmación. Beta 2 se ejecuta en primer plano de forma predeterminada.

Añade `serve` al final del comando para iniciar el Host sin abrir el navegador. Con `app .` puedes abrir la carpeta actual en la aplicación de escritorio o iniciar el instalador.

## Empezar desde ramulus.app

Abre [ramulus.app](https://ramulus.app) en el navegador o como PWA instalada. Si tienes una invitación, elige **Vincular un ordenador**. Para empezar en este ordenador, copia el siguiente comando en la terminal.

```sh
npx --yes --ignore-scripts ramulus-ai@beta web --pair
```

Añade la carpeta del proyecto en la ventana local.

- **Beta 2** — En **Vinculación de dispositivos → Crear invitación de dispositivo**, revisa los permisos. En el mismo equipo, elige **Añadir dirección personalizada** e introduce la dirección local del entorno de trabajo (`http://127.0.0.1:14317` de forma predeterminada). Crea y copia la invitación y elige **Vincular un ordenador → Pegar invitación / archivo** en la ventana original.
- Si ves **Conectar a ramulus.app** en **Ajustes → General**, elige esa opción, revisa el acceso a todos los espacios de trabajo y confirma. Permite el acceso a la red local si se solicita.

Cada dirección guarda su propia sesión. Basta con instalar una de ellas. Con el mismo perfil, actualiza la primera ventana si es necesario. En un teléfono o tableta, [vincula un Host accesible](../guides/multi-host-and-relay.md).

## Descargar para escritorio o Android

Elige el [instalador de la beta 1](https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1) para tu sistema y procesador. La aplicación de escritorio incluye el Host local y la CLI.

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`
- Android · `.apk` firmado · vincúlalo con el Host de tu ordenador

Las versiones de macOS aún no cuentan con la notarización de Apple y el instalador de Windows no está firmado. El sistema puede bloquear el primer inicio. Consulta las sumas de verificación y las notas de versión en [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases).

## Host portátil para Linux · Beta 3

En un servidor con glibc, descarga el archivo para tu procesador y su suma de verificación. Incluye Node. Ejecuta lo siguiente en una carpeta nueva que solo contenga esos dos archivos.

- [ARM64 (aarch64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz.sha256)
- [x64 (x86_64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz.sha256)

```sh
sha256sum -c *.tar.gz.sha256 && tar -xzf ./*.tar.gz && cd ramulus-host && ./ramulus-host
```

Reenvía el puerto 14317 con el comando SSH de abajo. La primera vez, abre otra sesión SSH y ejecuta `./ramulus-host pair` en la carpeta extraída. Abre el enlace privado en tu equipo. Omite los pasos de npm.

[Guía del servidor](https://github.com/ramulus-ai/ramulus/blob/host-v0.1.0-beta.3/scripts/npm/host/README.md) · [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases/tag/host-v0.1.0-beta.3)

## Linux por SSH

En tu equipo, sustituye `user@server` por tu destino SSH. Tras conectarte, ejecuta el segundo comando en el servidor Linux x64 con Node y tar según lo indicado arriba.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 serve
```

Ejecuta lo siguiente en otra sesión SSH. En tu navegador personal, abre solo el enlace de un solo uso que empieza por `http://127.0.0.1:14317/pair#`.

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 host pair
```

Mantén el túnel abierto y el puerto público cerrado. Vuelve a <http://127.0.0.1:14317> en el mismo navegador. Ctrl+C detiene el servicio en primer plano.

## Requisitos previos

**Si vas a ejecutar el código fuente**, revisa los requisitos y sigue el paso 1. Si Ramulus ya está en marcha, pasa al paso 2.

| Requisito | Versión recomendada | Notas |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Necesario para el entorno de ejecución del Host y las herramientas de compilación |
| **pnpm** | `10.28.1` | Gestor de paquetes del monorrepositorio (`corepack enable`) |
| **Git** | `2.40+` | Necesario para Worktrees multinivel y flujos de diff |
| **CLI de Agent externo** | Al menos 1 | p. ej., `claude`, `codex`, `opencode`, `gemini`, `pi` o cualquier CLI compatible con ACP v1 |
| **Toolchain de Rust** *(opcional)* | Stable | Solo necesario al recompilar desde cero el controlador nativo `ramulus-computer` |

## 1. Instala las dependencias e inicia Ramulus

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# Instalar dependencias del espacio de trabajo
pnpm install --frozen-lockfile

# Iniciar Desktop y arrancar automáticamente el Host local (con intercambio en caliente HTTP en proceso)
pnpm dev
```

Modos de inicio habituales según tu entorno:

| Comando | Qué inicia |
| --- | --- |
| `pnpm dev` | Electron Desktop conectado al Host local gestionado. |
| `pnpm dev:all` | Host con recarga en caliente en dos niveles junto con Desktop (añade `--web` para ejecutar también Web/H5, o `--takeover` para sustituir un Host gestionado inactivo). |
| `pnpm host` | Servicio de Host local en primer plano sin abrir Desktop (ideal para servidores Linux sin entorno gráfico). |
| `pnpm start:web` | Compila el paquete PWA Web/H5 e inicia un Host que lo sirve. Ejecuta `pnpm ramulus host pair` para abrir un enlace de emparejamiento de un solo uso en el navegador. |
| `pnpm ramulus status` | Verifica que tu Host local sea accesible y muestra los Workspaces autorizados. |

## 2. Completa la configuración inicial

En la pantalla de conexión de [ramulus.app](https://ramulus.app), introduce la dirección del Host y el código de ocho caracteres generado en **Ajustes › Vincular dispositivos** en el ordenador con Ramulus. También puedes pegar una invitación o vincular el dispositivo más tarde. En el teléfono se omite la configuración de la barra de navegación.

En tu ordenador, revisa estos ajustes al iniciar Ramulus o cuando los necesites.

- **Apariencia y tipografía** — Elige aspecto claro u oscuro, selecciona una de las seis paletas OKLCH (`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`) y un ajuste predefinido de lectura (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`).
- **Barra de destinos y diseño** — Decide si la barra de destinos de `54px` permanece visible y qué destinos (`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`, `Pet`) quedan fijados.
- **Detección de Agents** — Ramulus explora automáticamente tu `PATH` y las ubicaciones estándar de instalación en busca de CLIs de Agents externos compatibles sin modificar sus archivos de configuración.
- **Permisos (macOS / Linux)** — Revisa opcionalmente los permisos de grabación de pantalla, accesibilidad, red local y micrófono si planeas usar Ramulus Computer, dictado por voz o detección por LAN.

## 3. Conecta tu primer Agent externo

Si ya utilizas Claude Code, Codex, OpenCode, Gemini CLI o cualquier otro CLI compatible en tu terminal, **no necesitas iniciar sesión de nuevo**: Ramulus detecta automáticamente tu autenticación nativa.

En **Ajustes › Agents** puedes consultar e instalar Agents o iniciar sesión. Si has clonado el repositorio, también puedes ejecutar estos comandos desde su directorio.

```sh
# Listar todos los ejecutores detectados, sus versiones y el estado de inicio de sesión
pnpm ramulus agents

# Comprobar las últimas versiones oficiales e instalar un ejecutor desde su canal nativo
pnpm ramulus agents check
pnpm ramulus agents install codex

# Iniciar un flujo unificado de inicio de sesión o vincular una credencial de SecretVault
pnpm ramulus agents login claude
```

## 4. Abre un Project y ejecuta tu primer turno

1. Pulsa **`⌘O`** (macOS) o **`Ctrl+O`** (Windows/Linux) para importar una carpeta, escanear un directorio padre en busca de repositorios Git o clonar directamente desde GitHub.
2. Pulsa **`⌘T`** para abrir un nuevo borrador de Agent dentro de ese Workspace. No se escribe nada en el Host hasta que envías tu primer prompt.
3. Elige el chip de **Executor**, el **Modelo**, el **Nivel de razonamiento / Fast tier** y el **Modo de permisos** (`Read-only`, `Always ask`, `Auto` o `Full access`).
4. Envía tu prompt. Cualquier solicitud de permiso de herramienta, pregunta aclaratoria o plan nativo que emita el Agent externo aparece integrado en el hilo de conversación y transmite tu decisión directamente a través del protocolo nativo del Agent.

## Próximos pasos

- Descubre cómo encajan Host, Project, Workspace, Worktree y Agent en [Conceptos fundamentales y modelo de trabajo](work-model.md).
- Explora los 18 adaptadores integrados y Custom ACP en [Más de 18 Agents externos integrados](../agents/overview.md).
- Empareja tu teléfono u otro portátil en [Multi-Host, emparejamiento móvil y Relay autoalojado](../guides/multi-host-and-relay.md).
