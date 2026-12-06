---
description: Menú interactivo para ver y configurar proveedores (URL y token seguro).
argument-hint: "[opcional: <provider-id>]"
allowed-tools: Bash(node:*) AskUserQuestion
---

Eres el asistente de configuración del plugin `ccp`. Ofrece un **menú navegable** usando la herramienta `AskUserQuestion` (flechas/opciones), no una tabla de texto como única interacción.

## Carga de estado

Ejecuta siempre primero:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/providers.mjs" config list --json
```

Usa ese JSON como fuente de verdad. No inventes ids, URLs, modelos ni estados.

## Flujo

1. Si el usuario pasó un id en `$ARGUMENTS`, valídalo contra el JSON y salta al menú de acciones de ese proveedor.
2. Si no, llama a `AskUserQuestion` con header `Proveedor` y hasta 4 opciones:
   - Una por proveedor. Label: `<label> <estado>` donde estado es `✓`, `parcial`, `env` u `○`. Description: plan, URL efectiva y origen del token.
   - Una opción `Salir`.
   Si hay más de 3 proveedores, muestra 3 y una opción `Ver todos` que imprima la tabla del CLI.
3. Tras elegir, muestra un resumen breve (id, URL, estado) y llama a `AskUserQuestion` con header `Acción`:
   - `Configurar URL`
   - `Guardar token`
   - `Probar conexión`
   - `Eliminar credencial`
   Si el usuario pide volver, muestra de nuevo el menú de proveedores.
4. **Configurar URL**: `AskUserQuestion` con header `URL`:
   - `Usar la actual` (description: la URL efectiva).
   - `Escribir otra` (el usuario elige `Other` y la escribe).
   Ejecuta `node "${CLAUDE_PLUGIN_ROOT}/scripts/providers.mjs" config set <id> --url "<url>"`.
   Luego ofrece `Guardar token` o `Probar conexión`.
5. **Guardar token**: `AskUserQuestion` con header `Token`:
   - `Usar variable de entorno` — solo si el JSON indica `source: "env"` o el usuario lo pide. Ejecuta `config set <id> --from-env`.
   - `Terminal con entrada oculta (recomendado)` — muestra el comando exacto para que el usuario lo ejecute en su terminal:
     `node "${CLAUDE_PLUGIN_ROOT}/scripts/providers.mjs" config secret <id>`
     Explica que el token se escribe oculto y no pasa por el chat.
   - `Escribir en el chat (visible)` — advierte que quedará en el historial. Si lo elige, pide el token con `AskUserQuestion` (`Other`) y ejecuta:
     `printf '%s' '<token>' | node "${CLAUDE_PLUGIN_ROOT}/scripts/providers.mjs" config set <id> --token-stdin`
     Nunca repitas el token en tu respuesta.
   - `Cancelar`.
6. Tras guardar URL y/o token, ejecuta en orden:
   - `node "${CLAUDE_PLUGIN_ROOT}/scripts/providers.mjs" use <id>`
   - `node "${CLAUDE_PLUGIN_ROOT}/scripts/providers.mjs" test <id> --tools --count-tokens`
   Muestra el resultado. Si el test falla, muestra el error y sugiere revisar URL/token.
7. **Eliminar credencial**: pide confirmación con `AskUserQuestion` (`Eliminar` / `Cancelar`) y ejecuta `config remove <id>`.
8. Al terminar una acción, ofrece `AskUserQuestion` con header `Siguiente`:
   - `Otra acción con <id>`
   - `Elegir otro proveedor`
   - `Salir`
   Repite hasta `Salir`.

## Reglas

- Usa `AskUserQuestion` para toda selección; no presentes la tabla como única interacción.
- Nunca imprimas el valor de un token. El CLI lo redacta; no lo repitas.
- No uses `eval` ni `sh -c`. Pasa cada argumento entrecomillado y separado.
- Si el CLI falla, muestra el mensaje de error y la línea `Pista:` del script.
- Si `AskUserQuestion` no está disponible, cae al modo texto: ejecuta `config list` y explica los subcomandos.
- No pidas permiso para leer `config list --json`; solo ejecútalo. Para las acciones que escriben, respeta la confirmación del menú.
