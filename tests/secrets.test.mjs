import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { paths } from "../scripts/lib/paths.mjs";
import {
  secretsBackend,
  setCredential,
  getCredentialMeta,
  listCredentialMeta,
  hasStoredCredential,
  getStoredBaseUrl,
  getCredentialToken,
  removeCredential,
  ensureKeyHelper,
  keyHelperCommand,
  credentialStatus,
  isSecureBackend,
  secretsBackendLabel,
} from "../scripts/lib/secrets.mjs";
import { resolveToken, providerBaseUrl } from "../scripts/lib/config.mjs";

/**
 * Aísla cada test: CCP_HOME temporal y backend de archivo forzado. Nunca se
 * llama al Keychain/secret-tool/DPAPI reales.
 */
function withStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-secrets-"));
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

function demoProvider(overrides = {}) {
  return {
    id: "demo",
    label: "Demo",
    protocol: "anthropic",
    base_url: "https://catalog.example/anthropic",
    base_url_env: "DEMO_BASE_URL",
    auth: { type: "bearer", env: ["DEMO_KEY", "ANTHROPIC_AUTH_TOKEN"] },
    ...overrides,
  };
}

test("secretsBackend respeta el override y rechaza valores inválidos", () => {
  assert.equal(secretsBackend({ CCP_SECRET_BACKEND: "file" }), "file");
  assert.equal(secretsBackend({ CCP_SECRET_BACKEND: "keychain" }), "keychain");
  assert.throws(
    () => secretsBackend({ CCP_SECRET_BACKEND: "nope" }),
    /inválido/
  );
  assert.equal(isSecureBackend("keychain"), true);
  assert.equal(isSecureBackend("secret-tool"), true);
  assert.equal(isSecureBackend("dpapi"), true);
  assert.equal(isSecureBackend("file"), false);
  assert.match(secretsBackendLabel("secret-tool"), /libsecret/);
  assert.match(secretsBackendLabel("file"), /sin cifrar/);
});

test("setCredential guarda el token solo en el backend, nunca en el índice", (t) => {
  withStore(t);
  const token = "oc_sk_secret_value_123456";
  const meta = setCredential("demo", {
    baseUrl: "https://stored.example/anthropic",
    token,
  });

  assert.equal(meta.has_token, true);
  assert.equal(meta.base_url, "https://stored.example/anthropic");
  assert.equal(meta.backend, "file");
  assert.equal(hasStoredCredential("demo"), true);
  assert.equal(getStoredBaseUrl("demo"), "https://stored.example/anthropic");
  assert.equal(getCredentialToken("demo"), token);

  const indexRaw = fs.readFileSync(paths.credentialsFile, "utf8");
  assert.ok(!indexRaw.includes(token), "el índice no debe contener el token");
  const index = JSON.parse(indexRaw);
  assert.equal(index.providers.demo.has_token, true);
  assert.equal(index.providers.demo.base_url, "https://stored.example/anthropic");
  assert.ok(!JSON.stringify(index).includes("oc_sk_"));

  const secretFile = paths.secretsFile("demo");
  assert.ok(fs.existsSync(secretFile));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(paths.credentialsFile).mode & 0o777, 0o600);
  }
  assert.ok(fs.readFileSync(secretFile, "utf8").includes(token));

  assert.equal(removeCredential("demo"), true);
  assert.equal(hasStoredCredential("demo"), false);
  assert.equal(getCredentialToken("demo"), null);
  assert.ok(!fs.existsSync(secretFile));
  assert.equal(removeCredential("demo"), false);
});

test("setCredential conserva el token con undefined y lo borra con cadena vacía", (t) => {
  withStore(t);
  const token = "oc_sk_preserve_123456";
  setCredential("demo", { baseUrl: "https://a.example/anthropic", token });

  const updated = setCredential("demo", {
    baseUrl: "https://b.example/anthropic",
  });
  assert.equal(updated.has_token, true);
  assert.equal(updated.base_url, "https://b.example/anthropic");
  assert.equal(getCredentialToken("demo"), token);

  const cleared = setCredential("demo", { token: "" });
  assert.equal(cleared.has_token, false);
  assert.equal(cleared.base_url, "https://b.example/anthropic");
  assert.equal(getCredentialToken("demo"), null);
  const index = JSON.parse(fs.readFileSync(paths.credentialsFile, "utf8"));
  assert.equal(index.providers.demo.has_token, false);

  const partial = setCredential("other", {
    baseUrl: "https://c.example/anthropic",
  });
  assert.equal(partial.has_token, false);
  assert.equal(partial.base_url, "https://c.example/anthropic");
  assert.equal(hasStoredCredential("other"), false);
});

