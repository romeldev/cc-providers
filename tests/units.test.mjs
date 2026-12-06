import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { repoRoot, homeDir, paths } from "../scripts/lib/paths.mjs";
import {
  effectiveMapping,
  saveUserMapping,
  validateProvider,
  resolveToken,
  profileFor,
  loadCatalog,
  authEnvNames,
  providerBaseUrl,
  providerModelsUrl,
} from "../scripts/lib/config.mjs";
import { table, redact, formatMs, colors } from "../scripts/lib/format.mjs";
import { normalizeModels, searchModels, fetchModels } from "../scripts/lib/models.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(TEST_DIR, "..");

function withTempHome(fn) {
  const previous = process.env.CCP_HOME;
  const previousBackend = process.env.CCP_SECRET_BACKEND;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-units-"));
  process.env.CCP_HOME = dir;
  // Nunca tocar el backend real del sistema durante los tests.
  process.env.CCP_SECRET_BACKEND = "file";
  try {
    return fn(dir);
  } finally {
    if (previous === undefined) delete process.env.CCP_HOME;
    else process.env.CCP_HOME = previous;
    if (previousBackend === undefined) delete process.env.CCP_SECRET_BACKEND;
    else process.env.CCP_SECRET_BACKEND = previousBackend;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function baseProvider(overrides = {}) {
  return {
    id: "demo",
    label: "Demo",
    protocol: "anthropic",
    base_url: "https://example.com/anthropic",
    auth: { type: "bearer", env: "DEMO_KEY" },
    ...overrides,
  };
}

test("repoRoot usa CLAUDE_PLUGIN_ROOT o la ruta del módulo", () => {
  const previous = process.env.CLAUDE_PLUGIN_ROOT;
  try {
    delete process.env.CLAUDE_PLUGIN_ROOT;
    assert.equal(repoRoot(), PROJECT_ROOT);
    process.env.CLAUDE_PLUGIN_ROOT = path.join(os.tmpdir(), "plugin-root-fake");
    assert.equal(repoRoot(), path.resolve(process.env.CLAUDE_PLUGIN_ROOT));
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
    else process.env.CLAUDE_PLUGIN_ROOT = previous;
  }
});

test("homeDir respeta CCP_HOME y paths deriva archivos", () => {
  withTempHome((dir) => {
    assert.equal(homeDir(), path.resolve(dir));
    assert.equal(paths.userProvidersFile, path.join(dir, "user-providers.json"));
    assert.equal(paths.userMappingsFile, path.join(dir, "mappings.json"));
    assert.equal(paths.profileFile("demo"), path.join(dir, "profiles", "demo.json"));
    assert.equal(paths.cacheFile("demo"), path.join(dir, "cache", "demo.json"));
  });
});

test("effectiveMapping: el mapeo de usuario gana sobre el integrado", () => {
  withTempHome(() => {
    const before = effectiveMapping("opencode-go");
    assert.equal(before.sonnet, "minimax-m3");
    assert.equal(before.opus, "glm-5.4");

    saveUserMapping("opencode-go", { sonnet: "minimax-m4", haiku: "haiku-custom" });
    const after = effectiveMapping("opencode-go");
    assert.equal(after.sonnet, "minimax-m4");
    assert.equal(after.haiku, "haiku-custom");
    assert.equal(after.opus, "glm-5.4", "el alias no sobrescrito conserva el integrado");
  });
});

test("validateProvider rechaza base_url con /v1/messages y datos inválidos", () => {
  assert.throws(
    () => validateProvider(baseProvider({ base_url: "https://example.com/v1/messages" })),
    /\/v1\/messages/
  );
  assert.throws(() => validateProvider(baseProvider({ id: "id con espacios" })), /id/);
  assert.throws(() => validateProvider(baseProvider({ label: "" })), /label/);
  assert.throws(() => validateProvider(baseProvider({ auth: { type: "bearer", env: [] } })), /auth\.env/);
  assert.throws(
    () => validateProvider(baseProvider({ auth: { type: "bearer", env: "X", token: "secret" } })),
    /secreto/i
  );
  assert.throws(
    () => validateProvider(baseProvider({ api_key: "oc_sk_123" })),
    /sensible/
  );
  assert.equal(
    validateProvider(baseProvider({ base_url: "https://example.com/anthropic/" })).base_url,
    "https://example.com/anthropic"
  );
});

test("authEnvNames y resolveToken respetan precedencia", () => {
  const provider = { auth: { env: ["A_KEY", "B_KEY"] } };
  assert.deepEqual(authEnvNames(provider), ["A_KEY", "B_KEY"]);

  const first = resolveToken(provider, { A_KEY: "uno", B_KEY: "dos" });
  assert.deepEqual(first, { name: "A_KEY", value: "uno" });
  assert.equal(first.source, "env");
  assert.equal(first.backend, null);

  assert.deepEqual(resolveToken(provider, { B_KEY: "dos" }), {
    name: "B_KEY",
    value: "dos",
  });
  assert.equal(resolveToken(provider, { A_KEY: "   ", B_KEY: "" }), null);
  assert.equal(resolveToken({ auth: { env: "C_KEY" } }, { C_KEY: "x" }).name, "C_KEY");
});

test("base_url_env y models_path derivan la URL efectiva", () => {
  withTempHome(() => {
    const provider = validateProvider(
      baseProvider({
        base_url: "http://localhost:20128",
        base_url_env: "OMNI_BASE",
        models_path: "/v1/models",
      })
    );
    assert.equal(providerBaseUrl(provider, {}), "http://localhost:20128");
    assert.equal(
      providerBaseUrl(provider, { OMNI_BASE: "http://10.0.0.2:20128/" }),
      "http://10.0.0.2:20128"
    );
    assert.equal(providerModelsUrl(provider, {}), "http://localhost:20128/v1/models");
    assert.equal(
      providerModelsUrl(provider, { OMNI_BASE: "https://gw.example" }),
      "https://gw.example/v1/models"
    );
    assert.throws(
      () => providerBaseUrl(provider, { OMNI_BASE: "http://x/v1/messages" }),
      /v1\/messages/
    );
    assert.equal(
      providerBaseUrl(provider, { OMNI_BASE: "http://host:20128/v1" }),
      "http://host:20128",
      "un sufijo /v1 se quita porque Claude Code añade /v1/messages"
    );
    assert.equal(
      providerModelsUrl(provider, { OMNI_BASE: "http://host:20128/v1" }),
      "http://host:20128/v1/models"
    );

    const previous = process.env.OMNI_BASE;
    process.env.OMNI_BASE = "https://gw.example";
    try {
      const profile = profileFor(provider, { sonnet: "anthropic/claude-sonnet-5-5" });
      assert.equal(profile.env.ANTHROPIC_BASE_URL, "https://gw.example");
    } finally {
      if (previous === undefined) delete process.env.OMNI_BASE;
      else process.env.OMNI_BASE = previous;
    }
  });
});

test("redact oculta el centro de secretos largos", () => {
  assert.equal(redact(""), "***");
  assert.equal(redact("corto"), "***");
  const value = "oc_sk_1234567890";
  const redacted = redact(value);
  assert.ok(redacted.startsWith("oc_s"));
  assert.ok(redacted.endsWith("7890"));
  assert.ok(!redacted.includes("123456"));
});

test("searchModels filtra por id y nombre sin distinguir mayúsculas", () => {
  const models = [
    { id: "minimax-m3", name: "MiniMax M3" },
    { id: "claude-haiku-5-5", name: "Claude Haiku" },
  ];
  assert.equal(searchModels(models, "MINIMAX").length, 1);
  assert.equal(searchModels(models, "haiku").length, 1);
  assert.equal(searchModels(models, "").length, 2);
  assert.equal(searchModels(models, "zzz").length, 0);
});

test("normalizeModels tolera formas desconocidas y normaliza OpenCode", () => {
  assert.deepEqual(normalizeModels({ foo: "bar" }), []);
  assert.deepEqual(normalizeModels(null), []);
  assert.deepEqual(normalizeModels([]), []);

  const [model] = normalizeModels({
    data: [
      {
        id: "m1",
        name: "Modelo 1",
        recommended_api: "openai",
        capabilities: { tools: { supported: true } },
        limit: { context: 128000, output: 8192 },
        cost: { input: 1, output: 2 },
      },
    ],
  });
  assert.equal(model.id, "m1");
  assert.equal(model.name, "Modelo 1");
  assert.equal(model.api, "openai");
  assert.equal(model.tools, true);
  assert.equal(model.context, 128000);
  assert.equal(model.output, 8192);
  assert.deepEqual(model.cost, { input: 1, output: 2 });

  const [plain] = normalizeModels({ data: ["plain-model"] });
  assert.equal(plain.id, "plain-model");

  const [toolsArray] = normalizeModels({ models: [{ id: "x", tools: [] }] });
  assert.equal(toolsArray.tools, false);
});

test("fetchModels reintenta sin Authorization si el catálogo público responde 401", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-models-"));
  const previous = process.env.CCP_HOME;
  process.env.CCP_HOME = dir;

  const server = http.createServer((req, res) => {
    if (req.headers.authorization) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid credential" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "m1", name: "Model 1" }] }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const provider = {
    id: "test-public",
    base_url: "http://127.0.0.1",
    models_url: `http://127.0.0.1:${port}/v1/models`,
    auth: { type: "bearer", env: "TEST_KEY" },
  };

  try {
    const result = await fetchModels(provider, {
      refresh: true,
      env: { TEST_KEY: "bogus-token" },
    });
    assert.equal(result.models.length, 1);
    assert.equal(result.models[0].id, "m1");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.CCP_HOME;
    else process.env.CCP_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("profileFor incluye base URL y mapeo, nunca tokens", () => {
  withTempHome(() => {
    const provider = validateProvider(baseProvider());
    const profile = profileFor(provider, { opus: "modelo-opus", sonnet: "modelo-sonnet" });
    assert.equal(profile.env.ANTHROPIC_BASE_URL, "https://example.com/anthropic");
    assert.equal(profile.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "modelo-opus");
    assert.equal(profile.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "modelo-sonnet");
    assert.equal(profile.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
    assert.equal(profile.apiKeyHelper, "printenv DEMO_KEY");

    const serialized = JSON.stringify(profile);
    assert.ok(!("ANTHROPIC_AUTH_TOKEN" in profile.env));
    assert.ok(!("ANTHROPIC_API_KEY" in profile.env));
    assert.ok(!serialized.includes("TOKEN"));
    assert.ok(!serialized.includes("API_KEY"));
    assert.ok(!serialized.includes("oc_sk_"));

    const win = profileFor(provider, {}, { platform: "win32" });
    assert.match(win.apiKeyHelper, /%DEMO_KEY%/);
    const noHelper = profileFor(provider, {}, { apiKeyHelper: false });
    assert.equal(noHelper.apiKeyHelper, undefined);
  });
});

test("loadCatalog fusiona integrados y usuarios", () => {
  withTempHome(() => {
    const catalog = loadCatalog();
    const ids = catalog.map((provider) => provider.id);
    assert.ok(ids.includes("opencode-go"));
    assert.ok(ids.includes("opencode-console"));
    assert.ok(ids.includes("omniroute"));
    const go = catalog.find((provider) => provider.id === "opencode-go");
    assert.equal(go.source, "builtin");
    assert.equal(go.base_url, "https://opencode.ai/inference/go/anthropic");
    assert.equal(go.base_url_env, "OPENCODE_GO_BASE_URL");
    const omni = catalog.find((provider) => provider.id === "omniroute");
    assert.equal(omni.base_url_env, "OMNIROUTE_BASE_URL");
    assert.equal(omni.models_path, "/v1/models");
  });
});

test("table alinea columnas y formatMs es legible", () => {
  const text = table(
    [
      ["a", "1"],
      ["bbb", "22"],
    ],
    { headers: ["ID", "N"] }
  );
  const lines = text.split("\n");
  assert.equal(lines[0], "ID   N");
  assert.equal(lines[1], "---  --");
  assert.equal(lines[2], "a    1");
  assert.equal(lines[3], "bbb  22");
  assert.equal(formatMs(250), "250 ms");
  assert.equal(formatMs(1500), "1.50 s");
});

test("colors respeta NO_COLOR", () => {
  const previous = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  try {
    assert.equal(colors.ok("texto"), "texto");
  } finally {
    if (previous === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previous;
  }
});
