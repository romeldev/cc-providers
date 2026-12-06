# cc-providers

Plugin de Claude Code **`ccp`** (namespace `ccp`, v0.2.0; marketplace
`cc-providers`) para gestionar proveedores de IA alternativos: catálogo,
selección, autenticación por referencia, credenciales seguras y mapeo de modelos
Claude a modelos del proveedor. Integraciones: **OpenCode Go**, **OpenCode
Console** y **OmniRoute**.

> Estado: **implementado**. Tests: 70/70. Smoke tests reales contra OpenCode Go
> y OmniRoute verificados el 2026-12-05; credenciales seguras verificadas con
> Keychain real (smoke sin variables de entorno). Guía de uso:
> [`docs/USAGE.md`](docs/USAGE.md). La investigación original se conserva como
> referencia.

## Uso rápido

Instalación desde el marketplace del repo:

```bash
claude plugin marketplace add romeldev/cc-providers
claude plugin install ccp@cc-providers
```

En Claude Code 2.1.275+: `/plugin install ccp --marketplace romeldev/cc-providers`.
Si tenías el plugin anterior `cc-providers@cc-providers`, desinstálalo antes.
Para desarrollo local: `claude --plugin-dir /ruta/al/repo`.

Abre la TUI de configuración en la terminal (0 tokens, Node puro):

```bash
npm link    # una vez desde el clone; deja `ccp` en el PATH
ccp setup   # título "Claude Code Providers"; menú Providers · Mappings · Salir
```

En **Providers**, `Enter` sobre un proveedor abre sus acciones: configurar el
endpoint (URL), configurar el token (entrada oculta), probar la conexión,
eliminar la credencial o volver. La pantalla de URL muestra el endpoint por
defecto del proyecto y el actual (`por defecto` / `personalizada`), se valida y
normaliza, y el token se
guarda en el backend del sistema (macOS Keychain, libsecret o DPAPI; `file` 0600
sin cifrar como último recurso) sin mostrarse nunca en pantalla. Tras guardar o
borrar, la lista actualiza sus marcas `✓ / parcial / env / ○`. **Mappings** es
editable: elige proveedor y alias para abrir un selector de modelos con filtro
(`↑/↓`, Enter, `Ctrl+R` refresca; la última fila permite escribir un ID manual),
guarda en `~/.claude/providers/mappings.json`, verifica contra el listado remoto
y restaura los defaults integrados. La TUI requiere una terminal interactiva:
sin TTY
imprime las alternativas del CLI. `ccp` **sin argumentos muestra la ayuda**, no
la TUI. Si mueves el repo, vuelve a ejecutar `npm link` desde la nueva ruta.

`ccp setup` es la vía de 0 tokens; dentro de Claude Code, `/ccp:config` es el
menú guiado por el modelo (consume tokens) para configurar URL y token.

Configura la credencial una vez (no queda en el perfil ni en el catálogo). Desde
un clone del repo:

```bash
export OPENCODE_GO_API_KEY="oc_sk_..."
node scripts/providers.mjs config set opencode-go --from-env
unset OPENCODE_GO_API_KEY
```

Dentro de Claude Code, `/ccp:config` abre un menú navegable con
`AskUserQuestion` para elegir proveedor y configurar URL/token; con un id salta
a las acciones de ese proveedor. En `claude -p` cae automáticamente a texto.
Comandos:

```
/ccp:config opencode-go
/ccp:providers list
/ccp:providers use opencode-go
```

Siguiente sesión con el proveedor:

```bash
ccp opencode-go   # o: node scripts/ccp.mjs opencode-go
                  # o: claude --settings ~/.claude/providers/profiles/opencode-go.json
```

OmniRoute (self-hosted): instala y arranca con `npm install -g omniroute` y
`omniroute`; guarda la credencial con `/ccp:config omniroute` (o
`providers config set omniroute --from-env`), y después usa
`/ccp:providers models omniroute`, `/ccp:providers use omniroute` y
`ccp omniroute`. Detalle en §2.7.

Desde el shell, el CLI es `node scripts/providers.mjs <comando>`; en esta guía,
`providers <comando>` es la forma abreviada. Detalle completo en
[`docs/USAGE.md`](docs/USAGE.md).

---

## 1. Qué se quiere construir

Un plugin reutilizable, instalable en cualquier máquina, que agregue a Claude Code:

1. **`/ccp:providers`** → lista un catálogo de proveedores con su estado y plan.
2. **Agregar/quitar/editar proveedores** desde ese mismo comando
   (`opencode-go`, `opencode-console`, `omniroute` y los que hagan falta).
3. **Mapeo de modelos**: asociar los alias de Claude (`opus`, `sonnet`, `haiku`,
   `fable`) a IDs de modelo concretos de cada proveedor.
4. **Uso con suscripciones propias** (ej. OpenCode Go) en lugar de la API de
   Anthropic, sin editar `settings.json` a mano por proveedor.
5. **Portabilidad**: distribuirse como plugin de Claude Code (marketplace git) y
   no depender de estado local de una sola máquina.
6. **Credenciales seguras**: guardar URL y token por proveedor en el almacén del
   sistema, sin escribirlos en perfiles ni catálogo (`/ccp:config`).

Criterio de diseño: el plugin debe ser una **capa fina**. La traducción de
protocolos y el billing ya los resuelve el proveedor; no reinventarlos.

---

## 2. Hallazgos verificados — OpenCode y OmniRoute

### 2.1 Nombres y planes

| Nombre | Qué es | ¿Proveedor? |
|---|---|---|
| `opencode` | La CLI/harness open source. | No |
| OpenCode Zen / Console | Gateway de inferencia con créditos, pago por token. `opencode.ai/zen` es la landing; la doc se llama **Console**. | Sí — PAYG |
| OpenCode Go | Suscripción mensual ($10 / $40 / equipos) al **mismo gateway**, con URL `/go` y límites mensuales. | Sí — plan Go |

Conclusión: **Zen ≈ Console = pago por uso.** Go es un plan del mismo gateway,
no otra empresa. Una key es `oc_sk_…` en ambos casos; el plan se distingue por la
**base URL** y por el workspace que emitió la key.

### 2.2 Endpoints y autenticación

| Plan | Base URL |
|---|---|
| PAYG / Zen / Console | `https://opencode.ai/inference` |
| Go | `https://opencode.ai/inference/go` |

Las bases para Claude Code pueden sobreescribirse con `OPENCODE_GO_BASE_URL` y
`OPENCODE_BASE_URL`; el plugin normaliza barras finales y un `/v1` final.

Para Claude Code (que habla Anthropic Messages):

```
PAYG: ANTHROPIC_BASE_URL = https://opencode.ai/inference/anthropic
Go:   ANTHROPIC_BASE_URL = https://opencode.ai/inference/go/anthropic
```

Claude Code añade `/v1/messages` por su cuenta: **no** incluir ese path en la base.

Autenticación:

```
Authorization: Bearer oc_sk_...
```

Se configura con `ANTHROPIC_AUTH_TOKEN` (envía `Authorization: Bearer`).
`ANTHROPIC_API_KEY` envía `x-api-key` y **fallaría con 401**.

### 2.3 Modelos y mapeo

- Console/Go **traducen**: "Every API serves every paid and Go text model".
  Un modelo cuyo API nativo sea Chat Completions, Responses o Gemini igual
  funciona a través del endpoint `/anthropic/v1/messages`.
  **No hace falta router / LiteLLM para OpenCode.**
- El listado público `GET https://opencode.ai/inference/v1/models` devuelve por
  modelo `recommended_api` y `api.<familia>.base_url`. Eso es la familia
  **nativa**, no una restricción de acceso. Sirve para descubrir IDs y metadatos
  (contexto, precios, capacidades de tools/reasoning).
