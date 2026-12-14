---
title: Arquitectura de seguridad, permisos y privacidad
description: Cómo garantiza Ramulus la propiedad local-first de los datos, el aislamiento de actores, las líneas rojas de solo lectura, SecretVault en el llavero del sistema y los Relays cifrados de extremo a extremo con Noise.
section: reference
order: 2
---

# Arquitectura de seguridad, permisos y privacidad

[English](../../en/reference/security-and-privacy.md)

Dado que Ramulus coordina repositorios locales, terminales, Agents de IA, navegadores y control nativo del escritorio, la seguridad se diseña en el **límite del Host** en lugar de confiarse a cuadros de diálogo de la interfaz o a instrucciones para el LLM.

## Compromisos fundamentales de privacidad

1. Ramulus Core funciona sin cuenta de Ramulus ni telemetría obligatoria. El Host elegido guarda proyectos y conversaciones. Los dispositivos vinculados pueden conservar copias. Los agentes pueden enviar instrucciones, código, archivos, imágenes y resultados al proveedor que configures. Consulta su política antes de compartir datos personales o confidenciales.
2. **Cero modificaciones no solicitadas en tu directorio personal**: Las Skills integradas (`ramulus-env`), la preparación de Library del usuario y las sondas aisladas de descubrimiento viven en directorios privados del Host (`<RAMULUS_HOME>/...`). Ramulus nunca modifica `~/.claude`, `~/.codex`, `~/.agents` ni tus repositorios Git salvo que actives explícitamente Native Sync o ejecutes una acción de Git.
3. **Acceso remoto cifrado de extremo a extremo**: Al conectar mediante un Relay autoalojado (`@ramulus/relay`), todas las solicitudes HTTP, flujos SSE, tokens y tramas multimedia se envuelven en cifrado del **protocolo Noise** verificado frente a la clave pública **Ed25519** fijada del Host. Ni siquiera un Relay comprometido puede descifrar el tráfico.
4. Los servicios disponibles procesan correo, identificadores de cuenta y dispositivo, Hosts y uso. El relé ve metadatos de conexión. La sincronización y los enlaces cifrados guardan datos cifrados. Un Host alojado puede procesar texto en claro. Quien tenga el enlace completo puede leer y copiar el contenido. El audio puede llegar al Host elegido o al reconocimiento del sistema. Al activar notificaciones se envían preferencias y tokens a los Hosts conectados. La pasarela y APNs o FCM pueden procesar tokens y avisos reducidos. Puedes desactivarlos en ajustes.

## Modelo de actores e interceptación mínima de líneas rojas

Toda solicitud que llega al Host se autentica como uno de cinco actores explícitos:

- **`local-operator`**: Token local de loopback propiedad del operador humano en la máquina del Host.
- **`browser`**: Sesión Web/H5 emparejada con elevación adicional para cambios privilegiados.
- **`device`**: Instancia remota emparejada de Desktop, Mobile o CLI con un `DeviceGrant` acotado (lista blanca de Workspaces + indicadores explícitos de capacidad).
- **`agent`**: Token `Ramulus-Agent` vinculado a la sesión cuyos permisos efectivos derivan directamente del registro del Agent (`permissionMode`, `allowedPeerHostIds` y `scopeFence` opcional).
- **`companion_turn`**: Entidad de ejecución dedicada de baja confianza para Companion con aislamiento de contenido no confiable.

Las Skills aportan orientación y **otorgan cero permisos**. Independientemente de lo que un LLM pida al CLI, el Host aplica líneas rojas estrictas:

- **Plano de control exclusivamente humano**: Responder a solicitudes nativas de permiso de un Agent (`agent.answer`), gobernanza de ejecución de Hooks y programaciones, ajustes de Library y Native Sync, promoción de conocimiento y aprobación de Spec, `project.delete`, `emergencyStop` / reanudación tras traspaso / ajustes de seguridad de Computer, y administración de SecretVault, Peers y dispositivos del Host **nunca** pueden ser invocados por un token de Agent.
- **Aplicación estricta de `read-only`**: En modo `read-only`, el Host bloquea todas las APIs mutantes, terminales, mutaciones de Worktree y creación de hijos, además de pasar el indicador de solo lectura más estricto de cada Agent externo.
- **Delegación y permisos** Un Agent hijo no puede elevar su `permissionMode` por encima del de su padre ni ampliar la lista `allowedPeerHostIds` de este.
- **Contención de procesos y sandbox**: Los puentes main/preload de Electron verifican el origen del marco principal; los invitados del navegador integrado corren en particiones aisladas sin Node; los iframes de GenUI se ejecutan bajo `ramulus-sandbox://frame/<token>` con `connect-src 'none'; object-src 'none'; frame-src 'none'`; y los ejecutores del CLI evitan la interpolación de shell (`shell: false`).

## Protección y censura de secretos

- Las claves maestras de cifrado de `SecretVault` residen en el llavero de tu sistema operativo (`dev.ramulus.host.vault`).
- Los valores secretos registrados se eliminan automáticamente de registros, detalles de error de comandos, transcripciones exportadas, indexación de búsqueda en History y cargas útiles censuradas de notificaciones push móviles.

## Notificar una vulnerabilidad de seguridad

**No publiques vulnerabilidades en issues ni discusiones públicas.**

- [Informar de una vulnerabilidad en privado](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
- Indica la versión afectada, los pasos para reproducir el problema y su impacto.
- Nuestro objetivo es acusar recibo de los informes privados en un plazo de **72 horas** y coordinar una divulgación responsable.
