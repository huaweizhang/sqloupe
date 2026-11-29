// Checks the table and column names a statement uses against the catalog, so
// the AI hears about names it made up while it can still fix them. It is a
// heuristic, not a parser: whatever it cannot place (subqueries in FROM,
// CTEs, table functions) it leaves alone, since a false alarm sends the model
// chasing a mistake it did not make.
import type { Catalog, CatalogSchema, CatalogTable, Driver } from "../api/types";
import { splitSql } from "./split-sql";

export interface NameProblem {
  /** What was written, e.g. `b.FULL_NAME`. */
  name: string;
  message: string;
}

type Kind = "word" | "quoted" | "string" | "number" | "var" | "punct" | "op";

interface Token {
  kind: Kind;
  /** For words and quoted names: the name; otherwise the text. */
  text: string;
  start: number;
  end: number;
}

export function tokenize(sql: string, driver: Driver): Token[] {
  const mysql = driver === "mysql";
  const out: Token[] = [];
  let i = 0;
  const push = (kind: Kind, start: number, end: number, text = sql.slice(start, end)) => {
    out.push({ kind, text, start, end });
    i = end;
  };
  const until = (close: string, from: number, escapes: boolean): number => {
    let j = from;
    while (j < sql.length) {
      const c = sql[j];
      if (escapes && c === "\\") j += 2;
      else if (c === close && sql[j + 1] === close) j += 2;
      else if (c === close) return j + 1;
      else j++;
    }
    return sql.length;
  };
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(c)) i++;
    else if (c === "-" && next === "-") i = lineEnd(sql, i);
    else if (c === "#" && mysql) i = lineEnd(sql, i);
    else if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
    } else if (c === "'") push("string", i, until("'", i + 1, mysql));
    else if (c === '"') {
      const end = until('"', i + 1, mysql);
      if (mysql) push("string", i, end);
      else push("quoted", i, end, sql.slice(i + 1, end - 1).replace(/""/g, '"'));
    } else if (c === "`" && mysql) {
      const end = until("`", i + 1, false);
      push("quoted", i, end, sql.slice(i + 1, end - 1).replace(/``/g, "`"));
    } else if (c === "$" && !mysql && /[A-Za-z_$]/.test(next ?? "")) {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        push("string", i, end < 0 ? sql.length : end + tag.length);
      } else push("op", i, i + 1);
    } else if (c === "$" && /\d/.test(next ?? "")) push("var", i, i + 1 + /^\d+/.exec(sql.slice(i + 1))![0].length);
    else if (c === "@" || (c === ":" && /[A-Za-z_]/.test(next ?? "") && sql[i - 1] !== ":") || c === "?") {
      const m = /^[@:?][@]?[\w.$]*/.exec(sql.slice(i))!;
      push("var", i, i + m[0].length);
    } else if (/\d/.test(c) || (c === "." && /\d/.test(next ?? ""))) {
      const m = /^(0x[\da-f]+|\d*\.?\d+(e[+-]?\d+)?)/i.exec(sql.slice(i))!;
      push("number", i, i + Math.max(1, m[0].length));
    } else if (/[\p{L}_]/u.test(c)) {
      const m = /^[\p{L}\p{N}_$]+/u.exec(sql.slice(i))!;
      push("word", i, i + m[0].length);
    } else if ("(),;.".includes(c)) push("punct", i, i + 1);
    else if (c === ":" && next === ":") push("op", i, i + 2);
    else push("op", i, i + 1);
  }
  return out;
}

const lineEnd = (sql: string, from: number) => {
  const end = sql.indexOf("\n", from);
  return end < 0 ? sql.length : end;
};

