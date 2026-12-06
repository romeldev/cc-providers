import {
  paths,
  readJson,
  writeJsonAtomic,
  fileExists,
} from "./paths.mjs";
import {
  credentialStatus,
  getCredentialMeta,
  getCredentialToken,
  getStoredBaseUrl,
  hasStoredCredential,
} from "./secrets.mjs";

// Reexportado para que el CLI consulte el estado de credenciales sin importar
// dos módulos. Usa solo metadatos: no invoca el backend del sistema.
export { credentialStatus };

export const ALIASES = ["opus", "sonnet", "haiku", "fable"];

/** Error esperado: mensaje para el usuario, sin stack ni salida 2. */
export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = "UserError";
    this.expected = true;
  }
}

function readJsonForUser(file, fallback, what) {
  try {
    return readJson(file, fallback);
  } catch (err) {
    throw new UserError(`No se pudo leer ${what} (${file}): ${err.message}`);
  }
}

function trimUrl(value) {
  return String(value).trim().replace(/\/+$/, "");
}

function validateHttpUrl(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new UserError(`El campo "${field}" es obligatorio y debe ser una URL http(s).`);
  }
  if (!/^https?:\/\//i.test(value.trim())) {
    throw new UserError(
      `El campo "${field}" debe empezar por http:// o https:// (valor recibido: "${value}").`
    );
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new UserError(`El campo "${field}" no es una URL válida: "${value}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UserError(`El campo "${field}" debe usar http o https.`);
  }
  if (value.toLowerCase().includes("/v1/messages")) {
    throw new UserError(
      `El campo "${field}" no debe incluir "/v1/messages": Claude Code añade esa ruta por su cuenta. ` +
        `Usa la base, por ejemplo https://opencode.ai/inference/go/anthropic.`
    );
  }
  return trimUrl(value);
}

/**
 * Valida y normaliza un proveedor. No guarda nada.
 * Lanza UserError con mensajes accionables.
 */
