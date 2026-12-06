import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Raíz del plugin. Claude Code define CLAUDE_PLUGIN_ROOT cuando ejecuta el
 * plugin; en desarrollo se deriva de scripts/lib/../..
 */
export function repoRoot() {
  if (process.env.CLAUDE_PLUGIN_ROOT) {
    return path.resolve(process.env.CLAUDE_PLUGIN_ROOT);
  }
  return path.resolve(LIB_DIR, "..", "..");
}

/**
 * Directorio de configuración del usuario.
 * Por defecto ~/.claude/providers; CCP_HOME permite aislarlo (tests, CI).
 */
export function homeDir() {
  if (process.env.CCP_HOME) {
    return path.resolve(process.env.CCP_HOME);
  }
  return path.join(os.homedir(), ".claude", "providers");
}

function safeId(id) {
  const value = String(id ?? "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`Identificador de proveedor no válido para una ruta: "${value}"`);
  }
  return value;
}

export const paths = {
  get catalogFile() {
    return path.join(repoRoot(), "catalog", "providers.json");
  },
  get mappingsFile() {
    return path.join(repoRoot(), "catalog", "mappings.json");
  },
  get userProvidersFile() {
    return path.join(homeDir(), "user-providers.json");
  },
  get userMappingsFile() {
    return path.join(homeDir(), "mappings.json");
  },
  get profilesDir() {
    return path.join(homeDir(), "profiles");
  },
  profileFile(id) {
    return path.join(paths.profilesDir, `${safeId(id)}.json`);
  },
  get cacheDir() {
    return path.join(homeDir(), "cache");
  },
  cacheFile(id) {
    return path.join(paths.cacheDir, `${safeId(id)}.json`);
  },
  get stateFile() {
    return path.join(homeDir(), "state.json");
  },
  /** Índice de metadatos de credenciales. Nunca contiene tokens. */
  get credentialsFile() {
    return path.join(homeDir(), "credentials.json");
  },
  /** Directorio de secretos del backend de archivo/DPAPI (modo 0700). */
  get secretsDir() {
    return path.join(homeDir(), "secrets");
  },
  /** Ruta de un secreto. `ext` permite distinguir el blob DPAPI (.dpapi). */
  secretsFile(id, ext = "json") {
    return path.join(paths.secretsDir, `${safeId(id)}.${ext}`);
  },
  /** Binarios generados por el plugin (key-helper). */
  get binDir() {
    return path.join(homeDir(), "bin");
  },
  /** Helper autónomo que imprime el token para apiKeyHelper. */
  get keyHelperFile() {
    return path.join(paths.binDir, "key-helper.mjs");
  },
  get claudeSettingsFile() {
    if (process.env.CCP_CLAUDE_SETTINGS) {
      return path.resolve(process.env.CCP_CLAUDE_SETTINGS);
    }
    return path.join(os.homedir(), ".claude", "settings.json");
  },
};

/** Crea un directorio (y sus padres). Devuelve la ruta. */
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Indica si una ruta existe. */
export function fileExists(file) {
  try {
    fs.accessSync(file, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Lee y parsea un JSON. Si el archivo no existe devuelve `fallback`.
 * Un JSON corrupto lanza un error con la ruta y una acción sugerida.
 */
export function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return fallback;
    throw new Error(`No se pudo leer ${file}: ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(
      `JSON inválido en ${file}: ${err.message}. Corrige el archivo o bórralo para regenerarlo.`
    );
  }
}

/**
 * Escritura atómica: escribe un temporal en el mismo directorio, aplica el
 * modo y renombra sobre el destino. Evita archivos a medio escribir.
 */
export function writeJsonAtomic(file, obj, { mode = 0o600 } = {}) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`
  );
  const body = `${JSON.stringify(obj, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, body, { encoding: "utf8", mode });
    try {
      fs.chmodSync(tmp, mode);
    } catch {
      // chmod puede no ser soportado (p. ej. algunos sistemas de archivos Windows).
    }
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, mode);
    } catch {
      // idem
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // el temporal puede no existir
    }
    throw new Error(`No se pudo escribir ${file}: ${err.message}`);
  }
  return file;
}
