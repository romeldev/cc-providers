import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  paths,
  readJson,
  writeJsonAtomic,
  ensureDir,
  fileExists,
} from "./paths.mjs";

/**
 * Almacenamiento seguro de credenciales por proveedor.
 *
 * El token NUNCA se guarda en el catálogo, los perfiles ni el índice de
 * metadatos (credentials.json). Solo vive en el backend del sistema:
 *   - macOS Keychain (security)
 *   - Linux libsecret (secret-tool)
 *   - Windows DPAPI (PowerShell, por usuario)
 *   - archivo JSON 0600 (último recurso, SIN cifrar)
 *
 * Este módulo no importa config.mjs para evitar un ciclo. Los errores se
 * lanzan como SecretsError; el CLI los presenta como errores de usuario.
 */

const SERVICE = "cc-providers";
const INDEX_VERSION = 1;
const BACKENDS = ["keychain", "secret-tool", "dpapi", "file"];
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class SecretsError extends Error {
  constructor(message) {
    super(message);
    this.name = "SecretsError";
    this.expected = true;
  }
}

function validateId(id) {
  const value = String(id ?? "");
  if (!ID_PATTERN.test(value)) {
    throw new SecretsError(
      `Identificador de proveedor no válido para credenciales: "${value}".`
    );
  }
  return value;
}

function commandExists(command, env) {
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    execFileSync(finder, [command], {
      stdio: "ignore",
      timeout: 5000,
      env: { ...process.env, ...(env || {}) },
    });
    return true;
  } catch {
    return false;
  }
}

/** Backend efectivo. CCP_SECRET_BACKEND fuerza uno concreto. */
export function secretsBackend(env = process.env) {
  const source = env || {};
  const override = source.CCP_SECRET_BACKEND;
  if (override !== undefined && override !== null && String(override).trim()) {
    const value = String(override).trim().toLowerCase();
    if (!BACKENDS.includes(value)) {
      throw new SecretsError(
        `CCP_SECRET_BACKEND inválido: "${override}". Valores permitidos: ${BACKENDS.join(", ")}.`
      );
    }
    return value;
  }
  if (process.platform === "darwin" && commandExists("security", source)) {
    return "keychain";
  }
  if (process.platform === "linux" && commandExists("secret-tool", source)) {
    return "secret-tool";
  }
  if (process.platform === "win32") return "dpapi";
  return "file";
}

export function isSecureBackend(backend) {
  return backend === "keychain" || backend === "secret-tool" || backend === "dpapi";
}

export function secretsBackendLabel(backend) {
  switch (backend) {
    case "keychain":
      return "macOS Keychain";
    case "secret-tool":
      return "libsecret (secret-tool)";
    case "dpapi":
      return "Windows DPAPI";
    case "file":
      return "archivo 0600 (sin cifrar)";
    default:
      return backend ? String(backend) : "sin backend";
  }
}

// ---------------------------------------------------------------------------
// Índice de metadatos (NUNCA contiene tokens)
// ---------------------------------------------------------------------------

function emptyIndex() {
  return { version: INDEX_VERSION, providers: {} };
}

function readIndex() {
  let doc;
  try {
    doc = readJson(paths.credentialsFile, null);
  } catch (err) {
    throw new SecretsError(
      `No se pudo leer el índice de credenciales ${paths.credentialsFile}: ${err.message}`
    );
  }
  if (doc === null || doc === undefined) return emptyIndex();
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new SecretsError(
      `El índice de credenciales ${paths.credentialsFile} debe ser un objeto JSON.`
    );
  }
  const providers = doc.providers;
  if (
    providers !== undefined &&
    (providers === null || typeof providers !== "object" || Array.isArray(providers))
  ) {
    throw new SecretsError(
      `El índice de credenciales ${paths.credentialsFile} tiene "providers" inválido.`
    );
  }
  return {
    version: Number.isInteger(doc.version) ? doc.version : INDEX_VERSION,
    providers: { ...(providers || {}) },
  };
}

function writeIndex(index) {
  writeJsonAtomic(
    paths.credentialsFile,
    { version: INDEX_VERSION, providers: index.providers },
    { mode: 0o600 }
  );
}

