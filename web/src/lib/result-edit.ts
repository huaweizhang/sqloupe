// Editing a result's rows in the grid: which results can be edited, the
// changes waiting to be applied, the request that applies them and the rows
// that come back.
//
// A result can be edited when its columns come from one table (the server
// says where each column comes from), it holds that table's key, and its rows
// are not groups (GROUP BY or aggregates, read from the statement). Changes
// are kept apart from the rows until they are applied, keyed by the row
// arrays themselves, so sorting and filtering do not lose them.
import type { Catalog, CatalogTable, Cell, Column, Driver, Edit, EditChange, EditResult } from "../api/types";
import { tokenize } from "./sql-refs";

export interface EditTarget {
  schema: string;
  table: string;
  /** The columns that pick out one row, and where each is in the result. */
  key: string[];
  keyColumns: number[];
  /** Per result column: its table column, for every column from the table. */
  sources: (string | undefined)[];
  /** Per result column: whether its values can be changed. */
  editable: boolean[];
  /** The table's columns in the result, once each: read back after a change. */
  columns: string[];
  numbers: string[];
}

/** Why a result that comes from tables cannot be edited. */
export type ReadOnlyReason =
  | { kind: "manyTables" }
  | { kind: "grouped" }
  | { kind: "view"; table: string }
  | { kind: "noKey"; table: string }
  | { kind: "keyMissing"; table: string; columns: string[] }
  | { kind: "binaryKey"; table: string };

/**
 * What a result's rows can be written to. Undefined when no column comes
 * from a table the catalog knows (expressions, SHOW, a cross-database step):
 * there is nothing to explain then.
 */
export function editTarget(
  columns: Column[],
  catalog: Catalog | undefined,
  driver: Driver,
  statement = "",
): EditTarget | ReadOnlyReason | undefined {
  if (!catalog) return;
  const resolved = columns.map((c) => resolveSource(c, catalog, driver));
  const tables = new Set(resolved.filter(Boolean).map((r) => r!.table));
  if (tables.size === 0) return;
  // A grouped row stands for many table rows, though its columns still name
  // their table: deleting it would delete the one row its key happens to name.
  if (groupsRows(statement, driver)) return { kind: "grouped" };
  if (tables.size > 1) return { kind: "manyTables" };
  const { schema, table } = resolved.find(Boolean)!;
  const name = table.name;
  if (table.kind === "view") return { kind: "view", table: name };

  const sources = resolved.map((r) => r?.column);
  const keyNames = tableKey(table, sources);
  if (!keyNames) return { kind: "noKey", table: name };
  const missing = keyNames.filter((k) => !sources.includes(k));
  if (missing.length > 0) return { kind: "keyMissing", table: name, columns: missing };
  const keyColumns = keyNames.map((k) => sources.indexOf(k));
  // Binary values are shown as 0x…, which would be written as that text.
  if (keyColumns.some((i) => columns[i].kind === "binary")) return { kind: "binaryKey", table: name };

  // Each table column is edited in its first place only.
  const editable = sources.map((s, i) => s !== undefined && sources.indexOf(s) === i && columns[i].kind !== "binary");
  const names = [...new Set(sources.filter((s): s is string => s !== undefined))];
  const numbers = names.filter((n) => columns[sources.indexOf(n)].kind === "number");
  return { schema, table: name, key: keyNames, keyColumns, sources, editable, columns: names, numbers };
}

const AGGREGATES = new Set(
  `count sum avg min max array_agg string_agg json_agg jsonb_agg json_object_agg jsonb_object_agg json_objectagg
  json_arrayagg xmlagg bool_and bool_or every bit_and bit_or bit_xor stddev stddev_pop stddev_samp std variance
  var_pop var_samp corr covar_pop covar_samp percentile_cont percentile_disc mode range_agg range_intersect_agg
  any_value group_concat grouping`.split(/\s+/),
);
const QUERY_START = new Set(["select", "with", "values", "table"]);
// Clause words: they tell whether a subquery that follows supplies rows.
const CLAUSES = new Set(
  `select from where group having order limit offset window union intersect except returning on using set into
  values with`.split(/\s+/),
);

/**
 * Whether the statement's rows are groups: GROUP BY, HAVING or an aggregate
 * call (not a window one) in the query itself, or in a subquery or CTE it
 * reads rows from. A subquery that only filters or computes a value (in
 * WHERE, in the select list) does not count. Aggregates are known by name, so
 * a user-defined one is missed.
 */
