// The tools the model calls, run in the browser: they need the editor and the
// catalog, which live here. Declared for the model in internal/server/ai_prompt.go.
import type { Catalog, CatalogSchema, CatalogTable, Driver } from "../api/types";
import { clean, tableName, type EditorSnapshot } from "./ai-context";
import { isCrossScript, parseCross } from "./cross-sql";
import { splitSql } from "./split-sql";
import { checkNames } from "./sql-refs";
import { t } from "../i18n";
import { zh } from "../i18n/zh";

/** A change to the editor text, in offsets of the snapshot it was made from. */
export interface EditorChange {
  from: number;
  to: number;
  insert: string;
}

export interface ToolOutcome {
  ok: boolean;
  /** Sent back to the model. */
  result: string;
  /** Shown in the chat. */
  note: string;
  /** For write_sql and edit_sql: what to apply to the editor. */
  change?: EditorChange;
  /** Done, but with something the model was told to look into. */
  warning?: boolean;
  /**
   * Connections whose catalogs the name check of a cross-database script
   * wanted but did not have: load them and run the tool again.
   */
  needs?: string[];
}

/** A saved connection as a cross-database step names it. */
export interface NamedConnection {
  driver: Driver;
  /** Unset while not loaded. */
  catalog?: Catalog;
}

export interface ToolEnv {
  driver: Driver;
  editor: EditorSnapshot;
  catalog?: Catalog;
  /** Where unqualified names resolve. */
  defaultSchema: string;
  /**
   * Set when the chat is kept to the database the user selected: `catalog`
   * then holds only it, and `all` the whole database.
   */
  scope?: { name: string; all: Catalog };
  /** Looks up a saved connection by name, for the steps of a cross-database script. */
  connection?: (name: string) => NamedConnection | undefined;
}

/** Whether `schema` exists but lies outside the chat's scope. */
function outside(env: ToolEnv, schema: string): boolean {
  return (
    !!env.scope && !sameName(schema, env.scope.name) && env.scope.all.schemas.some((s) => sameName(s.name, schema))
  );
}

const scopeRefusal = (env: ToolEnv, schema: string) =>
  `${schema} 不在这次的范围内：用户选定了 ${env.scope!.name}，没有要求跨库。` +
  `${env.scope!.name} 里找不到需要的数据时，告诉用户，问要不要跨库查。`;

/** Failed results start with this, so a reloaded chat can tell them apart. */
export const ERROR_PREFIX = "错误：";
/** In the result of a write whose names were not all found. */
export const NAMES_MISSING = "对照表结构，下面这些名称不存在";

const failure = (result: string, note: string): ToolOutcome => ({ ok: false, result: ERROR_PREFIX + result, note });

/** The tools that read a catalog and take a `connection` argument. */
export const SCHEMA_TOOLS = new Set(["list_tables", "search_schema", "describe_tables"]);

/** For a `connection` argument that names no saved connection, or several. */
export function connectionFailure(tool: string, name: string, known: string[], duplicate: boolean): ToolOutcome {
  const why = duplicate
    ? `有多个连接叫 ${name}，分不清是哪一个；请用户先改名`
    : `没有叫 ${name} 的连接。已保存的连接：${known.join("、")}`;
  return failure(why, t().tools.noSuchConnection(toolLabel(tool), name));
}

/** For another connection whose catalog could not be loaded. */
export function connectionCatalogFailure(tool: string, name: string, error: string): ToolOutcome {
  return failure(
    `连接 ${name} 的表结构没有加载成功${error ? `：${error}` : ""}`,
    t().tools.connectionFailed(toolLabel(tool), name),
  );
}