// Words that are never column names here. Generous on purpose: a column that
// happens to share a name with one is simply not checked.
const KEYWORDS = new Set(
  `select from where and or not in is null like ilike rlike regexp similar between exists case when then else end as
  on join inner left right full outer cross natural using group by order having limit offset union all distinct
  distinctrow intersect except minus insert into values value update set delete replace with recursive asc desc nulls
  first last true false unknown interval microsecond second minute hour day week month quarter year second_microsecond
  minute_microsecond minute_second hour_microsecond hour_second hour_minute day_microsecond day_second day_minute
  day_hour year_month epoch dow doy isodow isoyear century decade millennium millisecond milliseconds microseconds
  timezone timezone_hour timezone_minute date time timestamp timestamptz datetime current_date current_time
  current_timestamp current_user session_user localtime localtimestamp utc_date utc_time utc_timestamp over partition
  rows range groups unbounded preceding following current row window filter within duplicate key keys ignore
  low_priority high_priority delayed quick for share nowait skip locked lock mode returning conflict do nothing escape
  collate binary div mod xor sounds any some array lateral only fetch next straight_join sql_calc_found_rows
  sql_no_cache sql_cache sql_small_result sql_big_result sql_buffer_result force use index of leading trailing both
  char character varchar varying signed unsigned integer int smallint bigint tinyint mediumint decimal numeric real
  float double precision boolean bool text json jsonb uuid bytea at zone match against language boolean expansion
  query default outfile dumpfile table explain analyze format top percent ties unnest exclude others no action
  collation charset unique primary separator materialized local global temporary new old excluded dual`.split(/\s+/),
);

// Functions whose arguments use FROM as a word, not as a FROM clause.
const FROM_IN_ARGS = new Set(["extract", "trim", "substring", "substr", "position", "overlay"]);
// Keywords that end a FROM list.
const ENDS_FROM = new Set(
  `where group order having limit union intersect except minus window on using set values select for returning
  qualify into lock procedure`.split(/\s+/),
);
const SYSTEM_SCHEMAS = new Set(["information_schema", "mysql", "performance_schema", "sys", "pg_catalog"]);
const MAX_PROBLEMS = 20;

interface TableRef {
  schema?: string;
  name: string;
  alias?: string;
  /** The catalog table, when the reference is to one. */
  table?: CatalogTable;
  schemaOf?: CatalogSchema;
}

/** The names in `sql` that the catalog does not have. */
/**
 * `outside` names a schema the chat may not use (it is missing from
 * `catalog`, which was cut down to the selected one).
 */
export function checkNames(
  sql: string,
  driver: Driver,
  catalog: Catalog,
  defaultSchema: string,
  outside?: (schema: string) => boolean,
): NameProblem[] {
  if (catalog.truncated) return [];
  const problems: NameProblem[] = [];
  const seen = new Set<string>();
  const report = (name: string, message: string) => {
    if (seen.has(name.toLowerCase()) || problems.length >= MAX_PROBLEMS) return;
    seen.add(name.toLowerCase());
    problems.push({ name, message });
  };
  for (const statement of splitSql(sql, driver)) {
    checkStatement(tokenize(statement.text, driver), catalog, defaultSchema, driver, report, outside);
  }
  return problems;
}

