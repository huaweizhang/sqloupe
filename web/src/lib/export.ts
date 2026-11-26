import type { Cell, Column } from "../api/types";

/**
 * Serializes a result as delimited text. Values containing the separator,
 * quotes or line breaks are quoted (RFC 4180), which spreadsheets also accept
 * on paste. NULL becomes an empty field.
 */
export function toDelimited(columns: Column[], rows: Cell[][], separator: "," | "\t"): string {
  const needsQuotes = new RegExp(`["\\r\\n${separator}]`);
  const field = (value: Cell) => {
    if (value === null) return "";
    return needsQuotes.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  };
  const lines = [columns.map((c) => field(c.name)), ...rows.map((row) => row.map(field))];
  return lines.map((line) => line.join(separator)).join("\r\n");
}

export function downloadText(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = Object.assign(document.createElement("a"), { href: url, download: filename });
  link.click();
  URL.revokeObjectURL(url);
}
