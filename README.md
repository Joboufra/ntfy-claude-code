# ntfy para Claude Code

Plugin de [Claude Code](https://code.claude.com) que envía notificaciones a un servidor [ntfy](https://ntfy.sh) cuando Claude pide una confirmación, termina una tarea o alcanza el límite de uso. Funciona con `ntfy.sh` y con servidores propios, también con topics protegidos.

Es la adaptación de [ntfy-opencode](https://github.com/joboufra/ntfy-opencode) al sistema de hooks de Claude Code. No tiene dependencias; solo necesita Node `>=20` en el `PATH`.

## Instalación

```bash
claude plugin install ntfy --marketplace joboufra/ntfy-claude-code --config url=https://ntfy.mi-dominio.com --config topic=mi-topic
```

Para instalarlo desde una copia local, pasa la ruta de la carpeta en `--marketplace`.

Reinicia Claude Code después de instalarlo. Para añadir el token o cambiar opciones, abre `/plugin` y configura `ntfy`: así el token no queda en el historial de la terminal.

## Opciones

| Campo | Por defecto | Descripción |
|---|---|---|
| `url` | `https://ntfy.sh` | URL base del servidor ntfy |
| `topic` | — (obligatorio) | Topic al que enviar las notificaciones |
| `auth_token` | — | Token para `Authorization: Bearer <token>` |
| `auth_header` | — | Cabecera `Authorization` completa; tiene prioridad sobre `auth_token` |
| `priority_permission` | `4` | Prioridad de las confirmaciones (1-5) |
| `priority_done` | `3` | Prioridad del fin de tarea (1-5) |
| `notify_limits` | `true` | Avisa al alcanzar el límite de uso y cuando se restablece |
| `log_enabled` | `true` | Escribe el log a disco |
| `log_file` | carpeta de datos del plugin | Ruta del log JSONL |
| `debug` | `false` | Registra también cada evento recibido |

`auth_token` y `auth_header` se guardan en el almacén de credenciales de Claude Code, no en `settings.json`.

> Las notificaciones incluyen el título de la sesión y el comando, archivo o pregunta que espera respuesta. En `ntfy.sh`, cualquiera que conozca el topic puede leerlas: usa un nombre difícil de adivinar o un servidor propio con autenticación. Por eso no hay topic por defecto.

## Eventos notificados

| Hook | Notificación |
|---|---|
| `PermissionRequest` | `[claude-code] Confirmación requerida`, con la herramienta y su detalle |
| `Elicitation` | `[claude-code] Confirmación requerida`, cuando un servidor MCP pide datos |
| `Stop` | `[claude-code] Tarea finalizada`, con sesión, modelo y subagentes usados |
| `StopFailure` | `[claude-code] Tarea detenida por error`, con el motivo |
| `StopFailure` por límite de uso | `[claude-code] Límite de uso alcanzado`, con la hora del reset, y un aviso programado para esa hora |
| `Notification` (`quota_auto_resume_*`) | Claude necesita que pulses Enter tras el reset, o ha dejado de esperar |

```text
[claude-code] Confirmación requerida
Sesión: Refactorizar módulo
Tool: Bash
Borrar dependencias
rm -rf node_modules
```

```text
[claude-code] Tarea finalizada
Sesión: Refactorizar módulo
Modelo: claude-opus-5-5 (high)
Subagentes: Explore
```

### Límite de uso

Al alcanzar el límite de una suscripción de claude.ai, el plugin deja programado en ntfy el aviso `[claude-code] Límite restablecido`. Llega aunque el PC esté apagado, y una sola vez aunque el límite detenga varias sesiones.

- El servidor ntfy necesita la caché activada y, por defecto, admite mensajes programados hasta 3 días (`message-delay-limit`). Si lo rechaza, por ejemplo con un límite semanal, el aviso del límite lo indica.
- Si no se pudo programar, se avisa cuando Claude Code reanuda la tarea, siempre que la sesión siga abierta.
- La continuación automática se controla en Claude Code con `autoContinueAtUsageLimit`.

### Comportamiento

- Los hooks se ejecutan en segundo plano: no bloquean a Claude ni deciden sobre los permisos. Si el envío falla, la sesión sigue.
- Si quedan subagentes en segundo plano, el aviso de fin se pospone hasta que acaben. Los comandos de shell en segundo plano no lo posponen.
- Interrumpir a Claude manualmente no genera aviso.
- El título, el modelo y los subagentes se leen del transcript de la sesión, cuyo formato es interno de Claude Code. Si cambia, esos datos se omiten y el aviso se envía igual. Sin título se usa el nombre de la carpeta.

## Diferencias con ntfy-opencode

- `topic` es obligatorio; antes era `opencode` por defecto.
- No existen `priority_start` (no se usaba) ni `onError` (los hooks son procesos independientes; los errores quedan en el log).
- Los errores de la API tienen su propio título, y las interrupciones manuales no avisan.
- Los subagentes aparecen en su propia línea, en vez de sustituir al agente y modelo principales.

## Logs

Por defecto se escribe `ntfy-claude-code.log` en la carpeta del plugin dentro de `~/.claude/plugins/data/`. Entradas: `ntfy.enviado`, `ntfy.programado`, `envio fallido`, `topic sin configurar, no se envia nada` y, con `debug`, `event.received`.

## Desarrollo

```bash
npm test
claude plugin validate .
claude --plugin-dir .
```

Para actualizar una instalación existente, reinicia Claude Code después de:

```bash
claude plugin marketplace update joboufra-ntfy
claude plugin update ntfy@joboufra-ntfy
```

Al subir un tag `v*`, GitHub Actions ejecuta los tests y crea la release. Actualiza antes la versión en `package.json` y en `.claude-plugin/plugin.json`.

## Licencia

MIT
