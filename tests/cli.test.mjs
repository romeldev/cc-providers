import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(TEST_DIR, "..");
const PROVIDERS_SCRIPT = path.join(PROJECT_ROOT, "scripts", "providers.mjs");
const CCP_SCRIPT = path.join(PROJECT_ROOT, "scripts", "ccp.mjs");
const execFileAsync = promisify(execFile);

function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-cli-"));
  if (t) t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function childEnv(home, extra = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PLUGIN_ROOT;
  // Aísla la detección de tokens del entorno de quien ejecuta los tests.
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_MODEL;
  delete env.OPENCODE_GO_API_KEY;
  delete env.OPENCODE_API_KEY;
  for (const key of Object.keys(env)) {
    if (/^ANTHROPIC_DEFAULT_.*_MODEL$/.test(key)) delete env[key];
  }
  return Object.assign(
    env,
    // Nunca tocar el backend real del sistema durante los tests.
    { CCP_HOME: home, NO_COLOR: "1", CCP_SECRET_BACKEND: "file" },
    extra
  );
}

function runSync(home, args, extra = {}) {
  return execFileSync(process.execPath, [PROVIDERS_SCRIPT, ...args], {
    env: childEnv(home, extra),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runCcpSync(home, args, extra = {}) {
  return execFileSync(process.execPath, [CCP_SCRIPT, ...args], {
    env: childEnv(home, extra),
    encoding: "utf8",
    input: "",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 10000,
  });
}

function runSyncInput(home, args, input, extra = {}) {
  return execFileSync(process.execPath, [PROVIDERS_SCRIPT, ...args], {
    env: childEnv(home, extra),
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

async function runAsync(home, args, extra = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [PROVIDERS_SCRIPT, ...args],
      {
        env: childEnv(home, extra),
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      }
    );
    return { stdout, stderr, code: 0 };
  } catch (err) {
    return {
      stdout: err.stdout || "",
      stderr: err.stderr || "",
      code: typeof err.code === "number" ? err.code : 1,
    };
  }
}

test("list --json muestra proveedores, mapeo y presencia de token sin secretos", (t) => {
  const home = makeHome(t);
  const output = JSON.parse(runSync(home, ["list", "--json"]));
  assert.ok(Array.isArray(output.providers));
  const go = output.providers.find((provider) => provider.id === "opencode-go");
  assert.ok(go, "opencode-go está en el catálogo");
  assert.equal(go.source, "builtin");
  assert.equal(go.mapping.sonnet, "minimax-m3");
  assert.ok(Array.isArray(go.token.names));
  assert.equal(go.token.present, false);
  assert.ok(!JSON.stringify(output).includes("oc_sk_"));
});

test("map guarda overrides y el mapeo efectivo persiste", (t) => {
  const home = makeHome(t);
  const saved = JSON.parse(
    runSync(home, ["map", "opencode-go", "sonnet=minimax-m4", "--json"])
  );
  assert.equal(saved.mapping.sonnet, "minimax-m4");
  assert.equal(saved.mapping.opus, "glm-5.4");

  const current = JSON.parse(runSync(home, ["map", "opencode-go", "--json"]));
  assert.equal(current.mapping.sonnet, "minimax-m4");
  assert.equal(current.overrides.sonnet, "minimax-m4");

  const file = JSON.parse(fs.readFileSync(path.join(home, "mappings.json"), "utf8"));
  assert.equal(file.mappings["opencode-go"].sonnet, "minimax-m4");
});

test("use --out genera un perfil con base URL y sin token", (t) => {
  const home = makeHome(t);
  const profilePath = path.join(home, "perfil-test.json");
  const output = JSON.parse(
    runSync(home, ["use", "opencode-go", "--out", profilePath, "--json"])
  );
  assert.equal(output.ok, true);
  assert.equal(output.profile, profilePath);

  const profile = JSON.parse(fs.readFileSync(profilePath, "utf8"));
  assert.equal(
    profile.env.ANTHROPIC_BASE_URL,
    "https://opencode.ai/inference/go/anthropic"
  );
  assert.equal(profile.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "minimax-m3");
  assert.ok(!("ANTHROPIC_AUTH_TOKEN" in profile.env));
  assert.ok(!("ANTHROPIC_API_KEY" in profile.env));
  assert.ok(!JSON.stringify(profile).includes("oc_sk_"));

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(profilePath).mode & 0o777, 0o600);
  }
});

test("add y remove gestionan proveedores de usuario", (t) => {
  const home = makeHome(t);
  const added = JSON.parse(
    runSync(home, [
      "add",
      "--id",
      "demo",
      "--label",
      "Demo",
      "--base-url",
      "https://example.com/anthropic",
      "--key-env",
      "DEMO_KEY",
      "--json",
    ])
  );
  assert.equal(added.ok, true);
  assert.equal(added.provider.id, "demo");

  let listing = JSON.parse(runSync(home, ["list", "--json"]));
  let demo = listing.providers.find((provider) => provider.id === "demo");
  assert.ok(demo, "el proveedor de usuario aparece");
  assert.equal(demo.source, "user");
  assert.deepEqual(demo.token.names, ["DEMO_KEY"]);

  const removed = JSON.parse(runSync(home, ["remove", "demo", "--json"]));
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, "demo");

  listing = JSON.parse(runSync(home, ["list", "--json"]));
  assert.ok(!listing.providers.some((provider) => provider.id === "demo"));
});

test("remove rechaza proveedores integrados", (t) => {
  const home = makeHome(t);
  let failed = false;
  try {
    execFileSync(process.execPath, [PROVIDERS_SCRIPT, "remove", "opencode-go"], {
      env: childEnv(home),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failed = true;
    assert.equal(err.status, 1);
    assert.match(String(err.stderr), /integrado/);
  }
  assert.equal(failed, true);
});

test("status --json redacta el token y detecta el proveedor", (t) => {
  const home = makeHome(t);
  const output = JSON.parse(
    runSync(home, ["status", "--json"], {
      ANTHROPIC_BASE_URL: "https://opencode.ai/inference/go/anthropic",
      ANTHROPIC_AUTH_TOKEN: "oc_sk_1234567890",
      ANTHROPIC_API_KEY: "",
    })
  );
  assert.equal(output.ok, true);
  assert.equal(
    output.env.ANTHROPIC_BASE_URL,
    "https://opencode.ai/inference/go/anthropic"
  );
  assert.equal(output.env.ANTHROPIC_AUTH_TOKEN_present, true);
  assert.equal(output.env.ANTHROPIC_AUTH_TOKEN, "oc_s...7890");
  assert.ok(!JSON.stringify(output).includes("oc_sk_1234567890"));
  assert.equal(output.matchedProvider.id, "opencode-go");
  assert.match(output.note, /proceso/i);
});

test("test ejecuta el smoke test, tools y count_tokens contra un servidor local", async (t) => {
  const home = makeHome(t);
  const requests = [];

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let parsed = null;
      try {
        parsed = body ? JSON.parse(body) : null;
      } catch {
        parsed = null;
      }
      requests.push({ url: req.url, method: req.method, headers: req.headers, body: parsed });
      res.setHeader("content-type", "application/json");

      if (req.method === "POST" && req.url === "/v1/messages/count_tokens") {
        res.end(JSON.stringify({ input_tokens: 42 }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/messages") {
        if (parsed && Array.isArray(parsed.tools) && parsed.tools.length > 0) {
          res.end(
            JSON.stringify({
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: parsed.model,
              content: [
                {
                  type: "tool_use",
                  id: "toolu_1",
                  name: "echo_value",
                  input: { value: "ok" },
                },
              ],
              stop_reason: "tool_use",
              usage: { input_tokens: 10, output_tokens: 5 },
            })
          );
        } else {
          res.end(
            JSON.stringify({
              id: "msg_2",
              type: "message",
              role: "assistant",
              model: parsed && parsed.model,
              content: [{ type: "text", text: "ok" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 8, output_tokens: 1 },
            })
          );
        }
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: "not found" } }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const provider = {
    id: "local",
    label: "Local",
    plan: "test",
    protocol: "anthropic",
    base_url: `http://127.0.0.1:${port}`,
    auth: { type: "bearer", env: ["LOCAL_KEY"] },
    extra_headers: { "x-opencode-session": "{{session_id}}" },
  };
  fs.writeFileSync(
    path.join(home, "user-providers.json"),
    `${JSON.stringify({ version: 1, providers: [provider] }, null, 2)}\n`
  );

  runSync(home, ["map", "local", "sonnet=local-model"]);

  const result = await runAsync(
    home,
    ["test", "local", "--tools", "--count-tokens", "--json"],
    { LOCAL_KEY: "oc_sk_local_test" }
  );

  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.model, "local-model");
  assert.equal(parsed.toolUse, true);
  assert.equal(parsed.countTokens, 42);
  assert.equal(parsed.error, null);

  const mainRequest = requests.find((request) => request.url === "/v1/messages");
  assert.ok(mainRequest, "se llamó a /v1/messages");
  assert.match(mainRequest.headers["x-opencode-session"], /^ccp-local-/);
  assert.equal(mainRequest.headers.authorization, "Bearer oc_sk_local_test");
  assert.equal(mainRequest.body.model, "local-model");

  const countRequest = requests.find(
    (request) => request.url === "/v1/messages/count_tokens"
  );
  assert.ok(countRequest, "se llamó a /v1/messages/count_tokens");
  assert.equal(
    countRequest.headers["x-opencode-session"],
    mainRequest.headers["x-opencode-session"],
    "la sesión es estable durante la llamada"
  );
});

test("config set --from-env guarda URL+token y list/get no exponen el token", (t) => {
  const home = makeHome(t);
  const token = "oc_sk_config_test_123456";

  const saved = JSON.parse(
    runSync(home, ["config", "set", "opencode-go", "--from-env", "--json"], {
      OPENCODE_GO_API_KEY: token,
      OPENCODE_GO_BASE_URL: "https://gateway.example/anthropic",
    })
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.configured, true);
  assert.equal(saved.base_url, "https://gateway.example/anthropic");
  assert.equal(saved.backend, "file");
  assert.ok(!JSON.stringify(saved).includes(token));

  const indexRaw = fs.readFileSync(path.join(home, "credentials.json"), "utf8");
  assert.ok(!indexRaw.includes(token), "el índice no contiene el token");
  const secretFile = path.join(home, "secrets", "opencode-go.json");
  assert.ok(fs.existsSync(secretFile));
  assert.ok(fs.readFileSync(secretFile, "utf8").includes(token));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
    assert.equal(
      fs.statSync(path.join(home, "credentials.json")).mode & 0o777,
      0o600
    );
  }

  const listing = JSON.parse(runSync(home, ["config", "list", "--json"]));
  assert.equal(listing.ok, true);
  assert.equal(listing.backend, "file");
  const go = listing.providers.find((provider) => provider.id === "opencode-go");
  assert.equal(go.configured, true);
  assert.equal(go.partial, false);
  assert.equal(go.source, "stored");
  assert.equal(go.backend, "file");
  assert.equal(go.base_url, "https://gateway.example/anthropic");
  assert.equal(go.base_url_source, "stored");
  assert.equal(go.token_source, "stored");
  assert.ok(go.updated_at);
  assert.ok(!JSON.stringify(listing).includes(token), "list no filtra el token");

  const got = JSON.parse(runSync(home, ["config", "get", "opencode-go", "--json"]));
  assert.equal(got.configured, true);
  assert.equal(got.base_url, "https://gateway.example/anthropic");
  assert.equal(got.token_source, "stored");
  assert.ok(!JSON.stringify(got).includes(token), "get no filtra el token");
});

test("config set --url sin token conserva el token y permite config parcial", (t) => {
  const home = makeHome(t);
  const token = "oc_sk_partial_123456";

  const partial = JSON.parse(
    runSync(home, [
      "config",
      "set",
      "opencode-go",
      "--url",
      "https://custom.example/anthropic",
      "--json",
    ])
  );
  assert.equal(partial.ok, true);
  assert.equal(partial.configured, false);
  assert.equal(partial.partial, true);
  assert.equal(partial.base_url, "https://custom.example/anthropic");
  assert.equal(partial.token, null);

  const withToken = JSON.parse(
    runSync(
      home,
      ["config", "set", "opencode-go", "--token-env", "OPENCODE_GO_API_KEY", "--json"],
      { OPENCODE_GO_API_KEY: token }
    )
  );
  assert.equal(withToken.configured, true);
  assert.equal(
    withToken.base_url,
    "https://custom.example/anthropic",
    "no se pierde la URL guardada"
  );
  assert.ok(!JSON.stringify(withToken).includes(token));

  const moved = JSON.parse(
    runSync(home, [
      "config",
      "set",
      "opencode-go",
      "--url",
      "https://moved.example/anthropic",
      "--json",
    ])
  );
  assert.equal(moved.configured, true);
  assert.equal(moved.base_url, "https://moved.example/anthropic");
  assert.ok(
    fs.readFileSync(path.join(home, "secrets", "opencode-go.json"), "utf8").includes(token),
    "el token preexistente se conserva"
  );

  const listing = JSON.parse(runSync(home, ["config", "list", "--json"]));
  const go = listing.providers.find((provider) => provider.id === "opencode-go");
  assert.equal(go.configured, true);
  assert.equal(go.base_url, "https://moved.example/anthropic");
  assert.ok(!JSON.stringify(listing).includes(token));
});

test("config set --token-stdin lee el token de stdin", (t) => {
  const home = makeHome(t);
  const token = "oc_sk_stdin_123456";
  const output = JSON.parse(
    runSyncInput(
      home,
      [
        "config",
        "set",
        "opencode-console",
        "--url",
        "https://stdin.example/anthropic",
        "--token-stdin",
        "--json",
      ],
      token
    )
  );
  assert.equal(output.ok, true);
  assert.equal(output.configured, true);
  assert.ok(!JSON.stringify(output).includes(token));

  const got = JSON.parse(runSync(home, ["config", "get", "opencode-console", "--json"]));
  assert.equal(got.configured, true);
  assert.equal(got.base_url, "https://stdin.example/anthropic");
});

test("config list marca env cuando solo hay token de entorno", (t) => {
  const home = makeHome(t);
  const token = "oc_sk_env_list_123456";
  const listing = JSON.parse(
    runSync(home, ["config", "list", "--json"], { OPENCODE_GO_API_KEY: token })
  );
  const go = listing.providers.find((provider) => provider.id === "opencode-go");
  assert.equal(go.configured, false);
  assert.equal(go.partial, false);
  assert.equal(go.source, "env");
  assert.equal(go.token_source, "env");
  assert.ok(!JSON.stringify(listing).includes(token));
});

test("config remove elimina la credencial y reporta si existía", (t) => {
  const home = makeHome(t);
  const token = "oc_sk_remove_123456";
  runSync(
    home,
    ["config", "set", "opencode-go", "--token-env", "OPENCODE_GO_API_KEY", "--json"],
    { OPENCODE_GO_API_KEY: token }
  );
  assert.ok(fs.existsSync(path.join(home, "secrets", "opencode-go.json")));

  const removed = JSON.parse(runSync(home, ["config", "remove", "opencode-go", "--json"]));
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.ok(!fs.existsSync(path.join(home, "secrets", "opencode-go.json")));

  const again = JSON.parse(runSync(home, ["config", "remove", "opencode-go", "--json"]));
  assert.equal(again.removed, false);

  const got = JSON.parse(runSync(home, ["config", "get", "opencode-go", "--json"]));
  assert.equal(got.configured, false);
  assert.equal(got.token_source, "none");
});

test("ccp --help menciona ccp setup y la TUI", (t) => {
  const home = makeHome(t);
  const output = runCcpSync(home, ["--help"]);
  assert.match(output, /ccp setup/);
  assert.match(output, /TUI DE CONFIGURACIÓN/);
  assert.match(output, /ccp <provider-id>/);
});

test("ccp sin argumentos muestra la ayuda, no la TUI", (t) => {
  const home = makeHome(t);
  const output = runCcpSync(home, []);
  assert.match(output, /USO/);
  assert.match(output, /ccp setup/);
  assert.doesNotMatch(output, /La TUI de configuración necesita una terminal interactiva/);
});

test("ccp setup sin TTY imprime el fallback y sale 0", (t) => {
  const home = makeHome(t);
  // stdin/stdout son pipes: no hay TTY, así que no debe entrar en raw mode
  // ni quedarse colgado.
  const output = runCcpSync(home, ["setup"]);
  assert.match(output, /terminal interactiva/i);
  assert.match(output, /ccp setup/);
  assert.match(output, /config list/);
});

test("use usa el key-helper seguro y nunca escribe el token en el perfil", (t) => {
  const home = makeHome(t);
  const token = "oc_sk_use_helper_123456";
  runSync(home, ["config", "set", "opencode-go", "--from-env", "--json"], {
    OPENCODE_GO_API_KEY: token,
  });

  const profilePath = path.join(home, "perfil-seguro.json");
  const output = JSON.parse(
    runSync(home, ["use", "opencode-go", "--out", profilePath, "--json"])
  );
  assert.equal(output.ok, true);
  assert.equal(output.secureHelper, true);

  const profile = JSON.parse(fs.readFileSync(profilePath, "utf8"));
  assert.match(profile.apiKeyHelper, /key-helper\.mjs/);
  assert.ok(!profile.apiKeyHelper.includes(token));
  assert.ok(!JSON.stringify(profile).includes(token), "el perfil no contiene el token");

  const helperPath = path.join(home, "bin", "key-helper.mjs");
  assert.ok(fs.existsSync(helperPath));
  const helperOut = execFileSync(process.execPath, [helperPath, "opencode-go"], {
    env: childEnv(home),
    encoding: "utf8",
  });
  assert.equal(helperOut.trim(), token);
});

test("ccp elimina ANTHROPIC_MODEL heredado para que resuelvan los alias", { skip: process.platform === "win32" }, (t) => {
  const home = makeHome(t);
  const fakeBin = path.join(home, "fake-claude.mjs");
  fs.writeFileSync(
    fakeBin,
    '#!/usr/bin/env node\nprocess.stdout.write(process.env.ANTHROPIC_MODEL || "(unset)");\n',
    { mode: 0o755 }
  );

  const baseEnv = childEnv(home, {
    OPENCODE_GO_API_KEY: "dummy-key",
    ANTHROPIC_MODEL: "inherited-model",
    CCP_CLAUDE_BIN: fakeBin,
  });

  const output = execFileSync(process.execPath, [CCP_SCRIPT, "opencode-go"], {
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(output.trim(), "(unset)");

  const kept = execFileSync(process.execPath, [CCP_SCRIPT, "opencode-go"], {
    env: { ...baseEnv, CCP_KEEP_MODEL: "1" },
    encoding: "utf8",
  });
  assert.equal(kept.trim(), "inherited-model");
});