export function runTool(name: string, rawArgs: string, env: ToolEnv): ToolOutcome {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawArgs || "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
    args = parsed as Record<string, unknown>;
  } catch {
    return failure(`参数不是合法的 JSON 对象：${rawArgs.slice(0, 200)}`, t().tools.badArgs(toolLabel(name)));
  }
  switch (name) {
    case "write_sql":
      return checked(writeSql(args, env.editor, env.driver), env);
    case "edit_sql":
      return checked(editSql(args, env.editor), env);
    case "list_tables":
      if (typeof args.schema === "string" && outside(env, args.schema.trim()))
        return failure(scopeRefusal(env, args.schema.trim()), t().tools.outOfScope(toolLabel(name), args.schema));
      return listTables(args, env.catalog);
    case "search_schema":
      if (typeof args.schema === "string" && outside(env, args.schema.trim()))
        return failure(scopeRefusal(env, args.schema.trim()), t().tools.outOfScope(toolLabel(name), args.schema));
      return searchSchema(args, env.catalog, env.defaultSchema);
    case "describe_tables":
      return describeTables(args, env.catalog, env.defaultSchema, (schema) =>
        outside(env, schema) ? scopeRefusal(env, schema) : undefined,
      );
    default:
      return failure(`没有名为 ${name} 的工具`, t().tools.unknown(name));
  }
}

/** A tool's name as shown to people, in the current language. */
export function toolLabel(name: string): string {
  return t().tools.label[name] ?? name;
}

// What the model is told was done (the note says it in the UI's language).
const MODES = { replace_all: "替换了全部内容", replace_selection: "替换了选中部分", insert_at_cursor: "插入到光标处" };

function writeSql(args: Record<string, unknown>, editor: EditorSnapshot, driver: Driver): ToolOutcome {
  const { sql, mode } = args;
  if (typeof sql !== "string" || sql.trim() === "")
    return failure("sql 不能为空", t().tools.noContent(toolLabel("write_sql")));
  if (typeof mode !== "string" || !(mode in MODES))
    return failure(
      "mode 必须是 replace_all、replace_selection 或 insert_at_cursor",
      t().tools.badArgs(toolLabel("write_sql")),
    );

  const { doc } = editor;
  let { from, to } = editor;
  let done = mode as keyof typeof MODES;
  if (mode === "replace_all") {
    from = 0;
    to = doc.length;
  } else if (mode === "insert_at_cursor" || from === to) {
    from = to = insertionPoint(doc, editor.head, driver);
    done = "insert_at_cursor";
  }
  // The SQL gets lines of its own, never glued to the text around it; a line
  // break already there is reused rather than doubled.
  const body = sql.replace(/\n+$/, "");
  const before = from === to && from > 0 && doc[from - 1] !== "\n" ? "\n" : "";
  const after = to < doc.length && doc[to] === "\n" ? "" : "\n";
  const insert = before + body + after;
  const change = { from, to, insert };
  const span = lineSpan(doc, change);
  return {
    ok: true,
    change,
    result: `已写入编辑器（${MODES[done]}），位于第 ${span} 行。`,
    note: t().tools.wrote(t().tools.mode[done], linesOf(sql)),
  };
}

function editSql(args: Record<string, unknown>, editor: EditorSnapshot): ToolOutcome {
  const { old: oldText, new: newText } = args;
  if (typeof oldText !== "string" || oldText === "" || typeof newText !== "string")
    return failure("old 和 new 都必须是字符串，old 不能为空", t().tools.badArgs(toolLabel("edit_sql")));
  const { doc } = editor;
  const count = occurrences(doc, oldText);
  if (count !== 1) {
    const why = count === 0 ? "编辑器里找不到这段原文" : `这段原文在编辑器里出现了 ${count} 次，请带上更多上下文`;
    return failure(
      `${why}。编辑器当前内容：\n<sql>\n${doc.slice(0, 30_000)}\n</sql>`,
      t().tools.editNotFound(toolLabel("edit_sql")),
    );
  }
  const from = doc.indexOf(oldText);
  const change = { from, to: from + oldText.length, insert: newText };
  return {
    ok: true,
    change,
    result: `已修改编辑器第 ${lineSpan(doc, change)} 行。`,
    note: t().tools.edited(lineSpan(doc, change)),
  };
}

/**
 * Checks the names in what was written against the catalog, and tells the
 * model about those that do not exist.
 */