- Mapeo nativo de alias mediante variables oficiales de Claude Code:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://opencode.ai/inference/go/anthropic",
    "ANTHROPIC_AUTH_TOKEN": "oc_sk_...",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "glm-5.4",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "minimax-m3",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5",
    "ANTHROPIC_DEFAULT_FABLE_MODEL": "qwen3.8-max"
  }
}
```

El plugin no escribe el token en el perfil: aquí se muestra la forma de las
variables; el token se resuelve en tiempo de ejecución (§9 de la guía).

- `ANTHROPIC_MODEL` fija el modelo de la sesión; `--model` lo sobreescribe.
- `claude --model kimi-k3` y `/model <id>` funcionan en sesión con OpenCode Go.

### 2.4 Restricciones y gotchas

- **Free tier**: los modelos gratuitos solo funcionan dentro de OpenCode; otros
  clientes reciben `403` incluso con API key. Usar modelos pagos o Go.
- **Header de sesión**: las peticiones **directas** a Go requieren
  `x-opencode-session` para routing y prompt caching; sin él, el gateway
  responde `400 MissingSessionID` (verificado). La documentación de OpenCode Go
  indica que reconoce el header de sesión nativo de Claude Code, así que al usar
  Claude Code no hay que configurar nada. Nuestro `providers test`, que llama
  directo, lo envía automáticamente.
- **Privacidad de Go**: por defecto solo Europa y EE. UU., y se bloquean endpoints
  que entrenan con los datos. Para DeepSeek V4.1 Flash / V4 Pro hay que habilitar
  región **Global** en Settings › Privacy del workspace.
- **`max_tokens`**: el endpoint Anthropic lo exige; Claude Code siempre lo manda.
- **Smoke test real**: ejecutado el 2026-12-05 (ver §2.6). Tool use,
  `/v1/messages/count_tokens` y prompt caching funcionan. Queda por verificar en
  uso normal el streaming SSE completo y headers `anthropic-beta` concretos.

### 2.5 Herramientas oficiales que ya existen

- CLI de setup: `npx @opencode/console setup claude-code` (y variantes para Codex,
  Hermes, OpenClaw, Pi, Raycast). Soporta `--keep-provider`.
- MCP de Console: `https://opencode.ai/console/mcp` (OAuth).
  Ejemplo: `claude mcp add --transport http --scope user opencode-console https://opencode.ai/console/mcp`

Implicación: el plugin **no** debe duplicar el setup oficial; debe aportar
catálogo, perfiles, mapeo y UX multi-proveedor. Conviene evaluar si reutilizar el
CLI oficial internamente.

### 2.6 Verificación real (2026-12-05)

Smoke test con un token Go real contra
`https://opencode.ai/inference/go/anthropic/v1/messages`:

| Alias | Modelo | HTTP | Notas |
|---|---|---|---|
| `sonnet` | `minimax-m3` | 200 | — |
| `opus` | `glm-5.4` | 200 | — |
| `haiku` | `claude-haiku-5-5` | 200 | — |
| `fable` | `qwen3.8-max` | 200 | — |

- `tools` / `tool_use`: OK (se detectó el bloque `tool_use`).
- `/v1/messages/count_tokens`: OK, 22 tokens de entrada.
- Prompt caching: observado (`cache_read_input_tokens` > 0).
- Latencias: ~2.5–3.3 s por petición.
- Las peticiones directas exigen `x-opencode-session`; `providers test` lo envía.
  Claude Code usa su header de sesión nativo, reconocido por OpenCode Go.

Reproducible con:

```bash
OPENCODE_GO_API_KEY=oc_sk_... node scripts/providers.mjs test opencode-go --tools --count-tokens
```

### 2.7 OmniRoute (verificado 2026-12-05)

**Identidad**: gateway de IA **self-hosted**, gratuito y MIT, de Cheaper
Inference / Diego Souza. No es un proveedor de modelos: enruta hacia los
proveedores que conectes (**BYOK**), así que las cuotas y la facturación son las
del upstream. Web <https://omniroute.online>; repo
<https://github.com/cheaper-inference/OmniRoute>. Existe OmniRoute Cloud, pero su
base URL de API **no está documentada**.

**Endpoints**:

| Familia | Endpoints | Base |
|---|---|---|
| Anthropic Messages | `POST /v1/messages`, `/v1/messages/count_tokens` | raíz (`http://host:20128`) |
| OpenAI | `POST /v1/chat/completions`, `/v1/responses` | `http://host:20128/v1` |

Para Claude Code se usa la familia Anthropic con la **raíz**:
`ANTHROPIC_BASE_URL = http://localhost:20128` (sin `/v1`). Auth:
`Authorization: Bearer sk-...` (inference key de Dashboard → API Keys). No
requiere header extra; `anthropic-version` se acepta. El prompt caching depende
del upstream; la ruta nativa Anthropic conserva `cache_control`.

**Instalación**: `npm install -g omniroute` y `omniroute`; dashboard en
<http://localhost:20128/dashboard>. El catálogo integrado usa
`base_url: http://localhost:20128`, `base_url_env: OMNIROUTE_BASE_URL` y
`models_path: /v1/models`; la base puede sobreescribirse con
`OMNIROUTE_BASE_URL`. La credencial se guarda con `/ccp:config omniroute` o
`providers config set omniroute --from-env` (backend del sistema).

**Resultados reales**:

- `GET /v1/models`: **651 modelos**.
- `auto/claude-opus`, `auto/claude-sonnet`, `auto/claude-haiku`: HTTP 200,
  texto `ok`; `tool_use` OK y `count_tokens=12` en una ejecución.
- `dva/claude-fable-5-1-max`: HTTP 500 en esa instancia por un bridge mal
  configurado (`DEVIN_AGENTIC_HOME must be an absolute path inside the bridge
  sandbox`).

**Mapeo por defecto**: `opus=auto/claude-opus`, `sonnet=auto/claude-sonnet`,
`haiku=auto/claude-haiku`, `fable=auto/claude-opus` (fallback deliberado por el
500 anterior). Los alias `auto/claude-*` dependen de los proveedores conectados:
no son ids universales. Descubre con `providers models omniroute`, ajusta con
`providers map omniroute ...` y valida con `--verify`. Prefiere ids cualificados
(`anthropic/...`, `cc/...`, `auto/...`); los ids sin prefijo pueden ser ambiguos.

**Normalización de base URL**: el plugin quita barras finales y un único `/v1`
final de la base efectiva, así que `http://host:20128/v1` se convierte en
`http://host:20128`. `providers show` avisa cuando ocurre. El mismo mecanismo
aplica a OpenCode con `OPENCODE_GO_BASE_URL` y `OPENCODE_BASE_URL`. En
desarrollo, estas variables pueden vivir en un `.env.local` ignorado por git;
nunca lo commitees.

---

## 3. Arquitectura

La arquitectura propuesta se implementó; el árbol real está en §3.6.

### 3.1 Capa de configuración (lo que el harness sí permite)

Claude Code lee el entorno al arrancar. El plugin puede:

- Generar **perfiles** de settings por proveedor:
  `~/.claude/providers/profiles/<id>.json` (modo 0600) con `env` + mapeo de
  modelos + `apiKeyHelper`; nunca con el token. La `ANTHROPIC_BASE_URL` del
  perfil es la base **efectiva**. Si hay credencial guardada, `apiKeyHelper`
  apunta a `~/.claude/providers/bin/key-helper.mjs` (helper autónomo, 0600); si
  no, usa `printenv VAR`.
- Guardar **credenciales por proveedor** (URL + token) en el backend del
  sistema: Keychain, libsecret o DPAPI; `file` 0600 sin cifrar como último
  recurso. El índice `~/.claude/providers/credentials.json` solo tiene
  metadatos.
- Lanzar con `claude --settings ~/.claude/providers/profiles/<id>.json`, o con
  `CLAUDE_CONFIG_DIR` para aislar configuración completa.
- Ofrecer un wrapper (`ccp <provider>`) que resuelva token y mapeo y ejecute
  Claude Code.
- Escribir `~/.claude/settings.json` solo cuando el usuario pida "hacerlo default"
  (`use --default`).

Cambio de proveedor **no** aplica a la sesión actual sin router: es nueva sesión.
Aceptado para el MVP.

### 3.2 Estructura del plugin (propuesta inicial)

```
cc-providers/
├── .claude-plugin/plugin.json
├── commands/
│   ├── config.md                  # /ccp:config
│   └── providers.md               # /ccp:providers
├── scripts/providers.mjs          # lógica: catálogo, perfiles, credenciales
├── catalog/
│   ├── providers.json             # definiciones base (opencode-go, omniroute…)
│   └── mappings.json              # alias Claude → modelo por proveedor
└── README.md
```

### 3.3 Modelo de datos del catálogo

Tratar cada **plan** como entrada separada del catálogo (no como flag oculto):

```json
{
  "id": "opencode-go",
  "label": "OpenCode Go",
  "plan": "go",
  "protocol": "anthropic",
  "base_url": "https://opencode.ai/inference/go/anthropic",
  "base_url_env": "OPENCODE_GO_BASE_URL",
  "models_url": "https://opencode.ai/inference/go/v1/models",
  "auth": { "type": "bearer", "env": ["OPENCODE_GO_API_KEY", "ANTHROPIC_AUTH_TOKEN"] },
  "extra_headers": { "x-opencode-session": "{{session_id}}" }
}
```

Un gateway self-hosted como OmniRoute declara `base_url_env` y `models_path`
(el listado se deriva de la base efectiva):

```json
{
  "id": "omniroute",
  "label": "OmniRoute",
  "plan": "self-hosted",
  "protocol": "anthropic",
  "base_url": "http://localhost:20128",
  "base_url_env": "OMNIROUTE_BASE_URL",
  "models_path": "/v1/models",
  "auth": { "type": "bearer", "env": ["OMNIROUTE_API_KEY", "ANTHROPIC_AUTH_TOKEN"] }
}
```

