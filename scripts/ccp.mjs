#!/usr/bin/env node
import { spawn } from "node:child_process";

import {
  UserError,
  loadCatalog,
  resolveProvider,
  effectiveMapping,
  resolveToken,
  authEnvNames,
  mappingToEnv,
  providerBaseUrl,
} from "./lib/config.mjs";
import { table, colors, redact } from "./lib/format.mjs";
import { runSetupTui } from "./lib/tui.mjs";

function printHelp() {
  console.log(`ccp — configura cc-providers y lanza Claude Code con un proveedor

USO
  ccp setup
  ccp <provider-id> [args para claude...]
  ccp --list
  ccp --print <provider-id>
  ccp --help

  Sin argumentos ("ccp") se muestra esta ayuda; no abre la TUI.

EJEMPLOS
  ccp setup
  ccp opencode-go
  ccp opencode-go --model minimax-m3
  ccp --print opencode-go

TUI DE CONFIGURACIÓN (ccp setup)
  Abre una interfaz de terminal con el menú principal:
    Providers · Mappings · Salir
  Es una vía de 0 tokens (Node puro, sin llamadas a un modelo) y requiere una
  terminal interactiva. En Providers, Enter abre las acciones del proveedor:
  configurar endpoint (URL), configurar token (entrada oculta), probar conexión
  y eliminar credencial. En Mappings, Enter sobre un alias abre un selector de
  modelos con filtro (Ctrl+R refresca; última fila para ID manual), verifica
  contra el listado remoto y restaura los defaults. Si no hay TTY, imprime las
  alternativas del CLI.

QUÉ HACE ccp <provider-id>
  - Resuelve el token desde las variables de entorno del proveedor.
  - Exporta ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN y los
    ANTHROPIC_DEFAULT_<ALIAS>_MODEL del mapeo efectivo.
  - Elimina ANTHROPIC_API_KEY del entorno hijo (enviaría x-api-key).
  - Elimina ANTHROPIC_MODEL, ANTHROPIC_DEFAULT_MODEL y
    ANTHROPIC_SMALL_FAST_MODEL heredados para que los alias resuelvan con el
    mapeo del proveedor. Usa --model <alias|id> para fijar uno.
  - Ejecuta "claude" (o CCP_CLAUDE_BIN) con los argumentos restantes.
  - Nunca escribe el token en disco.

VARIABLES
  CCP_CLAUDE_BIN  Binario de Claude Code a ejecutar (por defecto "claude").
  CCP_HOME        Directorio de configuración (por defecto ~/.claude/providers).
  CCP_KEEP_MODEL  Conserva el ANTHROPIC_MODEL heredado (no recomendado).
  NO_COLOR        Desactiva colores (incluido el resaltado de la TUI).
`);
}

function printList() {
  const catalog = loadCatalog();
  const rows = catalog.map((provider) => {
    const token = resolveToken(provider, process.env);
    return [
      provider.id,
      provider.label,
      provider.plan || "-",
      provider.base_url,
      `${authEnvNames(provider).join(", ")} (${token ? "presente" : "ausente"})`,
    ];
  });
  console.log(
    table(rows, { headers: ["ID", "NOMBRE", "PLAN", "BASE URL", "TOKEN"] })
  );
}

function fail(message, code = 1) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(code);
}

function buildChildEnv(provider, token, mapping) {
  const childEnv = { ...process.env };
  delete childEnv.ANTHROPIC_API_KEY;
  // El modelo concreto heredado de una sesión padre gana sobre los alias y
  // anula el mapeo del proveedor. Se elimina salvo CCP_KEEP_MODEL=1.
  if (!process.env.CCP_KEEP_MODEL) {
    delete childEnv.ANTHROPIC_MODEL;
    delete childEnv.ANTHROPIC_DEFAULT_MODEL;
    delete childEnv.ANTHROPIC_SMALL_FAST_MODEL;
  }
  childEnv.ANTHROPIC_BASE_URL = providerBaseUrl(provider);
  childEnv.ANTHROPIC_AUTH_TOKEN = token.value;
  for (const [name, model] of Object.entries(mappingToEnv(mapping))) {
    childEnv[name] = model;
  }
  return childEnv;
}