function checked(outcome: ToolOutcome, env: ToolEnv): ToolOutcome {
  if (!outcome.ok || !outcome.change) return outcome;
  const { doc } = env.editor;
  const after = applyChange(doc, outcome.change);
  const end = outcome.change.from + outcome.change.insert.length;
  if (env.connection && isCrossScript(after)) return checkedCross(outcome, after, end, env.connection);
  if (!env.catalog) return outcome;
  // The statements the change touched, as they read afterwards.
  const touched = splitSql(after, env.driver)
    .filter((s) => s.source.from <= end && s.source.to >= outcome.change!.from)
    .map((s) => s.text)
    .join(";\n");
  const problems = checkNames(touched, env.driver, env.catalog, env.defaultSchema, (s) => outside(env, s));
  if (problems.length === 0) return outcome;
  const list = problems.map((p) => `- ${p.name}：${p.message}`).join("\n");
  return {
    ...outcome,
    warning: true,
    result:
      `${outcome.result}\n但是${NAMES_MISSING}，SQL 很可能写错了：\n${list}\n` +
      "请用 search_schema、describe_tables 查清楚，再用 edit_sql 改正；如果确认没错（比如是你自己定义的别名），在回复里向用户说明。",
    note: t().tools.namesMissing(outcome.note, problems.length),
  };
}

/**
 * The name check of a cross-database script: each step the change touched,
 * against the catalog of the connection it runs on, where unqualified names
 * mean its `IN` database or else the connection's default one. Local steps
 * are not checked: their tables are the earlier steps' rows.
 */
function checkedCross(
  outcome: ToolOutcome,
  after: string,
  end: number,
  connection: (name: string) => NamedConnection | undefined,
): ToolOutcome {
  const parsed = parseCross(after, (name) => connection(name)?.driver);
  if ("problem" in parsed)
    return {
      ...outcome,
      warning: true,
      result:
        `${outcome.result}\n但是编辑器里现在是一个无法执行的跨库脚本：${zh.cross.problem(parsed.problem)}。` +
        "请改正（编辑器里有别的 SQL 时，先问用户能不能替换全部内容）。",
      note: t().tools.crossBroken(outcome.note),
    };

  const problems: string[] = [];
  const unverified: string[] = [];
  const needs = new Set<string>();
  const from = outcome.change!.from;
  parsed.script.cross.forEach((step, i) => {
    const { source } = parsed.script.statements[i];
    if (!step.connection || source.from > end || source.to < from) return;
    const where = `第 ${i + 1} 步（${step.connection}${step.database ? ` 的 ${step.database}` : ""}）`;
    const found = connection(step.connection)!; // the script parsed, so it exists
    if (!found.catalog) {
      needs.add(step.connection);
      unverified.push(where);
      return;
    }
    // A reference expands to a list of values.
    const sql = step.sql.replace(/\{\{[^}]*\}\}/g, "NULL");
    const defaultSchema = step.database || found.catalog.defaultSchema;
    for (const p of checkNames(sql, found.driver, found.catalog, defaultSchema))
      problems.push(`- ${where} ${p.name}：${p.message}`);
  });

  let result = outcome.result;
  if (problems.length)
    result +=
      `\n但是${NAMES_MISSING}，SQL 很可能写错了：\n${problems.join("\n")}\n` +
      "请带上 connection 参数用 search_schema、describe_tables 查清楚，再用 edit_sql 改正；如果确认没错，在回复里向用户说明。";
  if (unverified.length)
    result += `\n${unverified.join("、")}所在连接的表结构没有加载成功，这些步骤的名称没有核对，请提醒用户留意。`;
  return {
    ...outcome,
    result,
    ...(problems.length && { warning: true, note: t().tools.namesMissing(outcome.note, problems.length) }),
    ...(needs.size && { needs: [...needs] }),
  };
}

/**
 * Where a new statement goes for a cursor at `head`: never inside another
 * statement or line, but after the line on which the statement around the
 * cursor ends.
 */
