import fs from "node:fs";
import { fileURLToPath } from "node:url";

import {
  ALIASES,
  credentialStatus,
  effectiveMapping,
  loadBuiltinMappings,
  loadCatalog,
  loadUserMappings,
  providerBaseUrl,
  resetUserMapping,
  saveUserMapping,
  validateBaseUrl,
} from "./config.mjs";
import { fetchModels, searchModels } from "./models.mjs";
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
const HINT_MAPPING = "Enter guardar · Ctrl+A actual · Ctrl+D integrado · Esc cancelar";
const PICKER_WINDOW = 12;
const PICKER_MANUAL = "«Escribir modelo manualmente…»";
const PICKER_FOOTER =
  "Escribir filtra · ↑/↓ · Enter · Ctrl+U limpiar · Ctrl+R refrescar · Esc";
const PICKER_FALLBACK = "No se pudieron cargar los modelos; escribe el ID manualmente";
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

/**
 * Pantalla de mapeos por proveedor. Enter abre la edición del mapeo; `Volver`
 * es la última fila. Los proveedores con overrides de usuario se marcan con
 * `*`.
 */
export function renderMappings({ providers = [], selected = 0, width, color = false } = {}) {
  const list = Array.isArray(providers) ? providers : [];
  const index = nextSelection(selected, 0, list.length + 1);
  const lines = [
    paint(ANSI.bold, "Mapeos de modelos", color),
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
    const overrides =
      provider.overrides && typeof provider.overrides === "object"
        ? provider.overrides
        : {};
    const hasOverrides = Object.keys(overrides).length > 0;
    const pairs = ALIASES.map((alias) => `${alias}=${mapping[alias] || "-"}`).join(" ");
    const mark = hasOverrides ? " *" : "";
    const head = `${i === index ? ">" : " "} ${label} (${id})${mark}`;
    lines.push(blockLine(`${head}\n    ${pairs}`, i === index, color));
  });

  const backSelected = index === list.length;
  lines.push(menuLine(BACK_LABEL, backSelected, color));
  lines.push("", paint(ANSI.dim, "* = override de usuario", color));
  lines.push(paint(ANSI.dim, FOOTER_SUB, color));
  return `${lines.join("\n")}\n`;
}

/** Acciones de la pantalla de un mapeo. El índice va tras los alias. */
function mappingActionItems() {
  return [
    { id: "verify", label: "Verificar mapeo" },
    { id: "reset", label: "Restaurar defaults" },
    { id: "back", label: BACK_LABEL },
  ];
}

function normalizedAliasMap(mapping) {
  const out = {};
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) return out;
  for (const alias of ALIASES) {
    const value = mapping[alias];
    if (typeof value === "string" && value.trim()) out[alias] = value.trim();
  }
  return out;
}

/**
 * Filas de un mapeo: un alias por fila con su modelo efectivo y su origen
 * (`usuario`, `integrado` o `-`). Función pura respecto de la vista: lee los
 * mapeos en cada llamada.
 */
export function mappingAliasRows(providerId) {
  const id = String(providerId ?? "").trim();
  const user = normalizedAliasMap(loadUserMappings()[id]);
  const builtin = normalizedAliasMap(loadBuiltinMappings()[id]);
  return ALIASES.map((alias) => {
    if (user[alias]) return { alias, model: user[alias], origin: "usuario" };
    if (builtin[alias]) return { alias, model: builtin[alias], origin: "integrado" };
    return { alias, model: "-", origin: "-" };
  });
}

/**
 * Pantalla de edición de un mapeo. Muestra una fila por alias y después las
 * acciones (`Verificar mapeo`, `Restaurar defaults`, `Volver`).
 */
export function renderMappingAliases({
  provider,
  aliases,
  selected = 0,
  width,
  color = false,
} = {}) {
  const info = provider && typeof provider === "object" ? provider : {};
  const id = info.id || "(sin id)";
  const label = info.label || id;
  const rows = Array.isArray(aliases) ? aliases : mappingAliasRows(id);
  const actions = mappingActionItems();
  const index = nextSelection(selected, 0, rows.length + actions.length);

  const lines = [
    paint(ANSI.bold, `Mapeo de ${label}`, color),
    paint(ANSI.dim, rule(width), color),
    "",
  ];

  rows.forEach((row, i) => {
    const alias = String(row && row.alias ? row.alias : "-");
    const model = String(row && row.model ? row.model : "-");
    const origin = String(row && row.origin ? row.origin : "-");
    const text = `${alias.padEnd(7)} ${model}  ${origin}`;
    lines.push(menuLine(text, i === index, color));
  });

  actions.forEach((action, i) => {
    lines.push(menuLine(action.label, rows.length + i === index, color));
  });

  lines.push("", paint(ANSI.dim, FOOTER_SUB, color));
  return `${lines.join("\n")}\n`;
}

