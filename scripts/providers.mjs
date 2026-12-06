#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import {
  paths,
  homeDir,
  readJson,
  writeJsonAtomic,
  ensureDir,
  fileExists,
} from "./lib/paths.mjs";
import {
  ALIASES,
  UserError,
  loadBuiltinCatalog,
  loadBuiltinMappings,
  loadUserProviders,
  loadUserMappings,
  loadCatalog,
  resolveProvider,
  effectiveMapping,
  saveUserProvider,
  removeUserProvider,
  saveUserMapping,
  resetUserMapping,
  authEnvNames,
  profileFor,
  providerBaseUrl,
  providerModelsUrl,
  normalizeAnthropicBase,
  validateBaseUrl,
  credentialStatus,
} from "./lib/config.mjs";
import {
  SecretsError,
  secretsBackend,
  secretsBackendLabel,
  isSecureBackend,
  listCredentialMeta,
  getCredentialMeta,
  getStoredBaseUrl,
  setCredential,
  removeCredential,
  ensureKeyHelper,
  keyHelperCommand,
  hasStoredCredential,
} from "./lib/secrets.mjs";
import { table, colors, redact, formatMs } from "./lib/format.mjs";
import { fetchModels, searchModels } from "./lib/models.mjs";
import { runSmokeTest } from "./lib/smoke.mjs";

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "default",
  "reset",
  "verify",
  "refresh",
  "tools",
  "count-tokens",
  "force",
  "no-helper",
  "from-env",
  "token-stdin",
  "interactive",
]);

const VALUE_FLAGS = new Set([
  "out",
  "model",
  "search",
  "id",
  "label",
  "base-url",
  "plan",
  "protocol",
  "models-url",
  "models-path",
  "base-url-env",
  "key-env",
  "url",
  "token-env",
]);

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  const values = { "key-env": [] };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      let name = arg.slice(2);
      let value;
      const equals = name.indexOf("=");
      if (equals >= 0) {
        value = name.slice(equals + 1);
        name = name.slice(0, equals);
      }
      if (!BOOLEAN_FLAGS.has(name) && !VALUE_FLAGS.has(name)) {
        throw new UserError(`Opción desconocida: --${name}. Usa "providers help" para ver las opciones.`);
      }
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = value === undefined ? true : value !== "false" && value !== "0";
        continue;
      }
      if (value === undefined) {
        value = argv[index + 1];
        index += 1;
      }
      if (value === undefined || value.startsWith("--")) {
        throw new UserError(`Falta el valor de --${name}.`);
      }
      if (name === "key-env") {
        for (const item of value.split(",")) {
          const trimmed = item.trim();
          if (trimmed) values["key-env"].push(trimmed);
        }
      } else {
        values[name] = value;
      }
      continue;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      throw new UserError(`Opción desconocida: ${arg}. Usa "providers help".`);
    }
    positional.push(arg);
  }

  return { positional, flags, values };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function publicProvider(provider) {
  const modelsUrl = providerModelsUrl(provider);
  return {
    id: provider.id,
    label: provider.label,
    plan: provider.plan === undefined ? null : provider.plan,
    protocol: provider.protocol,
    base_url: providerBaseUrl(provider),
    base_url_configured: provider.base_url,
    base_url_env: provider.base_url_env === undefined ? null : provider.base_url_env,
    models_url: modelsUrl === undefined ? null : modelsUrl,
    models_path: provider.models_path === undefined ? null : provider.models_path,
    auth: { type: provider.auth && provider.auth.type ? provider.auth.type : "bearer", env: authEnvNames(provider) },
    extra_headers: provider.extra_headers || {},
    docs: provider.docs === undefined ? null : provider.docs,
    source: provider.source || "user",
  };
}

function mappingSummary(mapping) {
  const parts = ALIASES.filter((alias) => mapping && mapping[alias]).map(
    (alias) => `${alias}=${mapping[alias]}`
  );
  return parts.length ? parts.join(" ") : "(sin mapeo)";
}

function getProvider(id) {
  if (!id) throw new UserError("Falta el id del proveedor. Ejemplo: providers show opencode-go");
  return resolveProvider(loadCatalog(), id);
}

/**
 * Estado del token SOLO con metadatos (índice + entorno). No invoca el backend
 * del sistema, así que list/show/doctor no bloquean ni piden Keychain.
 */
function tokenState(provider) {
  const names = authEnvNames(provider);
  const status = credentialStatus(provider, process.env);
  return {
    names,
    status,
    present: status.present,
    source: status.source,
    backend: status.backend,
    envName: status.envName,
    expected:
      status.source === "stored"
        ? "stored"
        : status.envName || names[0] || "ANTHROPIC_AUTH_TOKEN",
  };
}

function tokenStatusLabel(status) {
  if (status.source === "stored") {
    return `guardado en ${secretsBackendLabel(status.backend)}`;
  }
  if (status.source === "env") return `presente en ${status.envName}`;
  return "ausente en el entorno actual";
}

/** Config visual de la columna CONFIGURADO. */
function configuredLabel(status) {
  if (status.configured) return "✓";
  if (status.partial) return "parcial";
  if (status.source === "env") return "env";
  return "○";
}

/**
 * URL efectiva con su origen: credencial > base_url_env > catálogo.
 * Si la URL almacenada es inválida, cae a las siguientes sin fallar.
 */
function baseUrlInfo(provider, env = process.env) {
  try {
    const stored = getStoredBaseUrl(provider.id);
    if (stored) {
      try {
        return { url: validateBaseUrl(stored, "credencial base_url"), source: "stored" };
      } catch {
        // Credencial inválida: doctor la reportará.
      }
    }
  } catch {
    // Índice ilegible: seguir con entorno/catálogo.
  }
  if (provider.base_url_env) {
    const value = env[provider.base_url_env];
    if (typeof value === "string" && value.trim()) {
      try {
        return {
          url: validateBaseUrl(value, `base_url_env (${provider.base_url_env})`),
          source: "env",
        };
      } catch {
        // Valor inválido: cae al catálogo.
      }
    }
  }
  return { url: validateBaseUrl(provider.base_url, "base_url"), source: "catalog" };
}

function credentialMetaSafe(id) {
  try {
    return getCredentialMeta(id);
  } catch (err) {
    if (err instanceof SecretsError) throw err;
    throw new SecretsError(err && err.message ? err.message : String(err));
  }
}