function printEnvironment(provider, token, mapping, args) {
  const env = buildChildEnv(provider, token, mapping);
  const bin = process.env.CCP_CLAUDE_BIN || "claude";
  console.log(colors.bold(`Proveedor: ${provider.label} (${provider.id})`));
  console.log(
    `Token: ${redact(token.value)} desde ${
      token.source === "stored"
        ? `credencial almacenada (${token.backend})`
        : token.name
    }`
  );
  console.log("");
  console.log(colors.bold("Entorno que se aplicará"));
  console.log(`  ANTHROPIC_BASE_URL=${env.ANTHROPIC_BASE_URL}`);
  console.log(`  ANTHROPIC_AUTH_TOKEN=${redact(env.ANTHROPIC_AUTH_TOKEN)}`);
  for (const name of Object.keys(mappingToEnv(mapping)).sort()) {
    console.log(`  ${name}=${env[name]}`);
  }
  if (process.env.ANTHROPIC_API_KEY) {
    console.log(colors.warn("  (ANTHROPIC_API_KEY se eliminará del entorno hijo)"));
  }
  if (
    !process.env.CCP_KEEP_MODEL &&
    (process.env.ANTHROPIC_MODEL || process.env.ANTHROPIC_DEFAULT_MODEL)
  ) {
    console.log(
      colors.warn(
        "  (ANTHROPIC_MODEL/ANTHROPIC_DEFAULT_MODEL heredados se eliminan para que los alias usen el mapeo)"
      )
    );
  }
  console.log("");
  console.log(colors.bold("Comando"));
  console.log(`  ${bin}${args.length ? ` ${args.join(" ")}` : ""}`);
}

async function main() {
  const argv = process.argv.slice(2);

  if (argv[0] === "setup") {
    await runSetupTui();
    return;
  }

  if (
    argv.length === 0 ||
    argv[0] === "--help" ||
    argv[0] === "-h" ||
    argv[0] === "help"
  ) {
    printHelp();
    return;
  }
  if (argv[0] === "--list") {
    printList();
    return;
  }

  let printOnly = false;
  let id;
  let childArgs;
  if (argv[0] === "--print") {
    printOnly = true;
    id = argv[1];
    childArgs = argv.slice(2);
    if (!id) fail("falta el id del proveedor. Uso: ccp --print <provider-id>");
  } else {
    id = argv[0];
    childArgs = argv.slice(1);
  }

  let provider;
  try {
    provider = resolveProvider(loadCatalog(), id);
  } catch (err) {
    fail(err instanceof UserError ? err.message : String(err));
  }

  const token = resolveToken(provider, process.env);
  if (!token) {
    const names = authEnvNames(provider);
    const list = names.length ? names.join(" o ") : "ANTHROPIC_AUTH_TOKEN";
    process.stderr.write(`error: falta el token para "${provider.id}".\n`);
    process.stderr.write(`Define ${list} con tu clave (oc_sk_...).\n`);
    process.stderr.write(`Ejemplo: export ${names[0] || "ANTHROPIC_AUTH_TOKEN"}="oc_sk_..."\n`);
    process.stderr.write('Después vuelve a ejecutar "ccp <provider-id>".\n');
    process.exit(2);
  }

  const mapping = effectiveMapping(provider.id);
  const childEnv = buildChildEnv(provider, token, mapping);

  if (printOnly) {
    printEnvironment(provider, token, mapping, childArgs);
    return;
  }

  const bin = process.env.CCP_CLAUDE_BIN || "claude";
  const child = spawn(bin, childArgs, {
    stdio: "inherit",
    env: childEnv,
    // En Windows los lanzadores .cmd requieren shell; en mac/Linux no.
    shell: process.platform === "win32",
  });

  child.on("error", (err) => {
    if (err && err.code === "ENOENT") {
      fail(
        `no se encontró el ejecutable "${bin}". Instala Claude Code o define CCP_CLAUDE_BIN ` +
          `con la ruta al binario.`,
        127
      );
      return;
    }
    fail(`no se pudo lanzar "${bin}": ${err && err.message ? err.message : String(err)}`);
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      process.exit(1);
      return;
    }
    process.exit(code === null || code === undefined ? 1 : code);
  });
}

main().catch((err) => fail(err && err.message ? err.message : String(err)));
