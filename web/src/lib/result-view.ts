// Sorting and filtering of a loaded result, in the browser: only the rows
// that were loaded take part, and the rows themselves are never reordered
// (the view is a list of row indexes).
import type { Cell, Column } from "../api/types";

export interface Sort {
  column: number;
  dir: "asc" | "desc";
}

/** The next sort after a click on a column's header: ascending, descending, off. */
export function nextSort(current: Sort | undefined, column: number): Sort | undefined {
  if (current?.column !== column) return { column, dir: "asc" };
  return current.dir === "asc" ? { column, dir: "desc" } : undefined;
}

/**
 * The rows to show, as indexes into `rows`: those containing `filter` in
 * any cell (case-insensitive; "null" finds NULLs), in the sort's order.
 * NULLs sort last either way, like PostgreSQL's ascending default.
 */
export function viewRows(columns: Column[], rows: Cell[][], sort: Sort | undefined, filter: string): number[] {
  let order = rows.map((_, i) => i);
  const needle = filter.trim().toLowerCase();
  if (needle) order = order.filter((i) => rows[i].some((cell) => (cell ?? "null").toLowerCase().includes(needle)));
  if (!sort) return order;

  const kind = columns[sort.column]?.kind;
  const compare = kind === "number" ? compareNumbers : compareText;
  const sign = sort.dir === "asc" ? 1 : -1;
  // Stable: rows that compare equal keep the order the server sent.
  return order.sort((a, b) => {
    const x = rows[a][sort.column];
    const y = rows[b][sort.column];
    if (x === null || y === null) return x === y ? a - b : x === null ? 1 : -1;
    return sign * compare(x, y) || a - b;
  });
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const compareText = (a: string, b: string) => collator.compare(a, b);

// A plain decimal: what bigint, numeric and decimal columns hold.
const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?$/;

/**
 * Compares two numbers as written, exactly: bigint and numeric values may
 * have more digits than a double keeps. What is not a plain decimal
 * (1e21, NaN, Infinity, money such as $1,234.00) is compared as a double,
 * after dropping currency signs and group separators, and failing that as text.
 */
export function compareNumbers(a: string, b: string): number {
  const x = DECIMAL.exec(a.trim());
  const y = DECIMAL.exec(b.trim());
  if (x && y && (x[2] || x[3]) && (y[2] || y[3])) return compareDecimals(x, y);
  const fx = toDouble(a);
  const fy = toDouble(b);
  if (Number.isNaN(fx) || Number.isNaN(fy)) {
    // NaN sorts above every number, as in PostgreSQL.
    if (Number.isNaN(fx) && Number.isNaN(fy)) return compareText(a, b);
    return Number.isNaN(fx) ? 1 : -1;
  }
  return fx === fy ? 0 : fx < fy ? -1 : 1;
}

function toDouble(s: string): number {
  const t = s.trim();
  if (/^[+-]?(infinity|inf)$/i.test(t)) return t.startsWith("-") ? -Infinity : Infinity;
  // Money: "$1,234.56", "-$5.00", "(5.00)" are all PostgreSQL's money output.
  const negative = t.startsWith("-") || (t.startsWith("(") && t.endsWith(")"));
  const digits = t.replace(/[^\d.eE+-]/g, "").replace(/^[+-]/, "");
  const n = digits === "" ? NaN : Number(digits);
  return negative ? -n : n;
}

function compareDecimals(x: RegExpExecArray, y: RegExpExecArray): number {
  const neg = (m: RegExpExecArray) => m[1] === "-" && /[1-9]/.test(m[2] + (m[3] ?? ""));
  const nx = neg(x);
  const ny = neg(y);
  if (nx !== ny) return nx ? -1 : 1;
  const magnitude = compareMagnitude(x[2], x[3] ?? "", y[2], y[3] ?? "");
  return nx ? -magnitude : magnitude;
}

function compareMagnitude(intA: string, fracA: string, intB: string, fracB: string): number {
  const a = intA.replace(/^0+/, "");
  const b = intB.replace(/^0+/, "");
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a !== b) return a < b ? -1 : 1;
  const width = Math.max(fracA.length, fracB.length);
  const fa = fracA.padEnd(width, "0");
  const fb = fracB.padEnd(width, "0");
  return fa === fb ? 0 : fa < fb ? -1 : 1;
}