function sanitizeMeta(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  return {
    base_url:
      typeof entry.base_url === "string" && entry.base_url.trim()
        ? entry.base_url.trim()
        : null,
    has_token: entry.has_token === true,
    backend: typeof entry.backend === "string" ? entry.backend : null,
    updated_at: typeof entry.updated_at === "string" ? entry.updated_at : null,
  };
}

export function getCredentialMeta(id) {
  const key = validateId(id);
  const index = readIndex();
  return sanitizeMeta(index.providers[key]);
}

/** Lista de metadatos ordenada por id. No incluye tokens. */
export function listCredentialMeta() {
  const index = readIndex();
  const out = [];
  for (const [id, entry] of Object.entries(index.providers)) {
    const meta = sanitizeMeta(entry);
    if (meta) out.push({ id, ...meta });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

export function hasStoredCredential(id) {
  const meta = getCredentialMeta(id);
  return Boolean(meta && meta.has_token);
}

export function getStoredBaseUrl(id) {
  const meta = getCredentialMeta(id);
  return meta && meta.base_url ? meta.base_url : null;
}

// ---------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------

function parseBlob(text) {
  if (!text || !String(text).trim()) return null;
  try {
    const data = JSON.parse(String(text));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return {
      base_url: typeof data.base_url === "string" ? data.base_url : null,
      token: typeof data.token === "string" ? data.token : null,
      updated_at: typeof data.updated_at === "string" ? data.updated_at : null,
    };
  } catch {
    return null;
  }
}

function blobJson(blob) {
  return JSON.stringify(blob);
}

function trimTrailingNewline(text) {
  return String(text ?? "").replace(/\r?\n$/, "");
}

/**
 * Convierte el error de un ejecutable del backend en un SecretsError sin
 * filtrar secretos. execFileSync incluye argv en err.message; en macOS el
 * token viaja en -w, así que hay que borrarlo antes de mostrarlo.
 */
function backendCommandError(label, err, secrets = []) {
  let text = "";
  if (err && err.stderr) text = String(err.stderr);
  else if (err && err.message) text = String(err.message);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret) {
      text = text.split(secret).join("<redacted>");
    }
  }
  text = text.replace(/("token"\s*:\s*")[^"]*(")/g, "$1<redacted>$2");
  text = text.trim();
  if (text.length > 300) text = `${text.slice(0, 300)}…`;
  return new SecretsError(`${label}${text ? `: ${text}` : ""}`);
}

// macOS Keychain.
// Nota de seguridad: `security` exige el secreto como argumento (-w), por lo
// que el token aparece brevemente en argv de este proceso. Es el mecanismo
// estándar y documentado de Keychain. Usamos execFileSync con un array (sin
// shell), así que no hay interpolación ni inyección de comandos.
function writeKeychain(id, blob) {
  const json = blobJson(blob);
  try {
    execFileSync(
      "security",
      [
        "add-generic-password",
        "-U",
        "-s",
        SERVICE,
        "-a",
        id,
        "-w",
        json,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
  } catch (err) {
    throw backendCommandError(
      "No se pudo guardar la credencial en macOS Keychain",
      err,
      [json, blob && blob.token]
    );
  }
}

function readKeychain(id) {
  try {
    const out = execFileSync(
      "security",
      ["find-generic-password", "-s", SERVICE, "-a", id, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    return trimTrailingNewline(out);
  } catch (err) {
    throw backendCommandError(
      "No se pudo leer la credencial desde macOS Keychain",
      err
    );
  }
}

function deleteKeychain(id) {
  try {
    execFileSync(
      "security",
      ["delete-generic-password", "-s", SERVICE, "-a", id],
      { stdio: "ignore" }
    );
  } catch {
    // No existía: borrar es idempotente.
  }
}

// Linux libsecret. El secreto viaja por stdin, nunca por argv.
function secretToolAttrs(id) {
  return ["service", SERVICE, "provider", id];
}

function writeSecretTool(id, blob) {
  const json = blobJson(blob);
  try {
    execFileSync(
      "secret-tool",
      ["store", `--label=${SERVICE}/${id}`, ...secretToolAttrs(id)],
      {
        input: json,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
  } catch (err) {
    throw backendCommandError(
      "No se pudo guardar la credencial en libsecret",
      err,
      [json, blob && blob.token]
    );
  }
}

function readSecretTool(id) {
  try {
    const out = execFileSync(
      "secret-tool",
      ["lookup", ...secretToolAttrs(id)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    return trimTrailingNewline(out);
  } catch {
    return null;
  }
}

function deleteSecretTool(id) {
  try {
    execFileSync("secret-tool", ["clear", ...secretToolAttrs(id)], {
      stdio: "ignore",
    });
  } catch {
    // No existía.
  }
}

// Windows DPAPI. El secreto y la ruta viajan por variables de entorno; nunca
// por argv. ConvertFrom-SecureString sin -Key usa DPAPI por usuario.
function powershellExe() {
  return process.env.CCP_POWERSHELL || "powershell.exe";
}

function writeDpapi(id, blob) {
  const file = paths.secretsFile(id, "dpapi");
  ensureDir(paths.secretsDir);
  const script = [
    "$ErrorActionPreference='Stop'",
    "$secret=$env:CCP_DPAPI_SECRET",
    "$path=$env:CCP_DPAPI_PATH",
    "$enc=ConvertTo-SecureString -String $secret -AsPlainText -Force | ConvertFrom-SecureString",
    "[System.IO.File]::WriteAllText($path,$enc)",
  ].join("; ");
  const json = blobJson(blob);
  try {
    execFileSync(
      powershellExe(),
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
      {
        env: {
          ...process.env,
          CCP_DPAPI_SECRET: json,
          CCP_DPAPI_PATH: file,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
  } catch (err) {
    throw backendCommandError(
      "No se pudo guardar la credencial con Windows DPAPI",
      err,
      [json, blob && blob.token]
    );
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows no usa permisos POSIX.
  }
}

function readDpapi(id) {
  const file = paths.secretsFile(id, "dpapi");
  if (!fileExists(file)) return null;
  const script = [
    "$ErrorActionPreference='Stop'",
    "$path=$env:CCP_DPAPI_PATH",
    "$enc=[System.IO.File]::ReadAllText($path)",
    "$sec=ConvertTo-SecureString -String $enc",
    "$bstr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)",
    "try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }",
  ].join("; ");
  try {
    const out = execFileSync(
      powershellExe(),
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
      {
        env: { ...process.env, CCP_DPAPI_PATH: file },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    return trimTrailingNewline(out);
  } catch (err) {
    throw backendCommandError(
      "No se pudo leer la credencial con Windows DPAPI",
      err
    );
  }
}

function deleteDpapi(id) {
  try {
    fs.unlinkSync(paths.secretsFile(id, "dpapi"));
  } catch {
    // No existía.
  }
}

// Fallback de archivo. 0600 para el archivo y 0700 para el directorio.
function writeFileBackend(id, blob) {
  ensureDir(paths.secretsDir);
  try {
    fs.chmodSync(paths.secretsDir, 0o700);
  } catch {
    // chmod no soportado en algunos sistemas de archivos.
  }
  writeJsonAtomic(paths.secretsFile(id), blob, { mode: 0o600 });
}

function readFileBackend(id) {
  const file = paths.secretsFile(id);
  if (!fileExists(file)) return null;
  let data;
  try {
    data = readJson(file, null);
  } catch (err) {
    throw new SecretsError(`No se pudo leer el secreto ${file}: ${err.message}`);
  }
  if (!data) return null;
  return blobJson(data);
}

function deleteFileBackend(id) {
  try {
    fs.unlinkSync(paths.secretsFile(id));
  } catch {
    // No existía.
  }
}

function backendWrite(backend, id, blob) {
  switch (backend) {
    case "keychain":
      return writeKeychain(id, blob);
    case "secret-tool":
      return writeSecretTool(id, blob);
    case "dpapi":
      return writeDpapi(id, blob);
    case "file":
      return writeFileBackend(id, blob);
    default:
      throw new SecretsError(`Backend de credenciales desconocido: "${backend}".`);
  }
}

function backendRead(backend, id) {
  switch (backend) {
    case "keychain":
      return readKeychain(id);
    case "secret-tool":
      return readSecretTool(id);
    case "dpapi":
      return readDpapi(id);
    case "file":
      return readFileBackend(id);
    default:
      throw new SecretsError(`Backend de credenciales desconocido: "${backend}".`);
  }
}

function backendDelete(backend, id) {
  switch (backend) {
    case "keychain":
      return deleteKeychain(id);
    case "secret-tool":
      return deleteSecretTool(id);
    case "dpapi":
      return deleteDpapi(id);
    case "file":
      return deleteFileBackend(id);
    default:
      throw new SecretsError(`Backend de credenciales desconocido: "${backend}".`);
  }
}

function readBackendBlob(backend, id) {
  return parseBlob(backendRead(backend, id));
}

// ---------------------------------------------------------------------------
// API pública de credenciales
// ---------------------------------------------------------------------------

function isBackendName(value) {
  return typeof value === "string" && BACKENDS.includes(value);
}

/**
 * Guarda la credencial de un proveedor.
 *
 * Semántica del token:
 *   - token === undefined: conserva el token existente (o su ausencia).
 *   - token === "" (o solo espacios): borra el token, conserva la URL.
 *   - token no vacío: reemplaza el token.
 *
 * Permite guardar solo la URL (sin token) para el flujo
 * `config set <id> --url <url>` seguido de `config set --from-env`.
 */
export function setCredential(id, { baseUrl, token } = {}) {
  const key = validateId(id);
  if (token !== undefined && token !== null && typeof token !== "string") {
    throw new SecretsError("El token debe ser texto.");
  }

  const updatedAt = new Date().toISOString();
  const index = readIndex();
  const existing = sanitizeMeta(index.providers[key]);
  const existingBackend = existing && isBackendName(existing.backend) ? existing.backend : null;

  const nextBase =
    baseUrl === undefined
      ? existing
        ? existing.base_url
        : null
      : baseUrl === null || String(baseUrl).trim() === ""
        ? null
        : String(baseUrl).trim();

  const trimmed = typeof token === "string" ? token.trim() : null;
  const preserveToken = token === undefined || token === null;
  const clearToken = !preserveToken && trimmed === "";

  let hasToken;
  let backend = null;
  let tokenToWrite = null;
  let backendToDelete = null;

  if (preserveToken) {
    hasToken = Boolean(existing && existing.has_token);
    backend = hasToken ? existingBackend || null : null;
  } else if (clearToken) {
    hasToken = false;
    backendToDelete =
      existingBackend || (existing && existing.has_token ? secretsBackend() : null);
  } else {
    hasToken = true;
    backend = secretsBackend();
    tokenToWrite = trimmed;
  }

  try {
    if (tokenToWrite !== null) {
      backendWrite(backend, key, {
        base_url: nextBase,
        token: tokenToWrite,
        updated_at: updatedAt,
      });
    } else if (backendToDelete) {
      backendDelete(backendToDelete, key);
    } else if (hasToken) {
      // Conservar el token: reescribimos el blob para actualizar base_url si
      // se puede leer. Si el backend falla, mantenemos el índice intacto.
      const readFrom = existingBackend || secretsBackend();
      try {
        const blob = readBackendBlob(readFrom, key);
        if (blob && blob.token) {
          backendWrite(readFrom, key, {
            base_url: nextBase,
            token: blob.token,
            updated_at: updatedAt,
          });
        }
        backend = readFrom;
      } catch {
        backend = readFrom;
      }
    }
  } catch (err) {
    if (err instanceof SecretsError) throw err;
    throw backendCommandError(
      `No se pudo guardar la credencial de "${key}" en ${secretsBackendLabel(
        backend || existingBackend
      )}`,
      err,
      [tokenToWrite]
    );
  }

  index.providers[key] = {
    base_url: nextBase,
    has_token: hasToken,
    backend: hasToken ? backend : null,
    updated_at: updatedAt,
  };
  writeIndex(index);
  return getCredentialMeta(key);
}

/** Elimina la credencial (token + entrada del índice). Devuelve true si había algo. */
export function removeCredential(id) {
  const key = validateId(id);
  const index = readIndex();
  const meta = sanitizeMeta(index.providers[key]);
  if (!meta) return false;

  const backend = isBackendName(meta.backend) ? meta.backend : null;
  try {
    // Best-effort: borra el blob aunque el índice diga has_token:false (por
    // ejemplo si un fallo anterior dejó un secreto huérfano).
    if (backend) backendDelete(backend, key);
    else if (meta.has_token) backendDelete(secretsBackend(), key);
  } catch {
    // El índice se borra igualmente: el usuario pidió eliminar la credencial.
  }
  delete index.providers[key];
  writeIndex(index);
  return true;
}

/** Recupera el token almacenado, o null si no hay. Puede lanzar SecretsError. */
export function getCredentialToken(id) {
  const key = validateId(id);
  const meta = getCredentialMeta(key);
  if (!meta || !meta.has_token) return null;

  const backend = isBackendName(meta.backend) ? meta.backend : secretsBackend();
  let raw;
  try {
    raw = backendRead(backend, key);
  } catch (err) {
    if (err instanceof SecretsError) throw err;
    throw backendCommandError(
      `No se pudo leer la credencial de "${key}" desde ${secretsBackendLabel(backend)}`,
      err
    );
  }
  const blob = parseBlob(raw);
  return blob && blob.token ? blob.token : null;
}

// ---------------------------------------------------------------------------
// Estado (solo metadatos: no toca el backend del sistema)
// ---------------------------------------------------------------------------

function providerAuthEnvNames(provider) {
  const raw = provider && provider.auth ? provider.auth.env : undefined;
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list
    .filter(
      (name) =>
        typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name.trim())
    )
    .map((name) => name.trim());
}

/**
 * Estado de credenciales de un proveedor usando SOLO el índice de metadatos.
 * No invoca Keychain, secret-tool ni DPAPI.
 *
 * configured = URL + token guardados.
 * partial    = hay una entrada guardada pero no está completa.
 */
export function credentialStatus(provider, env = process.env) {
  const source = env || {};
  let envName = null;
  for (const name of providerAuthEnvNames(provider)) {
    const value = source[name];
    if (typeof value === "string" && value.trim()) {
      envName = name;
      break;
    }
  }

  let meta = null;
  if (provider && provider.id) {
    meta = getCredentialMeta(provider.id);
  }

  const storedToken = Boolean(meta && meta.has_token);
  const storedUrl = Boolean(meta && meta.base_url);
  const configured = storedToken && storedUrl;
  const partial = Boolean(meta) && !configured;

  let credentialSource = "none";
  if (storedToken) credentialSource = "stored";
  else if (envName) credentialSource = "env";

  const result = {
    configured,
    source: credentialSource,
    backend: storedToken && meta ? meta.backend || null : null,
    present: storedToken || Boolean(envName),
    envName,
  };
  // No enumerable: conserva la forma histórica de credentialStatus
  // ({configured, source, backend, present, envName}) y a la vez expone el
  // estado "parcial" que usa el CLI.
  Object.defineProperty(result, "partial", {
    value: partial,
    enumerable: false,
    writable: false,
  });
  return result;
}

// ---------------------------------------------------------------------------
// Helper para apiKeyHelper
// ---------------------------------------------------------------------------

function writeFileAtomicRaw(file, text, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`
  );
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode });
    try {
      fs.chmodSync(tmp, mode);
    } catch {
      // chmod opcional.
    }
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, mode);
    } catch {
      // chmod opcional.
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // El temporal puede no existir.
    }
    throw new SecretsError(`No se pudo escribir ${file}: ${err.message}`);
  }
  return file;
}

/**
 * Helper autónomo (no importa código del plugin, sobrevive actualizaciones).
 * Uso: node key-helper.mjs <id> [ENV...]
 * Imprime el token almacenado o el primer env no vacío; si no hay, sale 1.
 * Nunca imprime diagnósticos en stdout.
 */
function keyHelperSource() {
  return `#!/usr/bin/env node
// Generado por cc-providers. No editar: se reescribe al usar "providers use".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const SERVICE = "cc-providers";
const id = process.argv[2];
const envNames = process.argv.slice(3);
if (!id) process.exit(1);

function homeDir() {
  return process.env.CCP_HOME
    ? path.resolve(process.env.CCP_HOME)
    : path.join(os.homedir(), ".claude", "providers");
}

function readIndex() {
  try {
    const doc = JSON.parse(
      fs.readFileSync(path.join(homeDir(), "credentials.json"), "utf8")
    );
    return doc && doc.providers && typeof doc.providers === "object"
      ? doc.providers
      : {};
  } catch {
    return {};
  }
}

function strip(text) {
  return String(text == null ? "" : text).replace(/\\r?\\n$/, "");
}

function readKeychain() {
  return strip(
    execFileSync(
      "security",
      ["find-generic-password", "-s", SERVICE, "-a", id, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    )
  );
}

function readSecretTool() {
  return strip(
    execFileSync(
      "secret-tool",
      ["lookup", "service", SERVICE, "provider", id],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    )
  );
}

function readDpapi() {
  const file = path.join(homeDir(), "secrets", id + ".dpapi");
  if (!fs.existsSync(file)) return null;
  const script = [
    "$ErrorActionPreference='Stop'",
    "$path=$env:CCP_DPAPI_PATH",
    "$enc=[System.IO.File]::ReadAllText($path)",
    "$sec=ConvertTo-SecureString -String $enc",
    "$bstr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)",
    "try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }",
  ].join("; ");
  return strip(
    execFileSync(
      process.env.CCP_POWERSHELL || "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { env: { ...process.env, CCP_DPAPI_PATH: file }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    )
  );
}

function readFileBackend() {
  const file = path.join(homeDir(), "secrets", id + ".json");
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, "utf8");
}

function readBackend(backend) {
  if (backend === "keychain") return readKeychain();
  if (backend === "secret-tool") return readSecretTool();
  if (backend === "dpapi") return readDpapi();
  return readFileBackend();
}

function tokenFrom(raw) {
  if (!raw) return null;
  try {
    const data = JSON.parse(String(raw));
    return data && typeof data.token === "string" && data.token ? data.token : null;
  } catch {
    return null;
  }
}

let token = null;
const meta = readIndex()[id];
if (meta && meta.has_token === true) {
  try {
    token = tokenFrom(readBackend(meta.backend));
  } catch {
    token = null;
  }
}

if (!token) {
  for (const name of envNames) {
    const value = process.env[name];
    if (typeof value === "string" && value.trim()) {
      token = value.trim();
      break;
    }
  }
}

if (!token) process.exit(1);
process.stdout.write(token + "\\n");
`;
}

/** Escribe el helper autónomo (0600) y devuelve su ruta absoluta. */
export function ensureKeyHelper() {
  writeFileAtomicRaw(paths.keyHelperFile, keyHelperSource(), 0o600);
  return paths.keyHelperFile;
}

function quoteShellArg(value) {
  const text = String(value);
  if (process.platform === "win32") {
    return `"${text.replace(/"/g, '""')}"`;
  }
  // Entre comillas dobles, escapamos lo que el shell interpretaría.
  return `"${text.replace(/(["\\$`])/g, "\\$1")}"`;
}

/**
 * Comando para apiKeyHelper: node "<helper>" <id> <ENV1> <ENV2>...
 * El helper lee la credencial almacenada y cae a las variables de entorno.
 */
export function keyHelperCommand(provider, { platform = process.platform } = {}) {
  const id = validateId(provider && provider.id);
  const names = providerAuthEnvNames(provider);
  const helper = paths.keyHelperFile;
  const helperArg =
    platform === "win32"
      ? `"${helper.replace(/"/g, '""')}"`
      : quoteShellArg(helper);
  const parts = ["node", helperArg, id, ...names];
  return parts.join(" ");
}
