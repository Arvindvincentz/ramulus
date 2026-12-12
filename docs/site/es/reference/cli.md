---
title: Referencia del CLI y contrato de automatización
description: Resumen completo de las 33 familias de comandos del CLI de Ramulus, sobre JSON, códigos de salida deterministas 0-6, Pinned Agent Mode y URIs ramulus://.
section: reference
order: 1
---

# Referencia del CLI y contrato de automatización

[English](../../en/reference/cli.md)

El **CLI `ramulus`** (`@ramulus/cli`) es un cliente de primera clase sobre `@ramulus/client` que utiliza exactamente el mismo contrato HTTP/SSE del Host que Desktop, Mobile y Web/H5. Admite tanto salida de terminal localizada para humanos (`en` / `zh-CN`) como sobres JSON estrictamente deterministas en inglés para scripts y autoorquestación de Agents.

## Uso del lanzador de npm

Tras la [instalación](../getting-started/quickstart.md#npm), sustituye `ramulus` por `ramulus-ai cli` al inicio de los ejemplos siguientes. El paquete de npm llamado `ramulus` pertenece a otro proyecto.

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
```

Ejecuta el primer comando en una terminal y los otros dos en otra. Mantén en privado los enlaces de vinculación.

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### Paquetes para desarrolladores

- Automatización local · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.md)
- Alojamiento propio · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.md)
- Agentes ACP personalizados · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.md)

## Ayuda en cuatro niveles y autodescubrimiento

No hace falta adivinar flags: cada comando se registra de forma declarativa y puede inspeccionarse a sí mismo:

```sh
ramulus --help                         # H0: Familias principales de comandos
ramulus <family> --help                # H1: Subcomandos dentro de una familia
ramulus <family> <subcommand> --help   # H2: Flags, tipos y ejemplos
ramulus help <topic>                   # H3: Guías conceptuales integradas
ramulus commands --json                # Catálogo completo legible por máquinas
ramulus schema <command> --json        # JSON Schema exacto de un comando
ramulus completion <zsh|bash|fish>     # Scripts de autocompletado para shell
```

## Familias de comandos (33 familias + `vault`)

| Grupo | Familias de comandos |
| --- | --- |
| **Núcleo e introspección** | `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion` |
| **Proyectos y código** | `project` (`projects`), `workspace`, `worktree`, `git`, `terminal` |
| **Agents y orquestación** | `agent`, `assignment`, `graph`, `executors` (`agents`), `extensions`, `usage` |
| **Capacidades integradas** | `browser`, `computer`, `genui`, `plan`, `run`, `pet`, `spec`, `history` |
| **Library y credenciales** | `library`, `skills`, `profile`, `suite`, `vault` |
| **Host y multidispositivo** | `host` (`status`, `review`, `apply`, `restart --when-idle`, `pair`, `invite`, `add`, `use`, `list`, `devices`, `revoke`, `peer`, `capacity`, `recommend`) |

## Sobre JSON determinista y códigos de salida

Pasa `--json` a cualquier comando para obtener un contrato estable para automatización:

```json
{
  "ok": true,
  "schemaVersion": 1,
  "command": "status",
  "hostId": "h-local",
  "dataEpoch": 1,
  "data": {}
}
```

| Código de salida | Significado | Recomendación para automatización |
| --- | --- | --- |
| `0` | Éxito (incluidos `--help` y `version`) | Continuar normalmente |
| `1` | Error de ejecución, transporte o `5xx` del Host | Revisar stderr / `error.message` |
| `2` | Argumentos, flags o esquema inválidos, o comando desconocido | Corregir la invocación del comando |
| `3` | Fallo de autenticación, alcance prohibido o infracción de Pinned Agent Mode | **No reintentar** ni intentar sustituir credenciales |
| `4` | Recurso no encontrado (`404`) | Verificar el ID del recurso o el Host seleccionado |
| `5` | Conflicto, límite de tasa, rechazo de cuota/barrera (`busy`, `workspace_busy`) o tiempo límite de espera acotada | El trabajo en segundo plano continúa tras el tiempo límite; inspeccionar el estado antes de actuar |
| `6` | **`outcome_unknown`** (respuesta perdida tras el envío) | **Inspeccionar siempre `ramulus receipt get <command-id> --json` antes de reintentar** |

## Pinned Agent Mode

Cuando el Host inicia un Agent externo dentro de Ramulus, inyecta `RAMULUS_AGENT_TOKEN` y antepone un shim privado de CLI al `PATH` del proceso hijo. En **Pinned Agent Mode**:

- El CLI queda fijado estrictamente al Host emisor y nunca lee tokens locales del operador.
- Pasar `--host`, `--hosts`, `--all-hosts` o invocar comandos exclusivos de operador falla de inmediato con el código de salida `3`.
- La delegación autorizada entre Hosts se enruta exclusivamente mediante un `PeerHostBinding` verificado en el Host emisor.

## Gramática de URI `ramulus://` y variables de entorno

Pega cualquier URI `ramulus://` en el Workbench (`⌘K`) o pásala a `ramulus resolve <uri>`:

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

Variables de entorno principales:

| Variable | Propósito |
| --- | --- |
| `RAMULUS_HOME` | Directorio raíz del producto (`~/.ramulus` por defecto) |
| `RAMULUS_HOST_URL` | Origen loopback personalizado del Host (p. ej., `http://127.0.0.1:4317`) |
| `RAMULUS_LOCALE` | Anula el idioma de la interfaz de terminal (`en` o `zh-CN`; `--json` permanece en inglés) |
| `RAMULUS_AGENT_<ID>_BIN` | Anula la ruta del ejecutable para un Agent externo concreto |
| `RAMULUS_RELAY_URL` | URL WebSocket del Relay autoalojado |
