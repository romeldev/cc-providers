# Guía de uso — plugin ccp

Plugin de Claude Code **`ccp`** (namespace `ccp`, v0.2.0) para gestionar
proveedores de IA alternativos: catálogo, perfiles de configuración, mapeo de
modelos Claude → modelos del proveedor, credenciales seguras y smoke tests.
Catálogo actual: **OpenCode Go**, **OpenCode Console** (pago por uso) y
**OmniRoute** (gateway self-hosted).

> Notación: `providers <comando>` significa `/ccp:providers <comando>` dentro de
> Claude Code, o `node /ruta/al/plugin/scripts/providers.mjs <comando>` desde el
> shell. La configuración de URL/token se hace con `/ccp:config` (menú navegable
> con `AskUserQuestion` en sesión interactiva; en `claude -p` cae a texto) o
> `providers config ...` desde el shell. `ccp <id>` es el wrapper de
> lanzamiento y `ccp setup` abre la TUI de configuración; no los confundas con
> el namespace de los comandos. Para tener `ccp` en el `PATH`, ejecuta
> `npm link` desde el clone (ver §2.4).

---

## 1. Qué hace y cómo está diseñado

El plugin es una **capa fina**:

- Mantiene un **catálogo** de proveedores (`id`, plan, base URL, variable de
  entorno del token, URL del listado de modelos). La base URL puede
  sobreescribirse por entorno (`base_url_env`) y el listado de modelos puede
  derivarse de la base efectiva (`models_path`).
- Genera **perfiles** de settings por proveedor con la base URL y las variables
  `ANTHROPIC_DEFAULT_*_MODEL`.
- Guarda **mapeos** de los alias de Claude (`opus`, `sonnet`, `haiku`, `fable`) a
  modelos concretos del proveedor.
- Guarda **credenciales por proveedor** (URL + token) en el almacén seguro del
  sistema, con un índice de metadatos que nunca contiene el token.
- Valida con un **smoke test** real que el endpoint Anthropic Messages responde,
  acepta tools y cuenta tokens.