/** Filtra modelos por id o nombre (sin distinguir mayúsculas). */
export function filterModels(models, filter) {
  return searchModels(Array.isArray(models) ? models : [], filter);
}

/**
 * Ventana visible de una lista. Mantiene la selección centrada cuando es
 * posible y se desplaza en los extremos. Devuelve `{ start, end, items }`.
 */
export function windowSlice(items, selected, size = PICKER_WINDOW) {
  const list = Array.isArray(items) ? items : [];
  const count = Math.max(1, Math.floor(Number(size) || PICKER_WINDOW));
  const sel = Math.min(
    Math.max(Math.trunc(Number(selected) || 0), 0),
    Math.max(0, list.length - 1)
  );
  if (list.length <= count) {
    return { start: 0, end: list.length, items: list.slice() };
  }
  let start = sel - Math.floor(count / 2);
  start = Math.max(0, Math.min(start, list.length - count));
  return { start, end: start + count, items: list.slice(start, start + count) };
}

function displayLength(text) {
  return Array.from(String(text ?? "")).length;
}

/** Rellena/trunca una celda a un ancho fijo de caracteres visibles. */
function padCell(text, width) {
  const chars = Array.from(String(text ?? ""));
  if (chars.length > width) {
    if (width <= 0) return "";
    return `${chars.slice(0, width - 1).join("")}…`;
  }
  return `${chars.join("")}${" ".repeat(width - chars.length)}`;
}

function modelIdOf(model) {
  if (typeof model === "string") return model;
  return model && typeof model.id === "string" ? model.id : "";
}

/** Token compacto: 1000000 -> 1M, 384000 -> 384K, 8192 -> 8K. */
function formatTokens(value) {
  if (value === null || value === undefined || value === "") return "-";
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return "?";
  if (number >= 1e6) return `${Math.round(number / 1e6)}M`;
  if (number >= 1e3) return `${Math.round(number / 1e3)}K`;
  return String(Math.round(number));
}

function formatContextOutput(model) {
  if (!model || typeof model !== "object") return "-/-";
  return `${formatTokens(model.context)}/${formatTokens(model.output)}`;
}

function toolsLabel(value) {
  if (value === true) return "sí";
  if (value === false) return "no";
  return "?";
}

/**
 * Selector de modelos del proveedor para un alias, en tabla de ancho fijo.
 * La lista se filtra por `filter`, se muestra en una ventana de ~12 filas y
 * termina con la fila manual «Escribir modelo manualmente…».
 * Marcadores: `*` en el modelo actual del alias y `+` en el integrado.
 */
