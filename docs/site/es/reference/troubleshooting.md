---
title: Solución de problemas, preguntas frecuentes y hoja de ruta
description: Soluciones para permisos TCC de macOS, sandboxes de Linux, detección en PATH de Agents, recuperación de recibos de turnos en estado unknown y preguntas frecuentes sobre Open Core frente a Ramulus Cloud.
section: reference
order: 3
---

# Solución de problemas, preguntas frecuentes y hoja de ruta

[English](../../en/reference/troubleshooting.md)

## Comprobación rápida de salud

Comienza cualquier diagnóstico ejecutando el asistente integrado en **Ajustes › System Doctor y datos** o desde la terminal:

```sh
pnpm ramulus doctor --json
pnpm ramulus status --json
pnpm ramulus agents
```

## Problemas frecuentes y soluciones

### 1. El CLI de un Agent externo no se detecta o figura desactualizado

- Confirma que el ejecutable está disponible en tu shell de inicio de sesión (`which claude`, `which codex`, `which opencode`).
- Fuerza un nuevo sondeo de descubrimiento con `pnpm ramulus agents refresh`.
- Si instalaste un CLI en una ruta personalizada fuera del `PATH` estándar o de `~/.local/bin`, apúntalo directamente con `RAMULUS_AGENT_<ID>_BIN=/path/to/binary`.

### 2. Permisos de macOS (Accesibilidad, Grabación de pantalla, Red local)

- Abre **Ajustes › Permisos del sistema** en Desktop para comprobar el estado en vivo de los permisos TCC de macOS y abrir directamente el panel exacto en Ajustes del Sistema.
- Al compilar localmente desde el código fuente, ejecuta `pnpm --filter @ramulus/desktop setup:mac-cert` una vez antes de `package:local` para que los permisos TCC de macOS y las ACL del llavero se mantengan estables entre compilaciones sin volver a pedir autorización cada vez.

### 3. Error de sandbox de Electron en Linux Desktop (`zygote` / `SIGTRAP`)

- En contenedores Linux mínimos o entornos sin espacios de nombres de usuario de Chromium, utiliza el flujo independiente Host + Web/H5 (`pnpm start:web` + `pnpm ramulus host pair`) en lugar de desactivar el sandbox de Electron.

### 4. Un Agent muestra estado `unknown` o el CLI devuelve el código de salida `6`

- El código de salida `6` (`outcome_unknown`) indica que el comando se envió, pero la respuesta se perdió antes de llegar la confirmación.
- **Nunca vuelvas a ejecutar a ciegas** el comando mutante. Inspecciona primero el recibo duradero original:

```sh
pnpm ramulus receipt get <command-id> --json
```

- Una vez verificado lo ocurrido realmente en el Host, libera el bloqueo de seguridad limpiamente desde el aviso de recuperación en el Workbench o desde el CLI.

### 5. Actualizaciones locales de `host.db` entre versiones

- A partir de la base de esquema `v17` (actualmente `v27`), el Host crea automáticamente una copia de seguridad previa consistente con WAL (`VACUUM INTO`) antes de aplicar migraciones secuenciales hacia adelante, con reversión atómica si falla cualquier paso. No necesitas borrar `~/.ramulus` al actualizar.

## Preguntas frecuentes

### ¿Ramulus requiere una cuenta en la nube o suscripción?

No. Ramulus Core es **software de código abierto Apache-2.0** (con `native/computer/` bajo **MIT**) y funciona 100 % en local con tus propios CLIs de Agents externos, LAN, Tailscale y Relay Docker autoalojado.

### ¿Cuál es la diferencia entre Ramulus Core y Ramulus Cloud?

- **Ramulus Core (gratuito, código abierto)**: Desktop, Mobile, Web/H5 y CLI completos, al menos 21 adaptadores de Agents, Custom ACP, Worktrees, orquestación, Companion, Plans, Spec, Library, Browser, Computer, Host local y Relay E2EE autoalojado de instancia única.
- **Ramulus Cloud (próximo servicio gestionado)**: Clúster global multirregión de Relay E2EE (sin configurar VPS ni dominios), notificaciones push oficiales APNs/FCM sin configuración, descubrimiento automático de Hosts a nivel de cuenta y sincronización/copias de seguridad E2EE entre dispositivos, Hosts sandbox alojados en la nube 24/7 y controles empresariales SSO/RBAC/auditoría.

### ¿Ramulus almacena o entrena modelos con mi código o mis prompts?

Ramulus Core funciona sin cuenta de Ramulus ni telemetría obligatoria. El Host elegido guarda proyectos y conversaciones. Los dispositivos vinculados pueden conservar copias. Los agentes pueden enviar instrucciones, código, archivos, imágenes y resultados al proveedor que configures. Consulta su política antes de compartir datos personales o confidenciales. [Arquitectura de seguridad, permisos y privacidad](security-and-privacy.md)

## Descargas y ayuda

- [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) · [Descargar Ramulus o ejecutarlo desde el código fuente](../getting-started/quickstart.md)
- [Preguntas e ideas](https://github.com/ramulus-ai/ramulus/discussions) · [GitHub Issues](https://github.com/ramulus-ai/ramulus/issues)
- [Informar de una vulnerabilidad en privado](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