export function insertionPoint(doc: string, head: number, driver: Driver): number {
  const around = splitSql(doc, driver).find((s) => s.source.from < head && head < s.source.to);
  const anchor = around ? around.source.to : head;
  if (anchor === 0 || doc[anchor - 1] === "\n") return anchor;
  const eol = doc.indexOf("\n", anchor);
  return eol < 0 ? doc.length : eol;
}

const MAX_LISTED = 500;

function listTables(args: Record<string, unknown>, catalog: Catalog | undefined): ToolOutcome {
  if (!catalog) return failure("表结构还没有加载完，请稍后再试", t().tools.notLoaded(toolLabel("list_tables")));
  const schema = typeof args.schema === "string" ? args.schema.trim() : "";
  const pattern = typeof args.pattern === "string" ? args.pattern.trim().toLowerCase() : "";
  const schemas = catalog.schemas.filter((s) => !schema || sameName(s.name, schema));
  if (schema && schemas.length === 0)
    return failure(`没有名为 ${schema} 的库（schema）`, t().tools.noSuchSchema(toolLabel("list_tables"), schema));

  const names: string[] = [];
  for (const s of schemas)
    for (const t of s.tables)
      if (!pattern || t.name.toLowerCase().includes(pattern)) names.push(`${s.name}.${tableName(t, 40)}`);
  const shown = names.slice(0, MAX_LISTED);
  const more = names.length > MAX_LISTED ? `\n……另有 ${names.length - MAX_LISTED} 个，请用 pattern 缩小范围` : "";
  const scope = [schema, pattern && t().tools.containing(pattern)].filter(Boolean).join(", ");
  return {
    ok: true,
    result: names.length ? shown.join("\n") + more : "没有符合条件的表",
    note: t().tools.listed(scope, names.length),
  };
}

const MAX_DESCRIBED = 50;