function checkStatement(
  tokens: Token[],
  catalog: Catalog,
  defaultSchema: string,
  driver: Driver,
  report: (name: string, message: string) => void,
  outside?: (schema: string) => boolean,
) {
  const first = tokens.find((t) => !(t.kind === "punct" && t.text === "("));
  if (!first || first.kind !== "word") return;
  if (!["select", "with", "insert", "update", "delete", "replace"].includes(lower(first))) return;

  const isWord = (t: Token | undefined, ...words: string[]) => t?.kind === "word" && words.includes(lower(t));
  const isPunct = (t: Token | undefined, p: string) => t?.kind === "punct" && t.text === p;
  const isName = (t: Token | undefined) => t?.kind === "quoted" || (t?.kind === "word" && !KEYWORDS.has(lower(t)));

  // Matching parentheses, and the word before each "(".
  const match = new Map<number, number>();
  const opener: (string | undefined)[] = [];
  const stack: number[] = [];
  tokens.forEach((t, i) => {
    if (isPunct(t, "(")) stack.push(i);
    else if (isPunct(t, ")") && stack.length) match.set(stack.pop()!, i);
  });

  const refs: TableRef[] = [];
  const cteNames = new Set<string>();
  const aliases = new Set<string>();
  /** Tokens that are table references, not columns. */
  const consumed = new Set<number>();
  /** Statement has row sources whose columns are unknown here. */
  let opaque = false;

  // WITH name [(cols)] AS [NOT] [MATERIALIZED] ( … ), …
  const withAt = tokens.findIndex((t) => isWord(t, "with"));
  if (withAt >= 0 && withAt === tokens.indexOf(first)) {
    let i = withAt + 1;
    if (isWord(tokens[i], "recursive")) i++;
    while (isName(tokens[i]) || tokens[i]?.kind === "word") {
      cteNames.add(tokens[i].text.toLowerCase());
      opaque = true;
      i++;
      if (isPunct(tokens[i], "(")) i = (match.get(i) ?? i) + 1;
      if (!isWord(tokens[i], "as")) break;
      i++;
      while (isWord(tokens[i], "not", "materialized")) i++;
      if (!isPunct(tokens[i], "(")) break;
      i = (match.get(i) ?? i) + 1;
      if (!isPunct(tokens[i], ",")) break;
      i++;
    }
  }

  /** ")" that closes a subquery or join in FROM, and "(" that opens a join. */
  const derivedAt = new Set<number>();
  const joinAt = new Set<number>();

  // Reads a table reference at i; returns the index after it.
  const tableRef = (i: number): number => {
    while (isWord(tokens[i], "lateral", "only", "low_priority", "ignore", "quick")) i++;
    const t = tokens[i];
    if (isPunct(t, "(")) {
      // A subquery or a parenthesized join. The scan goes on inside it; what
      // it yields has columns unknown here, under the alias after ")".
      opaque = true;
      const close = match.get(i);
      if (close !== undefined) derivedAt.add(close);
      if (!isWord(tokens[i + 1], "select", "with") && !isPunct(tokens[i + 1], "(")) joinAt.add(i);
      return i;
    }
    // Whatever word follows FROM or JOIN names a table, keyword or not.
    if (!(t?.kind === "word" || t?.kind === "quoted") || isWord(t, "select", "values", "set")) return i;
    const parts: string[] = [t.text];
    const start = i;
    i++;
    while (isPunct(tokens[i], ".") && (tokens[i + 1]?.kind === "word" || tokens[i + 1]?.kind === "quoted")) {
      parts.push(tokens[i + 1].text);
      i += 2;
    }
    for (let k = start; k < i; k++) consumed.add(k);
    if (isPunct(tokens[i], "(")) {
      opaque = true; // a table function
      i = (match.get(i) ?? i) + 1;
      return alias(i, undefined);
    }
    const ref: TableRef = parts.length >= 2 ? { schema: parts.at(-2), name: parts.at(-1)! } : { name: parts[0] };
    refs.push(ref);
    return alias(i, ref);
  };
  const alias = (i: number, ref: TableRef | undefined): number => {
    if (isWord(tokens[i], "as")) i++;
    if (isName(tokens[i]) && !ENDS_FROM.has(lower(tokens[i]))) {
      consumed.add(i);
      aliases.add(tokens[i].text.toLowerCase());
      if (ref) ref.alias = tokens[i].text;
      i++;
      if (isPunct(tokens[i], "(")) {
        // t(a, b): renamed columns.
        opaque = true;
        if (ref) ref.table = undefined;
        i = (match.get(i) ?? i) + 1;
      }
    }
    return i;
  };

  // FROM lists, by paren depth: commas there start another table.
  const inFrom = new Set<number>();
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (isPunct(t, "(")) {
      opener[depth] = tokens[i - 1]?.kind === "word" ? lower(tokens[i - 1]) : undefined;
      depth++;
      if (joinAt.has(i)) {
        inFrom.add(depth);
        i = tableRef(i + 1) - 1;
      }
      continue;
    }
    if (isPunct(t, ")")) {
      inFrom.delete(depth);
      depth = Math.max(0, depth - 1);
      if (derivedAt.has(i)) i = alias(i + 1, undefined) - 1;
      continue;
    }
    if (t.kind === "word") {
      const w = lower(t);
      if (ENDS_FROM.has(w)) inFrom.delete(depth);
      if (w === "as" && isName(tokens[i + 1]) && !isPunct(tokens[i + 2], "("))
        aliases.add(tokens[i + 1].text.toLowerCase());
      const fromHere =
        (w === "from" && !(depth > 0 && FROM_IN_ARGS.has(opener[depth - 1] ?? ""))) ||
        w === "join" ||
        w === "straight_join" ||
        w === "update" ||
        (w === "into" && !isWord(tokens[i + 1], "outfile", "dumpfile") && tokens[i + 1]?.kind !== "var");
      // FOR UPDATE, ON DUPLICATE KEY UPDATE, DO UPDATE: not a table.
      if (w === "update" && isWord(tokens[i - 1], "for", "key", "do")) continue;
      if (fromHere) {
        if (w !== "into") inFrom.add(depth);
        i = tableRef(i + 1) - 1;
        continue;
      }
    }
    if (isPunct(t, ",") && inFrom.has(depth)) i = tableRef(i + 1) - 1;
  }

  // Resolve the tables.
  for (const ref of refs) {
    const key = ref.name.toLowerCase();
    if (!ref.schema && cteNames.has(key)) continue;
    if (ref.schema && (SYSTEM_SCHEMAS.has(ref.schema.toLowerCase()) || ref.schema.toLowerCase().startsWith("pg_"))) {
      opaque = true;
      continue;
    }
    if (!ref.schema && (key === "dual" || key.startsWith("pg_"))) {
      opaque = true;
      continue;
    }
    if (ref.schema && outside?.(ref.schema)) {
      opaque = true;
      report(qualified(ref), `${ref.schema} 不在这次的范围内：用户选定了 ${defaultSchema}，没有要求跨库`);
      continue;
    }
    const found = resolveTable(catalog, ref, defaultSchema, driver);
    if (found.table) {
      ref.table = found.table;
      ref.schemaOf = found.schema;
    } else {
      opaque = true;
      report(qualified(ref), found.message);
    }
  }

  // Names in scope.
  const sources = new Map<string, TableRef | null>(); // null: columns unknown
  for (const ref of refs) {
    if (ref.alias) sources.set(ref.alias.toLowerCase(), ref.table ? ref : null);
    else sources.set(ref.name.toLowerCase(), ref.table ? ref : null);
    if (ref.schema) sources.set(`${ref.schema}.${ref.name}`.toLowerCase(), ref.table ? ref : null);
  }
  for (const name of cteNames) sources.set(name, null);
  for (const name of aliases) if (!sources.has(name)) sources.set(name, null);
  sources.set("excluded", null);
  // Aliases written without AS (SELECT count(*) n … ORDER BY n), and named
  // windows (WINDOW w AS (…)).
  tokens.forEach((t, i) => {
    if (consumed.has(i) || !isName(t) || isPunct(tokens[i - 1], ".") || isPunct(tokens[i + 1], ".")) return;
    if (isPunct(tokens[i + 1], "(")) return;
    if (endsExpression(tokens[i - 1]) || (isWord(tokens[i + 1], "as") && isPunct(tokens[i + 2], "(")))
      aliases.add(t.text.toLowerCase());
  });
  const known = refs.filter((r) => r.table);
  const hasColumn = (table: CatalogTable, name: string) => table.columns.some((c) => sameName(c.name, name));

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (consumed.has(i) || !(t.kind === "word" || t.kind === "quoted")) continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (isPunct(prev, ".")) continue; // handled with what comes before
    if (isPunct(next, "(")) continue; // a function
    if (isWord(prev, "as", "collate", "charset", "using") || (prev?.kind === "op" && prev.text === "::")) continue;
    if (isWord(prev, "set") && isWord(tokens[i - 2], "character")) continue;
    if (t.kind === "word" && next?.kind === "string" && next.start === t.end) continue; // N'…', _utf8'…'

    // a.b and s.t.c
    const parts = [t.text];
    let j = i;
    while (isPunct(tokens[j + 1], ".") && ["word", "quoted"].includes(tokens[j + 2]?.kind ?? "")) {
      parts.push(tokens[j + 2].text);
      j += 2;
    }
    const star = isPunct(tokens[j + 1], ".") && tokens[j + 2]?.kind === "op" && tokens[j + 2].text === "*";
    if (parts.length > 1 || star) {
      i = j;
      if (star && parts.length === 1) {
        const source = sources.get(parts[0].toLowerCase());
        if (source === undefined) report(`${parts[0]}.*`, `${parts[0]} 不是这条语句里的表或别名`);
        continue;
      }
      const column = parts.at(-1)!;
      const owner = parts.slice(0, -1).join(".");
      const source = sources.get(owner.toLowerCase());
      if (source === undefined) {
        if (parts.length === 2) report(`${owner}.${column}`, `${owner} 不是这条语句里的表或别名`);
        continue;
      }
      if (source?.table && !hasColumn(source.table, column))
        report(`${owner}.${column}`, `${qualified(source)} 没有列 ${column}`);
      continue;
    }

    // An unqualified name: a column of one of the tables, unless the
    // statement reads from something whose columns are unknown here.
    if (opaque || known.length === 0) continue;
    if (t.kind === "word" && KEYWORDS.has(lower(t))) continue;
    const key = t.text.toLowerCase();
    if (sources.has(key) || aliases.has(key)) continue;
    if (endsExpression(prev)) continue; // a bare alias: SELECT a b
    if (known.some((r) => hasColumn(r.table!, t.text))) continue;
    if (catalog.schemas.some((s) => sameName(s.name, t.text))) continue;
    const where = known.map(qualified).join("、");
    report(t.text, known.length === 1 ? `${where} 没有列 ${t.text}` : `${where} 都没有列 ${t.text}`);
  }
}

