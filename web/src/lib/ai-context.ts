import type { Catalog, CatalogTable, Cell, Column, Connection, Driver } from "../api/types";
import { driverLabel } from "./format";

/** Where the editor stands: its text, selection and cursor (offsets). */
export interface EditorSnapshot {
  doc: string;
  from: number;
  to: number;
  head: number;
}

// Budgets in characters. The structure goes into the system prompt on every
// request; the editor goes with every question.
const SCHEMA_BUDGET = 24_000;
const EDITOR_BUDGET = 30_000;
const SELECTION_BUDGET = 6_000;
const STATEMENT_BUDGET = 2_000;

/**
 * Describes the database for the system prompt: the dialect, where queries
 * run, and the tables, with columns while they fit the budget.
 */
/**
 * The catalog cut down to one schema, for a chat kept to the database the
 * user selected.
 */
export function scopeCatalog(catalog: Catalog, schema: string): Catalog {
  return { ...catalog, schemas: catalog.schemas.filter((s) => s.name === schema) };
}

const ACROSS = new RegExp(
  [
    /跨\s*(数据)?库|跨\s*schema|(其他|其它|别的|另外的?|所有|全部|各个|多个)\s*(的)?\s*(数据库|库|schema)|全库|各库/
      .source,
    /\b(across|cross[\s-]?)\s*(all\s+|other\s+|the\s+)?(databases?|schemas?|dbs?)\b/.source,
    /\b(other|another|all|every|each|multiple)\s+(the\s+)?(databases?|schemas?|dbs?)\b/.source,
  ].join("|"),
  "i",
);

/**
 * Whether the user asked to look beyond the selected database: in so many
 * words, or by naming another one.
 */