function describeTables(
  args: Record<string, unknown>,
  catalog: Catalog | undefined,
  defaultSchema: string,
  refuse: (schema: string) => string | undefined = () => undefined,
): ToolOutcome {
  if (!catalog) return failure("表结构还没有加载完，请稍后再试", t().tools.notLoaded(toolLabel("describe_tables")));
  const tables = Array.isArray(args.tables) ? args.tables.filter((t): t is string => typeof t === "string") : [];
  if (tables.length === 0)
    return failure("tables 必须是非空的表名数组", t().tools.badArgs(toolLabel("describe_tables")));

  const out: string[] = [];
  const found: string[] = [];
  for (const name of tables.slice(0, MAX_DESCRIBED)) {
    const parts = name.split(".");
    const refusal =
      parts.length >= 2
        ? refuse(
            parts
              .at(-2)!
              .trim()
              .replace(/^[`"]|[`"]$/g, ""),
          )
        : undefined;
    if (refusal) {
      out.push(`${name}：${refusal}`);
      continue;
    }
    const hit = findTable(catalog, name, defaultSchema);
    if (!hit) {
      out.push(`${name}：找不到这张表${similarTables(catalog, name)}`);
      continue;
    }
    found.push(hit.table.name);
    out.push(...describeTable(catalog, hit.schema, hit.table));
  }
  if (tables.length > MAX_DESCRIBED) out.push(`（一次最多 ${MAX_DESCRIBED} 张，其余没有列出）`);
  return { ok: true, result: out.join("\n"), note: t().tools.described(found) };
}

/** A table for the model: columns with comments, keys and references. */
export function describeTable(catalog: Catalog, schema: CatalogSchema, table: CatalogTable): string[] {
  const out = [`${schema.name}.${tableName(table, 200)}`];
  for (const c of table.columns) {
    const flags = [c.primaryKey && "pk", c.notNull && !c.primaryKey && "非空"].filter(Boolean).join(" ");
    const comment = clean(c.comment, 200);
    out.push(`  ${c.name} ${c.type}${flags ? " " + flags : ""}${comment ? " —— " + comment : ""}`);
  }
  if (table.indexes?.length)
    out.push(
      `  索引：${table.indexes.map((ix) => `${ix.name}${ix.unique ? "（唯一）" : ""}(${ix.columns.join(", ")})`).join("；")}`,
    );
  for (const fk of table.foreignKeys ?? [])
    out.push(`  外键：(${fk.columns.join(", ")}) → ${fk.refSchema}.${fk.refTable}(${fk.refColumns.join(", ")})`);
  const incoming = referencesTo(catalog, schema.name, table.name);
  if (incoming.length) out.push(`  被引用：${incoming.slice(0, 20).join("；")}`);
  return out;
}

function referencesTo(catalog: Catalog, schema: string, table: string): string[] {
  const out: string[] = [];
  for (const s of catalog.schemas)
    for (const t of s.tables)
      for (const fk of t.foreignKeys ?? [])
        if (fk.refSchema === schema && fk.refTable === table)
          out.push(`${s.name}.${t.name}(${fk.columns.join(", ")}) → (${fk.refColumns.join(", ")})`);
  return out;
}

/** For a name that is not a table: tables of that name elsewhere, or close to it. */
function similarTables(catalog: Catalog, name: string): string {
  const bare = name.split(".").at(-1)!.replace(/[`"]/g, "").toLowerCase();
  const squash = (s: string) => s.toLowerCase().replace(/_/g, "");
  const hits: string[] = [];
  for (const s of catalog.schemas)
    for (const t of s.tables)
      if (
        t.name.toLowerCase() === bare ||
        squash(t.name).includes(squash(bare)) ||
        squash(bare).includes(squash(t.name))
      )
        if (t.name.length >= 3) hits.push(`${s.name}.${t.name}`);
  return hits.length ? `。名字相近的表：${hits.slice(0, 10).join(", ")}` : "";
}

const MAX_FOUND = 30;
const MAX_KEYWORDS = 12;

/**
 * Finds tables by what they hold: each keyword is matched against table and
 * column names and comments; tables matching more keywords, and matching
 * them in the table's own name or comment, come first.
 */
function searchSchema(args: Record<string, unknown>, catalog: Catalog | undefined, defaultSchema: string): ToolOutcome {
  if (!catalog) return failure("表结构还没有加载完，请稍后再试", t().tools.notLoaded(toolLabel("search_schema")));
  const raw = Array.isArray(args.keywords) ? args.keywords : typeof args.keywords === "string" ? [args.keywords] : [];
  const keywords = [
    ...new Set(raw.filter((k): k is string => typeof k === "string").map((k) => k.trim().toLowerCase())),
  ]
    .filter(Boolean)
    .slice(0, MAX_KEYWORDS);
  if (keywords.length === 0)
    return failure("keywords 必须是非空的关键词数组", t().tools.badArgs(toolLabel("search_schema")));
  const schemaName = typeof args.schema === "string" ? args.schema.trim() : "";
  const schemas = catalog.schemas.filter((s) => !schemaName || sameName(s.name, schemaName));
  if (schemaName && schemas.length === 0)
    return failure(
      `没有名为 ${schemaName} 的库（schema）`,
      t().tools.noSuchSchema(toolLabel("search_schema"), schemaName),
    );

  // Names match with or without underscores: bankcard finds BANK_CARD.
  const squash = (s: string) => s.toLowerCase().replace(/_/g, "");
  const matches = (text: string | undefined, kw: string) =>
    !!text && (text.toLowerCase().includes(kw) || squash(text).includes(squash(kw)));

  const hits: { line: string; score: number; home: boolean }[] = [];
  for (const schema of schemas)
    for (const table of schema.tables) {
      let score = 0;
      const columns = new Set<string>();
      for (const kw of keywords) {
        const inTable = matches(table.name, kw) || matches(table.comment, kw);
        const cols = table.columns.filter((c) => matches(c.name, kw) || matches(c.comment, kw));
        if (inTable) score += 3;
        if (cols.length) score += 2 + Math.min(cols.length, 5) * 0.1;
        for (const c of cols) columns.add(c.name);
      }
      if (score === 0) continue;
      const shown = table.columns
        .filter((c) => columns.has(c.name))
        .slice(0, 8)
        .map((c) => `${c.name}${c.comment ? "「" + clean(c.comment, 30) + "」" : ""}`);
      const more = columns.size > shown.length ? ` 等 ${columns.size} 列` : "";
      hits.push({
        score,
        home: schema.name === defaultSchema,
        line:
          `${schema.name}.${tableName(table, 60)}，共 ${table.columns.length} 列` +
          (shown.length ? `；命中列：${shown.join(", ")}${more}` : ""),
      });
    }
  hits.sort((a, b) => b.score - a.score || Number(b.home) - Number(a.home));
  const listed = hits.slice(0, MAX_FOUND).map((h) => h.line);
  const more =
    hits.length > MAX_FOUND
      ? `\n……共命中 ${hits.length} 张表，只列出前 ${MAX_FOUND} 张；可以换更具体的词，或用 schema 限定范围`
      : "";
  return {
    ok: true,
    result: hits.length ? listed.join("\n") + more : "没有找到相关的表，换个说法（中文词、英文名或缩写）再试",
    note: t().tools.searched(keywords, schemaName, hits.length),
  };
}

/** Finds `table` or `schema.table`; an unqualified name prefers the default schema. */
export function findTable(
  catalog: Catalog,
  name: string,
  defaultSchema: string,
): { schema: CatalogSchema; table: CatalogTable } | undefined {
  const parts = name.split(".").map((p) => p.trim().replace(/^[`"]|[`"]$/g, ""));
  const [schemaName, tableName] = parts.length >= 2 ? [parts.at(-2)!, parts.at(-1)!] : ["", parts[0]];
  const candidates = schemaName
    ? catalog.schemas.filter((s) => sameName(s.name, schemaName))
    : [
        ...catalog.schemas.filter((s) => s.name === defaultSchema),
        ...catalog.schemas.filter((s) => s.name !== defaultSchema),
      ];
  for (const schema of candidates) {
    const table =
      schema.tables.find((t) => t.name === tableName) ?? schema.tables.find((t) => sameName(t.name, tableName));
    if (table) return { schema, table };
  }
  return undefined;
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function occurrences(text: string, part: string): number {
  let count = 0;
  for (let i = text.indexOf(part); i >= 0 && count < 3; i = text.indexOf(part, i + 1)) count++;
  return count;
}

const linesOf = (text: string) => text.replace(/\n$/, "").split("\n").length;

/** The 1-based lines the inserted text occupies once the change is applied. */
function lineSpan(doc: string, { from, insert }: EditorChange): string {
  const first = doc.slice(0, from).split("\n").length + (insert.startsWith("\n") ? 1 : 0);
  const last = first + linesOf(insert.replace(/^\n/, "")) - 1;
  return first === last ? `${first}` : `${first}–${last}`;
}

/** Applies a change to text (what the editor does, for tabs not on screen). */
export const applyChange = (doc: string, { from, to, insert }: EditorChange) =>
  doc.slice(0, from) + insert + doc.slice(to);

/**
 * explain_sql: the plan of one statement, from the server, which refuses
 * anything but a plain EXPLAIN of a single statement.
 */
export async function explainSql(
  rawArgs: string,
  explain: (sql: string) => Promise<{ plan?: string; error?: string }>,
): Promise<ToolOutcome> {
  const label = toolLabel("explain_sql");
  let sql: unknown;
  try {
    sql = (JSON.parse(rawArgs || "{}") as Record<string, unknown>)?.sql;
  } catch {
    return failure(`参数不是合法的 JSON 对象：${rawArgs.slice(0, 200)}`, t().tools.badArgs(label));
  }
  if (typeof sql !== "string" || sql.trim() === "") return failure("sql 不能为空", t().tools.noContent(label));
  try {
    const { plan, error } = await explain(sql);
    if (error !== undefined) return failure(`无法取得执行计划：${error}`, t().tools.explainFailed(error));
    return { ok: true, result: `执行计划（没有执行语句）：\n${plan ?? ""}`, note: t().tools.explained };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return failure(`无法取得执行计划：${message}`, t().tools.explainFailed(message));
  }
}
