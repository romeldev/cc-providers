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
  renderProviderActions,
  renderTextInput,
  renderMessage,
  renderBusy,
  renderConfirmRemove,
  applyTextKey,
  saveProviderUrl,
  saveProviderToken,
  runSetupTui,
} from "../scripts/lib/tui.mjs";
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
  assert.ok(output.includes("Mapeos de modelos · solo lectura"));
});

test("renderMappings usa effectiveMapping si no recibe mapping", () => {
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