export function renderModelPicker({
  provider,
  alias,
  models = [],
  filter = "",
  selected = 0,
  currentModel,
  builtinModel,
  width,
  color = false,
  size = PICKER_WINDOW,
} = {}) {
  const info = provider && typeof provider === "object" ? provider : {};
  const id = info.id || "(sin id)";
  const label = info.label || id;
  const list = Array.isArray(models) ? models : [];
  const filtered = filterModels(list, filter);
  const manualIndex = filtered.length;
  const index = nextSelection(selected, 0, manualIndex + 1);
  const modelIndex = filtered.length > 0 ? Math.min(index, filtered.length - 1) : 0;
  const window = windowSlice(filtered, modelIndex, size);

  // Anchos calculados sobre la lista completa para que el filtrado no mueva
  // las columnas. Los IDs largos se truncan solo al dibujar.
  const maxId = list.reduce(
    (max, model) => Math.max(max, displayLength(modelIdOf(model))),
    6
  );
  const idWidth = Math.min(38, Math.max(24, maxId));
  const maxCtx = list.reduce(
    (max, model) => Math.max(max, displayLength(formatContextOutput(model))),
    7
  );
  const ctxWidth = Math.min(12, Math.max(7, maxCtx));
  const toolsWidth = 5;

  const tableHeader = `${" "}  ${"M"}  ${padCell("MODELO", idWidth)}  ${padCell(
    "CTX/OUT",
    ctxWidth
  )}  ${padCell("TOOLS", toolsWidth)}`;
  const rowText = (rowSelected, mark, modelId, ctxOut, tools) =>
    `${rowSelected ? ">" : " "}  ${mark || " "}  ${padCell(
      modelId,
      idWidth
    )}  ${padCell(ctxOut, ctxWidth)}  ${padCell(tools, toolsWidth)}`;

  const status =
    filtered.length > 0
      ? `${filtered.length} modelos · ${window.start + 1}–${window.end} de ${filtered.length}`
      : "0 modelos";
  const filterLine = `Filtro: ${filter ? filter : "(todos)"}`;

  const lines = [
    paint(ANSI.bold, `Modelos de ${label} · ${alias || "-"}`, color),
    filterLine,
    paint(ANSI.dim, status, color),
    paint(ANSI.dim, rule(width), color),
    paint(ANSI.dim, tableHeader, color),
  ];

  if (filtered.length === 0) {
    lines.push(filter ? `Sin resultados para "${filter}"` : "Sin modelos");
  } else {
    window.items.forEach((model, i) => {
      const absolute = window.start + i;
      const modelId = modelIdOf(model);
      if (!modelId) return;
      const current = currentModel && modelId === currentModel;
      const builtin = builtinModel && modelId === builtinModel;
      const mark = current ? "*" : builtin ? "+" : " ";
      lines.push(
        blockLine(
          rowText(
            absolute === index,
            mark,
            modelId,
            formatContextOutput(model),
            toolsLabel(model && typeof model === "object" ? model.tools : undefined)
          ),
          absolute === index,
          color
        )
      );
    });
  }

  const manualRow = `${index === manualIndex ? ">" : " "}  ${" "}  ${PICKER_MANUAL}`;
  lines.push(blockLine(manualRow, index === manualIndex, color));
  lines.push(paint(ANSI.dim, rule(width), color));
  lines.push(paint(ANSI.dim, PICKER_FOOTER, color));
  return `${lines.join("\n")}\n`;
}

/**
 * Compara un mapeo con el listado remoto de modelos.
 * Devuelve { total, checked, missing, ok }; `missing` es una lista de
 * `{ alias, model }`. No lanza: acepta modelos como strings u objetos con id.
 */
export function evaluateMapping(models, mapping) {
  const list = Array.isArray(models) ? models : [];
  const ids = new Set();
  for (const model of list) {
    const id = typeof model === "string" ? model : model && model.id;
    if (typeof id === "string" && id.trim()) ids.add(id.trim());
  }
  const entries = ALIASES.map((alias) => [
    alias,
    mapping && typeof mapping[alias] === "string" ? mapping[alias].trim() : "",
  ]).filter(([, model]) => model);
  const missing = entries
    .filter(([, model]) => !ids.has(model))
    .map(([alias, model]) => ({ alias, model }));
  return {
    total: list.length,
    checked: entries.length,
    missing,
    ok: missing.length === 0,
  };
}

/**
 * Guarda un override de usuario para un alias. Valida el modelo (no vacío, sin
 * espacios) y delega en `saveUserMapping`, que conoce los alias válidos.
 */
export function saveMappingAlias(providerId, alias, model, { env = process.env } = {}) {
  const value = typeof model === "string" ? model.trim() : "";
  if (!value) {
    throw new Error("El modelo no puede estar vacío.");
  }
  if (/\s/.test(value)) {
    throw new Error(`El modelo no puede contener espacios: "${value}".`);
  }
  saveUserMapping(providerId, { [alias]: value });
  return { providerId: String(providerId ?? "").trim(), alias, model: value, origin: "usuario" };
}

