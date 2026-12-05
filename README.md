# cc-providers

Plugin de Claude Code para gestionar proveedores de IA alternativos: catálogo,
selección, autenticación por referencia y mapeo de modelos Claude a modelos del
proveedor. Primera integración objetivo: **OpenCode Go**.

> Estado: investigación completada, sin código todavía. Documento de traspaso
> para retomar el trabajo desde esta carpeta. Fecha de la investigación: 2026-12-05.

---

## 1. Qué se quiere construir

Un plugin reutilizable, instalable en cualquier máquina, que agregue a Claude Code:

1. **`/providers`** → lista un catálogo de proveedores con su estado y plan.
2. **Agregar/quitar/editar proveedores** desde ese mismo comando (inicialmente
   `opencode-go`; después OmniRoute y los que hagan falta).
3. **Mapeo de modelos**: asociar los alias de Claude (`opus`, `sonnet`, `haiku`,
   `fable`) a IDs de modelo concretos de cada proveedor.
4. **Uso con suscripciones propias** (ej. OpenCode Go) en lugar de la API de
   Anthropic, sin editar `settings.json` a mano por proveedor.
5. **Portabilidad**: distribuirse como plugin de Claude Code (marketplace git) y
   no depender de estado local de una sola máquina.

Criterio de diseño: el plugin debe ser una **capa fina**. La traducción de
protocolos y el billing ya los resuelve el proveedor; no reinventarlos.

---

## 2. Hallazgos verificados — OpenCode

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
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus-5-5",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "minimax-m3",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5",
    "ANTHROPIC_DEFAULT_FABLE_MODEL": "claude-fable-5"
  }
}
```

- `ANTHROPIC_MODEL` fija el modelo de la sesión; `--model` lo sobreescribe.
- `claude --model kimi-k3` y `/model <id>` funcionan en sesión con OpenCode Go.

### 2.4 Restricciones y gotchas

- **Free tier**: los modelos gratuitos solo funcionan dentro de OpenCode; otros
  clientes reciben `403` incluso con API key. Usar modelos pagos o Go.
- **Header de sesión**: Go requiere `x-opencode-session` para routing y prompt
  caching. Claude Code lo envía de forma nativa y Console lo reconoce; no hay que
  configurar nada.
- **Privacidad de Go**: por defecto solo Europa y EE. UU., y se bloquean endpoints
  que entrenan con los datos. Para DeepSeek V4.1 Flash / V4 Pro hay que habilitar
  región **Global** en Settings › Privacy del workspace.
- **`max_tokens`**: el endpoint Anthropic lo exige; Claude Code siempre lo manda.
- **Pendiente de smoke test real**: streaming SSE, tool use, `cache_control`,
  headers `anthropic-beta`, `/v1/messages/count_tokens`. Son los puntos donde una
  implementación "compatible" puede degradar.

### 2.5 Herramientas oficiales que ya existen

- CLI de setup: `npx @opencode/console setup claude-code` (y variantes para Codex,
  Hermes, OpenClaw, Pi, Raycast). Soporta `--keep-provider`.
- MCP de Console: `https://opencode.ai/console/mcp` (OAuth).
  Ejemplo: `claude mcp add --transport http --scope user opencode-console https://opencode.ai/console/mcp`

Implicación: el plugin **no** debe duplicar el setup oficial; debe aportar
catálogo, perfiles, mapeo y UX multi-proveedor. Conviene evaluar si reutilizar el
CLI oficial internamente.

---

## 3. Arquitectura propuesta

### 3.1 Capa de configuración (lo que el harness sí permite)

Claude Code lee el entorno al arrancar. El plugin puede:

- Generar **perfiles** de settings por proveedor:
  `~/.claude/providers/<id>.json` con `env` + mapeo de modelos.
- Lanzar con `claude --settings ~/.claude/providers/<id>.json`, o con
  `CLAUDE_CONFIG_DIR` para aislar configuración completa.
- Ofrecer un wrapper (`ccp <provider>`) que resuelva el perfil y ejecute Claude Code.
- Escribir `~/.claude/settings.json` solo cuando el usuario pida "hacerlo default".