export function validateProvider(provider, { source, context } = {}) {
  const where = context ? ` (${context})` : "";
  if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
    throw new UserError(`La definición de proveedor${where} debe ser un objeto JSON.`);
  }

  const id = typeof provider.id === "string" ? provider.id.trim() : "";
  if (!id) {
    throw new UserError(`El proveedor${where} no tiene "id".`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new UserError(
      `El id "${id}" no es válido. Usa letras, números, puntos, guiones o guiones bajos (sin espacios ni barras).`
    );
  }

  const label =
    typeof provider.label === "string" && provider.label.trim()
      ? provider.label.trim()
      : "";
  if (!label) {
    throw new UserError(`El proveedor "${id}" no tiene "label" (nombre visible).`);
  }

  const protocol =
    typeof provider.protocol === "string" && provider.protocol.trim()
      ? provider.protocol.trim()
      : "";
  if (!protocol) {
    throw new UserError(`El proveedor "${id}" no tiene "protocol" (por ejemplo "anthropic").`);
  }

  const baseUrl = validateHttpUrl(provider.base_url, "base_url");

  let baseUrlEnv;
  if (
    provider.base_url_env !== undefined &&
    provider.base_url_env !== null &&
    provider.base_url_env !== ""
  ) {
    baseUrlEnv = String(provider.base_url_env).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(baseUrlEnv)) {
      throw new UserError(
        `base_url_env del proveedor "${id}" debe ser un nombre de variable de entorno válido.`
      );
    }
  }

  let modelsUrl;
  if (provider.models_url !== undefined && provider.models_url !== null && provider.models_url !== "") {
    modelsUrl = validateHttpUrl(provider.models_url, "models_url");
  }

  let modelsPath;
  if (
    provider.models_path !== undefined &&
    provider.models_path !== null &&
    provider.models_path !== ""
  ) {
    modelsPath = String(provider.models_path).trim();
    if (!modelsPath.startsWith("/")) {
      throw new UserError(
        `models_path del proveedor "${id}" debe empezar por "/" (por ejemplo "/v1/models").`
      );
    }
  }

  const plan =
    provider.plan === undefined || provider.plan === null
      ? undefined
      : String(provider.plan).trim() || undefined;

  // Nunca aceptar secretos dentro del catálogo o de user-providers.json.
  const forbidden = ["api_key", "apikey", "token", "secret", "authorization"];
  for (const key of forbidden) {
    if (provider[key] !== undefined && provider[key] !== null && provider[key] !== "") {
      throw new UserError(
        `El proveedor "${id}" contiene el campo sensible "${key}". No guardes secretos: ` +
          `usa auth.env con el nombre de una variable de entorno.`
      );
    }
  }

  if (!provider.auth || typeof provider.auth !== "object" || Array.isArray(provider.auth)) {
    throw new UserError(
      `El proveedor "${id}" no tiene "auth". Debe incluir auth.env con el nombre de la variable de entorno del token.`
    );
  }
  if (
    provider.auth.token !== undefined ||
    provider.auth.key !== undefined ||
    provider.auth.secret !== undefined ||
    provider.auth.value !== undefined
  ) {
    throw new UserError(
      `El bloque auth del proveedor "${id}" contiene un secreto. Usa auth.env con nombres de variables de entorno.`
    );
  }

  const authType =
    provider.auth.type === undefined || provider.auth.type === null
      ? "bearer"
      : String(provider.auth.type).trim().toLowerCase();
  if (authType !== "bearer") {
    throw new UserError(
      `El proveedor "${id}" usa auth.type "${provider.auth.type}". Esta versión solo soporta autenticación "bearer".`
    );
  }

  const rawEnv = provider.auth.env;
  const envList = Array.isArray(rawEnv) ? rawEnv : rawEnv === undefined ? [] : [rawEnv];
  const authEnv = [];
  for (const entry of envList) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new UserError(
        `auth.env del proveedor "${id}" debe ser un nombre de variable o un array de nombres no vacíos.`
      );
    }
    const name = entry.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new UserError(
        `auth.env contiene "${name}", que no es un nombre de variable de entorno válido.`
      );
    }
    if (!authEnv.includes(name)) authEnv.push(name);
  }
  if (authEnv.length === 0) {
    throw new UserError(
      `El proveedor "${id}" no tiene auth.env. Indica al menos una variable de entorno para el token.`
    );
  }

  let extraHeaders = {};
  if (provider.extra_headers !== undefined && provider.extra_headers !== null) {
    if (
      typeof provider.extra_headers !== "object" ||
      Array.isArray(provider.extra_headers)
    ) {
      throw new UserError(`extra_headers del proveedor "${id}" debe ser un objeto de cabeceras.`);
    }
    for (const [key, value] of Object.entries(provider.extra_headers)) {
      if (typeof value !== "string") {
        throw new UserError(
          `La cabecera "${key}" del proveedor "${id}" debe tener un valor de texto.`
        );
      }
      extraHeaders[key] = value;
    }
  }

  const normalized = {
    ...provider,
    id,
    label,
    protocol,
    base_url: baseUrl,
    auth: { type: authType, env: authEnv },
    extra_headers: extraHeaders,
  };
  if (plan !== undefined) normalized.plan = plan;
  else delete normalized.plan;
  if (modelsUrl !== undefined) normalized.models_url = modelsUrl;
  else delete normalized.models_url;
  if (baseUrlEnv !== undefined) normalized.base_url_env = baseUrlEnv;
  else delete normalized.base_url_env;
  if (modelsPath !== undefined) normalized.models_path = modelsPath;
  else delete normalized.models_path;
  if (source !== undefined) normalized.source = source;
  else delete normalized.source;

  return normalized;
}

/** Catálogo integrado (sin proveedores de usuario). */
export function loadBuiltinCatalog() {
  const file = paths.catalogFile;
  const doc = readJsonForUser(file, null, "el catálogo integrado");
  if (doc === null) {
    throw new UserError(
      `No se encontró el catálogo integrado en ${file}. ¿El plugin está instalado completo?`
    );
  }
  const list = Array.isArray(doc) ? doc : doc.providers;
  if (!Array.isArray(list)) {
    throw new UserError(
      `El catálogo integrado ${file} debe tener una propiedad "providers" que sea un array.`
    );
  }
  const seen = new Set();
  return list.map((provider, index) => {
    const normalized = validateProvider(provider, {
      source: "builtin",
      context: `catálogo integrado, entrada ${index + 1}`,
    });
    if (seen.has(normalized.id)) {
      throw new UserError(
        `El catálogo integrado contiene el id duplicado "${normalized.id}". Corrige ${file}.`
      );
    }
    seen.add(normalized.id);
    return normalized;
  });
}

