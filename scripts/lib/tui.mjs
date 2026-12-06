import fs from "node:fs";
import { fileURLToPath } from "node:url";

import {
  ALIASES,
  credentialStatus,
  effectiveMapping,
  loadCatalog,
  providerBaseUrl,
  validateBaseUrl,
} from "./config.mjs";
import {
  isSecureBackend,
  removeCredential,
  secretsBackend,
  secretsBackendLabel,
  setCredential,
} from "./secrets.mjs";
import { runSmokeTest } from "./smoke.mjs";

/**
 * TUI de configuración de cc-providers.
 *
 * Sin dependencias: solo readline/raw mode y secuencias ANSI. Las funciones de
 * render son puras (reciben todo lo que necesitan) para poder probarlas sin
 * TTY. `runSetupTui` es la única que toca la terminal.
 *
 * Regla de seguridad: el token nunca se imprime. La entrada de token se dibuja
 * enmascarada y los guardados/borrados solo tocan el backend del sistema en
 * acciones explícitas del usuario (nunca al construir la lista).
 */

export const BRAND = "Claude Code Providers";

const ESC = "\u001b[";
const ANSI = {
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  inverse: `${ESC}7m`,
  red: `${ESC}31m`,
};

const FOOTER_MAIN = "↑/↓ mover · Enter seleccionar · q salir";
const FOOTER_SUB = "↑/↓ mover · Enter seleccionar · q volver";
const HINT_INPUT = "Enter guardar · Esc cancelar";
const HINT_INPUT_URL = "Enter guardar · Ctrl+D por defecto · Ctrl+A actual · Esc cancelar";
const BACK_LABEL = "Volver";
const CURSOR = "▌";
const MASK_CHAR = "•";
const MASK_MAX = 32;

function paint(code, text, color) {
  return color ? `${code}${text}${ANSI.reset}` : text;
}

function normalizeWidth(width) {
  const value = Number(width);
  if (!Number.isFinite(value) || value <= 0) return 80;
  return Math.max(20, Math.floor(value));
}

function rule(width) {
  return "─".repeat(Math.min(normalizeWidth(width), 60));
}

function menuLine(label, selected, color) {
  const marker = selected ? ">" : " ";
  const text = `${marker} ${label}`;
  return selected && color ? paint(ANSI.inverse, text, true) : text;
}

function blockLine(text, selected, color) {
  return selected && color ? paint(ANSI.inverse, text, true) : text;
}

function errorText(err) {
  if (err && typeof err.message === "string" && err.message) return err.message;
  return String(err);
}