async function cmdList(argv) {
  const { flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  const catalog = loadCatalog();
  const rows = [];
  const providers = [];

  for (const provider of catalog) {
    const mapping = effectiveMapping(provider.id);
    const status = tokenState(provider);
    const base = baseUrlInfo(provider);
    const baseLabel =
      base.source === "env"
        ? `${base.url} (env: ${provider.base_url_env})`
        : base.source === "stored"
          ? `${base.url} (guardada)`
          : base.url;
    rows.push([
      provider.id,
      provider.plan || "-",
      baseLabel,
      `${status.names.join(", ")} (${status.present ? tokenStatusLabel(status.status) : "ausente"})`,
      mappingSummary(mapping),
    ]);
    providers.push({
      ...publicProvider(provider),
      mapping,
      token: {
        names: status.names,
        present: status.present,
        source: status.source,
        backend: status.backend,
        env: status.source === "env" ? status.envName : null,
      },
    });
  }

  if (flags.json) {
    printJson({ version: 1, providers });
    return;
  }

  console.log(table(rows, { headers: ["ID", "PLAN", "BASE URL", "TOKEN", "MAPPING"] }));
  console.log("");
  console.log(colors.dim('Detalle: "providers show <id>". Generar perfil: "providers use <id>".'));
}

async function cmdShow(argv) {
  const { positional, flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  const provider = getProvider(positional[0]);
  const mapping = effectiveMapping(provider.id);
  const status = tokenState(provider);

  if (flags.json) {
    printJson({
      provider: publicProvider(provider),
      mapping,
      token: {
        names: status.names,
        present: status.present,
        source: status.source,
        backend: status.backend,
        env: status.source === "env" ? status.envName : null,
      },
    });
    return;
  }

  console.log(colors.bold(`${provider.label} (${provider.id})`));
  console.log(`  plan:        ${provider.plan || "-"}`);
  console.log(`  protocolo:   ${provider.protocol}`);
  const base = baseUrlInfo(provider);
  console.log(
    `  base URL:    ${base.url}${base.source === "stored" ? colors.dim(" (credencial guardada)") : ""}`
  );
  if (provider.base_url_env) {
    const raw = process.env[provider.base_url_env];
    const defined = Boolean(raw);
    console.log(
      `  base env:    ${provider.base_url_env} (${defined ? "definida" : "sin definir; se usa base_url"})`
    );
    console.log(`  base fija:   ${provider.base_url}`);
    if (defined && String(raw).replace(/\/+$/, "") !== normalizeAnthropicBase(raw)) {
      console.log(
        colors.warn(
          "  nota: se normalizó la base (se quitó el sufijo /v1); Claude Code añade /v1/messages."
        )
      );
    }
  }
  console.log(`  models URL:  ${providerModelsUrl(provider) || "-"}`);
  console.log(`  docs:        ${provider.docs || "-"}`);
  console.log(`  token env:   ${status.names.join(", ")}`);
  console.log(
    `  token:       ${
      status.present
        ? colors.ok(tokenStatusLabel(status.status))
        : colors.warn("ausente en el entorno actual")
    }`
  );
  console.log("");
  console.log(colors.bold("Mapeo efectivo"));
  console.log(
    table(
      ALIASES.map((alias) => [alias, mapping[alias] || "-"]),
      { headers: ["ALIAS", "MODELO"] }
    )
  );
  console.log("");
  console.log(colors.bold("Lanzar"));
  console.log(`  ccp ${provider.id}`);
  console.log(
    `  providers use ${provider.id} && claude --settings ${paths.profileFile(provider.id)}`
  );
}

async function cmdUse(argv) {
  const { positional, flags, values } = parseArgv(argv);
  if (flags.help) return printHelp();
  const provider = getProvider(positional[0]);
  const mapping = effectiveMapping(provider.id);
  const useHelper = !flags["no-helper"];
  const profile = profileFor(provider, mapping, { apiKeyHelper: useHelper });
  let helperError = null;
  if (useHelper) {
    let stored = false;
    try {
      stored = hasStoredCredential(provider.id);
    } catch (err) {
      helperError = err;
    }
    if (stored) {
      try {
        ensureKeyHelper();
        profile.apiKeyHelper = keyHelperCommand(provider);
      } catch (err) {
        helperError = err;
      }
    }
  }
  const out = values.out ? path.resolve(values.out) : paths.profileFile(provider.id);
  writeJsonAtomic(out, profile, { mode: 0o600 });

  let defaultSettings = null;
  let helperReplaced = null;
  if (flags.default) {
    const settingsPath = paths.claudeSettingsFile;
    let current;
    try {
      current = readJson(settingsPath, {});
    } catch (err) {
      throw new UserError(
        `No se pudo leer ${settingsPath}: ${err.message}. Corrige el archivo antes de usar --default.`
      );
    }
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      throw new UserError(`${settingsPath} debe contener un objeto JSON para poder fusionar "env".`);
    }
    const currentEnv =
      current.env && typeof current.env === "object" && !Array.isArray(current.env)
        ? current.env
        : {};
    const merged = { ...current, env: { ...currentEnv, ...profile.env } };
    if (profile.apiKeyHelper) {
      if (current.apiKeyHelper && current.apiKeyHelper !== profile.apiKeyHelper) {
        helperReplaced = current.apiKeyHelper;
      }
      merged.apiKeyHelper = profile.apiKeyHelper;
    }
    writeJsonAtomic(settingsPath, merged, { mode: 0o600 });
    defaultSettings = settingsPath;
  }

  const status = tokenState(provider);
  const exportName = status.expected;

  if (flags.json) {
    printJson({
      ok: true,
      provider: provider.id,
      profile: out,
      env: profile.env,
      apiKeyHelper: profile.apiKeyHelper || null,
      token: {
        names: status.names,
        expected: exportName,
        present: status.present,
        source: status.source,
        backend: status.backend,
        env: status.source === "env" ? status.envName : null,
      },
      defaultSettings,
      helperReplaced,
      secureHelper: Boolean(profile.apiKeyHelper && profile.apiKeyHelper.includes("key-helper.mjs")),
      helperError: helperError ? helperError.message : null,
    });
    return;
  }

  console.log(colors.ok(`Perfil generado: ${out}`));
  console.log(
    `Token: ${
      status.source === "stored"
        ? `guardado en ${secretsBackendLabel(status.backend)}`
        : status.present
          ? `presente en ${status.envName}`
          : "ausente"
    } — nunca se escribe en el perfil.`
  );
  if (profile.apiKeyHelper) {
    console.log(
      `apiKeyHelper: ${profile.apiKeyHelper} ${colors.dim("(lee el token en tiempo de ejecución)")}`
    );
  } else {
    console.log(colors.dim("apiKeyHelper: omitido (--no-helper); exporta el token antes de lanzar."));
  }
  if (helperError) {
    console.log(
      colors.warn(
        `No se pudo preparar el helper de credenciales: ${helperError.message}. ` +
          "Se usará la variable de entorno como fallback."
      )
    );
  }
  if (helperReplaced) {
    console.log(
      colors.warn(
        `Se reemplazó el apiKeyHelper anterior de settings.json: ${helperReplaced}`
      )
    );
  }
  if (!status.present) {
    console.log(
      colors.warn(
        `Exporta el token antes de lanzar: export ${exportName}="oc_sk_..." (o la variable de tu proveedor).`
      )
    );
  }
  if (defaultSettings) {
    console.log(colors.ok(`settings.json actualizado: ${defaultSettings}`));
    console.log(
      colors.warn(
        "El token NO se escribió en settings.json: debe estar exportado en tu shell."
      )
    );
  }
  console.log("");
  console.log(colors.bold("Lanzar"));
  console.log(`  ccp ${provider.id}`);
  console.log("");
  console.log(colors.dim("Alternativa (el perfil lee el token vía apiKeyHelper):"));
  console.log(`  ${exportName}="oc_sk_..." claude --settings ${out}`);
  console.log(colors.dim("Alternativa sin wrapper ni helper:"));
  console.log(`  ANTHROPIC_AUTH_TOKEN="$${exportName}" claude --settings ${out}`);
}

async function cmdMap(argv) {
  const { positional, flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  const provider = getProvider(positional[0]);
  const pairs = positional.slice(1);
  let reset = false;
  let saved = null;

  if (flags.reset) {
    reset = resetUserMapping(provider.id);
  }

  if (pairs.length > 0) {
    const changes = {};
    for (const pair of pairs) {
      const equals = pair.indexOf("=");
      if (equals <= 0 || equals === pair.length - 1) {
        throw new UserError(
          `Par inválido "${pair}". Usa alias=modelo, por ejemplo: sonnet=minimax-m3.`
        );
      }
      const alias = pair.slice(0, equals).trim();
      const model = pair.slice(equals + 1).trim();
      if (!ALIASES.includes(alias)) {
        throw new UserError(
          `Alias desconocido "${alias}". Alias válidos: ${ALIASES.join(", ")}.`
        );
      }
      if (!model) {
        throw new UserError(`El modelo para "${alias}" no puede estar vacío.`);
      }
      if (/\s/.test(model)) {
        throw new UserError(`El modelo para "${alias}" no puede contener espacios: "${model}".`);
      }
      changes[alias] = model;
    }
    saved = saveUserMapping(provider.id, changes);
  }

  const mapping = effectiveMapping(provider.id);
  const overrides = loadUserMappings()[provider.id] || {};

  let verification = null;
  if (flags.verify) {
    try {
      const { models, cached } = await fetchModels(provider, { refresh: Boolean(flags.refresh) });
      const ids = new Set(models.map((model) => model.id));
      const missing = ALIASES.filter(
        (alias) => mapping[alias] && !ids.has(mapping[alias])
      ).map((alias) => ({ alias, model: mapping[alias] }));
      verification = { ok: true, checked: models.length, cached, missing };
    } catch (err) {
      verification = { ok: false, checked: 0, missing: [], error: err.message };
    }
  }

  if (flags.json) {
    printJson({
      provider: provider.id,
      mapping,
      overrides,
      saved,
      reset,
      verification,
      file: paths.userMappingsFile,
    });
    return;
  }

  if (reset) console.log(colors.ok(`Overrides de usuario borrados para "${provider.id}".`));
  if (saved) console.log(colors.ok(`Mapeo guardado en ${paths.userMappingsFile}.`));
  console.log(
    table(
      ALIASES.map((alias) => [
        alias,
        mapping[alias] || "-",
        overrides[alias] ? "usuario" : mapping[alias] ? "integrado" : "-",
      ]),
      { headers: ["ALIAS", "MODELO", "ORIGEN"] }
    )
  );

  if (verification) {
    if (!verification.ok) {
      console.log(colors.warn(`Aviso: no se pudo verificar contra el catálogo remoto: ${verification.error}`));
    } else if (verification.missing.length > 0) {
      console.log(
        colors.warn(
          `Aviso: estos modelos no aparecen en el catálogo remoto (${verification.checked} modelos): ` +
            verification.missing.map((item) => `${item.alias}=${item.model}`).join(", ")
        )
      );
      console.log(
        colors.dim("No es un fallo definitivo: el proveedor puede aceptar el modelo aunque no lo liste.")
      );
    } else {
      console.log(colors.ok(`Verificación correcta contra ${verification.checked} modelos remotos.`));
    }
  }
}

async function cmdModels(argv) {
  const { positional, flags, values } = parseArgv(argv);
  if (flags.help) return printHelp();
  const provider = getProvider(positional[0]);
  const { models, fetchedAt, cached } = await fetchModels(provider, {
    refresh: Boolean(flags.refresh),
  });
  const list = values.search ? searchModels(models, values.search) : models;

  if (flags.json) {
    printJson(list);
    return;
  }

  if (list.length === 0) {
    console.log(
      values.search
        ? `No hay modelos que coincidan con "${values.search}".`
        : "El proveedor no devolvió modelos."
    );
    return;
  }

  console.log(
    table(
      list.map((model) => [
        model.id,
        model.api || "-",
        model.tools === true ? "sí" : model.tools === false ? "no" : "?",
        model.context === null ? "-" : String(model.context),
        model.output === null ? "-" : String(model.output),
      ]),
      { headers: ["ID", "API", "TOOLS", "CTX", "OUT"] }
    )
  );
  console.log("");
  console.log(
    colors.dim(
      `${list.length} modelo(s) · ${cached ? "caché" : "red"} · ${new Date(fetchedAt).toISOString()}`
    )
  );
}

async function cmdTest(argv) {
  const { positional, flags, values } = parseArgv(argv);
  if (flags.help) return printHelp();
  const provider = getProvider(positional[0]);
  const mapping = effectiveMapping(provider.id);
  const result = await runSmokeTest(provider, mapping, {
    model: values.model,
    tools: Boolean(flags.tools),
    countTokens: Boolean(flags["count-tokens"]),
    env: process.env,
  });

  if (flags.json) {
    printJson(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  const statusText = result.ok
    ? colors.ok(`OK (HTTP ${result.status})`)
    : colors.err(`FALLÓ${result.status ? ` (HTTP ${result.status})` : ""}`);
  console.log(colors.bold(`Smoke test: ${provider.label} (${provider.id})`));
  console.log(`  estado:     ${statusText}`);
  console.log(`  modelo:     ${result.model || "-"}`);
  console.log(`  latencia:   ${formatMs(result.latencyMs)}`);
  if (result.ok) {
    console.log(`  respuesta:  ${result.text || "(vacía)"}`);
    if (result.usage) {
      const input = result.usage.input_tokens !== undefined ? result.usage.input_tokens : "?";
      const output = result.usage.output_tokens !== undefined ? result.usage.output_tokens : "?";
      console.log(`  usage:      entrada=${input} salida=${output}`);
    }
    if (flags.tools) {
      console.log(
        `  tools:      ${result.toolUse ? colors.ok("sí (tool_use detectado)") : colors.warn("no se detectó tool_use")}`
      );
    }
    if (flags["count-tokens"]) {
      console.log(
        `  count_tokens: ${
          result.countTokens !== null && result.countTokens !== undefined
            ? result.countTokens
            : colors.warn(result.countTokensError || "sin dato")
        }`
      );
    }
  } else {
    console.log(`  error:      ${colors.err(result.error || "error desconocido")}`);
  }

  if (!result.ok) {
    process.exitCode = 1;
  }
}

async function cmdStatus(argv) {
  const { flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  const env = process.env;
  const baseUrl = env.ANTHROPIC_BASE_URL || null;
  const authToken = env.ANTHROPIC_AUTH_TOKEN || "";
  const apiKey = env.ANTHROPIC_API_KEY || "";
  const defaults = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^ANTHROPIC_DEFAULT_.*_MODEL$/.test(key)) defaults[key] = value;
  }

  let matchedProvider = null;
  try {
    const catalog = loadCatalog();
    const normalizedBase = baseUrl ? baseUrl.replace(/\/+$/, "") : null;
    const match = catalog.find(
      (provider) => String(providerBaseUrl(provider)).replace(/\/+$/, "") === normalizedBase
    );
    if (match) matchedProvider = { id: match.id, label: match.label };
  } catch {
    matchedProvider = null;
  }

  let credentials;
  try {
    const backend = secretsBackend();
    const catalog = loadCatalog();
    const stored = [];
    for (const provider of catalog) {
      const status = credentialStatus(provider, env);
      if (status.source === "none" && !status.partial) continue;
      stored.push({
        id: provider.id,
        configured: status.configured,
        partial: status.partial,
        source: status.source,
        backend: status.backend,
      });
    }
    credentials = { backend, secure: isSecureBackend(backend), providers: stored };
  } catch (err) {
    credentials = { error: err.message };
  }

  const payload = {
    ok: true,
    env: {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: authToken ? redact(authToken) : null,
      ANTHROPIC_AUTH_TOKEN_present: Boolean(authToken),
      ANTHROPIC_API_KEY: apiKey ? redact(apiKey) : null,
      ANTHROPIC_API_KEY_present: Boolean(apiKey),
      ANTHROPIC_MODEL: env.ANTHROPIC_MODEL || null,
      defaults,
    },
    credentials,
    matchedProvider,
    note:
      "Refleja el entorno de este proceso, no necesariamente una sesión de Claude Code en ejecución.",
  };

  if (flags.json) {
    printJson(payload);
    return;
  }

  console.log(colors.bold("Entorno ANTHROPIC del proceso actual"));
  console.log(colors.dim("Refleja este proceso, no necesariamente una sesión de Claude Code en ejecución."));
  console.log(`  ANTHROPIC_BASE_URL:        ${baseUrl || "(sin definir)"}`);
  console.log(
    `  ANTHROPIC_AUTH_TOKEN:      ${
      authToken ? `${redact(authToken)} (presente)` : "(ausente)"
    }`
  );
  console.log(
    `  ANTHROPIC_API_KEY:         ${
      apiKey ? `${redact(apiKey)} (presente)` : "(ausente)"
    }`
  );
  console.log(`  ANTHROPIC_MODEL:           ${env.ANTHROPIC_MODEL || "(sin definir)"}`);
  const defaultKeys = Object.keys(defaults).sort();
  if (defaultKeys.length === 0) {
    console.log("  ANTHROPIC_DEFAULT_*_MODEL: (ninguno)");
  } else {
    for (const key of defaultKeys) console.log(`  ${key}: ${defaults[key]}`);
  }
  console.log("");
  if (credentials && credentials.error) {
    console.log(colors.warn(`Credenciales guardadas: ${credentials.error}`));
  } else if (credentials) {
    console.log(
      `Credenciales guardadas (backend: ${secretsBackendLabel(credentials.backend)}):`
    );
    if (credentials.providers.length === 0) {
      console.log("  (ninguna)");
    } else {
      for (const item of credentials.providers) {
        const state = item.configured
          ? "configurado"
          : item.partial
            ? "parcial"
            : item.source;
        console.log(
          `  ${item.id}: ${state}${item.backend ? ` (${item.backend})` : ""}`
        );
      }
    }
    if (!credentials.secure) {
      console.log(
        colors.warn(
          "  aviso: backend de archivo sin cifrar; los tokens solo están protegidos por permisos 0600."
        )
      );
    }
  }
  console.log("");
  if (matchedProvider) {
    console.log(colors.ok(`Coincide con el proveedor: ${matchedProvider.label} (${matchedProvider.id}).`));
  } else if (baseUrl) {
    console.log(colors.warn("La base URL no coincide con ningún proveedor del catálogo."));
  }
  if (baseUrl && baseUrl.toLowerCase().includes("/v1/messages")) {
    console.log(
      colors.err("La base URL incluye /v1/messages: Claude Code añade esa ruta. Usa solo la base.")
    );
  }
  if (apiKey) {
    console.log(
      colors.warn(
        "ANTHROPIC_API_KEY está definida: se envía como x-api-key y los proveedores Bearer pueden responder 401. " +
          "Usa ANTHROPIC_AUTH_TOKEN."
      )
    );
  }
}

async function cmdAdd(argv) {
  const { flags, values } = parseArgv(argv);
  if (flags.help) return printHelp();
  if (!values.id || !values.label || !values["base-url"]) {
    throw new UserError(
      "Faltan datos obligatorios. Uso: providers add --id <id> --label <nombre> --base-url <url> " +
        "[--plan <plan>] [--protocol anthropic] [--models-url <url>] [--key-env VAR] [--force]"
    );
  }

  const keyEnvs = values["key-env"].length ? values["key-env"] : ["ANTHROPIC_AUTH_TOKEN"];
  const provider = {
    id: values.id,
    label: values.label,
    protocol: values.protocol || "anthropic",
    base_url: values["base-url"],
    auth: { type: "bearer", env: keyEnvs },
  };
  if (values.plan !== undefined) provider.plan = values.plan;
  if (values["models-url"] !== undefined) provider.models_url = values["models-url"];
  if (values["models-path"] !== undefined) provider.models_path = values["models-path"];
  if (values["base-url-env"] !== undefined) provider.base_url_env = values["base-url-env"];

  const isBuiltin = loadBuiltinCatalog().some((entry) => entry.id === provider.id);
  if (isBuiltin && !flags.force) {
    throw new UserError(
      `"${provider.id}" es un proveedor integrado. Usa otro id o añade --force para guardar una ` +
        `sobreescritura de usuario en ${paths.userProvidersFile}.`
    );
  }

  const saved = saveUserProvider(provider);

  if (flags.json) {
    printJson({
      ok: true,
      provider: publicProvider({ ...saved, source: "user" }),
      file: paths.userProvidersFile,
      override: isBuiltin,
    });
    return;
  }

  if (isBuiltin) {
    console.log(colors.warn(`Proveedor integrado "${saved.id}" sobrescrito por una definición de usuario.`));
  }
  console.log(colors.ok(`Proveedor "${saved.id}" guardado en ${paths.userProvidersFile}.`));
  console.log(`  token env: ${authEnvNames(saved).join(", ")}`);
}

async function cmdRemove(argv) {
  const { positional, flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  const id = positional[0];
  if (!id) throw new UserError("Falta el id del proveedor a eliminar.");
  const removed = removeUserProvider(id);

  if (flags.json) {
    printJson({ ok: true, removed: removed && removed.id ? removed.id : id });
    return;
  }
  console.log(colors.ok(`Proveedor de usuario "${id}" eliminado.`));
  console.log(colors.dim("Los perfiles ya generados no se borran; puedes eliminarlos a mano."));
}

// ---------------------------------------------------------------------------
// config: credenciales por proveedor
// ---------------------------------------------------------------------------

function promptVisible(question, defaultValue) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    rl.on("SIGINT", () => {
      rl.close();
      process.stderr.write("\n");
      process.exit(130);
    });
    rl.question(`${question}${suffix}: `, (answer) => {
      rl.close();
      const value = String(answer || "").trim();
      resolve(value || defaultValue || "");
    });
  });
}

/** Entrada oculta (sin eco). Ctrl+C sale con 130. */
function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
      process.stderr.write(
        "Aviso: no se puede ocultar la entrada en esta terminal; el token será visible al escribirlo.\n"
      );
      promptVisible(question).then(resolve, reject);
      return;
    }

    process.stderr.write(`${question}: `);
    let value = "";
    let done = false;

    const cleanup = () => {
      if (done) return;
      done = true;
      stdin.removeListener("data", onData);
      try {
        stdin.setRawMode(false);
      } catch {
        // La terminal ya puede estar restaurada.
      }
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === "\u0003") {
          cleanup();
          process.stderr.write("\n");
          process.exit(130);
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };

    try {
      stdin.setRawMode(true);
    } catch (err) {
      cleanup();
      reject(err);
      return;
    }
    stdin.resume();
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
  });
}

