---
title: Agents ACP personalizados y ACP Registry
description: Instala Agents verificados desde el ACP Registry oficial o conecta cualquier ejecutable local compatible con Agent Client Protocol (ACP v1).
section: agents
order: 2
---

# Agents ACP personalizados y ACP Registry

[English](../../en/agents/custom-acp.md)

Además de los 21 adaptadores integrados, Ramulus implementa la especificación completa de **Agent Client Protocol (ACP v1)** para que puedas conectar en segundos cualquier Agent de programación compatible, ya sea de código abierto, interno o experimental.

## Instalación desde el ACP Registry oficial

Ramulus se conecta directamente al ACP Registry oficial (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) con transporte exclusivo HTTPS, límites estrictos de redirecciones y tamaño, protección SSRF contra IPs privadas, verificación SHA-256 con cierre ante fallos (fail-closed) y contención de extracción contra zip-slip y rutas reales (realpath).

Las descargas binarias requieren un SHA-256 del proveedor. Con `custom-add --isolate-home` puedes crear perfiles HOME y XDG independientes. Las definiciones personalizadas existentes tienen prioridad sobre los adaptadores integrados con el mismo ID.

Puedes explorar e instalar Agents verificados en **Ajustes › Agents › ACP Registry** o mediante el CLI:

```sh
# Buscar en el catálogo oficial de ACP Registry
pnpm ramulus agents registry "code"

# Forzar la actualización de metadatos del catálogo
pnpm ramulus agents registry --refresh

# Instalar un Agent mediante binario verificado, npx o uvx
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

Las entradas del registro que corresponden a uno de los 21 adaptadores nativos de Ramulus se asignan automáticamente al adaptador nativo más completo en lugar de crear una entrada genérica duplicada.

## Registro de un Agent ACP local personalizado

Si has desarrollado un servidor ACP interno o quieres probar una compilación local de CLI, comprueba primero el intercambio `initialize` de ACP (sin prompts y sin interpolación de shell mediante `shell: false`) y luego regístralo:

```sh
# 1. Verificar el intercambio initialize de ACP sin iniciar una sesión
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. Registrar el ejecutor ACP personalizado en el Host seleccionado
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. Listar o eliminar ejecutores ACP personalizados
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

Una vez registrados, los Agents ACP personalizados obtienen automáticamente:

- Descubrimiento aislado de modelos y niveles de razonamiento (con precarga en segundo plano almacenada en caché en `executor-cache.json`)
- Solicitudes de permiso nativas de ACP, streaming de llamadas a herramientas y reenvío de servidores MCP
- Soporte nativo de `fork` siempre que el servidor anuncie `sessionCapabilities.fork`
- Conocimiento completo de las Skills integradas mediante `ramulus-env` (junto con recordatorios compactos tras la compactación en `compaction_update`)

## Anulación de rutas de binarios

Para cualquier ejecutor integrado, define `RAMULUS_AGENT_<ID>_BIN` antes de iniciar el Host si deseas probar una compilación personalizada o nightly sin modificar el `PATH` del sistema:

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
