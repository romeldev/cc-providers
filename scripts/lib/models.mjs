import { paths, readJson, writeJsonAtomic } from "./paths.mjs";
import { resolveToken, UserError, providerModelsUrl } from "./config.mjs";

export const CACHE_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20000;

function numOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function modelArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.models)) return payload.models;
  if (payload.data && typeof payload.data === "object") {
    if (Array.isArray(payload.data.models)) return payload.data.models;
    if (Array.isArray(payload.data.data)) return payload.data.data;
  }
  return [];
}

function normalizeOne(entry) {
  if (typeof entry === "string") {
    return {
      id: entry,
      name: entry,
      api: null,
      tools: null,
      context: null,
      output: null,
      cost: null,
    };
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;

  const id = entry.id || entry.model || entry.slug || entry.name;
  if (typeof id !== "string" || !id.trim()) return null;

  let api = null;
  if (typeof entry.recommended_api === "string") api = entry.recommended_api;
  else if (typeof entry.api === "string") api = entry.api;
  else if (entry.api && typeof entry.api === "object" && typeof entry.api.type === "string") {
    api = entry.api.type;
  }

  let tools = null;
  const capTools = entry.capabilities && entry.capabilities.tools;
  if (typeof capTools === "boolean") {
    tools = capTools;
  } else if (capTools && typeof capTools === "object") {
    if (typeof capTools.supported === "boolean") tools = capTools.supported;
    else if (capTools.tool_call === true || capTools.function_calling === true) tools = true;
  } else if (typeof entry.tools === "boolean") {
    tools = entry.tools;
  } else if (Array.isArray(entry.tools)) {
    tools = entry.tools.length > 0;
  }

  const context = numOrNull(
    entry.limit && entry.limit.context !== undefined
      ? entry.limit.context
      : entry.context_length !== undefined
        ? entry.context_length
        : entry.context_window !== undefined
          ? entry.context_window
          : entry.context
  );
  const output = numOrNull(
    entry.limit && entry.limit.output !== undefined
      ? entry.limit.output
      : entry.max_output_tokens !== undefined
        ? entry.max_output_tokens
        : entry.output_tokens !== undefined
          ? entry.output_tokens
          : entry.output
  );

  let cost = null;
  if (entry.cost !== undefined) cost = entry.cost;
  else if (entry.pricing !== undefined) cost = entry.pricing;

  return {
    id: id.trim(),
    name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id.trim(),
    api,
    tools,
    context,
    output,
    cost,
  };
}

/**
 * Normaliza la respuesta del listado de modelos de OpenCode u otras formas
 * desconocidas. Nunca lanza por una forma inesperada: devuelve [] o ignora
 * entradas inválidas.
 */
export function normalizeModels(payload) {
  const out = [];
  for (const entry of modelArray(payload)) {
    const model = normalizeOne(entry);
    if (model) out.push(model);
  }
  return out;
}

/** Filtro case-insensitive por id o nombre. */
export function searchModels(models, query) {
  const list = Array.isArray(models) ? models : [];
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) return list.slice();
  return list.filter((model) => {
    const id = String(model && model.id ? model.id : "").toLowerCase();
    const name = String(model && model.name ? model.name : "").toLowerCase();
    return id.includes(needle) || name.includes(needle);
  });
}

async function readErrorSnippet(response) {
  try {
    const text = await response.text();
    return text ? text.slice(0, 300) : "";
  } catch {
    return "";
  }
}

/**
 * Obtiene los modelos del proveedor con caché en disco (TTL 1h).
 * Devuelve { models, fetchedAt, cached }.
 */
export async function fetchModels(provider, { refresh = false, env = process.env } = {}) {
  if (!provider || typeof provider !== "object" || !provider.id) {
    throw new UserError("Proveedor no válido para consultar modelos.");
  }
  const modelsUrl = providerModelsUrl(provider, env);
  if (!modelsUrl) {
    throw new UserError(
      `El proveedor "${provider.id}" no tiene models_url. Añade uno con "providers add ... --models-url <url>" ` +
        `o consulta los modelos en la documentación del proveedor.`
    );
  }

  const cacheFile = paths.cacheFile(provider.id);
  if (!refresh) {
    try {
      const cached = readJson(cacheFile, null);
      if (
        cached &&
        typeof cached === "object" &&
        Number.isFinite(cached.fetchedAt) &&
        Date.now() - cached.fetchedAt < CACHE_TTL_MS &&
        cached.data !== undefined
      ) {
        return {
          models: normalizeModels(cached.data),
          fetchedAt: cached.fetchedAt,
          cached: true,
        };
      }
    } catch {
      // Caché corrupta o ilegible: se ignora y se vuelve a pedir.
    }
  }

  const headers = { accept: "application/json" };
  const token = resolveToken(provider, env);
  if (token) headers.authorization = `Bearer ${token.value}`;

  const doFetch = (requestHeaders) =>
    fetch(modelsUrl, {
      headers: requestHeaders,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

  let response;
  try {
    response = await doFetch(headers);
    // Muchos catálogos de modelos son públicos. Si el token del entorno no es
    // válido para este endpoint (401/403), reintenta sin Authorization.
    if ((response.status === 401 || response.status === 403) && headers.authorization) {
      response = await doFetch({ accept: "application/json" });
    }
  } catch (err) {
    const reason =
      err && (err.name === "TimeoutError" || err.name === "AbortError")
        ? "tiempo de espera agotado (20s)"
        : err && err.message
          ? err.message
          : String(err);
    throw new UserError(
      `No se pudo conectar con ${modelsUrl}: ${reason}. Revisa tu conexión y la URL del proveedor.`
    );
  }

  if (!response.ok) {
    const detail = await readErrorSnippet(response);
    throw new UserError(
      `El proveedor respondió ${response.status} al listar modelos (${modelsUrl}).` +
        (detail ? ` Detalle: ${detail}` : "")
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new UserError(
      `La respuesta de ${modelsUrl} no es JSON válido. Revisa la URL del listado de modelos.`
    );
  }

  const fetchedAt = Date.now();
  try {
    writeJsonAtomic(cacheFile, { fetchedAt, data }, { mode: 0o600 });
  } catch {
    // La caché es opcional: no impedir el uso del listado si falla la escritura.
  }

  return { models: normalizeModels(data), fetchedAt, cached: false };
}