function reportStoredCredential(id, meta, token, flags) {
  const backend = meta ? meta.backend || null : null;
  const complete = Boolean(meta && meta.base_url && meta.has_token);
  if (flags.json) {
    printJson({
      ok: true,
      id,
      base_url: meta && meta.base_url ? meta.base_url : null,
      configured: complete,
      partial: Boolean(meta) && !complete,
      backend,
      secure: isSecureBackend(backend),
      updated_at: meta ? meta.updated_at : null,
      token: token === undefined ? null : redact(token),
    });
    return;
  }

  console.log(colors.ok(`Credencial guardada para "${id}".`));
  console.log(`  base URL: ${meta && meta.base_url ? meta.base_url : "(sin URL)"}`);
  console.log(`  backend:  ${secretsBackendLabel(backend)}`);
  if (token !== undefined) console.log(`  token:    ${redact(token)} (oculto)`);
  console.log(
    `  estado:   ${
      complete
        ? "configurado (URL + token)"
        : "parcial (falta URL o token; completa con config set)"
    }`
  );
  if (meta && !isSecureBackend(backend)) {
    console.log(
      colors.warn(
        "Aviso: el backend de archivo NO cifra el token; solo aplica permisos 0600."
      )
    );
  }
}

async function cmdConfigList(argv) {
  const { flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  const catalog = loadCatalog();
  const rows = [];
  const providers = [];

  for (const provider of catalog) {
    const status = credentialStatus(provider, process.env);
    const base = baseUrlInfo(provider);
    const meta = credentialMetaSafe(provider.id);
    rows.push([
      provider.id,
      provider.label,
      configuredLabel(status),
      base.url,
      status.source === "stored"
        ? secretsBackendLabel(status.backend)
        : status.source === "env"
          ? status.envName
          : "ausente",
      meta && meta.updated_at ? meta.updated_at : "-",
    ]);
    providers.push({
      id: provider.id,
      label: provider.label,
      configured: status.configured,
      partial: status.partial,
      source: status.source,
      backend: status.backend,
      base_url: base.url,
      base_url_source: base.source,
      token_source: status.source,
      updated_at: meta && meta.updated_at ? meta.updated_at : null,
    });
  }

  if (flags.json) {
    printJson({ ok: true, backend: secretsBackend(), providers });
    return;
  }

  console.log(
    table(rows, {
      headers: ["ID", "PROVEEDOR", "CONFIGURADO", "URL EFECTIVA", "TOKEN", "ACTUALIZADO"],
    })
  );
  console.log("");
  console.log(
    colors.dim(
      "✓ = URL + token guardados · parcial = solo URL (o token) guardado · " +
        "env = solo token de entorno · ○ = sin configurar"
    )
  );
}

async function cmdConfigGet(argv) {
  const { positional, flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  const provider = getProvider(positional[0]);
  const status = credentialStatus(provider, process.env);
  const base = baseUrlInfo(provider);
  const meta = credentialMetaSafe(provider.id);

  const payload = {
    ok: true,
    id: provider.id,
    label: provider.label,
    configured: status.configured,
    partial: status.partial,
    source: status.source,
    backend: status.backend,
    secure: status.backend ? isSecureBackend(status.backend) : null,
    base_url: base.url,
    base_url_source: base.source,
    token_source: status.source,
    env_name: status.source === "env" ? status.envName : null,
    updated_at: meta && meta.updated_at ? meta.updated_at : null,
  };

  if (flags.json) {
    printJson(payload);
    return;
  }

  console.log(colors.bold(`${provider.label} (${provider.id})`));
  console.log(`  configurado: ${configuredLabel(status)}`);
  console.log(`  base URL:    ${base.url} (${base.source})`);
  console.log(
    `  token:       ${
      status.source === "stored"
        ? `guardado en ${secretsBackendLabel(status.backend)}`
        : status.source === "env"
          ? `desde ${status.envName}`
          : "ausente"
    }`
  );
  console.log(`  actualizado: ${payload.updated_at || "-"}`);
  if (status.source === "stored" && status.backend && !isSecureBackend(status.backend)) {
    console.log(
      colors.warn("  aviso: backend de archivo sin cifrar (permisos 0600).")
    );
  }
}

function resolveSetBaseUrl(provider, values, flags, env) {
  if (values.url !== undefined) {
    return { url: validateBaseUrl(values.url, "url"), source: "flag" };
  }
  if (flags["from-env"]) {
    // Conserva una URL ya guardada para que el flujo
    // "set --url ..." + "set --from-env" no la descarte.
    try {
      const stored = getStoredBaseUrl(provider.id);
      if (stored) {
        try {
          return { url: validateBaseUrl(stored, "credencial base_url"), source: "stored" };
        } catch {
          // URL guardada inválida: seguir con entorno/catálogo.
        }
      }
    } catch {
      // Índice ilegible: seguir con entorno/catálogo.
    }
    if (provider.base_url_env) {
      const value = env[provider.base_url_env];
      if (typeof value === "string" && value.trim()) {
        return {
          url: validateBaseUrl(value, `base_url_env (${provider.base_url_env})`),
          source: "env",
        };
      }
    }
    return { url: validateBaseUrl(provider.base_url, "base_url"), source: "catalog" };
  }
  return baseUrlInfo(provider, env);
}

/**
 * Fuentes explícitas de token. Devuelve { value, source } o null si no se
 * indicó ninguna (válido para guardar solo la URL conservando el token).
 */
async function resolveSetToken(provider, values, flags, env) {
  if (values["token-env"] !== undefined) {
    const name = String(values["token-env"]).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new UserError(`--token-env no es un nombre de variable válido: "${name}".`);
    }
    const value = env[name];
    if (typeof value !== "string" || !value.trim()) {
      throw new UserError(`La variable ${name} no existe o está vacía en el entorno.`);
    }
    return { value: value.trim(), source: `env:${name}` };
  }

  if (flags["token-stdin"]) {
    let text;
    try {
      text = fs.readFileSync(0, "utf8");
    } catch (err) {
      throw new UserError(`No se pudo leer el token de stdin: ${err.message}`);
    }
    if (!text || !text.trim()) {
      throw new UserError("stdin no contenía un token.");
    }
    return { value: text.trim(), source: "stdin" };
  }

  if (flags["from-env"]) {
    const names = authEnvNames(provider);
    for (const name of names) {
      const value = env[name];
      if (typeof value === "string" && value.trim()) {
        return { value: value.trim(), source: `env:${name}` };
      }
    }
    throw new UserError(
      `No hay token en el entorno. Define ${names.join(" o ") || "ANTHROPIC_AUTH_TOKEN"} ` +
        `o usa --token-stdin/--token-env.`
    );
  }

  return null;
}

async function cmdConfigSet(argv) {
  const { positional, flags, values } = parseArgv(argv);
  if (flags.help) return printHelp();
  const provider = getProvider(positional[0]);
  const env = process.env;
  const interactive = Boolean(flags.interactive);

  let base;
  let resolved;

  if (interactive) {
    if (!process.stdin.isTTY) {
      throw new UserError(
        "--interactive requiere una terminal (TTY). Usa --url, --from-env, --token-stdin o --token-env."
      );
    }
    const current = values.url !== undefined
      ? { url: validateBaseUrl(values.url, "url"), source: "flag" }
      : baseUrlInfo(provider, env);
    const answer = await promptVisible("Base URL", current.url);
    base = { url: validateBaseUrl(answer, "url"), source: "prompt" };
    const secret = (await promptHidden("Token")).trim();
    if (!secret) throw new UserError("El token no puede estar vacío.");
    resolved = { value: secret, source: "prompt" };
  } else {
    base = resolveSetBaseUrl(provider, values, flags, env);
    resolved = await resolveSetToken(provider, values, flags, env);
    if (!resolved) {
      if (values.url === undefined && !flags["from-env"]) {
        // Sin URL ni token explícitos: en TTY pedimos el token; en pipe,
        // exigimos una fuente para no guardar una credencial vacía.
        if (process.stdin.isTTY) {
          const secret = (await promptHidden("Token")).trim();
          if (!secret) throw new UserError("El token no puede estar vacío.");
          resolved = { value: secret, source: "prompt" };
        } else {
          throw new UserError(
            "No se indicó el token. Usa --from-env, --token-env VAR, --token-stdin o " +
              "--interactive. Para guardar solo la URL (conservando el token actual): " +
              `providers config set ${provider.id} --url <url>.`
          );
        }
      }
      // --url sin token es válido: token undefined conserva el existente.
    }
  }

  const token = resolved ? resolved.value : undefined;
  const meta = setCredential(provider.id, { baseUrl: base.url, token });
  reportStoredCredential(provider.id, meta, token, flags);
}

async function cmdConfigSecret(argv) {
  const { positional, flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  if (!process.stdin.isTTY) {
    throw new UserError(
      "config secret requiere una terminal (TTY) para ocultar el token. " +
        "Alternativa: providers config set <id> --token-stdin."
    );
  }
  const provider = getProvider(positional[0]);
  const base = baseUrlInfo(provider);
  const token = (await promptHidden("Token")).trim();
  if (!token) throw new UserError("El token no puede estar vacío.");
  const meta = setCredential(provider.id, { baseUrl: base.url, token });
  reportStoredCredential(provider.id, meta, token, flags);
}

async function cmdConfigRemove(argv) {
  const { positional, flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  const id = positional[0];
  if (!id) throw new UserError("Falta el id del proveedor. Uso: providers config remove <id>");
  const removed = removeCredential(id);

  if (flags.json) {
    printJson({ ok: true, id, removed });
    return;
  }
  if (removed) {
    console.log(colors.ok(`Credencial de "${id}" eliminada (token + metadatos).`));
  } else {
    console.log(colors.dim(`No había credencial guardada para "${id}".`));
  }
}

async function cmdConfig(argv) {
  const sub = argv[0];
  const rest = argv.slice(1);
  switch (sub) {
    case "list":
      return cmdConfigList(rest);
    case "get":
      return cmdConfigGet(rest);
    case "set":
      return cmdConfigSet(rest);
    case "secret":
      return cmdConfigSecret(rest);
    case "remove":
      return cmdConfigRemove(rest);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return printHelp();
    default:
      throw new UserError(
        `Subcomando de config desconocido: "${sub}". Usa: config list|get|set|secret|remove.`
      );
  }
}

async function cmdDoctor(argv) {
  const { flags } = parseArgv(argv);
  if (flags.help) return printHelp();
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 18) add("node", "ok", `${process.versions.node} (se requiere >= 18)`);
  else add("node", "error", `${process.versions.node}; se requiere Node 18 o superior`);

  try {
    ensureDir(homeDir());
    const probe = path.join(homeDir(), `.doctor-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(probe, "ok", { mode: 0o600 });
    fs.unlinkSync(probe);
    add("directorio de usuario", "ok", homeDir());
  } catch (err) {
    add("directorio de usuario", "error", `${homeDir()} no es escribible: ${err.message}`);
  }

  let catalog = [];
  try {
    const builtin = loadBuiltinCatalog();
    add("catálogo integrado", "ok", `${builtin.length} proveedor(es)`);
    catalog = builtin;
    try {
      const user = loadUserProviders();
      add("proveedores de usuario", "ok", `${user.length} definido(s)`);
      if (user.length > 0) catalog = loadCatalog();
    } catch (err) {
      add("proveedores de usuario", "error", err.message);
    }
  } catch (err) {
    add("catálogo integrado", "error", err.message);
  }

  try {
    loadBuiltinMappings();
    add("mapeos integrados", "ok", "JSON válido");
  } catch (err) {
    add("mapeos integrados", "error", err.message);
  }
  try {
    loadUserMappings();
    add("mapeos de usuario", "ok", "JSON válido");
  } catch (err) {
    add("mapeos de usuario", "error", err.message);
  }

  try {
    if (!fileExists(paths.profilesDir)) {
      add("perfiles", "ok", "0 (se crearán con providers use)");
    } else {
      const files = fs.readdirSync(paths.profilesDir).filter((file) => file.endsWith(".json"));
      const bad = [];
      for (const file of files) {
        try {
          readJson(path.join(paths.profilesDir, file), null);
        } catch {
          bad.push(file);
        }
      }
      if (bad.length) add("perfiles", "error", `JSON inválido: ${bad.join(", ")}`);
      else add("perfiles", "ok", `${files.length} perfil(es) en ${paths.profilesDir}`);
    }
  } catch (err) {
    add("perfiles", "error", err.message);
  }

  try {
    const backend = secretsBackend();
    const entries = listCredentialMeta();
    const configured = entries.filter((entry) => entry.has_token && entry.base_url);
    const partial = entries.filter((entry) => !(entry.has_token && entry.base_url));
    let status = "ok";
    let detail =
      `${secretsBackendLabel(backend)}; ${configured.length} configurado(s)` +
      (partial.length ? `, ${partial.length} parcial(es)` : "");

    if (fileExists(paths.credentialsFile) && process.platform !== "win32") {
      const mode = fs.statSync(paths.credentialsFile).mode & 0o777;
      if (mode !== 0o600) {
        status = "warn";
        detail += `; permisos ${mode.toString(8)} en credentials.json (esperado 600)`;
      }
    }

    if (backend === "file" && fileExists(paths.secretsDir)) {
      const badModes = fs
        .readdirSync(paths.secretsDir)
        .filter((file) => file.endsWith(".json"))
        .filter((file) => {
          try {
            return (fs.statSync(path.join(paths.secretsDir, file)).mode & 0o777) !== 0o600;
          } catch {
            return false;
          }
        });
      if (badModes.length > 0) {
        status = "warn";
        detail += `; permisos distintos de 600: ${badModes.join(", ")}`;
      }
    }

    if (!isSecureBackend(backend)) {
      status = "warn";
      detail += "; el fallback de archivo NO cifra los tokens";
    }
    add("credenciales", status, detail);
  } catch (err) {
    add("credenciales", "error", err.message);
  }

  try {
    const withToken = catalog.filter(
      (provider) => credentialStatus(provider, process.env).present
    );
    if (withToken.length > 0) {
      add("tokens", "ok", `presente(s): ${withToken.map((provider) => provider.id).join(", ")}`);
    } else {
      add("tokens", "warn", "ningún proveedor del catálogo tiene token en este entorno");
    }
  } catch (err) {
    add("tokens", "warn", err.message);
  }

  const hasError = checks.some((check) => check.status === "error");
  if (flags.json) {
    printJson({ ok: !hasError, checks });
  } else {
    console.log(
      table(
        checks.map((check) => [check.name, check.status, check.detail]),
        { headers: ["CHECK", "ESTADO", "DETALLE"] }
      )
    );
    console.log("");
    if (hasError) console.log(colors.err("Hay errores. Corrige los elementos marcados como error."));
    else console.log(colors.ok("Sin errores."));
  }
  if (hasError) process.exitCode = 1;
}

function printHelp() {
  console.log(`cc-providers — proveedores de IA para Claude Code

USO
  providers <comando> [opciones]

COMANDOS
  list
      Lista proveedores con plan, base URL, presencia del token y mapeo.
      --json  estructura completa fusionada (nunca muestra valores de token).

  show <id>
      Detalle del proveedor, mapeo efectivo y cómo lanzarlo.
      --json

  use <id> [--default] [--out <ruta>] [--no-helper] [--json]
      Genera ~/.claude/providers/profiles/<id>.json (modo 0600) con
      ANTHROPIC_BASE_URL y ANTHROPIC_DEFAULT_*_MODEL. Nunca escribe el token.
      Incluye apiKeyHelper para leer el token en tiempo de ejecución: si hay
      una credencial guardada usa el key-helper seguro; si no, la variable de
      entorno (así "claude --settings <perfil>" autentica solo).
      --default    fusiona env y apiKeyHelper en ~/.claude/settings.json.
      --out        escribe el perfil en otra ruta.
      --no-helper  no añade apiKeyHelper; exporta el token antes de lanzar.

  map <id> [alias=modelo ...] [--reset] [--verify] [--refresh] [--json]
      Sin pares: muestra el mapeo efectivo.
      Con pares: guarda overrides de usuario (opus, sonnet, haiku, fable).
      --reset   borra los overrides de usuario del proveedor.
      --verify  compara contra el listado remoto de modelos y avisa (no falla).

  models <id> [--search <texto>] [--refresh] [--json]
      Lista modelos del proveedor (id, API nativa, tools, contexto, salida).
      --json imprime el array normalizado. --refresh ignora la caché de 1 hora.

  test <id> [--model <alias|id>] [--tools] [--count-tokens] [--json]
      Smoke test real contra <base_url>/v1/messages.
      --tools         prueba tool_choice/tool_use.
      --count-tokens  prueba también /v1/messages/count_tokens.
      Sale con código 1 si el test falla.

  status [--json]
      Muestra el entorno ANTHROPIC del proceso actual (token redactado) y qué
      proveedor del catálogo coincide con ANTHROPIC_BASE_URL.

  add --id <id> --label <nombre> --base-url <url> [--plan <plan>]
      [--protocol anthropic] [--models-url <url>] [--models-path /v1/models]
      [--base-url-env VAR] [--key-env VAR] [--force] [--json]
      Guarda un proveedor de usuario. --force permite sobrescribir uno integrado.
      --key-env puede repetirse o separarse por comas.
      --base-url-env permite sobrescribir la base URL desde una variable.
      --models-path deriva models_url de la base efectiva.

  remove <id> [--json]
      Elimina un proveedor de usuario. Nunca elimina proveedores integrados.

  config list [--json]
      Lista todos los proveedores con su credencial, URL efectiva y backend.
      CONFIGURADO: ✓ (URL+token), parcial (solo URL), env (solo token de
      entorno), ○ (sin configurar). Nunca muestra valores de token.

  config get <id> [--json]
      Configuración actual del proveedor (URL, origen, estado y backend; sin token).

  config set <id> [--url <url>] [--from-env] [--token-env VAR]
                  [--token-stdin] [--interactive] [--json]
      Guarda URL y/o token en el backend seguro. Las credenciales guardadas
      tienen prioridad sobre las variables de entorno (que siguen siendo el
      fallback para desarrollo/CI).
      --url          base URL (http/https, sin /v1/messages). Sin fuente de
                     token, conserva el token existente y permite config parcial.
      --from-env     guarda URL (base_url_env o catálogo) y el primer token de
                     auth.env del proveedor.
      --token-env    lee el token de la variable de entorno indicada.
      --token-stdin  lee el token de stdin:
                     printf %s "$TOKEN" | providers config set <id> --token-stdin
      --interactive  pregunta URL (visible) y token (oculto); requiere TTY.

  config secret <id> [--json]
      Actualiza solo el token y conserva la URL guardada (o la URL efectiva).
      Entrada oculta; requiere TTY. Alternativa: config set --token-stdin.

  config remove <id> [--json]
      Elimina la credencial guardada (token + metadatos). No toca el catálogo.

  BACKENDS DE CREDENCIALES
      macOS Keychain (security), Linux libsecret (secret-tool), Windows DPAPI
      y, como último recurso, archivo 0600 SIN cifrar (se avisa). El token
      nunca se escribe en el catálogo, el índice ni los perfiles.

  doctor [--json]
      Comprueba Node, CCP_HOME, catálogo, mapeos, perfiles y tokens.
      Sale con código distinto de cero solo si hay errores.

  help
      Muestra esta ayuda.

VARIABLES DE ENTORNO
  CLAUDE_PLUGIN_ROOT   Raíz del plugin (la define Claude Code). En desarrollo se
                       deduce desde scripts/lib.
  CCP_HOME             Directorio de configuración (por defecto ~/.claude/providers).
  CCP_CLAUDE_SETTINGS  Ruta alternativa de settings.json para "use --default".
  CCP_SECRET_BACKEND   Fuerza el backend de credenciales:
                       keychain | secret-tool | dpapi | file.
  CCP_POWERSHELL       Ejecutable de PowerShell para DPAPI (powershell.exe).
  CCP_CLAUDE_BIN       Binario de Claude Code que usa el wrapper ccp (por defecto "claude").
  NO_COLOR             Desactiva colores.
  OPENCODE_GO_BASE_URL Base URL de OpenCode Go (por defecto la del catálogo).
  OPENCODE_BASE_URL    Base URL de OpenCode Console/PAYG.
  OPENCODE_GO_API_KEY  Token de OpenCode Go (preferido).
  OPENCODE_API_KEY     Token de OpenCode Console/PAYG (preferido).
  OMNIROUTE_BASE_URL   Base URL de OmniRoute (por defecto http://localhost:20128).
  OMNIROUTE_API_KEY    Token de OmniRoute (Bearer, formato sk-...).
  ANTHROPIC_AUTH_TOKEN Token Bearer genérico (fallback).
  ANTHROPIC_API_KEY    NO usar con estos proveedores: envía x-api-key y puede dar 401.

EJEMPLOS
  providers list
  providers map opencode-go sonnet=minimax-m3 haiku=claude-haiku-5-5
  providers use opencode-go
  ccp opencode-go
  OPENCODE_GO_API_KEY=oc_sk_... providers test opencode-go --tools --count-tokens
`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    printHelp();
    return;
  }
  if (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
    printHelp();
    return;
  }

  const command = argv[0];
  const rest = argv.slice(1);
  switch (command) {
    case "list":
      return cmdList(rest);
    case "show":
      return cmdShow(rest);
    case "use":
      return cmdUse(rest);
    case "map":
      return cmdMap(rest);
    case "models":
      return cmdModels(rest);
    case "test":
      return cmdTest(rest);
    case "status":
      return cmdStatus(rest);
    case "add":
      return cmdAdd(rest);
    case "remove":
      return cmdRemove(rest);
    case "doctor":
      return cmdDoctor(rest);
    case "config":
      return cmdConfig(rest);
    default:
      throw new UserError(
        `Comando desconocido: "${command}". Usa "providers help" para ver los comandos disponibles.`
      );
  }
}

function reportError(err, jsonMode) {
  const expected =
    err instanceof UserError ||
    err instanceof SecretsError ||
    Boolean(err && err.expected === true);
  const message = err && err.message ? err.message : String(err);
  if (jsonMode) {
    printJson({ ok: false, error: message });
    process.exit(1);
  }
  process.stderr.write(`error: ${message}\n`);
  if (expected) {
    process.stderr.write('Pista: ejecuta "providers help" para ver los comandos disponibles.\n');
  } else if (process.env.CCP_DEBUG && err && err.stack) {
    process.stderr.write(`${err.stack}\n`);
  }
  process.exit(expected ? 1 : 2);
}

main().catch((err) => reportError(err, process.argv.includes("--json")));