export function groupsRows(sql: string, driver: Driver): boolean {
  const tokens = tokenize(sql, driver);
  const word = (i: number) => (tokens[i]?.kind === "word" ? tokens[i].text.toLowerCase() : undefined);
  const punct = (i: number, p: string) => tokens[i]?.kind === "punct" && tokens[i].text === p;
  /** The index after the parenthesis that closes the one at `open`. */
  const close = (open: number) => {
    for (let depth = 0, i = open; i < tokens.length; i++) {
      if (punct(i, "(")) depth++;
      else if (punct(i, ")") && --depth === 0) return i + 1;
    }
    return tokens.length;
  };
  // One frame per open parenthesis. `rows`: this query block's rows are the
  // result's rows. A parenthesis that is not a subquery (function arguments,
  // an expression, a join group) belongs to the block around it.
  const stack: { rows: boolean; clause: string }[] = [{ rows: true, clause: "" }];
  for (let i = 0; i < tokens.length; i++) {
    const top = stack[stack.length - 1];
    if (punct(i, "(")) {
      if (QUERY_START.has(word(i + 1) ?? "")) {
        stack.push({ rows: top.rows && (top.clause === "from" || top.clause === "with"), clause: "" });
      } else stack.push({ ...top });
      continue;
    }
    if (punct(i, ")")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    // In a FROM list after ON or USING, a comma starts the next table.
    if (punct(i, ",") && (top.clause === "on" || top.clause === "using")) top.clause = "from";
    const w = word(i);
    if (!w) continue;
    if (w === "join") top.clause = "from";
    else if (CLAUSES.has(w) && !(w === "with" && top.clause !== "")) top.clause = w;
    if (!top.rows) continue;
    if ((w === "group" && word(i + 1) === "by") || w === "having") return true;
    if (w === "within" && word(i + 1) === "group") return true;
    if (AGGREGATES.has(w) && punct(i + 1, "(") && !punct(i - 1, ".")) {
      let after = close(i + 1);
      if (word(after) === "filter" && punct(after + 1, "(")) after = close(after + 1);
      if (word(after) !== "over") return true;
    }
  }
  return false;
}

export const isTarget = (t: EditTarget | ReadOnlyReason | undefined): t is EditTarget =>
  t !== undefined && !("kind" in t);

/**
 * The columns that pick out a row: the primary key, or else a unique key of
 * NOT NULL columns, preferring one the result holds.
 */
function tableKey(table: CatalogTable, sources: (string | undefined)[]): string[] | undefined {
  const primary = table.columns.filter((c) => c.primaryKey).map((c) => c.name);
  if (primary.length > 0) return primary;
  const notNull = new Set(table.columns.filter((c) => c.notNull).map((c) => c.name));
  const candidates = (table.indexes ?? []).filter(
    (ix) => ix.unique && ix.columns.length > 0 && ix.columns.every((c) => notNull.has(c)),
  );
  return (candidates.find((ix) => ix.columns.every((c) => sources.includes(c))) ?? candidates[0])?.columns;
}

interface Resolved {
  schema: string;
  table: CatalogTable;
  column: string;
}

function resolveSource(column: Column, catalog: Catalog, driver: Driver): Resolved | undefined {
  const src = column.source;
  if (!src) return;
  if (driver === "postgres") {
    if (!src.oid) return;
    for (const schema of catalog.schemas) {
      const table = schema.tables.find((t) => t.oid === src.oid);
      if (!table) continue;
      const col = table.columns.find((c) => c.attnum === src.attnum);
      return col && { schema: schema.name, table, column: col.name };
    }
    return;
  }
  if (!src.schema || !src.table || !src.column) return;
  // Names as the server reports them, which may differ in case from the
  // catalog's where table names are case-insensitive.
  const schema = findName(catalog.schemas, src.schema);
  const table = schema && findName(schema.tables, src.table);
  const col = table && findName(table.columns, src.column);
  return col && { schema: schema.name, table, column: col.name };
}

function findName<T extends { name: string }>(list: T[], name: string): T | undefined {
  return list.find((x) => x.name === name) ?? list.find((x) => x.name.toLowerCase() === name.toLowerCase());
}

// --- pending changes ---------------------------------------------------------

/** A value of a new row; undefined leaves the column to its default. */
export type NewCell = Cell | undefined;

export interface Draft {
  /** Changed cells of loaded rows: the row, then result column → value. */
  updates: ReadonlyMap<Cell[], ReadonlyMap<number, Cell>>;
  deletes: ReadonlySet<Cell[]>;
  /** New rows, a value per result column. */
  inserts: readonly NewCell[][];
}

export const emptyDraft: Draft = { updates: new Map(), deletes: new Set(), inserts: [] };

/** Changes a cell of a loaded row; writing back what it was undoes the change. */
export function setCell(d: Draft, row: Cell[], column: number, value: Cell): Draft {
  const updates = new Map(d.updates);
  const cells = new Map(updates.get(row));
  if (value === row[column]) cells.delete(column);
  else cells.set(column, value);
  if (cells.size > 0) updates.set(row, cells);
  else updates.delete(row);
  return { ...d, updates };
}

export function toggleDelete(d: Draft, row: Cell[]): Draft {
  const deletes = new Set(d.deletes);
  if (!deletes.delete(row)) deletes.add(row);
  return { ...d, deletes };
}

export const addRow = (d: Draft, width: number): Draft => ({
  ...d,
  inserts: [...d.inserts, new Array<NewCell>(width).fill(undefined)],
});

export function setNewCell(d: Draft, index: number, column: number, value: NewCell): Draft {
  const inserts = d.inserts.slice();
  inserts[index] = inserts[index].slice();
  inserts[index][column] = value;
  return { ...d, inserts };
}

export const removeNewRow = (d: Draft, index: number): Draft => ({
  ...d,
  inserts: d.inserts.filter((_, i) => i !== index),
});

/** How many rows the draft changes, adds or deletes. */
export function changeCount(d: Draft): number {
  let n = d.deletes.size + d.inserts.length;
  for (const row of d.updates.keys()) if (!d.deletes.has(row)) n++;
  return n;
}

/** The value a cell shows: the pending one, if any. */
export function draftValue(d: Draft, row: Cell[], column: number): Cell {
  const cells = d.updates.get(row);
  return cells?.has(column) ? cells.get(column)! : row[column];
}

/** Drops changes to rows that are no longer loaded (e.g. read again). */
export function keepLoaded(d: Draft, rows: Cell[][]): Draft {
  const loaded = new Set(rows);
  if ([...d.updates.keys(), ...d.deletes].every((r) => loaded.has(r))) return d;
  return {
    updates: new Map([...d.updates].filter(([r]) => loaded.has(r))),
    deletes: new Set([...d.deletes].filter((r) => loaded.has(r))),
    inserts: d.inserts,
  };
}

// --- applying -----------------------------------------------------------------

/** What each change of an Edit is about: a loaded row, or a new row by index. */
export type ChangeOrigin = { row: Cell[] } | { insert: number };

/**
 * The request that applies a draft. Deletes go first, so that a new row may
 * take a deleted one's key, then updates, then inserts.
 */
export function buildEdit(d: Draft, target: EditTarget): { edit: Edit; origins: ChangeOrigin[] } {
  const changes: EditChange[] = [];
  const origins: ChangeOrigin[] = [];
  const keyOf = (row: Cell[]) => target.keyColumns.map((i) => row[i]);
  const usable = (key: Cell[]): key is string[] => key.every((v) => v !== null);

  // The same row can be in a result twice (a join on it, say): delete it once.
  const deleted = new Set<string>();
  for (const row of d.deletes) {
    const key = keyOf(row);
    const id = JSON.stringify(key);
    if (!usable(key) || deleted.has(id)) continue;
    deleted.add(id);
    changes.push({ op: "delete", key });
    origins.push({ row });
  }
  for (const [row, cells] of d.updates) {
    const key = keyOf(row);
    if (d.deletes.has(row) || !usable(key)) continue;
    const set = [...cells]
      .filter(([i]) => target.editable[i])
      .sort(([a], [b]) => a - b)
      .map(([i, value]) => ({ column: target.sources[i]!, value }));
    if (set.length === 0) continue;
    changes.push({ op: "update", key, set });
    origins.push({ row });
  }
  d.inserts.forEach((cells, index) => {
    const set = cells.flatMap((value, i) =>
      value !== undefined && target.editable[i] ? [{ column: target.sources[i]!, value }] : [],
    );
    changes.push({ op: "insert", set });
    origins.push({ insert: index });
  });

  const edit: Edit = {
    schema: target.schema,
    table: target.table,
    key: target.key,
    columns: target.columns,
    numbers: target.numbers,
    changes,
  };
  return { edit, origins };
}

/**
 * The result's rows once an Edit succeeded: deleted rows gone, changed rows
 * as the database stored them, new rows at the end. A row that could not be
 * read back keeps the values written; the columns of a new row that do not
 * come from the table are NULL.
 */
export function applyEditResult(
  rows: Cell[][],
  d: Draft,
  target: EditTarget,
  built: { edit: Edit; origins: ChangeOrigin[] },
  result: EditResult,
): { rows: Cell[][]; inserted: number; deleted: number } {
  const stored = (returned: Cell[] | null | undefined, i: number, fallback: Cell): Cell => {
    const source = target.sources[i];
    if (!returned || source === undefined) return fallback;
    return returned[target.columns.indexOf(source)] ?? null;
  };
  const deleted = new Set<Cell[]>();
  const updated = new Map<Cell[], Cell[] | null>();
  const added: Cell[][] = [];

  built.edit.changes.forEach((change, n) => {
    const origin = built.origins[n];
    const returned = result.rows?.[n];
    if ("insert" in origin) {
      const cells = d.inserts[origin.insert];
      added.push(cells.map((v, i) => stored(returned, i, v ?? null)));
    } else if (change.op === "delete") {
      deleted.add(origin.row);
    } else {
      updated.set(origin.row, returned ?? null);
    }
  });
  // Every copy of a deleted row goes.
  const deletedKeys = new Set([...deleted].map((r) => JSON.stringify(target.keyColumns.map((i) => r[i]))));

  const next: Cell[][] = [];
  let removed = 0;
  for (const row of rows) {
    if (deleted.has(row) || deletedKeys.has(JSON.stringify(target.keyColumns.map((i) => row[i])))) {
      removed++;
      continue;
    }
    if (!updated.has(row)) {
      next.push(row);
      continue;
    }
    const returned = updated.get(row);
    next.push(row.map((_, i) => stored(returned, i, draftValue(d, row, i))));
  }
  return { rows: [...next, ...added], inserted: added.length, deleted: removed };
}
