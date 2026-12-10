import type { CrossStep, Driver } from "../api/types";
import { splitSql, type Script, type Statement } from "./split-sql";

/**
 * Cross-database scripts. A line comment `-- @conn <connection> AS <name>`
 * starts a step that runs on that saved connection and names its rows;
 * `-- @local` (optionally `AS <name>`) starts a step that runs on an
 * in-memory SQLite database holding the rows of the earlier steps as tables.
 * Each step is one statement. A remote step can use an earlier column as an
 * IN list: `{{name.column}}`.
 */

// A directive is a whole line: optional indentation, `--`, `@conn` or `@local`.
const DIRECTIVE = /^[ \t]*--[ \t]*@(conn|local)\b(.*)$/gim;
// `-- @conn <connection> AS <name> [IN <database>]`; the database may be quoted.
const CONN_ARGS = /^(.+?)\s+AS\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+IN\s+(`[^`]+`|"[^"]+"|\S+))?\s*$/i;
const LOCAL_ARGS = /^(?:AS\s+([A-Za-z_][A-Za-z0-9_]*))?\s*$/i;

/** Whether a script is a cross-database one: it has a step directive. */
export function isCrossScript(doc: string): boolean {
  DIRECTIVE.lastIndex = 0;
  return DIRECTIVE.test(doc);
}

/** What can be wrong with a cross-database script, for a translated message. */
export type CrossProblem =
  | { kind: "codeBeforeFirstStep" }
  | { kind: "badDirective"; line: string }
  | { kind: "unknownConnection"; step: number; name: string }
  | { kind: "emptyStep"; step: number }
  | { kind: "manyStatements"; step: number };

export type CrossParse = { script: Script & { cross: CrossStep[] } } | { problem: CrossProblem };

interface Directive {
  /** Where the directive line starts and where the step's body starts. */
  from: number;
  bodyFrom: number;
  connection: string;
  alias: string;
  database: string;
}

/**
 * Splits a cross-database script into steps. With `upTo`, a position in the
 * script, only the steps up to the one holding it are returned: running "the
 * current statement" runs the script as far as the cursor, since later steps
 * build on earlier ones.
 */
export function parseCross(
  doc: string,
  driverOf: (connection: string) => Driver | undefined,
  upTo?: number,
): CrossParse {
  const directives: Directive[] = [];
  DIRECTIVE.lastIndex = 0;
  for (let m = DIRECTIVE.exec(doc); m; m = DIRECTIVE.exec(doc)) {
    const args = m[2].trim();
    const lineEnd = m.index + m[0].length;
    const bodyFrom = doc[lineEnd] === "\r" ? lineEnd + 2 : lineEnd + 1;
    if (m[1].toLowerCase() === "conn") {
      const parts = CONN_ARGS.exec(args);
      if (!parts) return { problem: { kind: "badDirective", line: m[0].trim() } };
      const database = (parts[3] ?? "").replace(/^([`"])(.*)\1$/, "$2");
      directives.push({ from: m.index, bodyFrom, connection: parts[1].trim(), alias: parts[2], database });
    } else {
      const parts = LOCAL_ARGS.exec(args);
      if (!parts) return { problem: { kind: "badDirective", line: m[0].trim() } };
      directives.push({ from: m.index, bodyFrom, connection: "", alias: parts[1] ?? "", database: "" });
    }
  }
  if (directives.length === 0) return { problem: { kind: "codeBeforeFirstStep" } };
  if (splitSql(doc.slice(0, directives[0].from), "postgres").length > 0) {
    return { problem: { kind: "codeBeforeFirstStep" } };
  }

  let last = directives.length - 1;
  if (upTo !== undefined) {
    last = Math.max(
      0,
      directives.findLastIndex((d) => d.from <= upTo),
    );
  }

  const steps: CrossStep[] = [];
  const statements: Statement[] = [];
  for (let i = 0; i <= last; i++) {
    const d = directives[i];
    const bodyTo = i + 1 < directives.length ? directives[i + 1].from : doc.length;
    const body = doc.slice(Math.min(d.bodyFrom, bodyTo), bodyTo);
    let driver: Driver = "postgres"; // SQLite quotes like PostgreSQL, without dollar quoting
    if (d.connection) {
      const found = driverOf(d.connection);
      if (!found) return { problem: { kind: "unknownConnection", step: i + 1, name: d.connection } };
      driver = found;
    }
    const found = splitSql(body, driver);
    if (found.length === 0) return { problem: { kind: "emptyStep", step: i + 1 } };
    if (found.length > 1) return { problem: { kind: "manyStatements", step: i + 1 } };
    const offset = Math.min(d.bodyFrom, bodyTo);
    const s = found[0];
    statements.push({
      text: s.text,
      from: s.from + offset,
      to: s.to + offset,
      source: { from: d.from, to: s.source.to + offset },
    });
    steps.push({ connection: d.connection, alias: d.alias, ...(d.database && { database: d.database }), sql: s.text });
  }
  const end = statements[statements.length - 1].source.to;
  return { script: { statements, source: doc.slice(0, end).trim(), cross: steps } };
}