El mapeo vive aparte, en `catalog/mappings.json`:

```json
{
  "opencode-go": {
    "opus": "glm-5.4",
    "sonnet": "minimax-m3",
    "haiku": "claude-haiku-5-5",
    "fable": "qwen3.8-max"
  },
  "omniroute": {
    "opus": "auto/claude-opus",
    "sonnet": "auto/claude-sonnet",
    "haiku": "auto/claude-haiku",
    "fable": "auto/claude-opus"
  }
}
```

Reglas:

- **Nunca** guardar keys en el catálogo; solo el nombre de la variable de entorno
  (o referencia a keychain).
- `auth.env` es una lista ordenada por precedencia; solo se consulta si no hay
  token guardado. Se usa la primera variable definida y no vacía.
- `base_url_env` es opcional: si no hay URL guardada y la variable está definida
  y no vacía, su valor sobreescribe `base_url`. Útil para gateways self-hosted
  con URL variable.
- `models_path` es opcional y debe empezar por `/`: la URL del listado se deriva
  de la base **efectiva** (con override de entorno) y tiene prioridad sobre
  `models_url`.
- La base efectiva se normaliza: se quitan barras finales y un sufijo `/v1`
  (Claude Code añade `/v1/messages`). La raíz es la forma correcta para
  proveedores Anthropic.
- `plan` explícito; no inferirlo del nombre del proveedor.
- `models_url` sigue disponible para proveedores con un listado en otra URL.
- El mapeo de alias va en `catalog/mappings.json`, no dentro del proveedor.
- `providers list` y `providers show` muestran la base efectiva; `show` también
  la `base_url` fija y avisa si se quitó un `/v1` final.
- Precedencia en tiempo de ejecución: **credencial guardada** > variables de
  entorno (`base_url_env` / `auth.env`) > catálogo. La aplican `test`, `use`,
  `ccp`, `status` y `doctor`.

Variables de entorno relevantes:

| Variable | Efecto |
|---|---|
| `CCP_CLAUDE_SETTINGS` | Ruta alternativa de `settings.json` para `use --default`. |
| `CCP_SECRET_BACKEND` | Fuerza el backend de credenciales: `keychain`, `secret-tool`, `dpapi` o `file`. |
| `CCP_POWERSHELL` | Ejecutable de PowerShell para DPAPI (por defecto `powershell.exe`). |
| `OPENCODE_GO_BASE_URL` | Sobreescribe la base de OpenCode Go. |
| `OPENCODE_BASE_URL` | Sobreescribe la base de OpenCode Console/PAYG. |
| `OMNIROUTE_BASE_URL` | Sobreescribe la base de OmniRoute (raíz, sin `/v1`). |
| `OPENCODE_GO_API_KEY` | Token de OpenCode Go (preferido). |
| `OPENCODE_API_KEY` | Token de OpenCode Console/PAYG (preferido). |
| `OMNIROUTE_API_KEY` | Inference key de OmniRoute (`sk-...`). |
| `ANTHROPIC_AUTH_TOKEN` | Token Bearer genérico (fallback). |
| `ANTHROPIC_API_KEY` | **No usar**: envía `x-api-key` y puede dar 401. |

En desarrollo pueden vivir en `.env.local` (ignorado por git; nunca commitear).

### 3.4 Superficie de comandos (implementada)

Los comandos y flags exactos están en [`docs/USAGE.md`](docs/USAGE.md) y en
`providers help`.

- `/ccp:providers` → `list`: catálogo con plan, base **efectiva**, credencial y
  mapeo. Ya no existen `/providers` ni `/cc-providers:providers`.
- `/ccp:providers add --id <id> --label <nombre> --base-url <url>` con
  `--base-url-env VAR` y/o `--models-path /v1/models` → alta de un proveedor de
  usuario (no es un asistente interactivo). `--base-url-env` permite
  sobreescribir la base por entorno; `--models-path` deriva la URL de modelos de
  la base efectiva.
- `/ccp:providers use <id> [--default] [--out <ruta>] [--no-helper]` → genera el
  perfil y muestra cómo lanzar.
- `/ccp:providers models <id> [--search <texto>] [--refresh]` → consulta el
  listado (`models_url` o `base efectiva + models_path`), lista IDs y familias
  nativas.