/** Mapeos integrados: { [providerId]: { opus, sonnet, ... } }. */
export function loadBuiltinMappings() {
  const file = paths.mappingsFile;
  const doc = readJsonForUser(file, null, "los mapeos integrados");
  if (doc === null) {
    throw new UserError(
      `No se encontró el archivo de mapeos integrados en ${file}. ¿El plugin está instalado completo?`
    );
  }
  const map =
    doc && typeof doc === "object" && doc.mappings && typeof doc.mappings === "object"
      ? doc.mappings
      : doc;
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    throw new UserError(
      `El archivo de mapeos ${file} debe contener un objeto "mappings" con proveedores.`
    );
  }
  return map;
}

/** Proveedores definidos por el usuario (pueden sobrescribir integrados por id). */
export function loadUserProviders() {
  const file = paths.userProvidersFile;
  if (!fileExists(file)) return [];
  const doc = readJsonForUser(file, null, "los proveedores de usuario");
  const list = Array.isArray(doc) ? doc : doc && doc.providers;
  if (!Array.isArray(list)) {
    throw new UserError(
      `El archivo ${file} debe ser un array o un objeto con "providers": [...] . ` +
        `Corrígelo o bórralo para empezar de cero.`
    );
  }
  const seen = new Set();
  return list.map((provider, index) => {
    const normalized = validateProvider(provider, {
      source: "user",
      context: `proveedores de usuario, entrada ${index + 1}`,
    });
    if (seen.has(normalized.id)) {
      throw new UserError(
        `El archivo ${file} contiene el id duplicado "${normalized.id}". Elimina una de las entradas.`
      );
    }
    seen.add(normalized.id);
    return normalized;
  });
}

/**
 * Mapeos de usuario: { [providerId]: { alias: model } }.
 * Acepta tanto { "id": {...} } como { version, mappings: { "id": {...} } }.
 */
export function loadUserMappings() {
  const file = paths.userMappingsFile;
  if (!fileExists(file)) return {};
  const doc = readJsonForUser(file, null, "los mapeos de usuario");
  if (doc === null) return {};
  const map =
    doc && typeof doc === "object" && doc.mappings && typeof doc.mappings === "object"
      ? doc.mappings
      : doc;
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    throw new UserError(
      `El archivo ${file} debe contener un objeto con mapeos por proveedor. ` +
        `Corrígelo o bórralo para volver a los mapeos integrados.`
    );
  }
  const out = {};
  for (const [providerId, mapping] of Object.entries(map)) {
    if (providerId === "version") continue;
    if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) continue;
    const aliases = {};
    for (const alias of ALIASES) {
      const value = mapping[alias];
      if (typeof value === "string" && value.trim()) aliases[alias] = value.trim();
    }
    if (Object.keys(aliases).length > 0) out[providerId] = aliases;
  }
  return out;
}

/** Catálogo fusionado: integrados + usuario (el usuario sobrescribe por id). */
export function loadCatalog() {
  const merged = new Map();
  for (const provider of loadBuiltinCatalog()) {
    merged.set(provider.id, provider);
  }
  for (const provider of loadUserProviders()) {
    merged.set(provider.id, provider);
  }
  return Array.from(merged.values());
}

/** Busca un proveedor por id y lanza un error claro si no existe. */
export function resolveProvider(catalog, id) {
  const list = Array.isArray(catalog) ? catalog : catalog && catalog.providers;
  if (!Array.isArray(list)) {
    throw new UserError("El catálogo de proveedores no es válido.");
  }
  const wanted = String(id ?? "").trim();
  if (!wanted) {
    throw new UserError("Falta el id del proveedor.");
  }
  const found = list.find((provider) => provider.id === wanted);
  if (!found) {
    const available = list.map((provider) => provider.id).join(", ") || "(ninguno)";
    throw new UserError(
      `No existe el proveedor "${wanted}". Proveedores disponibles: ${available}.`
    );
  }
  return found;
}

function pickAliases(mapping) {
  const out = {};
  if (!mapping || typeof mapping !== "object") return out;
  for (const alias of ALIASES) {
    const value = mapping[alias];
    if (typeof value === "string" && value.trim()) out[alias] = value.trim();
  }
  return out;
}

/** Mapeo efectivo = integrado < usuario, solo alias conocidos. */
export function effectiveMapping(providerId) {
  const builtin = pickAliases(loadBuiltinMappings()[providerId]);
  const user = pickAliases(loadUserMappings()[providerId]);
  return { ...builtin, ...user };
}

/** Nombres de variables de entorno del token, en orden de precedencia. */
export function authEnvNames(provider) {
  const env = provider && provider.auth ? provider.auth.env : undefined;
  if (Array.isArray(env)) {
    return env.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim());
  }
  if (typeof env === "string" && env.trim()) return [env.trim()];
  return [];
}

