import {
  ALIASES,
  resolveToken,
  authEnvNames,
  providerBaseUrl,
  UserError,
} from "./config.mjs";

const REQUEST_TIMEOUT_MS = 30000;

function joinPath(baseUrl, suffix) {
  return `${String(baseUrl).replace(/\/+$/, "")}${suffix}`;
}

function makeSessionId(provider) {
  const random = Math.random().toString(36).slice(2, 10);
  return `ccp-${provider.id}-${Date.now()}-${random}`;
}

function buildHeaders(provider, token, sessionId) {
  const headers = {};
  const extra = provider.extra_headers || {};
  for (const [name, value] of Object.entries(extra)) {
    headers[name] = String(value).split("{{session_id}}").join(sessionId);
  }
  // Las cabeceras esenciales ganan sobre extra_headers para no romper la auth.
  headers["content-type"] = "application/json";
  headers.authorization = `Bearer ${token.value}`;
  headers["anthropic-version"] = "2023-06-01";
  return headers;
}

async function readBody(response) {
  if (typeof response.text === "function") {
    let text = "";
    try {
      text = await response.text();
    } catch {
      return { data: null, text: "" };
    }
    if (!text) return { data: null, text: "" };
    try {
      return { data: JSON.parse(text), text };
    } catch {
      return { data: null, text };
    }
  }
  // Compatibilidad con fetchImpl mínimos que solo exponen json().
  if (typeof response.json === "function") {
    try {
      const data = await response.json();
      return { data, text: JSON.stringify(data) };
    } catch {
      return { data: null, text: "" };
    }
  }
  return { data: null, text: "" };
}

function errorMessage(data, text, status) {
  if (data && data.error) {
    if (typeof data.error === "string") return data.error;
    if (data.error && typeof data.error.message === "string") return data.error.message;
  }
  if (data && typeof data.message === "string") return data.message;
  if (text) return text.slice(0, 500);
  return `HTTP ${status}`;
}

function resolveModel(mapping, requested) {
  const map = mapping && typeof mapping === "object" ? mapping : {};
  if (requested !== undefined && requested !== null && String(requested).trim()) {
    const value = String(requested).trim();
    if (Object.prototype.hasOwnProperty.call(map, value)) return map[value];
    return value;
  }
  if (typeof map.sonnet === "string" && map.sonnet.trim()) return map.sonnet.trim();
  if (typeof map.opus === "string" && map.opus.trim()) return map.opus.trim();
  for (const alias of ALIASES) {
    if (typeof map[alias] === "string" && map[alias].trim()) return map[alias].trim();
  }
  return null;
}

function emptyResult(model) {
  return {
    ok: false,
    status: 0,
    model: model || null,
    text: "",
    usage: null,
    stopReason: null,
    toolUse: false,
    countTokens: null,
    latencyMs: 0,
    error: null,
  };
}

/**
 * Smoke test contra el endpoint Anthropic Messages del proveedor.
 *
 * Lanza UserError solo para errores de configuración (sin token, sin modelo o
 * proveedor inválido). Los errores HTTP/red se devuelven en { ok:false }.
 */
export async function runSmokeTest(provider, mapping, options = {}) {
  if (!provider || typeof provider !== "object" || !provider.base_url) {
    throw new UserError("Proveedor no válido para el smoke test (falta base_url).");
  }
  const {
    model: requestedModel,
    tools = false,
    countTokens = false,
    env = process.env,
    fetchImpl,
  } = options;

  const fetchFn = fetchImpl || fetch;
  if (typeof fetchFn !== "function") {
    throw new UserError("Este Node no incluye fetch. Se requiere Node 18 o superior.");
  }

  const token = resolveToken(provider, env);
  if (!token) {
    const names = authEnvNames(provider);
    const list = names.length ? names.join(", ") : "ANTHROPIC_AUTH_TOKEN";
    throw new UserError(
      `No hay token para "${provider.id}". Define una de estas variables de entorno: ${list}. ` +
        `Ejemplo: export ${names[0] || "ANTHROPIC_AUTH_TOKEN"}="oc_sk_..." y vuelve a intentarlo.`
    );
  }

  const model = resolveModel(mapping, requestedModel);
  if (!model) {
    throw new UserError(
      `No hay modelo para "${provider.id}". Define un mapeo con "providers map ${provider.id} sonnet=<modelo>" ` +
        `o pasa --model <alias|id>.`
    );
  }

  const baseUrl = providerBaseUrl(provider, env);
  const sessionId = makeSessionId(provider);
  const headers = buildHeaders(provider, token, sessionId);

  const messages = [
    {
      role: "user",
      content: tools
        ? 'Usa la herramienta echo_value con value="ok".'
        : "Responde solo: ok",
    },
  ];
  // Margen suficiente: los modelos con reasoning consumen tokens antes de
  // responder, y con tools hace falta espacio para emitir el bloque tool_use.
  const body = { model, max_tokens: tools ? 256 : 128, messages };
  if (tools) {
    body.tools = [
      {
        name: "echo_value",
        description: "Devuelve el valor recibido.",
        input_schema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
      },
    ];
    body.tool_choice = { type: "tool", name: "echo_value" };
  }

  const url = joinPath(baseUrl, "/v1/messages");
  const startedAt = Date.now();
  let response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const result = emptyResult(model);
    result.latencyMs = Date.now() - startedAt;
    const timeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
    result.error = timeout
      ? `Tiempo de espera agotado (${REQUEST_TIMEOUT_MS / 1000}s) al llamar a ${url}.`
      : `No se pudo conectar con ${url}: ${err && err.message ? err.message : String(err)}.`;
    return result;
  }

  const { data, text: rawText } = await readBody(response);
  const latencyMs = Date.now() - startedAt;
  const result = emptyResult(model);
  result.status = response.status;
  result.latencyMs = latencyMs;

  if (!response.ok) {
    result.error = errorMessage(data, rawText, response.status);
    return result;
  }

  const content = data && Array.isArray(data.content) ? data.content : [];
  result.ok = true;
  result.text = content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
  result.usage = data && data.usage ? data.usage : null;
  result.stopReason = data && (data.stop_reason || data.stopReason)
    ? data.stop_reason || data.stopReason
    : null;
  result.toolUse =
    content.some((block) => block && block.type === "tool_use") ||
    result.stopReason === "tool_use";
  result.error = null;

  if (countTokens) {
    const countUrl = joinPath(baseUrl, "/v1/messages/count_tokens");
    try {
      const countResponse = await fetchFn(countUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, messages }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const { data: countData, text: countText } = await readBody(countResponse);
      if (countResponse.ok && countData) {
        const value =
          countData.input_tokens !== undefined
            ? countData.input_tokens
            : countData.count !== undefined
              ? countData.count
              : countData.tokens;
        if (typeof value === "number" && Number.isFinite(value)) {
          result.countTokens = value;
        } else {
          result.countTokensError = "La respuesta de count_tokens no incluyó un número.";
        }
      } else {
        result.countTokensError = errorMessage(
          countData,
          countText,
          countResponse.status
        );
      }
    } catch (err) {
      const timeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
      result.countTokensError = timeout
        ? "Tiempo de espera agotado al llamar a count_tokens."
        : `No se pudo consultar count_tokens: ${err && err.message ? err.message : String(err)}.`;
    }
  }

  return result;
}