- `/ccp:providers map <id> [alias=modelo ...] [--reset] [--verify]` → actualiza
  o valida el mapeo.
- `/ccp:providers test <id> [--model <alias|id>] [--tools] [--count-tokens]` →
  smoke test real contra `/v1/messages`.
- `/ccp:providers status` → entorno ANTHROPIC del **proceso** del CLI (token
  redactado), proveedor que coincide y resumen de credenciales; para la sesión
  usa `/status`.
- `/ccp:config` → configuración segura de URL/token: `list`, `get`, `set`,
  `secret`, `remove` (ver §3.7 y la guía). En sesión interactiva abre un menú
  nativo con `AskUserQuestion`; en `claude -p` cae a texto.

### 3.5 Fases

1. **MVP** — ✅ completado: catálogo, perfiles,
   `list|show|use|map|models|test|status|add|remove|doctor`, wrapper `ccp`,
   smoke test y tests (34/34). Incluye **credenciales seguras**
   (`/ccp:config`, Keychain/libsecret/DPAPI/file), helper autónomo y migración
   desde entorno; verificado con Keychain real. Sin router.
2. **OmniRoute** — ✅ completado y verificado el 2026-12-05: entrada
   `omniroute` en el catálogo, mapeo `auto/claude-*`, `base_url_env` /
   `models_path`, normalización de `/v1` y smoke test real. Pendiente solo:
   prueba en una máquina Windows real y base URL de OmniRoute Cloud (no
   documentada).
3. **Descubrimiento** — ✅ básico: `models` consulta `models_url` o
   `base efectiva + models_path` con caché de 1 h, y `map --verify` valida
   contra el listado remoto. El catálogo es específico de instancia (OmniRoute:
   651 modelos). Pendiente: auto-poblar mapeos.
4. **Distribución** — ⏳ pendiente: publicar y verificar la instalación
   `ccp@cc-providers` desde `romeldev/cc-providers` y retirar el plugin anterior
   `cc-providers@cc-providers`.
5. **Extras** — ⏳ pendiente: `--keep-provider`, importación desde el CLI
   oficial, soporte de otros harnesses.

### 3.6 Implementación

Árbol real del repo:

```
cc-providers/
├── .claude-plugin/
│   ├── plugin.json
│   └── marketplace.json
├── commands/
│   ├── config.md              # /ccp:config (menú AskUserQuestion)
│   └── providers.md           # /ccp:providers
├── docs/
│   └── USAGE.md
├── scripts/
│   ├── providers.mjs          # CLI principal (incluye config)
│   ├── ccp.mjs                # wrapper de lanzamiento + `ccp setup`
│   └── lib/
│       ├── paths.mjs          # rutas, CCP_HOME, escritura atómica 0600
│       ├── config.mjs         # catálogo, validación, mapeos, perfiles, precedencia
│       ├── secrets.mjs        # backends (Keychain/libsecret/DPAPI/file), índice, key-helper
│       ├── models.mjs         # listado remoto + caché 1 h
│       ├── smoke.mjs          # smoke test /v1/messages y count_tokens
│       ├── tui.mjs            # TUI de `ccp setup` (render puro + raw mode)
│       └── format.mjs         # tablas, colores, redacción
├── catalog/
│   ├── providers.json         # opencode-go + opencode-console + omniroute
│   └── mappings.json
├── tests/
│   ├── units.test.mjs
│   ├── cli.test.mjs
│   ├── secrets.test.mjs
│   ├── tui.test.mjs
│   └── index.js
├── package.json
├── README.md
└── CLAUDE.md
```

### 3.7 Configuración segura de credenciales

Cada proveedor puede guardar su **URL base y token** en el almacén del sistema:

| Backend | Plataforma | Notas |
|---|---|---|
| `keychain` | macOS | `security`; servicio `cc-providers`, cuenta `<id>` |
| `secret-tool` | Linux | libsecret; el secreto viaja por stdin |
| `dpapi` | Windows | PowerShell; cifrado por usuario (`secrets/<id>.dpapi`) |
| `file` | cualquiera | Fallback JSON 0600 **sin cifrar**, con aviso |

Override: `CCP_SECRET_BACKEND=keychain|secret-tool|dpapi|file`;
`CCP_POWERSHELL` para la ruta de PowerShell.

Qué se guarda:

- **Token**: solo en el backend. El índice
  `~/.claude/providers/credentials.json` (0600) contiene, por proveedor,
  únicamente `base_url`, `has_token`, `backend` y `updated_at`.