/**
 * Construye el resultado de un token. `source` y `backend` se exponen como
 * propiedades no enumerables para no romper comparaciones históricas de
 * `{ name, value }` (los tests existentes) y a la vez informar al CLI.
 */
function tokenResult(name, value, source, backend) {
  const result = { name, value };
  Object.defineProperty(result, "source", {
    value: source,
    enumerable: false,
    writable: false,
  });
  Object.defineProperty(result, "backend", {
    value: backend === undefined ? null : backend,
    enumerable: false,
    writable: false,
  });
  return result;
}

/**
 * Primer token disponible. Precedencia: credencial almacenada > variables de
 * entorno del proveedor. Si el backend almacenado falla, cae al entorno.
 * Devuelve { name, value, source: "stored"|"env", backend } o null.
 */
export function resolveToken(provider, env = process.env) {
  const source = env || {};

  if (provider && provider.id) {
    try {
      if (hasStoredCredential(provider.id)) {
        const stored = getCredentialToken(provider.id);
        if (typeof stored === "string" && stored.trim()) {
          const meta = getCredentialMeta(provider.id);
          return tokenResult(
            "stored",
            stored.trim(),
            "stored",
            meta ? meta.backend : null
          );
        }
      }
    } catch {
      // Backend no disponible o índice corrupto: el entorno sigue siendo útil.
    }
  }

  for (const name of authEnvNames(provider)) {
    const value = source[name];
    if (typeof value === "string" && value.trim()) {
      return tokenResult(name, value.trim(), "env", null);
    }
  }
  return null;
}

/**
 * Normaliza la base de un proveedor Anthropic: Claude Code añade /v1/messages
 * por su cuenta, así que una barra final o un sufijo /v1 (error habitual al
 * copiar la base de OpenAI) deben quitarse para no generar /v1/v1/messages.
 */
export function normalizeAnthropicBase(url) {
  return String(url ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "");
}

/** Valida (http/https, sin /v1/messages) y normaliza una base Anthropic. */
export function validateBaseUrl(value, field = "base_url") {
  return normalizeAnthropicBase(validateHttpUrl(value, field));
}

/**
 * Base URL efectiva. Precedencia:
 *   1. base_url de la credencial almacenada (si es válida)
 *   2. base_url_env del entorno
 *   3. base_url del catálogo
 * Una credencial almacenada inválida se ignora en silencio (doctor la avisa).
 */
export function providerBaseUrl(provider, env = process.env) {
  if (provider && provider.id) {
    let stored;
    try {
      stored = getStoredBaseUrl(provider.id);
    } catch {
      stored = null;
    }
    if (stored) {
      try {
        return validateBaseUrl(stored, "credencial base_url");
      } catch {
        // Credencial corrupta: continuar con entorno/catálogo.
      }
    }
  }

  const name = provider && provider.base_url_env;
  let raw;
  let field = "base_url";
  if (name) {
    const value = (env || {})[name];
    if (typeof value === "string" && value.trim()) {
      raw = value;
      field = `base_url_env (${name})`;
    }
  }
  if (raw === undefined) raw = provider ? provider.base_url : undefined;
  if (raw === undefined) return undefined;
  return validateBaseUrl(raw, field);
}

/** URL de listado de modelos: models_path se resuelve contra la base efectiva. */
export function providerModelsUrl(provider, env = process.env) {
  if (!provider) return undefined;
  if (provider.models_path) {
    return `${String(providerBaseUrl(provider, env)).replace(/\/+$/, "")}${provider.models_path}`;
  }
  return provider.models_url;
}

function readUserProviderListRaw() {
  const file = paths.userProvidersFile;
  if (!fileExists(file)) return [];
  const doc = readJsonForUser(file, null, "los proveedores de usuario");
  const list = Array.isArray(doc) ? doc : doc && doc.providers;
  if (!Array.isArray(list)) {
    throw new UserError(
      `El archivo ${file} debe ser un array o un objeto con "providers": [...] .`
    );
  }
  return list;
}

function writeUserProviders(list) {
  return writeJsonAtomic(
    paths.userProvidersFile,
    { version: 1, providers: list },
    { mode: 0o600 }
  );
}

/** Alta o actualización (upsert) de un proveedor de usuario. */
export function saveUserProvider(provider) {
  const normalized = validateProvider(provider, { source: "user" });
  delete normalized.source;
  const list = readUserProviderListRaw();
  const index = list.findIndex((entry) => entry && entry.id === normalized.id);
  if (index >= 0) list[index] = normalized;
  else list.push(normalized);
  writeUserProviders(list);
  return normalized;
}