/** Versión del plugin leída de package.json (no se hardcodea). */
export function packageVersion() {
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Opciones del menú principal. */
export function mainMenuItems() {
  return [
    { id: "providers", label: "Providers" },
    { id: "mappings", label: "Mappings" },
    { id: "exit", label: "Salir" },
  ];
}

/** Acciones de un proveedor. El índice coincide con el orden dibujado. */
export function providerActionItems() {
  return [
    { id: "url", label: "Configurar endpoint (URL)" },
    { id: "token", label: "Configurar token" },
    { id: "test", label: "Probar conexión" },
    { id: "remove", label: "Eliminar credencial" },
    { id: "back", label: BACK_LABEL },
  ];
}

/** Índice siguiente con wrap-around. */
export function nextSelection(index, delta, length) {
  const size = Number(length);
  if (!Number.isFinite(size) || size <= 0) return 0;
  const current = Number.isFinite(Number(index)) ? Math.trunc(Number(index)) : 0;
  const step = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 0;
  return ((current + step) % size + size) % size;
}

/** Pantalla principal. */
export function renderMain({ selected = 0, version, width, color = false } = {}) {
  const items = mainMenuItems();
  const index = nextSelection(selected, 0, items.length);
  const lines = [
    paint(ANSI.bold, BRAND, color),
    paint(ANSI.dim, `ccp setup · v${version === undefined ? packageVersion() : version}`, color),
    paint(ANSI.dim, rule(width), color),
    "",
  ];
  for (let i = 0; i < items.length; i += 1) {
    lines.push(menuLine(items[i].label, i === index, color));
  }
  lines.push("", paint(ANSI.dim, FOOTER_MAIN, color));
  return `${lines.join("\n")}\n`;
}

function providerMark(provider) {
  return provider.mark || provider.state || "○";
}

function providerSource(provider) {
  return provider.source || provider.tokenSource || "ausente";
}

function providerBaseLine(provider) {
  return provider.baseUrl || provider.base_url || "";
}

/** Pantalla de proveedores. Enter abre acciones; `Volver` es la última fila. */
export function renderProviders({ providers = [], selected = 0, width, color = false } = {}) {
  const list = Array.isArray(providers) ? providers : [];
  const index = nextSelection(selected, 0, list.length + 1);
  const lines = [
    paint(ANSI.bold, "Proveedores", color),
    paint(ANSI.dim, rule(width), color),
    "",
  ];

  list.forEach((provider, i) => {
    const id = provider.id || "(sin id)";
    const label = provider.label || id;
    const marker = i === index ? "> " : "  ";
    const detail = `    ${providerBaseLine(provider)} · ${providerSource(provider)}`;
    const head = `${marker}${providerMark(provider)} ${label} (${id})`;
    lines.push(blockLine(`${head}\n${detail}`, i === index, color));
  });

  const backSelected = index === list.length;
  lines.push(menuLine(BACK_LABEL, backSelected, color));
  lines.push("", paint(ANSI.dim, FOOTER_SUB, color));
  return `${lines.join("\n")}\n`;
}

/** Pantalla de mapeos (solo lectura). Añade `Volver` al final. */
export function renderMappings({ providers = [], selected = 0, width, color = false } = {}) {
  const list = Array.isArray(providers) ? providers : [];
  const index = nextSelection(selected, 0, list.length + 1);
  const lines = [
    paint(ANSI.bold, "Mapeos de modelos · solo lectura", color),
    paint(ANSI.dim, rule(width), color),
    "",
  ];

  list.forEach((provider, i) => {
    const id = provider.id || "(sin id)";
    const label = provider.label || id;
    const mapping =
      provider.mapping && typeof provider.mapping === "object"
        ? provider.mapping
        : effectiveMapping(id);
    const pairs = ALIASES.map((alias) => `${alias}=${mapping[alias] || "-"}`).join(" ");
    const head = `${i === index ? ">" : " "} ${label} (${id})`;
    lines.push(blockLine(`${head}\n    ${pairs}`, i === index, color));
  });

  const backSelected = index === list.length;
  lines.push(menuLine(BACK_LABEL, backSelected, color));
  lines.push("", paint(ANSI.dim, FOOTER_SUB, color));
  return `${lines.join("\n")}\n`;
}

/**
 * Pantalla de acciones de un proveedor. Muestra id, URL efectiva, estado y
 * origen del token, además de las acciones disponibles.
 */
export function renderProviderActions({ provider, selected = 0, width, color = false } = {}) {
  const info = provider && typeof provider === "object" ? provider : {};
  const id = info.id || "(sin id)";
  const label = info.label || id;
  const baseUrl = providerBaseLine(info) || "(sin URL)";
  const actions = providerActionItems();
  const index = nextSelection(selected, 0, actions.length);

  const lines = [
    paint(ANSI.bold, "Acciones del proveedor", color),
    paint(ANSI.dim, rule(width), color),
    "",
    paint(ANSI.bold, `${label} (${id})`, color),
    `URL efectiva: ${baseUrl}`,
    `Estado: ${providerMark(info)} · token: ${providerSource(info)}`,
    "",
  ];
  actions.forEach((action, i) => {
    lines.push(menuLine(action.label, i === index, color));
  });
  lines.push("", paint(ANSI.dim, FOOTER_SUB, color));
  return `${lines.join("\n")}\n`;
}

function maskSecret(value) {
  const chars = Array.from(String(value ?? ""));
  const visible = Math.min(chars.length, MASK_MAX);
  let out = MASK_CHAR.repeat(visible);
  if (chars.length > MASK_MAX) out += "…";
  return out;
}

/** Normaliza un endpoint para comparar o mostrar; nunca lanza. */
function normalizedEndpoint(value) {
  try {
    return validateBaseUrl(String(value ?? ""), "endpoint");
  } catch {
    return String(value ?? "").replace(/\/+$/, "").replace(/\/v1$/i, "");
  }
}

/** Endpoint por defecto del proyecto: el base_url del catálogo. */
function endpointDefault(provider) {
  if (!provider || typeof provider.base_url !== "string") return "";
  return normalizedEndpoint(provider.base_url);
}

function sameEndpoint(a, b) {
  return normalizedEndpoint(a) === normalizedEndpoint(b);
}

/**
 * Pantalla de entrada de texto. Con `hidden` enmascara el valor (un `•` por
 * carácter, como máximo 32 visibles) y nunca devuelve el valor original.
 *
 * Para la URL se pasan `defaultValue` (endpoint del catálogo) y `currentValue`
 * (URL efectiva); la pantalla muestra `Por defecto` y `Actual` con la marca
 * `(por defecto)` o `(personalizada)` según la comparación normalizada.
 */
export function renderTextInput({
  title,
  value = "",
  hidden = false,
  cursor = true,
  error,
  defaultValue,
  currentValue,
  hint,
  width,
  color = false,
} = {}) {
  const text = typeof value === "string" ? value : String(value ?? "");
  const shown = hidden ? maskSecret(text) : text;
  const buffer = `${shown}${cursor ? CURSOR : ""}`;

  const hasDefault = defaultValue !== undefined && defaultValue !== null;
  const hasCurrent = currentValue !== undefined && currentValue !== null;
  const defaultText = hasDefault ? String(defaultValue) || "(sin URL)" : "";
  const currentText = hasCurrent ? String(currentValue) || "(sin URL)" : "";
  let marker = "";
  if (hasDefault && hasCurrent && String(currentValue).trim()) {
    marker = sameEndpoint(currentValue, defaultValue)
      ? " (por defecto)"
      : " (personalizada)";
  }

  const lines = [
    paint(ANSI.bold, title || "Entrada", color),
    paint(ANSI.dim, rule(width), color),
    "",
  ];
  if (hasDefault) lines.push(`Por defecto: ${defaultText}`);
  if (hasCurrent) lines.push(`Actual: ${currentText}${marker}`);
  if (hasDefault || hasCurrent) lines.push("");
  lines.push(`> ${buffer}`);
  lines.push(paint(ANSI.dim, hint || (hasDefault ? HINT_INPUT_URL : HINT_INPUT), color));
  if (error) {
    lines.push("", paint(ANSI.red, `Error: ${error}`, color));
  }
  return `${lines.join("\n")}\n`;
}

/** Pantalla de mensaje con resultado o confirmación. Enter vuelve. */
export function renderMessage({ title, lines, width, color = false } = {}) {
  const body = Array.isArray(lines) ? lines : lines === undefined || lines === null ? [] : [lines];
  const out = [
    paint(ANSI.bold, title || "Mensaje", color),
    paint(ANSI.dim, rule(width), color),
    "",
  ];
  for (const line of body) out.push(String(line));
  out.push("", paint(ANSI.dim, "Enter volver", color));
  return `${out.join("\n")}\n`;
}

/** Pantalla de espera (por ejemplo, mientras corre el smoke test). */
export function renderBusy({ title, message, width, color = false } = {}) {
  const lines = [
    paint(ANSI.bold, title || "Espera", color),
    paint(ANSI.dim, rule(width), color),
    "",
    String(message === undefined || message === null ? "" : message),
  ];
  return `${lines.join("\n")}\n`;
}

/** Confirmación de borrado de credencial. */
export function renderConfirmRemove({ provider, selected = 0, width, color = false } = {}) {
  const info = provider && typeof provider === "object" ? provider : {};
  const id = info.id || "(sin id)";
  const options = ["Eliminar", "Cancelar"];
  const index = nextSelection(selected, 0, options.length);
  const lines = [
    paint(ANSI.bold, "Eliminar credencial", color),
    paint(ANSI.dim, rule(width), color),
    "",
    `¿Eliminar la credencial de ${id}?`,
    "",
  ];
  options.forEach((option, i) => {
    lines.push(menuLine(option, i === index, color));
  });
  lines.push("", paint(ANSI.dim, "↑/↓ mover · Enter confirmar · Esc cancelar", color));
  return `${lines.join("\n")}\n`;
}

/**
 * Aplica una tecla a un buffer de texto.
 *   - "backspace": borra el último carácter.
 *   - "clear" (Ctrl+U): vacía el buffer.
 *   - un carácter imprimible: se añade.
 * Flechas, Enter y Esc se ignoran.
 */
export function applyTextKey(value, key) {
  const text = typeof value === "string" ? value : String(value ?? "");
  if (key === "backspace") {
    return Array.from(text).slice(0, -1).join("");
  }
  if (key === "clear") return "";
  if (typeof key !== "string" || key.length !== 1) return text;
  const code = key.codePointAt(0);
  if (code < 0x20 || code === 0x7f) return text;
  return text + key;
}

/**
 * Construye la vista de proveedores usando SOLO metadatos de credenciales
 * (credentialStatus no toca el backend del sistema). Nunca lee tokens.
 */
function buildProviderViews(env) {
  return loadCatalog().map((provider) => {
    const status = credentialStatus(provider, env);
    let mark;
    if (status.configured) mark = "✓";
    else if (status.partial) mark = "parcial";
    else if (status.source === "env" || status.envName) mark = "env";
    else mark = "○";

    let source;
    if (status.backend) source = secretsBackendLabel(status.backend);
    else if (status.source === "stored") source = "credencial almacenada";
    else if (status.envName) source = `env (${status.envName})`;
    else source = "ausente";

    let baseUrl = provider.base_url || "";
    try {
      baseUrl = providerBaseUrl(provider, env) || baseUrl;
    } catch {
      // Base inválida: se muestra la del catálogo.
    }

    return {
      id: provider.id,
      label: provider.label,
      baseUrl,
      mark,
      source,
    };
  });
}

/** Versión con mapeo efectivo ya resuelto (evita releer archivos al dibujar). */
function buildMappingViews() {
  return loadCatalog().map((provider) => ({
    id: provider.id,
    label: provider.label,
    mapping: effectiveMapping(provider.id),
  }));
}

function backendFor(meta, env) {
  let backend = meta && meta.backend ? meta.backend : null;
  if (!backend) {
    try {
      backend = secretsBackend(env);
    } catch {
      backend = null;
    }
  }
  return backend;
}

function currentEffectiveUrl(id, env) {
  let provider = null;
  try {
    provider = loadCatalog().find((entry) => entry.id === id) || null;
  } catch {
    provider = null;
  }
  if (!provider) return undefined;
  try {
    return providerBaseUrl(provider, env);
  } catch {
    return provider.base_url;
  }
}

/**
 * Guarda solo la URL de un proveedor (conserva el token existente).
 * Devuelve { meta, backend, secure }.
 */
export function saveProviderUrl(id, url, { env = process.env } = {}) {
  const meta = setCredential(id, { baseUrl: url });
  const backend = backendFor(meta, env);
  return { meta, backend, secure: Boolean(backend) && isSecureBackend(backend) };
}

/**
 * Guarda el token de un proveedor usando la URL efectiva actual.
 * Devuelve { meta, backend, secure }.
 */
export function saveProviderToken(id, token, { env = process.env } = {}) {
  const baseUrl = currentEffectiveUrl(id, env);
  const meta = setCredential(id, { baseUrl, token });
  const backend = backendFor(meta, env);
  return { meta, backend, secure: Boolean(backend) && isSecureBackend(backend) };
}

/**
 * Fallback para terminales no interactivas. No abre la TUI ni toca la
 * configuración: solo explica las alternativas.
 */
function writeFallback(output) {
  output.write(
    [
      "La TUI de configuración necesita una terminal interactiva.",
      'Ejecuta "ccp setup" en una terminal real, o usa el CLI:',
      "  node scripts/providers.mjs config list",
      "  node scripts/providers.mjs config set <id> --from-env",
      "",
    ].join("\n")
  );
}

/**
 * Abre la TUI de configuración.
 *
 * Si stdin/stdout no son TTY, no entra en raw mode: imprime el fallback y
 * resuelve (código 0). En caso contrario usa el buffer alternativo y restaura
 * el terminal incluso si hay un error o Ctrl+C.
 */
export async function runSetupTui({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
} = {}) {
  if (!input || !output || !input.isTTY || !output.isTTY) {
    if (output && typeof output.write === "function") writeFallback(output);
    return;
  }

  const catalogProviders = loadCatalog();
  let providers = buildProviderViews(env);
  const mappingProviders = buildMappingViews();

  const width = typeof output.columns === "number" && output.columns > 0 ? output.columns : 80;
  const color = env ? env.NO_COLOR === undefined : process.env.NO_COLOR === undefined;

  let screen = "main";
  let mainSelected = 0;
  let subSelected = 0;
  let actionSelected = 0;
  let actionProviderId = null;
  let inputBuffer = "";
  let inputError = "";
  let inputDefault = "";
  let inputCurrent = "";
  let messageTitle = "";
  let messageLines = [];
  let busyTitle = "";
  let busyMessage = "";
  let confirmSelected = 0;
  let pending = "";
  let escTimer = null;
  let done = false;
  let restored = false;

  const items = mainMenuItems();

  function currentLength() {
    if (screen === "providers") return providers.length + 1;
    if (screen === "mappings") return mappingProviders.length + 1;
    return items.length;
  }

  function currentProviderView() {
    return providers.find((provider) => provider.id === actionProviderId) || null;
  }

  function currentRawProvider() {
    return catalogProviders.find((provider) => provider.id === actionProviderId) || null;
  }

  function isTextInput() {
    return screen === "input-url" || screen === "input-token";
  }

  function draw() {
    if (done) return;
    let text;
    if (screen === "providers") {
      text = renderProviders({ providers, selected: subSelected, width, color });
    } else if (screen === "mappings") {
      text = renderMappings({
        providers: mappingProviders,
        selected: subSelected,
        width,
        color,
      });
    } else if (screen === "provider-actions") {
      text = renderProviderActions({
        provider: currentProviderView() || { id: actionProviderId },
        selected: actionSelected,
        width,
        color,
      });
    } else if (screen === "input-url") {
      const provider = currentProviderView();
      text = renderTextInput({
        title: `Endpoint de ${provider ? provider.label || provider.id : actionProviderId}`,
        value: inputBuffer,
        hidden: false,
        cursor: true,
        error: inputError,
        defaultValue: inputDefault,
        currentValue: inputCurrent,
        width,
        color,
      });
    } else if (screen === "input-token") {
      text = renderTextInput({
        title: "Configurar token",
        value: inputBuffer,
        hidden: true,
        cursor: true,
        error: inputError,
        width,
        color,
      });
    } else if (screen === "busy") {
      text = renderBusy({ title: busyTitle, message: busyMessage, width, color });
    } else if (screen === "message") {
      text = renderMessage({ title: messageTitle, lines: messageLines, width, color });
    } else if (screen === "confirm-remove") {
      text = renderConfirmRemove({
        provider: currentProviderView() || { id: actionProviderId },
        selected: confirmSelected,
        width,
        color,
      });
    } else {
      text = renderMain({ selected: mainSelected, width, color });
    }
    output.write(`${ESC}2J${ESC}H${text}`);
  }

  function cleanup() {
    if (restored) return;
    restored = true;
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    try {
      if (typeof input.setRawMode === "function") input.setRawMode(false);
    } catch {
      // La terminal pudo cerrarse.
    }
    if (typeof input.removeListener === "function") {
      input.removeListener("data", onData);
    }
    try {
      if (typeof input.pause === "function") input.pause();
    } catch {
      // Ignorar.
    }
    process.removeListener("SIGINT", onSigint);
    try {
      output.write(`${ESC}?25h${ESC}?1049l`);
    } catch {
      // stdout cerrado.
    }
  }

  function finish() {
    if (done) return;
    done = true;
    cleanup();
    resolveRun();
  }

  function showMessage(title, lines) {
    messageTitle = title;
    messageLines = Array.isArray(lines) ? lines : [String(lines)];
    screen = "message";
    draw();
  }

  function backendWarning(outcome) {
    const lines = [`Backend: ${secretsBackendLabel(outcome.backend)}`];
    if (!outcome.secure) {
      lines.push("Aviso: este backend no cifra el token (solo permisos 0600).");
    }
    return lines;
  }

  function openProviderActions(id) {
    actionProviderId = id;
    actionSelected = 0;
    screen = "provider-actions";
    draw();
  }

  function startUrlInput() {
    const provider = currentRawProvider();
    const defaultUrl = endpointDefault(provider);
    let currentUrl = defaultUrl;
    if (provider) {
      try {
        currentUrl = providerBaseUrl(provider, env) || defaultUrl;
      } catch {
        currentUrl = defaultUrl;
      }
    }
    inputDefault = defaultUrl;
    inputCurrent = currentUrl;
    // Entrada limpia: el actual y el default se muestran arriba como referencia.
    inputBuffer = "";
    inputError = "";
    screen = "input-url";
    draw();
  }

  function startTokenInput() {
    inputBuffer = "";
    inputError = "";
    screen = "input-token";
    draw();
  }

  function submitUrl() {
    let normalized;
    try {
      normalized = validateBaseUrl(inputBuffer, "endpoint");
    } catch (err) {
      inputError = errorText(err);
      draw();
      return;
    }
    try {
      const outcome = saveProviderUrl(actionProviderId, normalized, { env });
      providers = buildProviderViews(env);
      inputBuffer = "";
      inputError = "";
      showMessage("Endpoint guardado", [
        `URL: ${normalized}`,
        ...backendWarning(outcome),
      ]);
    } catch (err) {
      inputError = errorText(err);
      draw();
    }
  }

  function submitToken() {
    const token = inputBuffer.trim();
    if (!token) {
      // Enter en vacío cancela; borrar el token es cosa de "Eliminar credencial".
      inputBuffer = "";
      inputError = "";
      screen = "provider-actions";
      draw();
      return;
    }
    try {
      const outcome = saveProviderToken(actionProviderId, token, { env });
      inputBuffer = "";
      inputError = "";
      providers = buildProviderViews(env);
      showMessage("Token guardado", [
        "El token se guardó en el backend y no se muestra nunca.",
        ...backendWarning(outcome),
      ]);
    } catch (err) {
      // No limpiamos el buffer para permitir reintentar; el token no se imprime.
      inputError = errorText(err);
      draw();
    }
  }

  function smokeLines(result) {
    const data = result && typeof result === "object" ? result : {};
    const lines = [
      `Estado: ${data.ok ? "OK" : "FAIL"}`,
      `HTTP: ${data.status === undefined ? 0 : data.status}`,
      `Modelo: ${data.model || "(desconocido)"}`,
      `Latencia: ${Number.isFinite(data.latencyMs) ? data.latencyMs : 0} ms`,
    ];
    if (data.ok) {
      if (data.text) lines.push(`Texto: ${data.text}`);
      lines.push(`Tool use: ${data.toolUse ? "sí" : "no"}`);
      if (data.usage && typeof data.usage === "object") {
        lines.push(`Uso: ${JSON.stringify(data.usage)}`);
      }
      if (data.countTokens !== null && data.countTokens !== undefined) {
        lines.push(`count_tokens: ${data.countTokens}`);
      }
    } else {
      lines.push(`Error: ${data.error || "desconocido"}`);
    }
    return lines;
  }

  async function startConnectionTest() {
    if (done) return;
    const id = actionProviderId;
    const provider = currentRawProvider();
    busyTitle = "Probar conexión";
    busyMessage = "Probando conexión…";
    inputError = "";
    screen = "busy";
    draw();

    let result;
    try {
      if (!provider) throw new Error(`No se encontró el proveedor "${id}".`);
      result = await runSmokeTest(provider, effectiveMapping(id), { env });
    } catch (err) {
      if (done) return;
      showMessage("Resultado del smoke test", [`Error: ${errorText(err)}`]);
      return;
    }
    if (done) return;
    showMessage("Resultado del smoke test", smokeLines(result));
  }

  function confirmRemove() {
    try {
      const existed = removeCredential(actionProviderId);
      providers = buildProviderViews(env);
      if (existed) {
        showMessage("Credencial eliminada", [
          `Se eliminó la credencial de ${actionProviderId}.`,
        ]);
      } else {
        showMessage("Sin cambios", [
          `No había credencial guardada para ${actionProviderId}.`,
        ]);
      }
    } catch (err) {
      showMessage("Error", [
        "No se pudo eliminar la credencial.",
        errorText(err),
      ]);
    }
  }

  function handleKey(key) {
    if (done) return;

    if (key === "ctrl-c") {
      finish();
      return;
    }

    if (screen === "main") {
      if (key === "q" || key === "escape") {
        finish();
        return;
      }
      if (key === "up" || key === "down") {
        mainSelected = nextSelection(mainSelected, key === "up" ? -1 : 1, items.length);
        draw();
        return;
      }
      if (key === "enter") {
        const item = items[mainSelected];
        if (!item) return;
        if (item.id === "exit") {
          finish();
          return;
        }
        if (item.id === "providers" || item.id === "mappings") {
          screen = item.id;
          subSelected = 0;
          draw();
        }
      }
      return;
    }

    if (screen === "providers") {
      if (key === "q" || key === "escape") {
        screen = "main";
        draw();
        return;
      }
      if (key === "up" || key === "down") {
        subSelected = nextSelection(subSelected, key === "up" ? -1 : 1, currentLength());
        draw();
        return;
      }
      if (key === "enter") {
        if (subSelected >= providers.length) {
          screen = "main";
          draw();
          return;
        }
        const provider = providers[subSelected];
        if (provider) openProviderActions(provider.id);
      }
      return;
    }

    if (screen === "mappings") {
      if (key === "q" || key === "escape") {
        screen = "main";
        draw();
        return;
      }
      if (key === "up" || key === "down") {
        subSelected = nextSelection(subSelected, key === "up" ? -1 : 1, currentLength());
        draw();
        return;
      }
      if (key === "enter" && subSelected === currentLength() - 1) {
        screen = "main";
        draw();
      }
      return;
    }

    if (screen === "provider-actions") {
      const actions = providerActionItems();
      if (key === "q" || key === "escape") {
        screen = "providers";
        draw();
        return;
      }
      if (key === "up" || key === "down") {
        actionSelected = nextSelection(actionSelected, key === "up" ? -1 : 1, actions.length);
        draw();
        return;
      }
      if (key === "enter") {
        const action = actions[actionSelected];
        if (!action) return;
        if (action.id === "url") startUrlInput();
        else if (action.id === "token") startTokenInput();
        else if (action.id === "test") startConnectionTest();
        else if (action.id === "remove") {
          confirmSelected = 0;
          screen = "confirm-remove";
          draw();
        } else if (action.id === "back") {
          screen = "providers";
          draw();
        }
      }
      return;
    }

    if (isTextInput()) {
      if (key === "escape") {
        inputBuffer = "";
        inputError = "";
        screen = "provider-actions";
        draw();
        return;
      }
      if (key === "enter") {
        if (screen === "input-url" && !inputBuffer.trim()) {
          // Enter con la entrada vacía: cancelar sin cambiar nada.
          inputBuffer = "";
          inputError = "";
          screen = "provider-actions";
          draw();
          return;
        }
        if (screen === "input-url") submitUrl();
        else submitToken();
        return;
      }
      if (screen === "input-url" && key === "ctrl-d") {
        // Rellena el buffer con el endpoint del catálogo, sin guardar.
        inputBuffer = inputDefault;
        inputError = "";
        draw();
        return;
      }
      if (screen === "input-url" && key === "ctrl-a") {
        // Rellena el buffer con la URL efectiva actual, sin guardar.
        inputBuffer = inputCurrent;
        inputError = "";
        draw();
        return;
      }
      const next = applyTextKey(inputBuffer, key);
      if (next !== inputBuffer) {
        inputBuffer = next;
        inputError = "";
        draw();
      }
      return;
    }

    if (screen === "busy") {
      // Ignora las teclas mientras se espera; Ctrl+C ya se atendió arriba.
      return;
    }

    if (screen === "message") {
      if (key === "enter" || key === "q" || key === "escape") {
        screen = "provider-actions";
        draw();
      }
      return;
    }

    if (screen === "confirm-remove") {
      if (key === "q" || key === "escape") {
        screen = "provider-actions";
        draw();
        return;
      }
      if (key === "up" || key === "down") {
        confirmSelected = nextSelection(confirmSelected, key === "up" ? -1 : 1, 2);
        draw();
        return;
      }
      if (key === "enter") {
        if (confirmSelected === 0) confirmRemove();
        else {
          screen = "provider-actions";
          draw();
        }
      }
    }
  }

  function processPending() {
    while (!done && pending.length > 0) {
      if (pending[0] === "\x1b") {
        if (pending.length === 1) {
          // Puede ser Esc o el inicio de una flecha partida en dos chunks.
          escTimer = setTimeout(() => {
            escTimer = null;
            if (done) return;
            if (pending === "\x1b") {
              pending = "";
              handleKey("escape");
            }
          }, 40);
          return;
        }
        if (pending[1] === "[" || pending[1] === "O") {
          if (pending.length < 3) {
            escTimer = setTimeout(() => {
              escTimer = null;
              if (done) return;
              if (pending.length >= 3) {
                processPending();
              } else {
                // Secuencia incompleta: trátala como Esc.
                pending = "";
                handleKey("escape");
              }
            }, 40);
            return;
          }
          const code = pending[2];
          pending = pending.slice(3);
          if (code === "A") handleKey("up");
          else if (code === "B") handleKey("down");
          continue;
        }
        // ESC seguido de otra tecla: tratamos solo el Esc.
        pending = pending.slice(1);
        handleKey("escape");
        continue;
      }

      const char = pending[0];
      pending = pending.slice(1);
      const code = char.charCodeAt(0);

      if (char === "\x03") {
        handleKey("ctrl-c");
      } else if (char === "\x04") {
        handleKey("ctrl-d");
      } else if (char === "\x01") {
        handleKey("ctrl-a");
      } else if (char === "\r" || char === "\n") {
        handleKey("enter");
      } else if (char === "\x15") {
        handleKey("clear");
      } else if (char === "\x7f" || char === "\x08") {
        handleKey("backspace");
      } else if (isTextInput()) {
        // En las entradas de texto cualquier imprimible se añade al buffer
        // (incluidas q/k/j); los controles restantes se ignoran.
        if (code >= 0x20 && code !== 0x7f) handleKey(char);
      } else if (char === "q" || char === "Q") {
        handleKey("q");
      } else if (char === "k" || char === "K") {
        handleKey("up");
      } else if (char === "j" || char === "J") {
        handleKey("down");
      }
    }
  }

  function onData(chunk) {
    if (done) return;
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    pending += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    processPending();
  }

  function onSigint() {
    finish();
  }

  let resolveRun = () => {};
  const finished = new Promise((resolve) => {
    resolveRun = resolve;
  });

  try {
    output.write(`${ESC}?1049h${ESC}?25l`);
    if (typeof input.setRawMode === "function") input.setRawMode(true);
    if (typeof input.resume === "function") input.resume();
    if (typeof input.on === "function") input.on("data", onData);
    process.on("SIGINT", onSigint);
    draw();
    await finished;
  } catch (err) {
    cleanup();
    throw err;
  } finally {
    cleanup();
  }
}