- **Perfiles**: `env` + `apiKeyHelper`; nunca el token. Con credencial guardada,
  el helper es `~/.claude/providers/bin/key-helper.mjs <id> ENV...` (autónomo,
  0600, sobrevive actualizaciones); sin ella, `printenv VAR`.
- **Precedencia**: credencial guardada > variables de entorno
  (`base_url_env`/`auth.env`) > catálogo.
- **Backend `file`**: no cifra; solo 0600. El CLI y `doctor` avisan.

Comandos:

```
/ccp:config                  # config list
/ccp:config list
/ccp:config <id>             # menú de acciones del proveedor
/ccp:config secret <id>      # solo token, entrada oculta (terminal)
/ccp:config remove <id>      # borra la credencial guardada
```

Desde el shell: `providers config list|get|set|secret|remove`.
`config set <id> --url <url>` sin token deja estado parcial y conserva el token
existente; `--from-env` migra URL + token del entorno; `--token-stdin` permite
pasar el token por pipe; `config secret` conserva la URL.

**Menú interactivo**: en una sesión interactiva, `/ccp:config` usa la herramienta
nativa **`AskUserQuestion`** (no una TUI propia; un comando de plugin no puede
dibujarla) para mostrar:

- menú de proveedores con estado `✓` / `parcial` / `env` / `○`;
- acciones: Configurar URL, Guardar token, Probar conexión, Eliminar credencial;
- URL: usar la actual o `Other` para escribir otra;
- token: `Usar variable de entorno` (`--from-env`), `Terminal con entrada oculta`
  (recomendado; `config secret <id>`) o `Escribir en el chat` (advirtiendo que
  queda en el historial);
- tras guardar: `use <id>` + `test <id> --tools --count-tokens`;
- siguiente: otra acción con el proveedor, elegir otro o salir.

`/model` es un comando built-in; `AskUserQuestion` es el mecanismo nativo para
este tipo de menús. En modo no interactivo (`claude -p`) no existe y el comando
cae automáticamente al modo texto (`config list` + subcomandos).

Migración típica desde `.env.local`:

```bash
set -a; . ./.env.local; set +a
providers config set opencode-go --from-env
providers config set omniroute --from-env
providers config list          # ✓ en ambos
providers use opencode-go && providers use omniroute
```

Verificado el 2026-12-05 con Keychain real: `config list` mostró ✓ para OpenCode
Go y OmniRoute; los smoke tests **sin variables de entorno** devolvieron HTTP 200
con tools y count_tokens OK; `use` generó el helper y `ccp --print` indicó
«desde credencial almacenada (keychain)».

---

## 4. Decisiones tomadas

- Primera integración: **opencode-go** (plan Go).
- `opencode` (PAYG/Zen/Console) y `opencode-go` son **entradas separadas** del
  catálogo; difieren en base URL y billing.
- Empezar con **plugin puro** (perfiles + env), sin router. El router solo se
  justifica si un proveedor futuro no expone la API Anthropic.
- El mapeo se implementa con `ANTHROPIC_DEFAULT_OPUS_MODEL` /
  `..._SONNET_MODEL` / `..._HAIKU_MODEL` / `..._FABLE_MODEL`, no con código propio
  de traducción.
- **OmniRoute** entra como proveedor `self-hosted` (MIT, BYOK): expone Anthropic
  Messages, así que tampoco necesita router. La base para Claude Code es la
  **raíz**, sin `/v1`; el plugin normaliza un `/v1` final.
- Las bases URL pueden sobreescribirse por entorno con `base_url_env`
  (`OPENCODE_GO_BASE_URL`, `OPENCODE_BASE_URL`, `OMNIROUTE_BASE_URL`) y el
  listado de modelos puede derivarse con `models_path`.
- Defaults de OmniRoute: `auto/claude-opus|sonnet|haiku`; `fable` cae a
  `auto/claude-opus` porque `dva/claude-fable-5-1-max` devolvió 500 en la
  instancia verificada. Los alias `auto/*` dependen de los proveedores
  conectados: se descubren y validan por instancia.
- Preferir ids de modelo cualificados por proveedor (`anthropic/...`, `cc/...`,
  `auto/...`) cuando haya varios proveedores Claude conectados.
- OmniRoute no requiere headers extra; `anthropic-version` se acepta y el prompt
  caching depende del upstream.