/** Elimina un proveedor de usuario. Nunca elimina integrados. */
export function removeUserProvider(id) {
  const wanted = String(id ?? "").trim();
  if (loadBuiltinCatalog().some((provider) => provider.id === wanted)) {
    throw new UserError(
      `"${wanted}" es un proveedor integrado y no se puede eliminar. ` +
        `Si quieres anularlo, sobrescríbelo con "providers add --id ${wanted} ... --force".`
    );
  }
  const list = readUserProviderListRaw();
  const index = list.findIndex((entry) => entry && entry.id === wanted);
  if (index < 0) {
    throw new UserError(`No existe un proveedor de usuario con id "${wanted}".`);
  }
  const [removed] = list.splice(index, 1);
  writeUserProviders(list);
  return removed;
}

/** Guarda/mezcla mapeos de usuario para un proveedor. */
export function saveUserMapping(providerId, mapping) {
  const id = String(providerId ?? "").trim();
  if (!id) throw new UserError("Falta el id del proveedor para guardar el mapeo.");
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) {
    throw new UserError("El mapeo debe ser un objeto de pares alias=modelo.");
  }
  const clean = {};
  for (const [alias, model] of Object.entries(mapping)) {
    if (!ALIASES.includes(alias)) {
      throw new UserError(
        `Alias desconocido "${alias}". Alias válidos: ${ALIASES.join(", ")}.`
      );
    }
    if (typeof model !== "string" || !model.trim()) {
      throw new UserError(`El modelo para "${alias}" debe ser un texto no vacío.`);
    }
    if (/\s/.test(model.trim())) {
      throw new UserError(
        `El modelo para "${alias}" no puede contener espacios: "${model}".`
      );
    }
    clean[alias] = model.trim();
  }
  if (Object.keys(clean).length === 0) {
    throw new UserError("No hay pares alias=modelo que guardar.");
  }

  const all = loadUserMappings();
  all[id] = { ...(all[id] || {}), ...clean };
  writeJsonAtomic(
    paths.userMappingsFile,
    { version: 1, mappings: all },
    { mode: 0o600 }
  );
  return all[id];
}

/** Borra los overrides de usuario de un proveedor. Devuelve true si había algo. */
export function resetUserMapping(providerId) {
  const id = String(providerId ?? "").trim();
  const all = loadUserMappings();
  if (!Object.prototype.hasOwnProperty.call(all, id)) return false;
  delete all[id];
  writeJsonAtomic(
    paths.userMappingsFile,
    { version: 1, mappings: all },
    { mode: 0o600 }
  );
  return true;
}

/** Convierte un mapeo a variables ANTHROPIC_DEFAULT_*_MODEL. */
export function mappingToEnv(mapping) {
  const env = {};
  for (const alias of ALIASES) {
    const model = mapping && mapping[alias];
    if (typeof model === "string" && model.trim()) {
      env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`] = model.trim();
    }
  }
  return env;
}

/**
 * Comando para `apiKeyHelper`: lee el token desde la variable de entorno del
 * proveedor sin escribirlo en el perfil. Claude Code ejecuta el helper con
 * /bin/sh en macOS/Linux o cmd en Windows, y usa su salida como credencial.
 * Si la variable no existe, el helper no debe devolver un valor falso.
 */
export function apiKeyHelperCommand(provider, { platform = process.platform } = {}) {
  const name = authEnvNames(provider)[0] || "ANTHROPIC_AUTH_TOKEN";
  if (platform === "win32") {
    return `if defined ${name} echo %${name}%`;
  }
  return `printenv ${name}`;
}

/**
 * Perfil de settings para un proveedor. Nunca incluye tokens ni claves:
 * solo base URL, mapeo de modelos y, opcionalmente, un apiKeyHelper que lee
 * el token desde una variable de entorno en tiempo de ejecución.
 */
export function profileFor(provider, mapping, options = {}) {
  const { apiKeyHelper = true, platform = process.platform } = options;
  const env = {
    ANTHROPIC_BASE_URL: providerBaseUrl(provider),
    ...mappingToEnv(mapping || {}),
  };
  const profile = {
    $schema: "https://json.schemastore.org/claude-code-settings.json",
    env,
  };
  if (apiKeyHelper) {
    profile.apiKeyHelper = apiKeyHelperCommand(provider, { platform });
  }
  return profile;
}
