/**
 * Utilidades de formato de texto. Sin dependencias y sin console.
 */

function colorEnabled() {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR === "0") return false;
  return Boolean(process.stdout && process.stdout.isTTY);
}

function paint(code, text) {
  const value = String(text);
  if (!colorEnabled()) return value;
  return `\u001b[${code}m${value}\u001b[0m`;
}

export const colors = {
  ok: (text) => paint("32", text),
  warn: (text) => paint("33", text),
  err: (text) => paint("31", text),
  dim: (text) => paint("2", text),
  bold: (text) => paint("1", text),
};

/**
 * Tabla de texto alineada. `rows` es un array de arrays; `headers` opcional.
 * No usa colores para que el ancho sea estable.
 */
export function table(rows, { headers } = {}) {
  const body = (rows || []).map((row) => (Array.isArray(row) ? row : [row]));
  const head = Array.isArray(headers) ? headers : null;
  if (body.length === 0 && !head) return "";

  const columnCount = Math.max(
    head ? head.length : 0,
    ...body.map((row) => row.length),
    0
  );
  const widths = new Array(columnCount).fill(0);

  const measure = (row) => {
    for (let i = 0; i < columnCount; i += 1) {
      const cell = row[i] === undefined || row[i] === null ? "" : String(row[i]);
      widths[i] = Math.max(widths[i], cell.length);
    }
  };
  if (head) measure(head);
  body.forEach(measure);

  const formatRow = (row) => {
    const cells = [];
    for (let i = 0; i < columnCount; i += 1) {
      const cell = row[i] === undefined || row[i] === null ? "" : String(row[i]);
      cells.push(i === columnCount - 1 ? cell : cell.padEnd(widths[i]));
    }
    return cells.join("  ").replace(/\s+$/, "");
  };

  const lines = [];
  if (head) {
    lines.push(formatRow(head));
    lines.push(widths.map((width) => "-".repeat(Math.max(width, 1))).join("  "));
  }
  for (const row of body) lines.push(formatRow(row));
  return lines.join("\n");
}

/** Oculta un secreto mostrando solo los extremos de valores largos. */
export function redact(secret) {
  const value = secret === undefined || secret === null ? "" : String(secret);
  if (value.length <= 8) return "***";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

/** Latencia legible. */
export function formatMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return "-";
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(2)} s`;
}