/** Restaura los mapeos integrados de un proveedor (borra sus overrides). */
export function resetMappings(providerId) {
  return resetUserMapping(providerId);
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
  defaultLabel = "Por defecto",
  currentLabel = "Actual",
  currentSuffix,
  infoLines,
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
  const info = Array.isArray(infoLines) ? infoLines : [];
  let marker = "";
  if (currentSuffix !== undefined && currentSuffix !== null) {
    // Sufijo explícito (por ejemplo `(usuario)` en el mapeo).
    marker = String(currentSuffix);
  } else if (hasDefault && hasCurrent && String(currentValue).trim()) {
    marker = sameEndpoint(currentValue, defaultValue)
      ? " (por defecto)"
      : " (personalizada)";
  }

  const lines = [
    paint(ANSI.bold, title || "Entrada", color),
    paint(ANSI.dim, rule(width), color),
    "",
  ];
  for (const line of info) lines.push(String(line));
  if (hasDefault) lines.push(`${defaultLabel}: ${defaultText}`);
  if (hasCurrent) lines.push(`${currentLabel}: ${currentText}${marker}`);
  if (info.length > 0 || hasDefault || hasCurrent) lines.push("");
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

/** Confirmación de restauración de los mapeos integrados de un proveedor. */
function renderConfirmResetMapping({ provider, selected = 0, width, color = false } = {}) {
  const info = provider && typeof provider === "object" ? provider : {};
  const id = info.id || "(sin id)";
  const options = ["Restaurar", "Cancelar"];
  const index = nextSelection(selected, 0, options.length);
  const lines = [
    paint(ANSI.bold, "Restaurar mapeos", color),
    paint(ANSI.dim, rule(width), color),
    "",
    `¿Restaurar los mapeos integrados de ${id}?`,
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

/**
 * Versión con mapeo efectivo, overrides de usuario y valores integrados ya
 * resueltos (se reconstruye tras guardar o restaurar un mapeo).
 */
function buildMappingViews() {
  const userMappings = loadUserMappings();
  const builtinMappings = loadBuiltinMappings();
  return loadCatalog().map((provider) => {
    const overrides = normalizedAliasMap(userMappings[provider.id]);
    const builtin = normalizedAliasMap(builtinMappings[provider.id]);
    return {
      id: provider.id,
      label: provider.label,
      mapping: { ...builtin, ...overrides },
      overrides,
      builtin,
    };
  });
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
  let mappingProviders = buildMappingViews();

  const width = typeof output.columns === "number" && output.columns > 0 ? output.columns : 80;
  const color = env ? env.NO_COLOR === undefined : process.env.NO_COLOR === undefined;

  let screen = "main";
  let mainSelected = 0;
  let subSelected = 0;
  let actionSelected = 0;
  let actionProviderId = null;
  let mappingProviderId = null;
  let mappingSelected = 0;
  let mappingAlias = null;
  let mappingBuiltin = "";
  let mappingCurrent = "-";
  let mappingOrigin = "-";
  let mappingModels = [];
  let mappingFilter = "";
  let mappingPickSelected = 0;
  let mappingNotice = "";
  let inputBuffer = "";
  let inputError = "";
  let inputDefault = "";
  let inputCurrent = "";
  let messageTitle = "";
  let messageLines = [];
  let messageReturn = "provider-actions";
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

  function currentMappingView() {
    return mappingProviders.find((provider) => provider.id === mappingProviderId) || null;
  }

  function currentMappingRawProvider() {
    return catalogProviders.find((provider) => provider.id === mappingProviderId) || null;
  }

  function isTextInput() {
    return (
      screen === "input-url" ||
      screen === "input-token" ||
      screen === "input-mapping"
    );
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
    } else if (screen === "mapping-aliases") {
      const provider = currentMappingView() || { id: mappingProviderId };
      text = renderMappingAliases({
        provider,
        aliases: mappingAliasRows(mappingProviderId),
        selected: mappingSelected,
        width,
        color,
      });
    } else if (screen === "input-mapping") {
      const provider = currentMappingView() || { id: mappingProviderId };
      text = renderTextInput({
        title: `Modelo para ${mappingAlias}`,
        value: inputBuffer,
        hidden: false,
        cursor: true,
        error: inputError,
        defaultValue: mappingBuiltin || "-",
        currentValue: mappingCurrent,
        defaultLabel: "Integrado",
        currentSuffix: ` (${mappingOrigin})`,
        infoLines: [
          ...(mappingNotice ? [`Aviso: ${mappingNotice}`] : []),
          `Proveedor: ${provider.label || provider.id || mappingProviderId}`,
        ],
        hint: HINT_MAPPING,
        width,
        color,
      });
    } else if (screen === "pick-mapping") {
      const provider = currentMappingView() || { id: mappingProviderId };
      text = renderModelPicker({
        provider,
        alias: mappingAlias,
        models: mappingModels,
        filter: mappingFilter,
        selected: mappingPickSelected,
        currentModel: mappingCurrent,
        builtinModel: mappingBuiltin,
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
    } else if (screen === "confirm-reset-mapping") {
      text = renderConfirmResetMapping({
        provider: currentMappingView() || { id: mappingProviderId },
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

  function showMessage(title, lines, returnScreen = "provider-actions") {
    messageTitle = title;
    messageLines = Array.isArray(lines) ? lines : [String(lines)];
    messageReturn = returnScreen;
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

  function openMappingAliases(id) {
    mappingProviderId = id;
    mappingSelected = 0;
    screen = "mapping-aliases";
    draw();
  }

  function mappingProviderLabel() {
    const view = currentMappingView();
    return (view && (view.label || view.id)) || mappingProviderId || "(sin id)";
  }

  /** Resuelve el contexto del alias (integrado/actual/origen) para editarlo. */
  function setMappingContext(alias) {
    const provider = currentMappingView();
    const overrides =
      provider && provider.overrides && typeof provider.overrides === "object"
        ? provider.overrides
        : {};
    const builtinMap =
      provider && provider.builtin && typeof provider.builtin === "object"
        ? provider.builtin
        : {};
    const mapping =
      provider && provider.mapping && typeof provider.mapping === "object"
        ? provider.mapping
        : {};
    const builtin = typeof builtinMap[alias] === "string" ? builtinMap[alias] : "";
    const effective = typeof mapping[alias] === "string" ? mapping[alias] : "";
    mappingAlias = alias;
    mappingBuiltin = builtin;
    mappingCurrent = effective || "-";
    mappingOrigin = overrides[alias] ? "usuario" : builtin ? "integrado" : "-";
  }

  function startMappingInput(alias, notice = "") {
    setMappingContext(alias);
    mappingNotice = notice || "";
    // Entrada limpia: los valores actual e integrado se muestran arriba.
    inputBuffer = "";
    inputError = "";
    screen = "input-mapping";
    draw();
  }

  async function startMappingPicker(alias) {
    if (done) return;
    setMappingContext(alias);
    mappingNotice = "";
    mappingModels = [];
    mappingFilter = "";
    mappingPickSelected = 0;
    busyTitle = "Modelos del proveedor";
    busyMessage = `Cargando modelos de ${mappingProviderLabel()}…`;
    inputError = "";
    screen = "busy";
    draw();

    const provider = currentMappingRawProvider();
    try {
      if (!provider) throw new Error(`No se encontró el proveedor "${mappingProviderId}".`);
      const result = await fetchModels(provider, { refresh: false, env });
      if (done) return;
      const models = Array.isArray(result.models) ? result.models : [];
      if (models.length === 0) {
        startMappingInput(alias, PICKER_FALLBACK);
        return;
      }
      mappingModels = models;
      const index = models.findIndex((model) => model && model.id === mappingCurrent);
      mappingPickSelected = index >= 0 ? index : 0;
      screen = "pick-mapping";
      draw();
    } catch {
      if (done) return;
      startMappingInput(alias, PICKER_FALLBACK);
    }
  }

  async function startMappingRefresh() {
    if (done) return;
    const provider = currentMappingRawProvider();
    const before = filterModels(mappingModels, mappingFilter);
    const wasManual = mappingPickSelected >= before.length;
    const selectedId =
      !wasManual && before[mappingPickSelected] ? before[mappingPickSelected].id : "";
    busyTitle = "Modelos del proveedor";
    busyMessage = `Actualizando modelos de ${mappingProviderLabel()}…`;
    screen = "busy";
    draw();

    try {
      if (!provider) throw new Error(`No se encontró el proveedor "${mappingProviderId}".`);
      const result = await fetchModels(provider, { refresh: true, env });
      if (done) return;
      const models = Array.isArray(result.models) ? result.models : [];
      if (models.length === 0) throw new Error("El proveedor no devolvió modelos.");
      mappingModels = models;
      const after = filterModels(models, mappingFilter);
      if (wasManual) {
        mappingPickSelected = after.length;
      } else {
        const index = selectedId
          ? after.findIndex((model) => model && model.id === selectedId)
          : -1;
        mappingPickSelected = index >= 0 ? index : 0;
      }
      screen = "pick-mapping";
      draw();
    } catch (err) {
      if (done) return;
      showMessage(
        "No se pudieron actualizar los modelos",
        [errorText(err), "Se mantiene la lista anterior."],
        "pick-mapping"
      );
    }
  }

  function savePickedMapping(modelId) {
    try {
      saveMappingAlias(mappingProviderId, mappingAlias, modelId, { env });
      mappingProviders = buildMappingViews();
      inputBuffer = "";
      inputError = "";
      showMessage(
        "Mapeo guardado",
        [`Alias: ${mappingAlias}`, `Modelo: ${modelId}`, "Origen: usuario"],
        "mapping-aliases"
      );
    } catch (err) {
      showMessage("Error", [errorText(err)], "pick-mapping");
    }
  }

  function submitMappingAlias() {
    const model = inputBuffer.trim();
    if (!model) {
      // Enter en vacío cancela; se gestiona en el manejador de teclas.
      return;
    }
    try {
      saveMappingAlias(mappingProviderId, mappingAlias, model, { env });
      mappingProviders = buildMappingViews();
      inputBuffer = "";
      inputError = "";
      showMessage(
        "Mapeo guardado",
        [`Alias: ${mappingAlias}`, `Modelo: ${model}`, "Origen: usuario"],
        "mapping-aliases"
      );
    } catch (err) {
      // Se mantiene el buffer para reintentar.
      inputError = errorText(err);
      draw();
    }
  }

  async function startMappingVerify() {
    if (done) return;
    const id = mappingProviderId;
    const provider = currentMappingRawProvider();
    busyTitle = "Verificar mapeo";
    busyMessage = "Verificando mapeo…";
    inputError = "";
    screen = "busy";
    draw();

    let result;
    try {
      if (!provider) throw new Error(`No se encontró el proveedor "${id}".`);
      result = await fetchModels(provider, { refresh: false, env });
    } catch (err) {
      if (done) return;
      showMessage(
        "Verificación de mapeo",
        [
          `Error: ${errorText(err)}`,
          "Revisa el endpoint y el token del proveedor.",
        ],
        "mapping-aliases"
      );
      return;
    }
    if (done) return;

    const evaluation = evaluateMapping(result.models, effectiveMapping(id));
    const lines = [`Verificación: ${evaluation.total} modelos`];
    if (evaluation.ok) {
      lines.push("OK: todos los alias existen");
    } else {
      lines.push(
        `Faltan: ${evaluation.missing
          .map((entry) => `${entry.alias}=${entry.model}`)
          .join(", ")}`
      );
    }
    lines.push("Nota: el proveedor puede aceptar un ID que no aparezca en el listado.");
    showMessage("Verificación de mapeo", lines, "mapping-aliases");
  }

  function resetMapping() {
    const id = mappingProviderId;
    try {
      const removed = resetMappings(id);
      mappingProviders = buildMappingViews();
      if (removed) {
        showMessage(
          "Mapeos restaurados",
          [`Se restauraron los mapeos integrados de ${id}.`],
          "mapping-aliases"
        );
      } else {
        showMessage(
          "Sin overrides",
          [`${id} no tenía overrides de usuario.`],
          "mapping-aliases"
        );
      }
    } catch (err) {
      showMessage(
        "Error",
        ["No se pudieron restaurar los mapeos.", errorText(err)],
        "mapping-aliases"
      );
    }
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
      if (key === "enter") {
        if (subSelected >= mappingProviders.length) {
          screen = "main";
          draw();
          return;
        }
        const provider = mappingProviders[subSelected];
        if (provider) openMappingAliases(provider.id);
      }
      return;
    }

    if (screen === "mapping-aliases") {
      const aliases = mappingAliasRows(mappingProviderId);
      const actions = mappingActionItems();
      if (key === "q" || key === "escape") {
        screen = "mappings";
        draw();
        return;
      }
      if (key === "up" || key === "down") {
        mappingSelected = nextSelection(
          mappingSelected,
          key === "up" ? -1 : 1,
          aliases.length + actions.length
        );
        draw();
        return;
      }
      if (key === "enter") {
        if (mappingSelected < aliases.length) {
          const row = aliases[mappingSelected];
          if (row) startMappingPicker(row.alias);
          return;
        }
        const action = actions[mappingSelected - aliases.length];
        if (!action) return;
        if (action.id === "verify") {
          startMappingVerify();
        } else if (action.id === "reset") {
          confirmSelected = 0;
          screen = "confirm-reset-mapping";
          draw();
        } else if (action.id === "back") {
          screen = "mappings";
          draw();
        }
      }
      return;
    }

    if (screen === "pick-mapping") {
      const list = filterModels(mappingModels, mappingFilter);
      const total = list.length + 1; // + fila manual
      if (key === "escape") {
        screen = "mapping-aliases";
        draw();
        return;
      }
      if (key === "up" || key === "down") {
        mappingPickSelected = nextSelection(
          mappingPickSelected,
          key === "up" ? -1 : 1,
          total
        );
        draw();
        return;
      }
      if (key === "ctrl-p" || key === "ctrl-n") {
        mappingPickSelected = nextSelection(
          mappingPickSelected,
          key === "ctrl-p" ? -1 : 1,
          total
        );
        draw();
        return;
      }
      if (key === "backspace") {
        const next = applyTextKey(mappingFilter, "backspace");
        if (next !== mappingFilter) {
          mappingFilter = next;
          mappingPickSelected = 0;
          draw();
        }
        return;
      }
      if (key === "clear") {
        if (mappingFilter) {
          mappingFilter = "";
          mappingPickSelected = 0;
          draw();
        }
        return;
      }
      if (key === "ctrl-r") {
        startMappingRefresh();
        return;
      }
      if (key === "enter") {
        if (mappingPickSelected < list.length) {
          const model = list[mappingPickSelected];
          if (model && typeof model.id === "string" && model.id) {
            savePickedMapping(model.id);
          }
        } else {
          // Fila manual: última de la lista.
          startMappingInput(mappingAlias);
        }
        return;
      }
      if (typeof key === "string" && key.length === 1) {
        // Todas las letras (q, j, k, m, r...) van al filtro.
        const next = applyTextKey(mappingFilter, key);
        if (next !== mappingFilter) {
          mappingFilter = next;
          mappingPickSelected = 0;
          draw();
        }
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
      const cancelScreen =
        screen === "input-mapping" ? "mapping-aliases" : "provider-actions";
      if (key === "escape") {
        inputBuffer = "";
        inputError = "";
        screen = cancelScreen;
        draw();
        return;
      }
      if (key === "enter") {
        if (!inputBuffer.trim()) {
          // Enter con la entrada vacía: cancelar sin cambiar nada.
          inputBuffer = "";
          inputError = "";
          screen = cancelScreen;
          draw();
          return;
        }
        if (screen === "input-mapping") submitMappingAlias();
        else if (screen === "input-url") submitUrl();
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
      if (screen === "input-mapping" && key === "ctrl-d") {
        // Rellena el buffer con el modelo integrado, sin guardar.
        inputBuffer = mappingBuiltin || "";
        inputError = "";
        draw();
        return;
      }
      if (screen === "input-mapping" && key === "ctrl-a") {
        // Rellena el buffer con el modelo efectivo actual, sin guardar.
        inputBuffer = mappingCurrent === "-" ? "" : mappingCurrent;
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
        screen = messageReturn;
        draw();
      }
      return;
    }

    if (screen === "confirm-reset-mapping") {
      if (key === "q" || key === "escape") {
        screen = "mapping-aliases";
        draw();
        return;
      }
      if (key === "up" || key === "down") {
        confirmSelected = nextSelection(confirmSelected, key === "up" ? -1 : 1, 2);
        draw();
        return;
      }
      if (key === "enter") {
        if (confirmSelected === 0) resetMapping();
        else {
          screen = "mapping-aliases";
          draw();
        }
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
      } else if (char === "\x12") {
        handleKey("ctrl-r");
      } else if (char === "\x0e") {
        handleKey("ctrl-n");
      } else if (char === "\x10") {
        handleKey("ctrl-p");
      } else if (char === "\x7f" || char === "\x08") {
        handleKey("backspace");
      } else if (screen === "pick-mapping") {
        // En el selector todas las letras van al filtro (incluidas q/j/k/m).
        if (code >= 0x20 && code !== 0x7f) handleKey(char);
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