export function asksAcrossDatabases(texts: string[], catalog: Catalog | undefined, selected: string): boolean {
  const others = (catalog?.schemas ?? []).map((s) => s.name).filter((n) => n !== selected && n.length >= 2);
  return texts.some(
    (text) =>
      ACROSS.test(text) ||
      others.some((name) =>
        new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_]|$)`, "i").test(text),
      ),
  );
}

/**
 * Describes the database for the system prompt. With `others`, the chat is
 * kept to `selected` and `catalog` holds only it; `others` are the rest.
 */
export function databaseContext(
  driver: Driver,
  catalog: Catalog | undefined,
  selected: string,
  others?: string[],
): string {
  const dialect = driverLabel[driver];
  const unit = driver === "mysql" ? "数据库" : "schema";
  // "在 schema x 中" but "在数据库 x 中": spaces only around Latin words.
  const spaced = driver === "mysql" ? unit : ` ${unit} `;
  const target = selected || catalog?.defaultSchema || "";
  const lines = [`数据库类型：${dialect}`];
  if (target) {
    const how = selected ? "用户在标签页上选择的" : "连接的默认";
    lines.push(`查询在${spaced}${target} 中执行（${how}），这里的表不用写${spaced}前缀。`.replace(/ +/g, " "));
  } else {
    lines.push(`查询没有选定${unit}，表名需要带上${spaced}前缀。`.replace(/ +/g, " "));
  }
  if (others) {
    lines.push(
      `这次只在${spaced}${target} 中查：用户选定了它，没有要求跨库。其他${unit}${others.length ? `（${others.join("、")}）` : ""}不在范围内，工具也查不到；${target} 里找不到需要的数据时，告诉用户，问要不要跨库查，不要自己去别处找。`.replace(
        / +/g,
        " ",
      ),
    );
  }
  if (!catalog) {
    lines.push("表结构还没有加载，需要时用 list_tables、describe_tables 查询。");
    return lines.join("\n");
  }

  const legend = "「」里是注释，pk 表示主键";
  const full = catalog.schemas.flatMap((schema) =>
    schema.tables.length
      ? schema.tables.map((table) => `${schema.name}.${tableLine(table)}`)
      : [`${schema.name}：（空）`],
  );
  if (size(full) <= SCHEMA_BUDGET) {
    lines.push(`全部表（${unit}.表(列 类型, …)，${legend}）：`, ...full);
    return lines.join("\n");
  }

  // Too big for columns: how many tables each holds, and the names (with
  // comments) of the tables where queries run. The rest is searched for.
  const tables = catalog.schemas.reduce((n, s) => n + s.tables.length, 0);
  lines.push(
    `表太多，这里放不下全部结构：共 ${catalog.schemas.length} 个${driver === "mysql" ? unit : " " + unit}、${tables} 张表。` +
      `找表用 search_schema（按名字和注释搜索），看列用 describe_tables。`,
  );
  lines.push(
    ...fit(
      [`各${spaced}的表数：${catalog.schemas.map((s) => `${s.name} ${s.tables.length}`).join("，")}`],
      SCHEMA_BUDGET / 4,
    ),
  );
  const home = catalog.schemas.find((s) => s.name === target);
  if (home?.tables.length) {
    const names = home.tables.map((t) => tableName(t, 40));
    const rows: string[] = [];
    for (let i = 0; i < names.length; i += 10) rows.push(names.slice(i, i + 10).join("，"));
    lines.push(`${target} 中的表（${legend}）：`, ...fit(rows, SCHEMA_BUDGET - size(lines)));
  }
  if (catalog.truncated) lines.push("（数据库的列太多，结构信息本身就不完整。）");
  return lines.join("\n");
}

/**
 * The saved connections, for cross-database scripts: name, kind, default
 * database. Empty when the tab's connection is the only one.
 */
export function connectionsContext(connections: Connection[], currentId: number): string {
  if (connections.length < 2) return "";
  return connections
    .map((c) => {
      const notes: string[] = [driverLabel[c.driver]];
      if (c.database) notes.push(`默认${c.driver === "mysql" ? "库" : "数据库"} ${c.database}`);
      if (c.id === currentId) notes.push("当前");
      if (connections.some((o) => o.id !== c.id && o.name === c.name)) notes.push("有重名，不能用在跨库脚本里");
      return `- ${c.name}（${notes.join("，")}）`;
    })
    .join("\n");
}

/** A comment on one line, clipped. */
export function clean(comment: string | undefined, max: number): string {
  const text = (comment ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

const note = (comment: string | undefined, max: number) => {
  const text = clean(comment, max);
  return text ? `「${text}」` : "";
};

/** A table's name, kind and comment. */
export function tableName(table: CatalogTable, max = 80): string {
  return `${table.name}${table.kind === "view" ? "（视图）" : ""}${note(table.comment, max)}`;
}

/** A table on one line: name, comment and columns. */
export function tableLine(table: CatalogTable): string {
  const cols = table.columns
    .map((c) => `${c.name} ${c.type}${c.primaryKey ? " pk" : ""}${note(c.comment, 30)}`)
    .join(", ");
  return `${tableName(table, 60)}(${cols})`;
}

const size = (lines: string[]) => lines.reduce((n, l) => n + l.length + 1, 0);

function fit(lines: string[], budget: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > budget) {
      out.push("……（其余省略）");
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out;
}

export interface LastError {
  message: string;
  /** The statement that failed, when known. */
  statement?: string;
}

/**
 * The user's message as sent to the model: the editor as it is now (and the
 * last error) ahead of what the user typed.
 */
export function userContent(text: string, editor: EditorSnapshot, lastError?: LastError, result?: string): string {
  const parts = [`<editor>\n${describeEditor(editor)}\n</editor>`];
  if (lastError) {
    const statement = lastError.statement ? `\n出错的语句：\n${clip(lastError.statement, STATEMENT_BUDGET)}` : "";
    parts.push(`<error>\n上次执行报错：${lastError.message}${statement}\n</error>`);
  }
  if (result) parts.push(`<result>\n${result}\n</result>`);
  parts.push(text);
  return parts.join("\n\n");
}

/** A result the user chose to show the model, as it appears in the grid. */
export interface SharedResult {
  /** The statement that produced it. */
  statement: string;
  columns: Column[];
  /** The rows as shown: sorted and filtered like the grid. */
  rows: Cell[][];
  /** Rows loaded, before filtering. */
  loaded: number;
  rowCount: number;
  rowCountAtLeast?: boolean;
  /** How the grid was sorted and filtered, in words; "" if it was not. */
  view: string;
}

export const SHARED_ROWS = 5;
const SHARED_COLUMNS = 50;
const SHARED_CELL = 200;

/**
 * The part of a result that goes to the model when the user asks: the
 * statement, the columns, how many rows, and the first few rows, with long
 * values cut short.
 */
export function describeResult(r: SharedResult): string {
  const total = r.rowCountAtLeast
    ? `至少 ${r.rowCount} 行（读到行数上限就停止了，没有统计总数），加载了 ${r.loaded} 行`
    : r.loaded < r.rowCount
      ? `共 ${r.rowCount} 行，只加载了前 ${r.loaded} 行`
      : `共 ${r.rowCount} 行`;
  const columns = r.columns.slice(0, SHARED_COLUMNS);
  const moreColumns = r.columns.length > columns.length ? `……另有 ${r.columns.length - columns.length} 列未附上` : "";
  const lines = [
    "用户附上了这次查询的结果概况：",
    "<sql>",
    clip(r.statement, STATEMENT_BUDGET),
    "</sql>",
    total + "。",
    `列（${r.columns.length} 列）：${columns.map((c) => `${c.name} ${c.type}`).join(", ")}${moreColumns}`,
  ];
  if (r.view) lines.push(`表格里${r.view}，剩 ${r.rows.length} 行。`);
  if (r.rows.length === 0) {
    lines.push("没有数据行。");
    return lines.join("\n");
  }
  const cell = (v: Cell) => (v === null ? "NULL" : clean(v, SHARED_CELL).replace(/\t/g, " "));
  const shown = r.rows.slice(0, SHARED_ROWS);
  lines.push(
    `前 ${shown.length} 行（制表符分隔，NULL 即空值，过长的值已截断）：`,
    columns.map((c) => c.name).join("\t"),
    ...shown.map((row) => row.slice(0, columns.length).map(cell).join("\t")),
  );
  return lines.join("\n");
}

export function describeEditor({ doc, from, to, head }: EditorSnapshot): string {
  if (doc.trim() === "") return "编辑器是空的。";
  const lineOf = (pos: number) => doc.slice(0, pos).split("\n").length;
  const total = doc.split("\n").length;
  let where = `共 ${total} 行，光标在第 ${lineOf(head)} 行`;
  const selected = doc.slice(from, to);
  if (from !== to) where += `，选中了第 ${lineOf(from)}–${lineOf(to)} 行`;
  const lines = [`编辑器内容（${where}）：`, "<sql>", clip(doc, EDITOR_BUDGET), "</sql>"];
  if (from !== to && (doc.length > EDITOR_BUDGET || selected.length <= SELECTION_BUDGET)) {
    lines.push("选中的部分：", "<selection>", clip(selected, SELECTION_BUDGET), "</selection>");
  }
  return lines.join("\n");
}

function clip(text: string, budget: number): string {
  return text.length <= budget
    ? text
    : `${text.slice(0, budget)}\n……（后面还有 ${text.length - budget} 个字符，未附上）`;
}