function endsExpression(t: Token | undefined): boolean {
  if (!t) return false;
  if (t.kind === "punct") return t.text === ")";
  if (t.kind === "word") return !KEYWORDS.has(t.text.toLowerCase()) || t.text.toLowerCase() === "end";
  return t.kind === "quoted" || t.kind === "string" || t.kind === "number";
}

function resolveTable(
  catalog: Catalog,
  ref: TableRef,
  defaultSchema: string,
  driver: Driver,
): { table?: CatalogTable; schema?: CatalogSchema; message: string } {
  const find = (schema: CatalogSchema) =>
    schema.tables.find((t) => t.name === ref.name) ?? schema.tables.find((t) => sameName(t.name, ref.name));
  if (ref.schema) {
    const schema = catalog.schemas.find((s) => sameName(s.name, ref.schema!));
    if (!schema) return { message: `没有名为 ${ref.schema} 的${driver === "mysql" ? "库" : " schema"}` };
    const table = find(schema);
    if (table) return { table, schema, message: "" };
    return { message: `${schema.name} 中没有表 ${ref.name}${elsewhere(catalog, ref.name, schema.name)}` };
  }
  const home = [defaultSchema, ...(driver === "postgres" ? ["public"] : [])].filter(Boolean);
  for (const name of home) {
    const schema = catalog.schemas.find((s) => s.name === name);
    const table = schema && find(schema);
    if (table) return { table, schema, message: "" };
  }
  const others = catalog.schemas.filter((s) => find(s)).map((s) => s.name);
  if (others.length)
    return {
      message: defaultSchema
        ? `当前${spaced(driver)}${defaultSchema} 中没有表 ${ref.name}；${others.slice(0, 5).join("、")} 中有，需要写上前缀`
        : `没有选定${driver === "mysql" ? "库" : " schema"}，表 ${ref.name} 需要写上前缀（在 ${others.slice(0, 5).join("、")} 中）`,
    };
  return { message: `没有表 ${ref.name}` };
}

function elsewhere(catalog: Catalog, name: string, except: string): string {
  const others = catalog.schemas
    .filter((s) => s.name !== except && s.tables.some((t) => sameName(t.name, name)))
    .map((s) => s.name);
  return others.length ? `（${others.slice(0, 5).join("、")} 中有同名的表）` : "";
}

const spaced = (driver: Driver) => (driver === "mysql" ? "库 " : " schema ");
const qualified = (ref: TableRef) =>
  ref.schemaOf ? `${ref.schemaOf.name}.${ref.table!.name}` : ref.schema ? `${ref.schema}.${ref.name}` : ref.name;
const lower = (t: Token) => t.text.toLowerCase();
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