Cambio de proveedor **no** aplica a la sesión actual sin router: es nueva sesión.
Aceptado para el MVP.

### 3.2 Estructura del plugin

```
cc-providers/
├── .claude-plugin/plugin.json
├── commands/providers.md          # /providers list | add | use | models | test | map
├── scripts/providers.mjs          # lógica: catálogo, perfiles, validación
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
  "models_url": "https://opencode.ai/inference/go/v1/models",
  "auth": { "type": "bearer", "env": "OPENCODE_GO_API_KEY" },
  "models": {
    "opus": "claude-opus-5-5",
    "sonnet": "minimax-m3",
    "haiku": "claude-haiku-5-5"
  }
}
```

Reglas:

- **Nunca** guardar keys en el catálogo; solo el nombre de la variable de entorno
  (o referencia a keychain).
- `plan` explícito; no inferirlo del nombre del proveedor.
- `models_url` opcional para descubrir IDs y validar mapeos.

### 3.4 Superficie de comandos (propuesta)

- `/providers` → lista catálogo con plan, base URL, estado de key y modelo mapeado.
- `/providers add <id>` → asistente: plan, base URL, variable de key, test.
- `/providers use <id> [--default]` → genera perfil y muestra cómo lanzar.
- `/providers models <id>` → consulta `models_url`, lista IDs y familias nativas.
- `/providers map <id> opus=<model> sonnet=<model> ...` → actualiza mapeo.
- `/providers test <id>` → key presente + request mínimo + verificación de tools.
- `/providers status` → qué base URL/key/modelo ve la sesión actual (vía `/status`
  como referencia).

### 3.5 Fases

1. **MVP**: catálogo + `/providers list|use|map` + perfil `opencode-go` +
   smoke test. Sin router.
2. **OmniRoute**: confirmar si expone `/v1/messages`; si no, añadir lane con
   router (claude-code-router / LiteLLM).
3. **Descubrimiento**: auto-poblar modelos desde `models_url` y validar mapeos.
4. **Distribución**: repo git + marketplace de plugins de Claude Code.
5. **Extras**: `--keep-provider`, importación desde el CLI oficial, soporte de
   otros harnesses.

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

---

## 5. Preguntas abiertas

- ¿Qué formato expone **OmniRoute**? ¿`/v1/messages`, solo OpenAI, u otro?
- Resultado del smoke test contra Go: streaming, tools, caché, `anthropic-beta`,
  `count_tokens`.
- ¿Nombre final del plugin y del comando wrapper (`ccp`, `cc-providers`)?
- ¿Los perfiles viven en `~/.claude/providers/` o dentro de `CLAUDE_CONFIG_DIR`
  por proveedor?
- ¿Soporte Windows para scripts? (Node sin dependencias nativas, preferible).
- ¿Idioma de la UI/documentación? (español en docs internas, inglés en claves).

---

## 6. Cómo retomar

Abrir una sesión de Claude Code en esta carpeta y leer este README. Siguiente
paso recomendado: scaffold del plugin (`plugin.json`, `commands/providers.md`,
`scripts/providers.mjs`, catálogo con `opencode-go`) y un `providers test` real
contra `https://opencode.ai/inference/go/anthropic/v1/messages` con una key Go.

---

## 7. Referencias

- Inferencia Console: <https://opencode.ai/docs/console/api/inference/>
- Harnesses y base URLs: <https://opencode.ai/docs/console/harnesses>
- Claude Code con OpenCode: <https://opencode.ai/docs/console/harnesses/claude-code>
- OpenCode Go: <https://opencode.ai/docs/console/go>
- Zen / Console: <https://opencode.ai/docs/zen> · <https://opencode.ai/zen>
- Listado de modelos: <https://opencode.ai/inference/v1/models>
- Claude Code — LLM gateways: <https://docs.claude.com/docs/en/llm-gateway>
- Claude Code — variables de entorno/modelos: <https://docs.claude.com/en/docs/claude-code/model-config>