- **Namespace `ccp`**: el plugin se llama `ccp` (v0.2.0) y expone
  `/ccp:providers` y `/ccp:config`; el marketplace sigue llamándose
  `cc-providers`. El plugin anterior `cc-providers@cc-providers` se debe
  desinstalar.
- **Credenciales en el almacén del sistema** (Keychain/libsecret/DPAPI), con
  `file` 0600 sin cifrar como último recurso y aviso explícito. El índice
  `credentials.json` solo contiene metadatos; el token nunca va al catálogo, al
  índice ni al perfil.
- **Precedencia**: credencial guardada > `base_url_env`/`auth.env` > catálogo.
  Los perfiles usan `key-helper.mjs` (autónomo, 0600) cuando hay credencial
  guardada; si no, `printenv VAR`.
- **Menús interactivos con `AskUserQuestion`**: `/ccp:config` usa el mecanismo
  nativo de Claude Code (no una TUI propia); en `claude -p` cae a texto.

---

## 5. Preguntas abiertas

- ~~Formato de **OmniRoute**~~: resuelto. Expone Anthropic Messages
  (`/v1/messages`, `/v1/messages/count_tokens`) y OpenAI
  (`/v1/chat/completions`, `/v1/responses`). Para Claude Code se usa la raíz,
  sin `/v1`.
- ¿Cuál es la base URL de **OmniRoute Cloud**? El servicio existe, pero su API
  no está documentada. *(abierta; no inventar)*
- ~~Resultado del smoke test contra Go~~: resuelto en §2.6 (tools, caché y
  `count_tokens` OK; streaming completo y `anthropic-beta` pendientes de uso
  normal).
- ~~Nombre final~~: plugin y namespace **`ccp`** (v0.2.0); marketplace
  **`cc-providers`**; comandos `/ccp:providers` y `/ccp:config`; wrapper `ccp`.
- ~~Almacenamiento de credenciales~~: backend del sistema por proveedor
  (Keychain/libsecret/DPAPI), índice de metadatos y `file` 0600 sin cifrar como
  fallback.
- ~~Dónde viven los perfiles~~: `~/.claude/providers/profiles/<id>.json`
  (configurable con `CCP_HOME`).
- ~~Soporte Windows~~: implementado en Node sin dependencias nativas
  (`apiKeyHelper` con `key-helper.mjs`/`if defined`, DPAPI, `ccp` con `shell`
  para `.cmd`); pendiente de prueba en una máquina Windows real.
- ~~Idioma~~: español en documentación y mensajes; claves y comandos en inglés.

---

## 6. Cómo retomar

Abrir una sesión de Claude Code en esta carpeta y leer este README y
[`docs/USAGE.md`](docs/USAGE.md). El MVP, las credenciales seguras y OmniRoute
están implementados y verificados (§2.6, §2.7 y §3.7). Próximos pasos:

1. **Windows real**: probar DPAPI, `key-helper.mjs`, `config secret` y `ccp` en
   una máquina Windows; si hay Linux disponible, validar también
   `secret-tool`. En macOS Keychain ya está verificado.
2. **Distribución**: publicar y verificar la instalación desde
   `romeldev/cc-providers` con
   `claude plugin marketplace add romeldev/cc-providers` y
   `claude plugin install ccp@cc-providers`; retirar el plugin anterior
   `cc-providers@cc-providers`.
3. **Streaming**: verificar SSE completo y headers `anthropic-beta` en uso
   normal de Claude Code (el smoke test actual usa respuestas no streaming).
4. **Extras**: auto-poblar mapeos desde el catálogo remoto (específico de cada
   instancia en OmniRoute), `--keep-provider` e importación desde el CLI
   oficial.

---

## 7. Referencias

- Inferencia Console: <https://opencode.ai/docs/console/api/inference/>
- Harnesses y base URLs: <https://opencode.ai/docs/console/harnesses>
- Claude Code con OpenCode: <https://opencode.ai/docs/console/harnesses/claude-code>
- OpenCode Go: <https://opencode.ai/docs/console/go>
- Zen / Console: <https://opencode.ai/docs/zen> · <https://opencode.ai/zen>
- Listado de modelos: <https://opencode.ai/inference/v1/models>
- OmniRoute: <https://omniroute.online> · <https://github.com/cheaper-inference/OmniRoute>
- Claude Code — LLM gateways: <https://docs.claude.com/docs/en/llm-gateway>
- Claude Code — variables de entorno/modelos: <https://docs.claude.com/en/docs/claude-code/model-config>