**No** implementa un proxy, un router ni traducción de protocolos. OpenCode ya
traduce todos sus modelos pagos y de Go al endpoint `/anthropic/v1/messages` y
resuelve el billing. El plugin solo prepara el entorno que Claude Code lee al
arrancar (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`,
`ANTHROPIC_DEFAULT_*_MODEL`) y evita editar `settings.json` a mano por proveedor.

Cambiar de proveedor **no** afecta a la sesión actual: el entorno se lee al
iniciar Claude Code. Por eso `use` genera un perfil para la **próxima** sesión.

---

## 2. Instalación

El repo contiene `.claude-plugin/plugin.json` (plugin **`ccp`**, v0.2.0) y
`.claude-plugin/marketplace.json` (marketplace **`cc-providers`**). Los comandos
viven bajo el namespace `ccp`.

### 2.1 Desde el marketplace del repo (Git)

```bash
claude plugin marketplace add romeldev/cc-providers
claude plugin install ccp@cc-providers
```

En Claude Code 2.1.275 o superior también existe la forma de un paso:

```
/plugin install ccp --marketplace romeldev/cc-providers
```

Si tenías instalado el plugin anterior **`cc-providers@cc-providers`**,
desinstálalo antes (desde `/plugin` o con
`claude plugin uninstall cc-providers@cc-providers`, según tu versión).

### 2.2 Prueba local (recomendada en desarrollo)

Cargar el plugin directamente desde el directorio clonado:

```bash
claude --plugin-dir /ruta/al/repo
```

Alternativa: añadir el directorio como marketplace local, si tu versión de
Claude Code lo soporta (no verificado en todas las versiones):

```bash
claude plugin marketplace add /ruta/al/repo
claude plugin install ccp@cc-providers
```

También existe el menú interactivo `/plugin` para explorar marketplaces y
plugins instalados.

Los comandos son **`/ccp:config`** y **`/ccp:providers`**. Ya no existen
`/providers` ni `/cc-providers:providers`.

### 2.3 Requisitos

- Claude Code.
- Node.js 18 o superior (el CLI usa `fetch` y `AbortSignal.timeout`).
- Una key de OpenCode Go (`oc_sk_...`) con su workspace y plan, o una instancia
  de OmniRoute con su inference key (`sk-...`).
- Opcional: backend de credenciales del sistema (Keychain en macOS, libsecret en
  Linux, DPAPI en Windows). Si no hay, se usa el fallback de archivo 0600.

`providers doctor` comprueba Node, el directorio de configuración, el catálogo,
los mapeos, los perfiles, las credenciales y su backend.

### 2.4 Poner `ccp` en el `PATH`

El `package.json` declara el binario `ccp` → `scripts/ccp.mjs`. Desde un clone
del repo:

```bash
npm link
ccp --help
ccp setup
```

`npm link` crea un enlace simbólico al script; no es una instalación global con
dependencias. Si **mueves el repo** de sitio, vuelve a ejecutar `npm link` desde
la nueva ruta para actualizar el enlace.

Alternativa sin `npm link`, con un shim en `~/.local/bin`:

```bash
mkdir -p ~/.local/bin
printf '%s\n' '#!/bin/sh' 'exec node /ruta/al/repo/scripts/ccp.mjs "$@"' \
  > ~/.local/bin/ccp
chmod +x ~/.local/bin/ccp
# Asegúrate de que ~/.local/bin está en tu PATH.
```

---

## 3. Inicio rápido

### OpenCode Go

La vía recomendada es guardar la credencial una vez en el almacén del sistema:

```bash
# 1. Exporta la key solo para migrarla.
export OPENCODE_GO_API_KEY="oc_sk_..."

# 2. Guarda URL + token de forma segura (backend del sistema).
node /ruta/al/repo/scripts/providers.mjs config set opencode-go --from-env

# 3. Ya puedes borrar la variable del shell.
unset OPENCODE_GO_API_KEY

# 4. Comprueba el estado, genera el perfil y lanza.
node /ruta/al/repo/scripts/providers.mjs config list      # ✓
node /ruta/al/repo/scripts/providers.mjs use opencode-go
node /ruta/al/repo/scripts/ccp.mjs opencode-go
```

Dentro de Claude Code, `/ccp:config` abre un menú navegable con
`AskUserQuestion` (con un id salta a las acciones de ese proveedor); en
`claude -p` cae al modo texto. Para el resto de comandos,
`/ccp:providers list` y `/ccp:providers use opencode-go`.

Si prefieres no guardar credenciales, el flujo con variables de entorno sigue
funcionando como fallback: exporta `OPENCODE_GO_API_KEY` y ejecuta
`providers use opencode-go`. La credencial guardada, si existe, tiene prioridad.

Si apuntas OpenCode a un proxy o instancia alternativa, define
`OPENCODE_GO_BASE_URL` (o `OPENCODE_BASE_URL` para Console) antes de
`config set --from-env`, o pasa `--url` explícita. Usa la raíz, sin `/v1`: el
plugin normaliza barras finales y un `/v1` final.

Alternativa sin el wrapper `ccp`, usando el perfil y su `apiKeyHelper`:

```bash
claude --settings ~/.claude/providers/profiles/opencode-go.json
```

El perfil **no contiene el token**. Incluye un `apiKeyHelper` que Claude Code
ejecuta en tiempo de ejecución:

- Con credencial guardada:
  `node ~/.claude/providers/bin/key-helper.mjs <id> OPENCODE_GO_API_KEY ANTHROPIC_AUTH_TOKEN`
  (helper autónomo, 0600; lee el backend y cae a las variables de entorno).
- Sin credencial guardada, macOS/Linux: `printenv OPENCODE_GO_API_KEY`.
- Sin credencial guardada, Windows:
  `if defined OPENCODE_GO_API_KEY echo %OPENCODE_GO_API_KEY%`.

Así el perfil puede compartirse o quedar en disco sin secretos. Si prefieres no
usar el helper, genera el perfil con `--no-helper` y exporta el token como
`ANTHROPIC_AUTH_TOKEN` antes de lanzar.

### Sobre `ccp`

`ccp` es el wrapper `scripts/ccp.mjs`. Resuelve el token con la misma
precedencia que el resto del plugin (credencial guardada > variables del
proveedor), exporta `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` y los
`ANTHROPIC_DEFAULT_*_MODEL`, **elimina `ANTHROPIC_API_KEY`** del entorno hijo y
ejecuta `claude` con los argumentos restantes. No necesita el perfil: lee el
mapeo efectivo directamente en cada arranque. `ccp --print <id>` muestra de
dónde salió el token (por ejemplo, «credencial almacenada (keychain)»). Con
`npm link` queda en el `PATH` (ver §2.4); sin eso, en el repo puedes usar:

```bash
npm run ccp -- opencode-go

# o un alias
alias ccp='node /ruta/al/repo/scripts/ccp.mjs'
ccp opencode-go
```

`ccp opencode-go --model minimax-m3` pasa `--model` a Claude Code.

`ccp` **sin argumentos muestra la ayuda**; no abre la TUI.

### TUI de configuración (`ccp setup`)

`ccp setup` abre en la terminal una TUI sin dependencias y de **0 tokens**
(Node puro, sin llamadas a ningún modelo). Título: **Claude Code Providers**,
con el subtítulo `ccp setup · v<versión>`. Menú principal:

```
Providers
Mappings
Salir
```

- **Providers**: lista los proveedores del catálogo con su estado (`✓` = URL y
  token guardados, `parcial`, `env`, `○` = sin configurar), la base URL efectiva
  y el origen del token (backend del sistema, variable de entorno o `ausente`).
  Al dibujar solo consulta metadatos: **no lee el Keychain** ni muestra valores
  de token. `Enter` sobre un proveedor abre sus acciones:
  - `Configurar endpoint (URL)`: muestra `Endpoint de <proveedor>`,
    `Por defecto: <base_url del catálogo>` y `Actual: <URL efectiva>`, marcada
    como `(por defecto)` o `(personalizada)`. El buffer empieza **vacío** para
    escribir uno nuevo; `Ctrl+D` rellena el endpoint por defecto y `Ctrl+A` la
    URL actual.
    `Enter` valida y normaliza (quita barras finales y un `/v1` final; rechaza
    `/v1/messages`) y guarda la URL conservando el token existente.
  - `Configurar token`: entrada **oculta** (un `•` por carácter). El token se
    guarda en el backend del sistema y nunca se muestra ni pasa por el chat.
    `Enter` vacío cancela; para borrarlo se usa `Eliminar credencial`.
  - `Probar conexión`: ejecuta el smoke test contra
    `<base efectiva>/v1/messages` y muestra OK/FAIL, HTTP, modelo, latencia,
    texto o error, tools y `usage`. Mientras espera, la pantalla muestra
    `Probando conexión…` e ignora las teclas.
  - `Eliminar credencial`: pide confirmación (`Eliminar`/`Cancelar`) y borra la
    URL y el token guardados del proveedor.
  - `Volver`: regresa a la lista de proveedores.
- **Mappings** (editable): lista el mapeo efectivo de cada proveedor como
  `opus=... sonnet=... haiku=... fable=...`; los proveedores con overrides de
  usuario llevan `*`. `Enter` abre el mapeo del proveedor. Ahí cada alias
  (`opus`, `sonnet`, `haiku`, `fable`) muestra `alias · modelo · origen`, donde
  el origen es `usuario` (override guardado), `integrado` (catálogo) o `-` (sin
  mapeo). Después de los alias están las acciones `Verificar mapeo`,
  `Restaurar defaults` y `Volver`.
  - `Enter` sobre un alias carga el listado remoto (caché de 1 h) y abre un
    **selector de modelos** (`Modelos de <proveedor> · <alias>`). Se filtra
    escribiendo (id o nombre, sin distinguir mayúsculas); `Backspace` borra y
    `Ctrl+U` limpia. `↑`/`↓` (o `Ctrl+N`/`Ctrl+P`) mueven la selección con wrap;
    `Enter` guarda el modelo elegido. `*` marca el modelo actual del alias y `+`
    el integrado; la tabla alinea id, contexto/salida en formato compacto
    (`1M/384K`) y tools si el listado los publica. `Ctrl+R` refresca el listado conservando filtro y selección;
    `Esc` cancela. Todas las letras (`q`, `j`, `k`, `m`, `r`…) van al filtro:
    solo las flechas navegan. La última fila, «Escribir modelo manualmente…»,
    abre la entrada manual.
  - Entrada manual (`Modelo para <alias>`) con `Proveedor`, `Integrado` y
    `Actual` (con su origen). El buffer empieza **vacío**; `Ctrl+A` rellena el
    modelo efectivo actual y `Ctrl+D` el integrado (solo rellenan, no guardan).
    `Enter` valida (no vacío, sin espacios) y guarda; `Enter` en vacío o `Esc`
    cancela. Es también el fallback si el proveedor no tiene
    `models_url`/`models_path`, falla la red o el listado viene vacío, con el
    aviso `No se pudieron cargar los modelos; escribe el ID manualmente`.
    El resultado se escribe en `~/.claude/providers/mappings.json` (o
    `CCP_HOME`) y se muestra `Mapeo guardado`.
  - `Verificar mapeo` consulta el listado remoto (caché de 1 h) y compara los
    alias con los IDs devueltos: `OK: todos los alias existen` o
    `Faltan: alias=modelo, ...`. No es un fallo definitivo: el proveedor puede
    aceptar un ID que no aparezca en el listado.
  - `Restaurar defaults` pide confirmación (`Restaurar`/`Cancelar`) y borra los
    overrides de usuario del proveedor, volviendo a los mapeos integrados.
  - Los cambios aplican a las **sesiones futuras** y a los siguientes arranques
    de `ccp`, que lee el mapeo efectivo en cada ejecución. Los perfiles de
    `claude --settings` fijan el mapeo al generarse: vuelve a ejecutar
    `providers use <id>` para actualizarlos.
- **Salir**: cierra la TUI.

Los tokens se guardan en el backend del sistema: **macOS Keychain**,
**libsecret (`secret-tool`)** en Linux o **DPAPI** en Windows. Si no hay ninguno,
se usa el archivo 0600 **sin cifrar** (`file`) y la TUI avisa. El token nunca
aparece en la pantalla ni en el chat: la entrada está enmascarada y los mensajes
solo muestran el backend usado.

Navegación: `↑`/`↓` (o `k`/`j`) para moverse y `Enter` para seleccionar. En el
menú principal, `q`, `Esc` o `Ctrl+C` cierran. En Providers y Mappings, `q`,
`Esc` o `Volver` regresan al menú principal. En las acciones de un proveedor,
`q`/`Esc` regresan a Providers; en el mapeo de un proveedor, `q`/`Esc` regresan
a Mappings; en el selector de modelos, `Esc` cancela y `Ctrl+R` refresca; en las
entradas de URL/token/mapeo manual, `Esc` cancela; en las confirmaciones de
borrado y de restauración, `Esc` cancela. Los mensajes de resultado vuelven con
`Enter`/`q`/`Esc` a la pantalla desde la que se lanzaron (acciones del
proveedor, mapeo del proveedor o selector de modelos). `Ctrl+C` restaura la
terminal y sale siempre.

La TUI **requiere una terminal interactiva**. Si se ejecuta con stdin/stdout
redirigidos, no entra en raw mode: imprime las alternativas del CLI
(`node scripts/providers.mjs config list` y `... config set <id> --from-env`) y
sale con código 0.

Comparación de vías de configuración:

| Vía | Dónde | Coste | Estado |
|---|---|---|---|
| `ccp setup` | Terminal | 0 tokens (Node puro) | TUI completa: URL/token, test, borrado y mapeos con selector de modelos y verificación |
| `/ccp:config` | Dentro de Claude Code | Guiado por el modelo (consume tokens) | Menú completo con acciones |

Al salir se restaura el modo de la terminal y el buffer alternativo, incluso si
hay un error o `Ctrl+C`.

### Si tienes una cuenta de Claude iniciada

Claude Code puede seguir usando las credenciales de tu cuenta. Si al lanzar con
el perfil ves que no se aplica el proveedor, ejecuta `/logout` dentro de Claude
Code (o usa una configuración aislada con `CLAUDE_CONFIG_DIR`) y vuelve a
lanzar.

### OmniRoute (self-hosted)

OmniRoute es un gateway self-hosted (MIT, BYOK) que expone la API Anthropic
Messages. Instalación y arranque:

```bash
npm install -g omniroute
omniroute
```

Abre el dashboard en <http://localhost:20128/dashboard>, ve a **API Keys** y crea
una inference key (`sk-...`). La vía recomendada es guardarla de forma segura:

```bash
export OMNIROUTE_BASE_URL="http://localhost:20128"   # raíz, SIN /v1
export OMNIROUTE_API_KEY="sk-..."
node /ruta/al/repo/scripts/providers.mjs config set omniroute --from-env
unset OMNIROUTE_API_KEY
```

Dentro de Claude Code, `/ccp:config omniroute` abre el menú de acciones de ese
proveedor (en `claude -p` cae a texto). Para el resto:

```
/ccp:providers list
/ccp:providers models omniroute
/ccp:providers use omniroute
```

Y lanza una sesión nueva con `ccp omniroute` (o
`claude --settings ~/.claude/providers/profiles/omniroute.json`).

Detalles, mapeo por defecto y resultados verificados en §12. Si defines
`OMNIROUTE_BASE_URL` con un `/v1` final (la base de OpenAI), el plugin lo quita
automáticamente; `providers show omniroute` avisa cuando lo hace.

---

## 4. Configuración segura de credenciales

El plugin puede guardar por proveedor la **URL base y el token** en el almacén
seguro del sistema. Es la vía recomendada: no exige mantener variables
exportadas y sobrevive a reinicios y actualizaciones del plugin.

### 4.1 Qué se guarda y dónde

| Dato | Ubicación | Contenido |
|---|---|---|
| Credencial | Backend del sistema | URL + token reales, protegidos por el SO |
| Índice | `~/.claude/providers/credentials.json` (0600) | `base_url`, `has_token`, `backend`, `updated_at`; **nunca** el token |
| Perfil | `~/.claude/providers/profiles/<id>.json` (0600) | `env` + `apiKeyHelper`; **nunca** el token |
| Helper | `~/.claude/providers/bin/key-helper.mjs` (0600) | Helper autónomo que lee el backend |
| Fallback archivo | `~/.claude/providers/secrets/<id>.json` (0600) | Token **sin cifrar** (solo backend `file`) |
| DPAPI | `~/.claude/providers/secrets/<id>.dpapi` | Blob cifrado por DPAPI |

Backends:

| Backend | Plataforma | Herramienta | Notas |
|---|---|---|---|
| `keychain` | macOS | `security` | Keychain de login; servicio `cc-providers`, cuenta `<id>` |
| `secret-tool` | Linux | libsecret (`secret-tool`) | El secreto viaja por stdin; atributos `service=cc-providers`, `provider=<id>` |
| `dpapi` | Windows | PowerShell | Cifrado por usuario; archivo `.dpapi` |
| `file` | cualquiera | — | JSON 0600 **sin cifrar**; último recurso, con aviso |

El backend se elige automáticamente. Para forzar uno:

```bash
export CCP_SECRET_BACKEND=keychain   # keychain | secret-tool | dpapi | file
export CCP_POWERSHELL=powershell.exe # ruta alternativa en Windows
```

### 4.2 Precedencia

Para cada proveedor:

1. **Credencial guardada**: su URL y su token ganan.
2. **Variables de entorno**: `base_url_env` para la URL y `auth.env` para el
   token.
3. **Catálogo**: solo aporta la URL por defecto; nunca contiene tokens.

La aplican `resolveToken` y `providerBaseUrl`, y por tanto `test`, `use`, `ccp`,
`status` y `doctor`. Si una credencial guardada está corrupta o el backend no se
puede leer, se cae a las variables de entorno / catálogo (y `doctor` lo avisa).

### 4.3 `/ccp:config`: menú interactivo

En una sesión interactiva, `/ccp:config` usa la herramienta nativa
**`AskUserQuestion`** para mostrar menús navegables con flechas, como los menús
de Claude Code. No es una TUI propia del plugin: un comando de plugin no puede
dibujar su propia interfaz; `/model` es un comando built-in y `AskUserQuestion`
es el mecanismo nativo para este tipo de selección.

Flujo:

1. Carga `config list --json` como fuente de verdad (ids, URL, estado).
2. Menú **Proveedor**: una opción por proveedor con su estado (`✓`, `parcial`,
   `env`, `○`) y una opción `Salir`. Con más de 3 proveedores muestra 3 y
   `Ver todos`, que imprime la tabla del CLI. Leyenda: `✓` = URL + token
   guardados; `parcial` = falta URL o token; `env` = solo token de entorno;
   `○` = sin configurar.
3. Menú **Acción**: `Configurar URL`, `Guardar token`, `Probar conexión`,
   `Eliminar credencial`.
4. **Configurar URL**: `Usar la actual` o `Other` para escribir otra. Ejecuta
   `config set <id> --url "<url>"` y después ofrece `Guardar token` o
   `Probar conexión`.
5. **Guardar token**:
   - `Usar variable de entorno` → `config set <id> --from-env` (solo si el JSON
     indica `env` o el usuario lo pide).
   - `Terminal con entrada oculta` (**recomendado**) → muestra el comando
     `config secret <id>` para ejecutarlo en la terminal; el token no pasa por
     el chat.
   - `Escribir en el chat` → advierte que el token quedará en el historial; lo
     pide con `Other` y usa `config set <id> --token-stdin`. Nunca repite el
     token en la respuesta.
   - `Cancelar`.
6. **Probar conexión**: ejecuta `test <id> --tools --count-tokens` y muestra el
   resultado.
7. Tras guardar URL y/o token, ejecuta `use <id>` y después
   `test <id> --tools --count-tokens`, y muestra el resultado.
8. **Eliminar credencial**: pide confirmación y ejecuta `config remove <id>`.
9. Menú **Siguiente**: `Otra acción con <id>`, `Elegir otro proveedor` o
   `Salir`.

Si se pasa un id (`/ccp:config opencode-go`), salta directamente al menú de
acciones de ese proveedor.

**Modo no interactivo**: en `claude -p` (u otro contexto sin
`AskUserQuestion`), el comando cae automáticamente al modo texto: ejecuta
`config list` y explica los subcomandos. Por eso una prueba con `-p` muestra
texto y no el menú. El menú requiere una sesión interactiva.

Nota sobre `env`: en una sesión con `ANTHROPIC_AUTH_TOKEN` exportado, `config
list` puede mostrar `env` en proveedores no configurados. Es el fallback
genérico, no una credencial guardada. `config get <id>` lo distingue.

### 4.4 Comandos `config`

| Comando | Qué hace |
|---|---|
| `config list [--json]` | Estado de todos: configuración, URL efectiva, token y backend. |
| `config get <id> [--json]` | Estado del proveedor (URL, origen, token, backend, `updated_at`); sin token. |
| `config set <id> [--url <url>] [--from-env] [--token-env VAR] [--token-stdin] [--interactive] [--json]` | Guarda URL y/o token. |
| `config secret <id> [--json]` | Actualiza solo el token (entrada oculta; requiere TTY). Conserva la URL. |
| `config remove <id> [--json]` | Elimina la credencial guardada (token + metadatos). No toca el catálogo. |

Semántica de `config set`:

- `--url <url>` sin fuente de token es válido: guarda la URL y deja estado
  **parcial**, conservando el token existente si lo había.
- `--from-env` guarda la URL (credencial existente > `base_url_env` > catálogo)
  y el primer token de `auth.env` presente en el entorno.
- `--token-env VAR` lee el token de esa variable.
- `--token-stdin` lee el token de stdin (útil en scripts):
  `printf %s "$TOKEN" | providers config set <id> --token-stdin`.
- `--interactive` pregunta URL visible y token oculto; requiere TTY.
- `config secret <id>` conserva la URL guardada (o la efectiva) y pide solo el
  token con entrada oculta.

Ejemplos:

```bash
# Migrar URL + token desde el entorno actual.
providers config set opencode-go --from-env

# Cambiar solo la URL, conservando el token.
providers config set opencode-go --url https://opencode.ai/inference/go/anthropic

# Token por stdin (sin historial de shell).
printf %s "$OPENCODE_GO_API_KEY" | providers config set opencode-go --token-stdin

# Token oculto en terminal.
providers config secret opencode-go

# Ver el estado y borrar la credencial.
providers config get opencode-go
providers config remove opencode-go
```

### 4.5 Migración desde `.env.local`

`.env.local` sigue siendo útil para desarrollo, pero puede dejar de contener
secretos una vez migrados:

1. Carga las variables en el shell (POSIX):
   `set -a; . ./.env.local; set +a` (o expórtalas a mano).
2. Guarda cada proveedor:
   `providers config set opencode-go --from-env` y
   `providers config set omniroute --from-env`.
3. Comprueba: `providers config list` debe mostrar `✓` en ambos.
4. Borra los tokens de `.env.local` (o elimina el archivo; está en
   `.gitignore`).
5. Regenera los perfiles: `providers use opencode-go` y
   `providers use omniroute`. Lanza con `ccp <id>`.

Verificado el 2026-12-05 con Keychain real: credenciales de OpenCode Go y
OmniRoute sembradas con `config set --from-env`; smoke tests **sin variables de
entorno** (solo Keychain) devolvieron HTTP 200 con tools y count_tokens OK.
`use` generó un `apiKeyHelper` con `key-helper.mjs` y el helper devolvió el
token; `ccp --print` mostró «desde credencial almacenada (keychain)».

### 4.6 Advertencia del backend `file`

El backend `file` **no cifra** el token: solo aplica permisos 0600. El CLI avisa
al guardar y `doctor` lo señala. Úsalo solo si no hay Keychain, libsecret ni
DPAPI (contenedores, CI, sistemas mínimos) y asume el riesgo. Para forzarlo:

```bash
CCP_SECRET_BACKEND=file providers config set opencode-go --from-env
```

### 4.7 Problemas con credenciales

- **Keychain bloqueado o acceso denegado**: desbloquea el Keychain de login y
  permite el acceso cuando macOS lo pregunte. Comprueba con `config get <id>` y
  `doctor`.
- **Credencial borrada o backend vacío**: `config remove <id>` es idempotente;
  vuelve a configurar con `config set`/`config secret`. Los perfiles caen a las
  variables de entorno si existen.
- **`config list` muestra `env` sin haber configurado**: hay un
  `ANTHROPIC_AUTH_TOKEN` genérico exportado. Es fallback, no credencial. Usa
  `config get <id>` para confirmar.
- **`config secret` falla por falta de TTY**: ejecútalo en una terminal real o
  usa `--token-stdin`.
- **URL guardada inválida**: `doctor` la reporta; el plugin cae a
  `base_url_env`/catálogo. Corrige con `config set <id> --url <url>`.
- **`CCP_SECRET_BACKEND` inválido**: valores permitidos `keychain`,
  `secret-tool`, `dpapi`, `file`.
- **Linux sin `secret-tool`**: instala libsecret o acepta el backend `file` con
  su aviso.
- **Windows sin PowerShell en el `PATH`**: define `CCP_POWERSHELL` con la ruta
  al ejecutable.
- **`credentials.json` corrupto**: `doctor` indica la ruta. Si puedes, elimina
  antes las credenciales con `config remove <id>`; si no, corrige o borra el
  índice y vuelve a guardar las credenciales (los blobs antiguos del backend
  pueden quedar huérfanos).

---

## 5. Referencia de comandos

Esta tabla cubre catálogo, perfiles, mapeo y smoke tests. La configuración
segura de URL/token tiene su propia sección (§4). Los comandos de gestión
aceptan `--json` (salida estructurada, nunca muestra valores de token); `help`
no. `help` muestra esta misma referencia desde el CLI.

| Comando | Qué hace | Ejemplo |
|---|---|---|
| `list` | Lista proveedores con plan, base **efectiva**, presencia del token y mapeo. | `providers list` |
| `show <id>` | Detalle del proveedor, base efectiva/fija, mapeo efectivo y cómo lanzarlo. | `providers show opencode-go` |
| `use <id>` | Genera `~/.claude/providers/profiles/<id>.json` (0600). No escribe el token; usa `key-helper.mjs` si hay credencial guardada. | `providers use opencode-go` |
| `use <id> --default` | Además fusiona `env` y define `apiKeyHelper` en `~/.claude/settings.json`. | `providers use opencode-go --default` |
| `use <id> --out <ruta>` | Escribe el perfil en otra ruta. | `providers use opencode-go --out ./perfil.json` |
| `use <id> --no-helper` | Omite `apiKeyHelper`; hay que exportar el token. | `providers use opencode-go --no-helper` |
| `map <id>` | Muestra el mapeo efectivo (integrado + overrides de usuario). | `providers map opencode-go` |
| `map <id> alias=modelo ...` | Guarda overrides de usuario. | `providers map opencode-go opus=glm-5.4 sonnet=minimax-m3` |
| `map <id> --reset` | Borra los overrides de usuario del proveedor. | `providers map opencode-go --reset` |
| `map <id> --verify` | Compara el mapeo con el listado remoto de modelos; avisa, no falla. | `providers map opencode-go --verify` |
| `map <id> --verify --refresh` | Igual, ignorando la caché de modelos. | `providers map opencode-go --verify --refresh` |
| `models <id>` | Lista modelos (`models_url` o base efectiva + `models_path`): id, API nativa, tools, contexto y salida. | `providers models omniroute` |
| `models <id> --search <texto>` | Filtra por id o nombre, sin distinguir mayúsculas. | `providers models opencode-go --search kimi` |
| `models <id> --refresh` | Ignora la caché (TTL 1 hora). | `providers models opencode-go --refresh` |
| `test <id>` | Smoke test real contra `<base_url>/v1/messages`. | `providers test opencode-go` |
| `test <id> --model <alias\|id>` | Prueba un alias del mapeo o un id literal. | `providers test opencode-go --model opus` |
| `test <id> --tools` | Añade una tool y comprueba `tool_use`. | `providers test opencode-go --tools` |
| `test <id> --count-tokens` | Prueba también `/v1/messages/count_tokens`. | `providers test opencode-go --count-tokens` |
| `status` | Entorno ANTHROPIC del proceso (token redactado), proveedor que coincide con la base y resumen de credenciales guardadas. | `providers status` |
| `add ...` | Guarda un proveedor de usuario. | Ver abajo |
| `remove <id>` | Elimina un proveedor de usuario (nunca uno integrado). | `providers remove mi-proveedor` |
| `doctor` | Diagnóstico de Node, configuración, catálogo, mapeos, perfiles, credenciales y backend. | `providers doctor` |
| `config ...` | Configuración segura de URL/token (`list`, `get`, `set`, `secret`, `remove`). Ver §4; en sesión interactiva, `/ccp:config` muestra un menú. | `providers config list` |
| `help` | Ayuda del CLI. | `providers help` |

Alta de un proveedor propio:

```bash
providers add \
  --id mi-proveedor \
  --label "Mi proveedor" \
  --base-url https://ejemplo.com/anthropic \
  --plan payg \
  --models-url https://ejemplo.com/v1/models \
  --key-env MI_PROVEEDOR_API_KEY
```

Variante con base URL configurable por entorno y listado derivado:

```bash
providers add \
  --id mi-gateway \
  --label "Mi gateway" \
  --base-url http://localhost:8080 \
  --base-url-env MI_GATEWAY_BASE_URL \
  --models-path /v1/models \
  --plan self-hosted \
  --key-env MI_GATEWAY_API_KEY
```

- `--key-env` puede repetirse o separarse por comas (orden de precedencia).
- `--base-url-env VAR` permite que la variable `VAR` sobreescriba `base_url` en
  tiempo de ejecución. Si no está definida o está vacía, se usa `base_url`.
- `--models-path /v1/models` deriva la URL del listado de modelos de la **base
  efectiva** (incluida la env override). Debe empezar por `/` y tiene prioridad
  sobre `--models-url`.
- `--protocol` es `anthropic` por defecto; esta versión solo implementa ese
  protocolo de mensajes.
- La base URL **no** debe incluir `/v1/messages`: Claude Code añade esa ruta.
  Un sufijo `/v1` final se elimina automáticamente (ver más abajo).
- Para sobrescribir un proveedor integrado hace falta `--force`.
- Solo se admite autenticación `bearer`.
- Tras `add`, guarda su credencial con `/ccp:config <id>` o
  `providers config set <id> --from-env`.

Normalización de la base URL: el plugin quita barras finales y un único sufijo
`/v1` al final. Así, `http://host:20128/v1` se convierte en
`http://host:20128`, porque Claude Code añade `/v1/messages` y de lo contrario
se pediría `/v1/v1/messages`. Usa la **raíz** para proveedores Anthropic.

Notas de comportamiento:

- `list` muestra la base **efectiva**; si hay override por entorno, añade
  `(env: VAR)`.
- `show` muestra la base efectiva, la variable `base_url_env` (definida o no),
  la `base_url` fija del catálogo y un aviso si se quitó un `/v1` final.
- `use` solo afecta a sesiones nuevas. Imprime cómo relanzar.
- `use --default` modifica `~/.claude/settings.json` (o `CCP_CLAUDE_SETTINGS`);
  el token sigue viviendo en el entorno, no en el archivo.
- `test` sale con código 1 si el smoke test falla.
- `doctor` sale con código distinto de cero solo si hay errores.
- `status` refleja el entorno del proceso que ejecuta el CLI, no una sesión de
  Claude Code en marcha. Para la sesión activa usa `/status` dentro de Claude
  Code.

---

## 6. Mapeo de modelos

Claude Code expone cuatro alias y permite sustituir el modelo de cada uno con
variables de entorno. El perfil generado las incluye:

| Alias | Variable | Modelo por defecto en OpenCode Go |
|---|---|---|
| `opus` | `ANTHROPIC_DEFAULT_OPUS_MODEL` | `glm-5.4` |
| `sonnet` | `ANTHROPIC_DEFAULT_SONNET_MODEL` | `minimax-m3` |
| `haiku` | `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `claude-haiku-5-5` |
| `fable` | `ANTHROPIC_DEFAULT_FABLE_MODEL` | `qwen3.8-max` |

La documentación oficial de OpenCode Go usa `sonnet=minimax-m3` y
`haiku=claude-haiku-5-5`, que coinciden con estos valores. Los defaults de
`opus` y `fable` son elección de este catálogo y pueden cambiarse.

El **mapeo efectivo** es la fusión de:

1. `catalog/mappings.json` (integrado, dentro del plugin), y
2. `~/.claude/providers/mappings.json` (overrides de usuario, ganan).

Cambiar un alias:

```bash
providers map opencode-go sonnet=minimax-m3 haiku=claude-haiku-5-5
providers map opencode-go opus=glm-5.4
```

La misma edición está en la TUI: `ccp setup` → **Mappings** → proveedor → alias
abre un selector de modelos con filtro (`Ctrl+R` refresca); la última fila o la
entrada manual acepta un ID libre (`Ctrl+A` actual, `Ctrl+D` integrado). Hay
`Verificar mapeo` y `Restaurar defaults`.

Verificar contra el catálogo remoto de modelos:

```bash
providers map opencode-go --verify
```

`--verify` compara cada alias mapeado con el listado remoto y avisa si alguno no
aparece. No es un fallo definitivo: el proveedor puede aceptar un modelo aunque
no lo liste. Volver a los valores integrados:

```bash
providers map opencode-go --reset
```

Después de cambiar el mapeo, vuelve a generar el perfil con
`providers use opencode-go` para que la próxima sesión lo use (o usa `ccp`, que
lee el mapeo efectivo en cada arranque).

### OmniRoute

Defaults del catálogo para OmniRoute:

| Alias | Modelo por defecto |
|---|---|
| `opus` | `auto/claude-opus` |
| `sonnet` | `auto/claude-sonnet` |
| `haiku` | `auto/claude-haiku` |
| `fable` | `auto/claude-opus` |

Los alias `auto/claude-*` son **rutas** de OmniRoute: dependen de qué
proveedores tengas conectados dentro de la instancia. No son ids universales.
El flujo recomendado es:

```bash
providers models omniroute
providers map omniroute opus=<id> sonnet=<id> haiku=<id> fable=<id>
providers map omniroute --verify
providers use omniroute
```

`fable` apunta a `auto/claude-opus` de forma deliberada: en la instancia
verificada, `dva/claude-fable-5-1-max` devolvió HTTP 500 por una configuración
del bridge (`DEVIN_AGENTIC_HOME must be an absolute path inside the bridge
sandbox`). Si tu instancia sí lo sirve, puedes mapearlo:

```bash
providers map omniroute fable=dva/claude-fable-5-1-max
providers test omniroute --model fable --tools
```

Los ids sin prefijo pueden ser ambiguos si hay varios proveedores Claude
conectados. Prefiere ids cualificados por proveedor (`anthropic/...`, `cc/...`,
`auto/...`). El listado de modelos es **específico de cada instancia**: no hay
un catálogo único que hardcodear; descúbrelo con `providers models omniroute` y
valida con `--verify`.

`ANTHROPIC_MODEL` fija el modelo de la sesión y `--model` lo sobrescribe; ambos
funcionan con los ids del proveedor, por ejemplo `claude --model kimi-k3` o
`/model <id>` dentro de la sesión.

---

## 7. Descubrimiento de modelos

```bash
providers models opencode-go
providers models opencode-go --search minimax
providers models opencode-go --refresh
```

Columnas:

- **ID**: identificador que se usa en el mapeo y en `--model`.
- **API**: familia **nativa** del modelo (`anthropic`, `openai`, `gemini`, …).
- **TOOLS**: si el listado declara soporte de herramientas.
- **CTX / OUT**: contexto y tokens de salida, si el proveedor los publica.

Importante: la columna **API** describe la familia nativa, **no** una
restricción de acceso. OpenCode traduce todos los modelos pagos y de Go al
endpoint Anthropic, así que un modelo con API nativa `openai` funciona igual a
través de `/anthropic/v1/messages`; no hace falta router ni LiteLLM. La
excepción son los modelos **gratuitos**, que solo funcionan dentro de OpenCode
(fuera devuelven `403`).

El listado se cachea en `~/.claude/providers/cache/<id>.json` durante 1 hora.
`--refresh` fuerza una consulta nueva. Para proveedores con `models_path`, la
URL del listado se deriva de la **base efectiva**, así que respeta
`OPENCODE_GO_BASE_URL`, `OPENCODE_BASE_URL` u `OMNIROUTE_BASE_URL`.

En OmniRoute el catálogo es **específico de la instancia**: la instancia
verificada devolvió **651 modelos** en `GET /v1/models`. Ejecuta `providers
models omniroute --refresh` después de conectar o desconectar proveedores
upstream. Los ids sin prefijo pueden ser ambiguos; prefiere los cualificados
(`anthropic/...`, `cc/...`, `auto/...`).

---

## 8. Smoke test

```bash
providers test opencode-go
providers test opencode-go --model opus
providers test opencode-go --tools --count-tokens
providers test opencode-go --model kimi-k3 --tools

providers test omniroute
providers test omniroute --model auto/claude-opus --tools --count-tokens
providers test omniroute --model opus --tools
```

Qué comprueba:

1. Que hay token en alguna de las variables del proveedor.
2. Que hay un modelo: usa el mapeo de `sonnet` por defecto, o `--model`.
3. `POST <base_url>/v1/messages` con `Authorization: Bearer`,
   `anthropic-version: 2023-06-01` y un mensaje mínimo. La base es la
   **efectiva**: aplica `base_url_env` y la normalización de `/v1`.
4. Con `--tools`: envía una tool `echo_value` con `tool_choice` y comprueba que
   la respuesta contiene un bloque `tool_use`.
5. Con `--count-tokens`: `POST <base_url>/v1/messages/count_tokens` y muestra el
   número de tokens de entrada.

Muestra estado HTTP, modelo, latencia, texto, `usage`, tools y count_tokens.
Sale con código 1 si falla.

### Resultados en OmniRoute

En la instancia verificada (2026-12-05):

| Modelo | HTTP | Notas |
|---|---|---|
| `auto/claude-opus` | 200 | texto `ok`, `tool_use` OK, `count_tokens=12` en una ejecución |
| `auto/claude-sonnet` | 200 | texto `ok` |
| `auto/claude-haiku` | 200 | texto `ok` |
| `dva/claude-fable-5-1-max` | 500 | fallo de bridge en esa instancia (`DEVIN_AGENTIC_HOME…`); por eso `fable` cae a `auto/claude-opus` |

OmniRoute no necesita ningún header extra; acepta `anthropic-version`. El prompt
caching depende del proveedor upstream: la ruta nativa de Anthropic conserva
`cache_control`. Recuerda que OmniRoute es **BYOK**: no regala tokens ni cuotas;
se aplican las del proveedor upstream que conectes.

### El header `x-opencode-session`

Las peticiones **directas** a OpenCode Go requieren el header
`x-opencode-session` (sin él, el gateway responde `400 MissingSessionID`). El
catálogo lo declara en `extra_headers` con un placeholder
`{{session_id}}`, y `providers test` genera un id de sesión y lo envía
automáticamente.

Al ejecutar **Claude Code** no hace falta configurar nada: la documentación de
OpenCode Go indica que reconoce el header de sesión nativo de Claude Code. `ccp`
no inyecta el header personalizado; se apoya en el nativo.

---

## 9. Seguridad

- **Catálogo, índice y perfiles nunca contienen tokens.** El catálogo solo
  guarda el *nombre* de la variable de entorno. La validación rechaza campos
  como `api_key`, `token`, `secret` o `authorization` dentro de una definición
  de proveedor. `credentials.json` solo tiene metadatos (`base_url`,
  `has_token`, `backend`, `updated_at`). Los perfiles solo tienen `env` y
  `apiKeyHelper`.
- **El token vive en el backend de credenciales**: Keychain, libsecret o DPAPI
  (ver §4). El fallback `file` lo escribe en `secrets/<id>.json` con permisos
  0600 **sin cifrar**; el CLI y `doctor` avisan. No uses `file` salvo que no
  haya backend del sistema.
- **`apiKeyHelper`** no imprime ni persiste el token. Con credencial guardada
  apunta a `bin/key-helper.mjs` (helper autónomo, 0600, sobrevive
  actualizaciones); sin credencial, usa `printenv VAR` (o el equivalente
  Windows).
- **Precedencia de tokens**: credencial guardada > variables de entorno.
  - OpenCode Go: `OPENCODE_GO_API_KEY` → `ANTHROPIC_AUTH_TOKEN`.
  - OpenCode Console: `OPENCODE_API_KEY` → `ANTHROPIC_AUTH_TOKEN`.
  - OmniRoute: `OMNIROUTE_API_KEY` → `ANTHROPIC_AUTH_TOKEN`.
  - El helper del perfil, sin credencial guardada, consulta la **primera**
    variable de esa lista. Si usas el fallback `ANTHROPIC_AUTH_TOKEN`, lanza con
    `ccp` o exporta ese nombre explícitamente.
- **Precedencia de la base URL**: credencial guardada > `base_url_env` >
  `base_url` del catálogo. Todas se normalizan (barras finales y sufijo `/v1`).
  El perfil generado por `use` fija la base efectiva en ese momento; si cambias
  la credencial o la variable después, vuelve a ejecutar `use` o lanza con
  `ccp`, que la resuelve en cada arranque.
- **Nunca uses `ANTHROPIC_API_KEY`** con estos proveedores: Claude Code la envía
  como `x-api-key` y el gateway bearer responde `401`. `ccp` la elimina del
  entorno hijo; `providers status` avisa si está definida.
- **Permisos 0600** en perfiles, credenciales (`credentials.json`,
  `bin/key-helper.mjs`), mapeos de usuario, proveedores de usuario, caché y, si
  aplica, `secrets/`. En Windows `chmod` es best-effort y puede no aplicarse.
- **`providers status` redacta** el token; `config list`/`config get` nunca
  muestran valores de token, solo su origen y backend.
- La documentación, el catálogo y los mapeos no contienen secretos; las keys
  viven en el almacén del sistema o en tu entorno. Si usas un `.env.local` para
  `OMNIROUTE_API_KEY`, `OPENCODE_GO_API_KEY` y similares, no lo commitees (ya
  está en `.gitignore`).

---

## 10. Archivos y variables

Diseño de archivos (por defecto; `CCP_HOME` lo cambia):

```
~/.claude/providers/
├── credentials.json          # 0600 · índice: base_url, has_token, backend, updated_at (sin token)
├── profiles/
│   └── <id>.json             # 0600 · env + apiKeyHelper, sin token
├── bin/
│   └── key-helper.mjs        # 0600 · helper autónomo para apiKeyHelper
├── secrets/                  # solo backends file/DPAPI
│   ├── <id>.json             # 0600 · token SIN cifrar (backend file)
│   └── <id>.dpapi            # blob cifrado por DPAPI
├── mappings.json             # 0600 · overrides de usuario del mapeo
├── user-providers.json       # 0600 · proveedores añadidos con "add"
└── cache/
    └── <id>.json             # 0600 · listado de modelos, TTL 1h
```

Keychain (macOS) y libsecret (Linux) no dejan archivos de token en este
directorio: el token vive en el almacén del sistema. `credentials.json` es solo
metadatos y los perfiles nunca contienen el token.

El catálogo integrado y los mapeos integrados viven dentro del plugin:
`catalog/providers.json` y `catalog/mappings.json`.

Variables de entorno del CLI:

| Variable | Efecto |
|---|---|
| `CLAUDE_PLUGIN_ROOT` | Raíz del plugin (la define Claude Code). En desarrollo se deduce desde `scripts/lib`. |
| `CCP_HOME` | Directorio de configuración (por defecto `~/.claude/providers`). Útil para aislar pruebas. |
| `CCP_CLAUDE_SETTINGS` | Ruta alternativa de `settings.json` para `use --default`. |
| `CCP_SECRET_BACKEND` | Fuerza el backend de credenciales: `keychain`, `secret-tool`, `dpapi` o `file`. |
| `CCP_POWERSHELL` | Ejecutable de PowerShell para DPAPI (por defecto `powershell.exe`). |
| `CCP_CLAUDE_BIN` | Binario que lanza `ccp` (por defecto `claude`). |
| `NO_COLOR` | Desactiva colores. |
| `OPENCODE_GO_BASE_URL` | Sobreescribe la base de OpenCode Go (por defecto la del catálogo). |
| `OPENCODE_BASE_URL` | Sobreescribe la base de OpenCode Console/PAYG. |
| `OMNIROUTE_BASE_URL` | Base de OmniRoute (por defecto `http://localhost:20128`); usa la raíz, sin `/v1`. |
| `OPENCODE_GO_API_KEY` | Token de OpenCode Go (preferido). |
| `OPENCODE_API_KEY` | Token de OpenCode Console/PAYG (preferido). |
| `OMNIROUTE_API_KEY` | Inference key de OmniRoute (Bearer, formato `sk-...`). |
| `ANTHROPIC_AUTH_TOKEN` | Token Bearer genérico (fallback). |
| `ANTHROPIC_API_KEY` | **No usar** con estos proveedores (envía `x-api-key`). |

### Campos del catálogo

| Campo | Efecto |
|---|---|
| `base_url` | Base Anthropic por defecto. Debe ser la raíz, sin `/v1/messages`. |
| `base_url_env` | Nombre de variable que, si no hay URL guardada y está definida y no vacía, sobreescribe `base_url`. |
| `models_url` | URL fija del listado de modelos. |
| `models_path` | Ruta que se resuelve contra la base **efectiva** (por ejemplo `/v1/models`). Si existe, tiene prioridad sobre `models_url`. |
| `auth.env` | Lista ordenada de variables del token (fallback si no hay token guardado; la primera definida gana). |

`providers list` y `providers show` muestran la base **efectiva** (con el
override de entorno aplicado) y, en `show`, también la `base_url` fija del
catálogo. La salida `--json` expone `base_url` (efectiva), `base_url_configured`
(fija), `base_url_env` y `models_path`.

---

## 11. Solución de problemas

### Credenciales guardadas

Keychain bloqueado, credencial borrada, `config remove`, backend `file` sin
cifrar y errores de TTY están cubiertos en §4.7. Para diagnóstico rápido:
`providers config get <id>`, `providers config list` y `providers doctor`.

### `/ccp:config` muestra texto en vez de menú

El menú usa `AskUserQuestion`, que no existe en modo no interactivo. En
`claude -p` el comando cae automáticamente al modo texto (`config list` +
explicación de subcomandos). Ejecútalo en una sesión interactiva para ver el
menú de proveedores y acciones.

### 401 Unauthorized

- La key no es válida, pertenece a otro workspace/plan, o está mal copiada.
- `ANTHROPIC_API_KEY` está definida y Claude Code envía `x-api-key`. Elimínala:
  `unset ANTHROPIC_API_KEY` (o lanza con `ccp`, que la quita del hijo).
- La base URL incluye `/v1/messages`. Debe ser solo la base, por ejemplo
  `https://opencode.ai/inference/go/anthropic`.
- Comprueba el origen de la URL y del token: `providers config get opencode-go`,
  `providers show opencode-go` y `providers test opencode-go`. Si hay credencial
  guardada, gana sobre las variables de entorno.

### 400 MissingSessionID

- Has hecho una petición directa a Go sin `x-opencode-session`. `providers test`
  lo añade solo; si usas `curl` u otro cliente, añade el header con un id de
  sesión único.
- Al usar Claude Code no debería ocurrir: el gateway reconoce el header nativo.
  Si hay un proxy intermedio, comprueba que no elimine los headers de sesión.

### 403 Forbidden

- Estás usando un modelo **gratuito** fuera de OpenCode. Los modelos gratuitos
  solo funcionan dentro de OpenCode; usa modelos pagos o del plan Go.
- El plan o workspace de la key no cubre el modelo.
- Restricciones de privacidad de Go: por defecto solo Europa y EE. UU.; para
  algunos modelos (por ejemplo DeepSeek) hay que habilitar la región **Global**
  en Settings › Privacy del workspace.

### Respuesta vacía con modelos de razonamiento

- Algunos modelos gastan tokens en razonamiento antes de emitir texto. Con
  `max_tokens` bajo, la respuesta puede ser HTTP 200 con `usage` pero sin texto.
  El smoke test usa 128 tokens (256 con `--tools`); prueba otro modelo con
  `--model` o usa el modelo en una petición real.
- Revisa `stop_reason`: `max_tokens` confirma que se agotó el presupuesto.

### Windows

- El `apiKeyHelper` con credencial guardada usa `node ...\key-helper.mjs <id>
  ENV...`; sin credencial usa `if defined VAR echo %VAR%`. No edites el perfil a
  mano salvo que sepas lo que haces.
- La credencial usa DPAPI (por usuario) con PowerShell; si no está en el `PATH`,
  define `CCP_POWERSHELL`. Puedes forzar el backend con
  `CCP_SECRET_BACKEND=dpapi`.
- Define variables de entorno según tu shell:
  - PowerShell: `$env:OPENCODE_GO_API_KEY="oc_sk_..."`
  - cmd: `set OPENCODE_GO_API_KEY=oc_sk_...`
- `ccp` lanza con `shell: true` en Windows para resolver lanzadores `.cmd`. Si
  no encuentra `claude`, define `CCP_CLAUDE_BIN` con la ruta al ejecutable.
- Los permisos 0600 son best-effort; Windows puede ignorar `chmod`.

### `/status` y `providers status`

- `providers status` inspecciona el entorno del **proceso** que ejecuta el CLI,
  no la sesión de Claude Code en curso. También muestra un resumen de las
  credenciales guardadas (sin tokens) y el backend activo.
- Para ver la configuración activa de la sesión, usa `/status` dentro de Claude
  Code. Si la base URL no coincide con el proveedor, la sesión se lanzó sin el
  perfil o sin `ccp`.
- Recuerda: `use` no cambia la sesión actual; hay que relanzar.

### OmniRoute

- **No conecta / `ECONNREFUSED`**: arranca `omniroute` y comprueba que el
  dashboard responde en <http://localhost:20128/dashboard>. Revisa
  `OMNIROUTE_BASE_URL` (raíz, sin `/v1`).
- **404 o `/v1/v1/messages`**: la base incluye un `/v1` que no debía estar. El
  plugin lo normaliza al resolver la base, pero un perfil antiguo o un
  `ANTHROPIC_BASE_URL` puesto a mano pueden conservarlo. Ejecuta `providers show
  omniroute` (avisa de la normalización) y regenera con `providers use
  omniroute`; para Claude Code la base debe ser la raíz.
- **401**: usa la inference key creada en Dashboard → API Keys (formato
  `sk-...`), no una key del proveedor upstream. Comprueba la precedencia
  `OMNIROUTE_API_KEY` → `ANTHROPIC_AUTH_TOKEN` y que `ANTHROPIC_API_KEY` no esté
  definida.
- **500 en un modelo concreto**: puede ser un fallo de configuración del bridge
  de esa instancia. En la instancia verificada, `dva/claude-fable-5-1-max`
  devolvió 500 con `DEVIN_AGENTIC_HOME must be an absolute path inside the
  bridge sandbox`; usa otro id o mantén `fable=auto/claude-opus`. Prueba con
  `providers test omniroute --model <id> --tools`.
- **Modelo no encontrado o ambiguo**: el catálogo es específico de la instancia.
  Ejecuta `providers models omniroute --refresh` y prefiere ids cualificados
  (`anthropic/...`, `cc/...`, `auto/...`). Valida el mapeo con `providers map
  omniroute --verify`.
- **Sin cuota / límites**: OmniRoute es BYOK; no otorga tokens. Los límites son
  los del proveedor upstream conectado.
- **OmniRoute Cloud**: existe, pero su base URL de API no está documentada. No
  la inventes ni la configures a ciegas; usa la instancia self-hosted hasta que
  haya documentación oficial.

### Otros

- `providers doctor` revisa JSON corruptos, permisos del directorio, catálogo,
  mapeos y tokens.
- Si un JSON de usuario está corrupto, el CLI indica la ruta; corrígelo o
  bórralo para volver a los valores integrados.
- Si `providers models` falla por red, revisa `models_url` con
  `providers show <id>` y tu conexión; la caché de 1 hora puede evitar una
  consulta repetida.

---

## 12. OmniRoute

OmniRoute es un **gateway de IA self-hosted**, gratuito y con licencia MIT, de
Cheaper Inference / Diego Souza. No es un proveedor de modelos: enruta hacia los
proveedores que conectes dentro de la instancia (**BYOK**), así que las cuotas,
los límites y la facturación son los del proveedor upstream.

- Web: <https://omniroute.online>
- Repo: <https://github.com/cheaper-inference/OmniRoute>
- Dashboard local: <http://localhost:20128/dashboard>

Existe **OmniRoute Cloud**, pero su base URL de API no está documentada. No la
inventes; esta guía cubre la instancia self-hosted.

### 12.1 Instalación y arranque

```bash
npm install -g omniroute
omniroute
```

El dashboard queda en <http://localhost:20128/dashboard>. Desde ahí:

1. Conecta los proveedores upstream que quieras usar.
2. Ve a **API Keys** y crea una inference key (`sk-...`). Esa es la que usa
   Claude Code; no es la key del proveedor upstream.

### 12.2 Configuración en cc-providers

La vía recomendada es guardar la credencial (URL + token) en el almacén seguro:

```bash
export OMNIROUTE_BASE_URL="http://localhost:20128"   # raíz, SIN /v1
export OMNIROUTE_API_KEY="sk-..."
node /ruta/al/repo/scripts/providers.mjs config set omniroute --from-env
unset OMNIROUTE_API_KEY
```

También puedes usar `/ccp:config omniroute` dentro de Claude Code. El catálogo
integrado ya incluye:

| Campo | Valor |
|---|---|
| `id` | `omniroute` |
| `plan` | `self-hosted` |
| `protocol` | `anthropic` |
| `base_url` | `http://localhost:20128` |
| `base_url_env` | `OMNIROUTE_BASE_URL` |
| `models_path` | `/v1/models` |
| `auth.env` | `["OMNIROUTE_API_KEY", "ANTHROPIC_AUTH_TOKEN"]` |

La base URL efectiva sigue la precedencia general: credencial guardada >
`OMNIROUTE_BASE_URL` > `http://localhost:20128`. El listado de modelos se
resuelve contra esa base con `models_path`, es decir,
`GET <base efectiva>/v1/models`.

**Normalización**: se quitan barras finales y un único `/v1` al final. Si copias
la base de OpenAI (`http://host:20128/v1`), queda en `http://host:20128`, porque
Claude Code añade `/v1/messages`. `providers show omniroute` muestra un aviso
cuando se quitó el `/v1` final.

### 12.3 Endpoints y compatibilidad

OmniRoute expone dos familias:

| Familia | Endpoints | Base |
|---|---|---|
| Anthropic Messages | `POST /v1/messages`, `POST /v1/messages/count_tokens` | raíz (`http://host:20128`) |
| OpenAI | `POST /v1/chat/completions`, `POST /v1/responses` | `http://host:20128/v1` |

Para Claude Code se usa la familia Anthropic y la **raíz** como
`ANTHROPIC_BASE_URL`.

- Autenticación: `Authorization: Bearer sk-...` (inference key del dashboard).
- No hace falta ningún header extra; `anthropic-version` se acepta.
- El prompt caching depende del upstream. La ruta nativa de Anthropic conserva
  `cache_control`.
- Es BYOK: OmniRoute no regala tokens ni cuotas.

### 12.4 Inicio rápido

```bash
providers list
providers models omniroute
providers use omniroute
ccp omniroute
```

Dentro de Claude Code: `/ccp:config omniroute` para configurar,
`/ccp:providers list`, `/ccp:providers models omniroute` y
`/ccp:providers use omniroute`; después, `ccp omniroute` en una sesión nueva.

### 12.5 Mapeo por defecto y adaptación

| Alias | Modelo por defecto |
|---|---|
| `opus` | `auto/claude-opus` |
| `sonnet` | `auto/claude-sonnet` |
| `haiku` | `auto/claude-haiku` |
| `fable` | `auto/claude-opus` |

Los `auto/claude-*` son rutas de enrutamiento de OmniRoute: dependen de qué
proveedores tengas conectados. No son ids universales. Ajusta el mapeo a tu
instancia:

```bash
providers models omniroute --refresh
providers map omniroute opus=<id> sonnet=<id> haiku=<id> fable=<id>
providers map omniroute --verify
providers use omniroute
```

`fable` cae a `auto/claude-opus` porque en la instancia verificada
`dva/claude-fable-5-1-max` devolvió HTTP 500 por una configuración del bridge. Si
tu instancia lo sirve, mapea ese id y pruébalo. Si hay varios proveedores Claude
conectados, los ids sin prefijo pueden ser ambiguos: prefiere `anthropic/...`,
`cc/...` o `auto/...`.

### 12.6 Verificación real (2026-12-05)

Instancia self-hosted real:

- `GET /v1/models`: **651 modelos**.
- `POST /v1/messages`:

| Modelo | HTTP | Notas |
|---|---|---|
| `auto/claude-opus` | 200 | texto `ok`, `tool_use` OK, `count_tokens=12` en una ejecución |
| `auto/claude-sonnet` | 200 | texto `ok` |
| `auto/claude-haiku` | 200 | texto `ok` |
| `dva/claude-fable-5-1-max` | 500 | bridge mal configurado en esa instancia (`DEVIN_AGENTIC_HOME must be an absolute path inside the bridge sandbox`) |

Reproducible con:

```bash
OMNIROUTE_API_KEY=sk-... providers test omniroute --model auto/claude-opus --tools --count-tokens
```

Los resultados son **específicos de la instancia y de los proveedores
conectados**. No hardcodees un catálogo único: descubre, mapea y verifica.

### 12.7 OmniRoute Cloud

OmniRoute Cloud existe, pero en el momento de esta verificación **no hay base URL
de API documentada**. No configures una URL inventada ni asumas que comparte la
de la instancia local. Si aparece documentación oficial, añádela aquí y valida
con `providers test` antes de recomendarla.
