import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import {
  BRAND,
  mainMenuItems,
  nextSelection,
  renderMain,
  renderProviders,
  renderMappings,
  renderMappingAliases,
  renderModelPicker,
  filterModels,
  windowSlice,
  renderProviderActions,
  renderTextInput,
  renderMessage,
  renderBusy,
  renderConfirmRemove,
  applyTextKey,
  mappingAliasRows,
  evaluateMapping,
  saveMappingAlias,
  resetMappings,
  saveProviderUrl,
  saveProviderToken,
  runSetupTui,
} from "../scripts/lib/tui.mjs";
import { effectiveMapping, loadUserMappings } from "../scripts/lib/config.mjs";
import {
  getCredentialMeta,
  getCredentialToken,
  removeCredential,
} from "../scripts/lib/secrets.mjs";

/**
 * Aísla cada test de credenciales: CCP_HOME temporal y backend de archivo.
 * Nunca se llama al Keychain/secret-tool/DPAPI reales.
 */
function withStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-tui-"));
  const previousHome = process.env.CCP_HOME;
  const previousBackend = process.env.CCP_SECRET_BACKEND;
  process.env.CCP_HOME = dir;
  process.env.CCP_SECRET_BACKEND = "file";
  t.after(() => {
    if (previousHome === undefined) delete process.env.CCP_HOME;
    else process.env.CCP_HOME = previousHome;
    if (previousBackend === undefined) delete process.env.CCP_SECRET_BACKEND;
    else process.env.CCP_SECRET_BACKEND = previousBackend;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("BRAND y menú principal", () => {
  assert.equal(BRAND, "Claude Code Providers");
  const labels = mainMenuItems().map((item) => item.label);
  assert.deepEqual(labels, ["Providers", "Mappings", "Salir"]);
});

test("renderMain incluye marca, subtítulo, opciones y marcador de selección", () => {
  const output = renderMain({ selected: 0, version: "9.9.9", width: 60, color: false });
  assert.ok(output.includes("Claude Code Providers"));
  assert.ok(output.includes("ccp setup · v9.9.9"));
  assert.ok(output.includes("Providers"));
  assert.ok(output.includes("Mappings"));
  assert.ok(output.includes("Salir"));
  assert.ok(output.includes("↑/↓ mover · Enter seleccionar · q salir"));

  const lines = output.split("\n");
  assert.ok(
    lines.some((line) => line === "> Providers"),
    "la fila seleccionada lleva >"
  );
  assert.ok(
    lines.some((line) => line === "  Mappings"),
    "el resto no lleva marcador"
  );
});

test("renderMain mueve el marcador con selected", () => {
  const output = renderMain({ selected: 1, version: "1.0.0", width: 40, color: false });
  const mappingsLine = output
    .split("\n")
    .find((line) => line.includes("Mappings"));
  assert.ok(mappingsLine.startsWith("> "));
});

test("nextSelection hace wrap en ambos sentidos", () => {
  assert.equal(nextSelection(0, 1, 3), 1);
  assert.equal(nextSelection(2, 1, 3), 0);
  assert.equal(nextSelection(0, -1, 3), 2);
  assert.equal(nextSelection(1, 0, 3), 1);
  assert.equal(nextSelection(0, 1, 0), 0);
});

test("renderProviders muestra ids, estado y token de origen", () => {
  const providers = [
    {
      id: "alpha",
      label: "Alpha",
      baseUrl: "https://alpha.example/anthropic",
      mark: "✓",
      source: "macOS Keychain",
    },
    {
      id: "beta",
      label: "Beta",
      baseUrl: "https://beta.example/anthropic",
      mark: "○",
      source: "ausente",
    },
    {
      id: "gamma",
      label: "Gamma",
      baseUrl: "https://gamma.example/anthropic",
      mark: "env",
      source: "env (GAMMA_API_KEY)",
    },
  ];
  const output = renderProviders({ providers, selected: 0, width: 70, color: false });
  assert.ok(output.includes("alpha"));
  assert.ok(output.includes("beta"));
  assert.ok(output.includes("gamma"));
  assert.ok(output.includes("✓"));
  assert.ok(output.includes("○"));
  assert.ok(output.includes("parcial") || output.includes("env"));
  assert.ok(output.includes("macOS Keychain"));
  assert.ok(output.includes("Volver"));
  assert.ok(output.includes("Proveedores"));
});

test("renderMappings muestra alias=modelo por proveedor", () => {
  const providers = [
    {
      id: "alpha",
      label: "Alpha",
      mapping: {
        opus: "model-opus",
        sonnet: "model-sonnet",
        haiku: "model-haiku",
        fable: "model-fable",
      },
    },
  ];
  const output = renderMappings({ providers, selected: 0, width: 80, color: false });
  assert.ok(output.includes("opus=model-opus"));
  assert.ok(output.includes("sonnet=model-sonnet"));
  assert.ok(output.includes("haiku=model-haiku"));
  assert.ok(output.includes("fable=model-fable"));
  assert.ok(output.includes("Volver"));
  assert.ok(output.includes("Mapeos de modelos"));
});

test("renderMappings usa effectiveMapping si no recibe mapping", (t) => {
  withStore(t);
  const output = renderMappings({
    providers: [{ id: "opencode-go", label: "OpenCode Go" }],
    selected: 0,
    width: 80,
    color: false,
  });
  assert.ok(output.includes("opus="));
  assert.ok(output.includes("glm-5.4"));
});

test("renderProviderActions incluye id, URL, estado y acciones", () => {
  const output = renderProviderActions({
    provider: {
      id: "alpha",
      label: "Alpha",
      baseUrl: "https://alpha.example/anthropic",
      mark: "✓",
      source: "macOS Keychain",
    },
    selected: 0,
    width: 70,
    color: false,
  });
  assert.ok(output.includes("Acciones del proveedor"));
  assert.ok(output.includes("Alpha (alpha)"));
  assert.ok(output.includes("https://alpha.example/anthropic"));
  assert.ok(output.includes("✓"));
  assert.ok(output.includes("macOS Keychain"));
  for (const label of [
    "Configurar endpoint (URL)",
    "Configurar token",
    "Probar conexión",
    "Eliminar credencial",
    "Volver",
  ]) {
    assert.ok(output.includes(label), `falta la acción "${label}"`);
  }
  const first = output.split("\n").find((line) => line.includes("Configurar endpoint"));
  assert.ok(first.startsWith("> "), "la acción seleccionada lleva >");
});

test("renderTextInput visible muestra valor, cursor y pista", () => {
  const output = renderTextInput({
    title: "Configurar endpoint (URL)",
    value: "https://alpha.example/anthropic",
    hidden: false,
    cursor: true,
    width: 70,
    color: false,
  });
  assert.ok(output.includes("Configurar endpoint (URL)"));
  assert.ok(output.includes("https://alpha.example/anthropic▌"));
  assert.ok(output.includes("Enter guardar · Esc cancelar"));
  assert.ok(!output.includes("Error:"));
});

test("renderTextInput de URL muestra endpoint por defecto y marca (por defecto)", () => {
  const endpoint = "https://opencode.ai/inference/go/anthropic";
  const output = renderTextInput({
    title: "Endpoint de OpenCode Go",
    value: endpoint,
    hidden: false,
    cursor: true,
    defaultValue: endpoint,
    currentValue: endpoint,
    width: 70,
    color: false,
  });
  assert.ok(output.includes("Endpoint de OpenCode Go"));
  assert.ok(output.includes(`Por defecto: ${endpoint}`));
  assert.ok(output.includes(`Actual: ${endpoint} (por defecto)`));
  assert.ok(output.includes("Ctrl+D por defecto"));
  assert.ok(output.includes("Ctrl+A actual"));
  assert.ok(output.includes("Esc cancelar"));
});

test("renderTextInput de URL marca (personalizada) cuando difiere", () => {
  const output = renderTextInput({
    title: "Endpoint de OmniRoute",
    value: "http://100.76.148.58:20128",
    hidden: false,
    cursor: true,
    defaultValue: "http://localhost:20128",
    currentValue: "http://100.76.148.58:20128",
    width: 70,
    color: false,
  });
  assert.ok(output.includes("Por defecto: http://localhost:20128"));
  assert.ok(output.includes("Actual: http://100.76.148.58:20128 (personalizada)"));
});

test("renderTextInput compara endpoints normalizados", () => {
  const output = renderTextInput({
    title: "Endpoint de OmniRoute",
    value: "http://localhost:20128/v1/",
    defaultValue: "http://localhost:20128",
    currentValue: "http://localhost:20128/v1/",
    width: 70,
    color: false,
  });
  assert.ok(output.includes("Actual: http://localhost:20128/v1/ (por defecto)"));
  assert.ok(!output.includes("(personalizada)"));
});

test("renderTextInput oculto enmascara el token y muestra el error", () => {
  const token = "oc_sk_no_debe_aparecer_123456";
  const output = renderTextInput({
    title: "Configurar token",
    value: token,
    hidden: true,
    cursor: true,
    error: "El token no es válido",
    width: 70,
    color: false,
  });
  assert.ok(output.includes("Configurar token"));
  assert.ok(output.includes("•"));
  assert.ok(output.includes("▌"));
  assert.ok(output.includes("Error: El token no es válido"));
  assert.ok(output.includes("Enter guardar · Esc cancelar"));
  assert.ok(!output.includes(token), "nunca debe imprimir el token");
  assert.ok(!output.includes("oc_sk_"), "nunca debe imprimir parte del token");
});

test("renderTextInput oculto limita los caracteres visibles", () => {
  const token = "x".repeat(80);
  const output = renderTextInput({ title: "Configurar token", value: token, hidden: true, width: 70 });
  const masked = output.split("\n").find((line) => line.startsWith("> "));
  assert.equal((masked.match(/•/g) || []).length, 32);
  assert.ok(masked.includes("…"));
  assert.ok(!output.includes(token));
});

test("renderMessage incluye todas las líneas y Enter volver", () => {
  const output = renderMessage({
    title: "Resultado del smoke test",
    lines: ["Estado: OK", "HTTP: 200", "Modelo: minimax-m3", "Latencia: 42 ms"],
    width: 70,
    color: false,
  });
  assert.ok(output.includes("Resultado del smoke test"));
  assert.ok(output.includes("Estado: OK"));
  assert.ok(output.includes("HTTP: 200"));
  assert.ok(output.includes("Modelo: minimax-m3"));
  assert.ok(output.includes("Latencia: 42 ms"));
  assert.ok(output.includes("Enter volver"));
});

test("renderBusy muestra el mensaje de espera", () => {
  const output = renderBusy({
    title: "Probar conexión",
    message: "Probando conexión…",
    width: 70,
    color: false,
  });
  assert.ok(output.includes("Probar conexión"));
  assert.ok(output.includes("Probando conexión…"));
});

test("renderConfirmRemove pide confirmación con el id", () => {
  const output = renderConfirmRemove({
    provider: { id: "alpha", label: "Alpha" },
    selected: 0,
    width: 70,
    color: false,
  });
  assert.ok(output.includes("¿Eliminar la credencial de alpha?"));
  assert.ok(output.includes("Eliminar"));
  assert.ok(output.includes("Cancelar"));
});

test("applyTextKey añade, borra y limpia", () => {
  assert.equal(applyTextKey("", "a"), "a");
  assert.equal(applyTextKey("ab", "c"), "abc");
  assert.equal(applyTextKey("ab", " "), "ab ");
  assert.equal(applyTextKey("abc", "backspace"), "ab");
  assert.equal(applyTextKey("a", "backspace"), "");
  assert.equal(applyTextKey("abc", "clear"), "");
  assert.equal(applyTextKey("abc", "up"), "abc");
  assert.equal(applyTextKey("abc", "down"), "abc");
  assert.equal(applyTextKey("abc", "enter"), "abc");
  assert.equal(applyTextKey("abc", "escape"), "abc");
});

test("saveProviderUrl guarda estado parcial y saveProviderToken lo completa", (t) => {
  const home = withStore(t);
  const url = "https://demo.example/anthropic";
  const token = "oc_sk_tui_test_123456";

  const savedUrl = saveProviderUrl("demo", url, { env: process.env });
  assert.equal(savedUrl.meta.base_url, url);
  assert.equal(savedUrl.meta.has_token, false);
  assert.equal(savedUrl.backend, "file");
  assert.equal(savedUrl.secure, false);
  assert.equal(getCredentialMeta("demo").has_token, false);

  const savedToken = saveProviderToken("demo", token, { env: process.env });
  assert.equal(savedToken.meta.has_token, true);
  assert.equal(savedToken.meta.base_url, url);
  assert.equal(savedToken.meta.backend, "file");
  assert.equal(savedToken.backend, "file");
  assert.equal(savedToken.secure, false);

  const meta = getCredentialMeta("demo");
  assert.equal(meta.has_token, true);
  assert.equal(meta.backend, "file");
  assert.equal(getCredentialToken("demo"), token);

  const indexRaw = fs.readFileSync(path.join(home, "credentials.json"), "utf8");
  assert.ok(!indexRaw.includes(token), "el índice nunca contiene el token");
});

test("saveProviderUrl conserva el token y removeCredential lo elimina", (t) => {
  withStore(t);
  const token = "oc_sk_preserve_tui_123456";

  saveProviderToken("demo", token, { env: process.env });
  assert.equal(getCredentialMeta("demo").has_token, true);
  assert.equal(getCredentialMeta("demo").base_url, null);

  const savedUrl = saveProviderUrl("demo", "https://otra.example/anthropic", {
    env: process.env,
  });
  assert.equal(savedUrl.meta.has_token, true);
  assert.equal(savedUrl.meta.base_url, "https://otra.example/anthropic");
  assert.equal(getCredentialToken("demo"), token);

  assert.equal(removeCredential("demo"), true);
  assert.equal(getCredentialMeta("demo"), null);
  assert.equal(removeCredential("demo"), false);
});

test("saveProviderToken usa la URL efectiva del catálogo", (t) => {
  withStore(t);
  const saved = saveProviderToken("opencode-go", "oc_sk_catalog_123456", { env: {} });
  assert.equal(saved.meta.has_token, true);
  assert.equal(
    saved.meta.base_url,
    "https://opencode.ai/inference/go/anthropic"
  );
  assert.equal(saved.backend, "file");
});

test("runSetupTui sin TTY imprime el fallback y resuelve", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = false;
  output.isTTY = false;

  let text = "";
  output.on("data", (chunk) => {
    text += chunk.toString("utf8");
  });

  await runSetupTui({ input, output, env: {} });
  // Deja que PassThrough emita el último chunk.
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(text, /terminal interactiva/i);
  assert.match(text, /ccp setup/);
  assert.match(text, /config list/);
  assert.doesNotMatch(text, /\u001b\[\?1049h/, "no entra en el buffer alternativo");
});

test("saveMappingAlias guarda un override sin tocar otros alias", (t) => {
  withStore(t);
  const before = effectiveMapping("opencode-go");

  const saved = saveMappingAlias("opencode-go", "sonnet", "deepseek-v4.1-flash", {
    env: process.env,
  });
  assert.equal(saved.alias, "sonnet");
  assert.equal(saved.model, "deepseek-v4.1-flash");
  assert.equal(saved.origin, "usuario");

  const after = effectiveMapping("opencode-go");
  assert.equal(after.sonnet, "deepseek-v4.1-flash");
  assert.equal(after.opus, before.opus);
  assert.equal(after.haiku, before.haiku);
  assert.equal(after.fable, before.fable);
  assert.equal(loadUserMappings()["opencode-go"].sonnet, "deepseek-v4.1-flash");

  const row = mappingAliasRows("opencode-go").find((entry) => entry.alias === "sonnet");
  assert.deepEqual(row, {
    alias: "sonnet",
    model: "deepseek-v4.1-flash",
    origin: "usuario",
  });
});

test("resetMappings restaura el mapeo integrado de sonnet", (t) => {
  withStore(t);
  saveMappingAlias("opencode-go", "sonnet", "deepseek-v4.1-flash", { env: process.env });
  assert.equal(effectiveMapping("opencode-go").sonnet, "deepseek-v4.1-flash");

  assert.equal(resetMappings("opencode-go"), true);
  assert.equal(effectiveMapping("opencode-go").sonnet, "minimax-m3");
  assert.equal(loadUserMappings()["opencode-go"], undefined);

  // Sin overrides, restaurar de nuevo no cambia nada.
  assert.equal(resetMappings("opencode-go"), false);
  assert.equal(effectiveMapping("opencode-go").sonnet, "minimax-m3");
});

test("evaluateMapping detecta faltantes y pasa cuando todos existen", () => {
  const mapping = { opus: "a", sonnet: "b", haiku: "c", fable: "d" };

  const ok = evaluateMapping(
    [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }],
    mapping
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.total, 4);
  assert.equal(ok.checked, 4);
  assert.deepEqual(ok.missing, []);

  const bad = evaluateMapping(["a", "b"], mapping);
  assert.equal(bad.ok, false);
  assert.equal(bad.total, 2);
  assert.deepEqual(bad.missing, [
    { alias: "haiku", model: "c" },
    { alias: "fable", model: "d" },
  ]);
});

test("renderMappingAliases muestra alias, modelos, origen y acciones", (t) => {
  withStore(t);
  saveMappingAlias("opencode-go", "sonnet", "deepseek-v4.1-flash", { env: process.env });

  const output = renderMappingAliases({
    provider: { id: "opencode-go", label: "OpenCode Go" },
    aliases: mappingAliasRows("opencode-go"),
    selected: 0,
    width: 80,
  });

  assert.ok(output.includes("Mapeo de OpenCode Go"));
  for (const alias of ["opus", "sonnet", "haiku", "fable"]) {
    assert.ok(output.includes(alias), `falta el alias ${alias}`);
  }
  assert.ok(output.includes("glm-5.4"));
  assert.ok(output.includes("deepseek-v4.1-flash"));
  assert.ok(output.includes("usuario"));
  assert.ok(output.includes("integrado"));
  assert.ok(output.includes("Verificar mapeo"));
  assert.ok(output.includes("Restaurar defaults"));
  assert.ok(output.includes("Volver"));
});

test("renderTextInput con defaultLabel Integrado y sufijo de origen", () => {
  const output = renderTextInput({
    title: "Modelo para sonnet",
    value: "",
    defaultValue: "minimax-m3",
    currentValue: "deepseek-v4.1-flash",
    defaultLabel: "Integrado",
    currentSuffix: " (usuario)",
    infoLines: ["Proveedor: OpenCode Go"],
    hint: "Enter guardar · Ctrl+A actual · Ctrl+D integrado · Esc cancelar",
    width: 70,
    color: false,
  });

  assert.ok(output.includes("Integrado: minimax-m3"));
  assert.ok(!output.includes("Por defecto:"));
  assert.ok(output.includes("Actual: deepseek-v4.1-flash (usuario)"));
  assert.ok(output.includes("Proveedor: OpenCode Go"));
  assert.ok(output.includes("Ctrl+A actual"));
  assert.ok(output.includes("Ctrl+D integrado"));
});

test("renderModelPicker muestra ids, filtro, contador, marcadores y footer", () => {
  const models = [
    { id: "glm-5.4", context: 200000, output: 8192, tools: true },
    { id: "minimax-m3", context: 100000, output: 4096, tools: false },
  ];
  const output = renderModelPicker({
    provider: { id: "opencode-go", label: "OpenCode Go" },
    alias: "opus",
    models,
    filter: "",
    selected: 0,
    currentModel: "minimax-m3",
    builtinModel: "glm-5.4",
    width: 80,
  });

  assert.ok(output.includes("Modelos de OpenCode Go · opus"));
  assert.ok(output.includes("glm-5.4"));
  assert.ok(output.includes("minimax-m3"));
  assert.ok(output.includes("Filtro: (todos)"));
  assert.ok(output.includes("2 modelos"));
  assert.ok(output.includes("«Escribir modelo manualmente…»"));
  assert.ok(output.includes("Escribir filtra"));
  assert.ok(output.includes("Ctrl+U limpiar"));
  assert.ok(output.includes("Ctrl+R refrescar"));
  assert.ok(output.includes("Esc"));
  assert.ok(output.includes("MODELO"));
  assert.ok(output.includes("CTX/OUT"));
  assert.ok(output.includes("TOOLS"));
  assert.ok(output.includes("200K/8K"));
  assert.ok(output.includes("100K/4K"));

  const glmLine = output.split("\n").find((line) => line.includes("glm-5.4"));
  const minimaxLine = output.split("\n").find((line) => line.includes("minimax-m3"));
  assert.ok(glmLine.includes("+"), "el modelo integrado lleva +");
  assert.ok(minimaxLine.includes("*"), "el modelo actual lleva *");

  const filtered = renderModelPicker({
    provider: { id: "opencode-go", label: "OpenCode Go" },
    alias: "opus",
    models,
    filter: "minimax",
    selected: 0,
    currentModel: "minimax-m3",
    builtinModel: "glm-5.4",
    width: 80,
  });
  assert.ok(filtered.includes("Filtro: minimax"));
  assert.ok(filtered.includes("1 modelos"));
  assert.ok(filtered.includes("minimax-m3"));
  assert.ok(!filtered.includes("glm-5.4"));
});

test("renderModelPicker alinea columnas y trunca IDs largos solo al mostrar", () => {
  const longId =
    "proveedor/modelo-con-nombre-extraordinariamente-largo-1234567890";
  const models = [
    { id: "glm-5.4", context: 1000000, output: 384000, tools: true },
    { id: longId, context: 1048576, output: 131072, tools: false },
    { id: "kimi-k3", context: 256000, output: 128000, tools: null },
  ];
  const output = renderModelPicker({
    provider: { id: "opencode-go", label: "OpenCode Go" },
    alias: "opus",
    models,
    filter: "",
    selected: 0,
    currentModel: "glm-5.4",
    builtinModel: "kimi-k3",
    width: 80,
  });

  const lines = output.split("\n");
  const header = lines.find((line) => line.includes("MODELO"));
  const ctxIndex = header.indexOf("CTX/OUT");
  const toolsIndex = header.indexOf("TOOLS");
  assert.ok(ctxIndex > 0, "la cabecera tiene CTX/OUT");
  assert.ok(toolsIndex > ctxIndex, "TOOLS va después de CTX/OUT");

  const rows = lines.filter(
    (line) =>
      line.includes("glm-5.4") ||
      line.includes("proveedor/modelo") ||
      line.includes("kimi-k3")
  );
  assert.equal(rows.length, 3);
  assert.equal(
    new Set(rows.map((row) => row.length)).size,
    1,
    "todas las filas de modelos tienen el mismo ancho"
  );

  const expected = ["1M/384K", "1M/131K", "256K/128K"];
  rows.forEach((row, i) => {
    assert.equal(row.slice(ctxIndex, toolsIndex).trim(), expected[i]);
  });

  assert.ok(!output.includes(longId), "el ID largo se trunca solo al dibujar");
  assert.ok(output.includes("…"));
});

test("filterModels filtra por id o nombre y devuelve [] sin coincidencias", () => {
  const models = [
    { id: "glm-5.4", name: "GLM 5.4" },
    { id: "minimax-m3", name: "MiniMax M3" },
    { id: "kimi-k3", name: "Kimi K3" },
  ];
  assert.deepEqual(
    filterModels(models, "minimax").map((model) => model.id),
    ["minimax-m3"]
  );
  assert.deepEqual(
    filterModels(models, "GLM").map((model) => model.id),
    ["glm-5.4"]
  );
  assert.deepEqual(
    filterModels(models, "k3").map((model) => model.id),
    ["kimi-k3"]
  );
  assert.deepEqual(filterModels(models, "zzz"), []);
  assert.deepEqual(
    filterModels(models, "").map((model) => model.id),
    ["glm-5.4", "minimax-m3", "kimi-k3"]
  );
});

test("windowSlice centra, desplaza y acota la ventana", () => {
  const items = Array.from({ length: 20 }, (_, i) => i);
  assert.deepEqual(windowSlice(items, 0, 12), {
    start: 0,
    end: 12,
    items: items.slice(0, 12),
  });

  const middle = windowSlice(items, 10, 12);
  assert.equal(middle.start, 4);
  assert.equal(middle.end, 16);
  assert.deepEqual(middle.items, items.slice(4, 16));

  const end = windowSlice(items, 19, 12);
  assert.equal(end.start, 8);
  assert.equal(end.end, 20);
  assert.deepEqual(end.items, items.slice(8, 20));

  assert.deepEqual(windowSlice([1, 2, 3], 2, 12), {
    start: 0,
    end: 3,
    items: [1, 2, 3],
  });
  assert.equal(windowSlice(items, 999, 12).start, 8);
});

test("guardar una selección del picker actualiza effectiveMapping", (t) => {
  withStore(t);
  const selected = { id: "deepseek-v4.1-flash" };
  saveMappingAlias("opencode-go", "sonnet", selected.id, { env: process.env });

  assert.equal(effectiveMapping("opencode-go").sonnet, selected.id);
  const row = mappingAliasRows("opencode-go").find((entry) => entry.alias === "sonnet");
  assert.equal(row.origin, "usuario");
  assert.equal(row.model, selected.id);
});
