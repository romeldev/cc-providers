// Entry point para que `node --test tests/` funcione en versiones de Node que
// resuelven el directorio como módulo. Importa y registra ambas suites.
import "./units.test.mjs";
import "./secrets.test.mjs";
import "./tui.test.mjs";
import "./cli.test.mjs";
