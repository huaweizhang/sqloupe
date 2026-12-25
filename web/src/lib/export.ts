import type { Cell, Column, Kind } from "../api/types";

/**
 * Serializes a result as delimited text. Values containing the separator,
 * quotes or line breaks are quoted (RFC 4180), which spreadsheets also accept
 * on paste. NULL becomes an empty field.
 */
export function toDelimited(columns: Column[], rows: Cell[][], separator: "," | "\t"): string {
  return [columns.map((c) => c.name), ...rows].map((line) => delimitedLine(line, separator)).join("\r\n");
}

/** One row as a delimited line, without the header: what a spreadsheet copies of a row. */
export function delimitedLine(row: Cell[], separator: "," | "\t"): string {
  const needsQuotes = new RegExp(`["\\r\\n${separator}]`);
  const field = (value: Cell) => {
    if (value === null) return "";
    return needsQuotes.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  };
  return row.map(field).join(separator);
}

/** A result set together with the SQL that produced it. */
export interface NamedResult {
  statement: string;
  columns: Column[];
  rows: Cell[][];
}

/**
 * Serializes rows as a pretty-printed JSON array of objects keyed by column
 * name. Numbers, booleans and JSON values keep their type; because the JSON
 * is written as text, big integers and decimals stay exact.
 */
export function toJSON(columns: Column[], rows: Cell[][]): string {
  return jsonRows(columns, rows, "");
}

/** One row as a pretty-printed JSON object keyed by column name, typed like toJSON. */
export function rowToJSON(columns: Column[], row: Cell[]): string {
  if (columns.length === 0) return "{}";
  const keys = uniqueKeys(columns.map((c) => c.name)).map((k) => JSON.stringify(k));
  const fields = row.map((value, i) => `  ${keys[i]}: ${jsonValue(value, columns[i].kind)}`);
  return `{\n${fields.join(",\n")}\n}`;
}

/** Several result sets as one JSON array: `[{ statement, rows }, …]`. */
export function resultsToJSON(results: NamedResult[]): string {
  if (results.length === 0) return "[]";
  const items = results.map(
    (r) =>
      `  {\n    "statement": ${JSON.stringify(r.statement)},\n    "rows": ${jsonRows(r.columns, r.rows, "    ")}\n  }`,
  );
  return `[\n${items.join(",\n")}\n]`;
}

function jsonRows(columns: Column[], rows: Cell[][], indent: string): string {
  if (rows.length === 0) return "[]";
  const keys = uniqueKeys(columns.map((c) => c.name)).map((k) => JSON.stringify(k));
  const objects = rows.map((row) => {
    const fields = row.map((value, i) => `${indent}    ${keys[i]}: ${jsonValue(value, columns[i].kind)}`);
    return `${indent}  {\n${fields.join(",\n")}\n${indent}  }`;
  });
  return `[\n${objects.join(",\n")}\n${indent}]`;
}

const jsonNumber = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

function jsonValue(value: Cell, kind: Kind): string {
  if (value === null) return "null";
  switch (kind) {
    case "number":
      // Emit the database's own digits; NaN, Infinity or money ("$1.00") stay strings.
      if (jsonNumber.test(value)) return value;
      break;
    case "bool":
      if (value === "t" || value === "true") return "true";
      if (value === "f" || value === "false") return "false";
      break;
    case "json":
      if (isJSON(value)) return value;
      break;
  }
  return JSON.stringify(value);
}

function isJSON(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Repeated column names (e.g. `id` from both sides of a join) become id, id_2, … */
function uniqueKeys(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    let key = name;
    for (let n = 2; used.has(key); n++) key = `${name}_${n}`;
    used.add(key);
    return key;
  });
}

export function downloadText(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = Object.assign(document.createElement("a"), { href: url, download: filename });
  link.click();
  URL.revokeObjectURL(url);
}
