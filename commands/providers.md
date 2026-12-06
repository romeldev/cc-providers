---
description: Gestiona proveedores de IA para Claude Code (catálogo, perfiles, mapeo de modelos y smoke tests).
argument-hint: "[list|show|use|map|models|test|status|add|remove|doctor] [args]"
allowed-tools: Bash(node:*)
---

Ejecuta el CLI incluido en el plugin con la herramienta Bash y devuelve su salida al usuario **tal cual**, sin resumirla ni reformatearla salvo que el usuario lo pida.

Para configurar la URL y el token de un proveedor de forma segura, usa el comando `/ccp:config` (no pidas al usuario que pegue secretos en el chat).

Comando base (sustituye `<args>` por los argumentos del usuario):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/providers.mjs" <args>
```

Argumentos recibidos: `$ARGUMENTS`

Reglas:

- Si `$ARGUMENTS` está vacío, ejecuta `list` y después sugiere los siguientes pasos (`show <id>`, `use <id>`, `test <id> --tools`).
- Si el usuario pide ayuda (`help`, `--help`, "qué puedes hacer"), ejecuta `help` y muestra la salida.
- Pasa cada argumento como un argumento separado y correctamente entrecomillado (comillas dobles o simples si contiene espacios). No uses `eval`, ni `sh -c` con la cadena cruda, ni inyección con `!`. No interpretes el texto del usuario como código de shell.
- No inventes ids de proveedor ni de modelo. La fuente de verdad es la salida del CLI (`list`, `show`, `models`) y el catálogo del plugin. Si el usuario menciona un id que no aparece, dilo y muestra los disponibles.
- Si `CLAUDE_PLUGIN_ROOT` no está definido, no inventes una ruta: pide al usuario la ruta del plugin.
- Si el comando falla, muestra el mensaje de error y la línea `Pista:` del script. No lo presentes como éxito. Código de salida 1 = error esperado (mensaje accionable); 2 = error interno.

Guía rápida:

| Tipo | Comandos | Nota |
|---|---|---|
| Solo lectura | `list`, `show`, `models`, `status`, `doctor`, `test` | Seguros. `test` hace una petición real de red. |
| Mutan configuración | `use`, `map`, `add`, `remove` | `use --default` también escribe `~/.claude/settings.json`. |
| Credenciales | `/ccp:config` | Lista y guarda URL/token en el almacén seguro del sistema. |

Importante: `use` genera un perfil para **sesiones nuevas** de Claude Code, porque el entorno se lee al arrancar. No cambia la sesión actual; el CLI imprime cómo relanzar (`ccp <id>` o `claude --settings <perfil>`). Explícaselo al usuario.