test("resolveToken y providerBaseUrl prefieren la credencial guardada", (t) => {
  withStore(t);
  setCredential("demo", {
    baseUrl: "https://stored.example/anthropic",
    token: "oc_sk_stored_123456",
  });

  const env = {
    DEMO_KEY: "oc_sk_env_123456",
    DEMO_BASE_URL: "https://env.example/anthropic",
  };
  const token = resolveToken(demoProvider(), env);
  assert.equal(token.value, "oc_sk_stored_123456");
  assert.equal(token.source, "stored");
  assert.equal(token.backend, "file");
  assert.equal(providerBaseUrl(demoProvider(), env), "https://stored.example/anthropic");

  // Una URL guardada inválida se ignora y se usa el entorno.
  const index = JSON.parse(fs.readFileSync(paths.credentialsFile, "utf8"));
  index.providers.demo.base_url = "ftp://invalida";
  fs.writeFileSync(paths.credentialsFile, `${JSON.stringify(index, null, 2)}\n`);
  assert.equal(providerBaseUrl(demoProvider(), env), "https://env.example/anthropic");

  removeCredential("demo");
  const fallback = resolveToken(demoProvider(), env);
  assert.equal(fallback.value, "oc_sk_env_123456");
  assert.equal(fallback.source, "env");
  assert.equal(fallback.backend, null);
  assert.equal(providerBaseUrl(demoProvider(), env), "https://env.example/anthropic");
});

test("credentialStatus distingue configurado, parcial y env (solo metadatos)", (t) => {
  withStore(t);
  const provider = demoProvider();

  const none = credentialStatus(provider, {});
  assert.equal(none.configured, false);
  assert.equal(none.partial, false);
  assert.equal(none.source, "none");
  assert.equal(none.backend, null);
  assert.equal(none.present, false);
  assert.equal(none.envName, null);
  assert.deepEqual(none, {
    configured: false,
    source: "none",
    backend: null,
    present: false,
    envName: null,
  });

  setCredential("demo", { baseUrl: "https://stored.example/anthropic" });
  const partial = credentialStatus(provider, {});
  assert.equal(partial.configured, false);
  assert.equal(partial.partial, true);
  assert.equal(partial.source, "none");

  setCredential("demo", { token: "oc_sk_status_123456" });
  const full = credentialStatus(provider, {});
  assert.equal(full.configured, true);
  assert.equal(full.partial, false);
  assert.equal(full.source, "stored");
  assert.equal(full.backend, "file");

  removeCredential("demo");
  const fromEnv = credentialStatus(provider, { DEMO_KEY: "oc_sk_env_status" });
  assert.equal(fromEnv.configured, false);
  assert.equal(fromEnv.source, "env");
  assert.equal(fromEnv.present, true);
  assert.equal(fromEnv.envName, "DEMO_KEY");
});

test("listCredentialMeta no incluye tokens", (t) => {
  withStore(t);
  setCredential("uno", { baseUrl: "https://uno.example/anthropic", token: "oc_sk_uno_123456" });
  setCredential("dos", { baseUrl: "https://dos.example/anthropic" });
  const list = listCredentialMeta();
  assert.deepEqual(
    list.map((entry) => entry.id),
    ["dos", "uno"]
  );
  assert.equal(list.find((entry) => entry.id === "uno").has_token, true);
  assert.equal(list.find((entry) => entry.id === "dos").has_token, false);
  assert.ok(!JSON.stringify(list).includes("oc_sk_"));
  assert.equal(getCredentialMeta("uno").backend, "file");
});

test("ensureKeyHelper escribe un helper autónomo que lee backend y entorno", (t) => {
  const home = withStore(t);
  const token = "oc_sk_helper_123456";
  setCredential("demo", {
    baseUrl: "https://stored.example/anthropic",
    token,
  });

  const helper = ensureKeyHelper();
  assert.equal(helper, paths.keyHelperFile);
  assert.ok(path.isAbsolute(helper));
  const source = fs.readFileSync(helper, "utf8");
  assert.ok(!source.includes("scripts/lib"), "no debe importar código del plugin");
  assert.ok(!source.includes('from "../'), "no debe importar rutas relativas del plugin");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(helper).mode & 0o777, 0o600);
  }

  const env = {
    ...process.env,
    CCP_HOME: home,
    CCP_SECRET_BACKEND: "file",
    DEMO_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
  };
  const stored = execFileSync(process.execPath, [helper, "demo", "DEMO_KEY"], {
    env,
    encoding: "utf8",
  });
  assert.equal(stored.trim(), token);

  const fromEnv = execFileSync(
    process.execPath,
    [helper, "sin-credencial", "DEMO_KEY", "ANTHROPIC_AUTH_TOKEN"],
    { env: { ...env, DEMO_KEY: "oc_sk_env_only_123456" }, encoding: "utf8" }
  );
  assert.equal(fromEnv.trim(), "oc_sk_env_only_123456");

  let failed = false;
  try {
    execFileSync(process.execPath, [helper, "sin-credencial"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failed = true;
    assert.equal(err.status, 1);
    assert.equal(String(err.stdout || ""), "");
  }
  assert.equal(failed, true);
});

test("keyHelperCommand incluye ruta absoluta, id y variables de entorno", (t) => {
  withStore(t);
  const cmd = keyHelperCommand(demoProvider(), { platform: "linux" });
  assert.match(cmd, /^node /);
  assert.ok(cmd.includes(paths.keyHelperFile));
  assert.ok(cmd.includes("demo"));
  assert.ok(cmd.includes("DEMO_KEY"));
  assert.ok(cmd.includes("ANTHROPIC_AUTH_TOKEN"));
  assert.ok(!cmd.includes("oc_sk_"));
});
