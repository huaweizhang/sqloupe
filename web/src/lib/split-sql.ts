import type { Driver } from "../api/types";

/** A statement and where it sits in the source text (UTF-16 offsets). */
export interface Statement {
  text: string;
  from: number;
  to: number;
}

/**
 * Splits a script into statements on top-level semicolons, the way psql and
 * the mysql CLI do. Quotes, comments and PostgreSQL dollar-quoted bodies are
 * respected. Comment-only fragments are dropped; MySQL `/*! … *\/` and
 * `/*+ … *\/` comments count as code because the server executes them.
 */
export function splitSql(source: string, driver: Driver): Statement[] {
  const mysql = driver === "mysql";
  const statements: Statement[] = [];
  let codeFrom = -1;
  let codeTo = -1;
  let i = 0;

  const markCode = (from: number, to: number) => {
    if (codeFrom < 0) codeFrom = from;
    codeTo = to;
  };
  const flush = () => {
    if (codeFrom >= 0) statements.push({ text: source.slice(codeFrom, codeTo), from: codeFrom, to: codeTo });
    codeFrom = codeTo = -1;
  };

  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];

    if (c === ";") {
      flush();
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === "-" && next === "-" && (!mysql || isSpaceOrEnd(source[i + 2]))) {
      i = lineEnd(source, i);
    } else if (c === "#" && mysql) {
      i = lineEnd(source, i);
    } else if (c === "/" && next === "*") {
      const end = blockCommentEnd(source, i, !mysql);
      if (mysql && (source[i + 2] === "!" || source[i + 2] === "+")) markCode(i, end);
      i = end;
    } else if (c === "'" || c === '"' || (c === "`" && mysql)) {
      // MySQL strings take backslash escapes; PostgreSQL only in E'...'.
      const escapes = c !== "`" && (mysql || (c === "'" && isEscapeStringPrefix(source, i)));
      const end = quoteEnd(source, i, c, escapes);
      markCode(i, end);
      i = end;
    } else {
      const tag = !mysql && c === "$" ? dollarTag(source, i) : undefined;
      const end = tag ? dollarQuoteEnd(source, i, tag) : i + 1;
      markCode(i, end);
      i = end;
    }
  }
  flush();
  return statements;
}

/**
 * The statement the cursor is "in": the last one starting at or before it,
 * so a cursor in the blank space after a statement still selects it.
 */
export function statementAt(statements: Statement[], pos: number): Statement | undefined {
  let found = statements[0];
  for (const s of statements) {
    if (s.from > pos) break;
    found = s;
  }
  return found;
}

/** Converts a 1-based code-point offset (as PostgreSQL reports) to a UTF-16 index. */
export function codePointToIndex(text: string, position: number): number {
  let index = 0;
  for (let seen = 1; seen < position && index < text.length; seen++) {
    index += text.codePointAt(index)! > 0xffff ? 2 : 1;
  }
  return index;
}

function isSpaceOrEnd(c: string | undefined): boolean {
  return c === undefined || /\s/.test(c);
}

function lineEnd(s: string, i: number): number {
  const nl = s.indexOf("\n", i);
  return nl < 0 ? s.length : nl + 1;
}

/** PostgreSQL block comments nest; MySQL ones do not. */
function blockCommentEnd(s: string, i: number, nested: boolean): number {
  let depth = 0;
  while (i < s.length) {
    if (s[i] === "/" && s[i + 1] === "*") {
      depth = nested ? depth + 1 : 1;
      i += 2;
    } else if (s[i] === "*" && s[i + 1] === "/") {
      depth--;
      i += 2;
      if (depth === 0) return i;
    } else {
      i++;
    }
  }
  return s.length;
}

/** Index just past the closing quote; a doubled quote is an escaped quote. */
function quoteEnd(s: string, i: number, quote: string, backslashEscapes: boolean): number {
  i++;
  while (i < s.length) {
    const c = s[i];
    if (backslashEscapes && c === "\\") {
      i += 2;
    } else if (c === quote) {
      if (s[i + 1] !== quote) return i + 1;
      i += 2;
    } else {
      i++;
    }
  }
  return s.length;
}

/** PostgreSQL E'...' strings honour backslash escapes. */
function isEscapeStringPrefix(s: string, quoteIndex: number): boolean {
  const prefix = s[quoteIndex - 1];
  return (prefix === "E" || prefix === "e") && !isIdentChar(s[quoteIndex - 2]);
}

/** Returns the `$tag$` opening a dollar-quoted string at i, if any. */
function dollarTag(s: string, i: number): string | undefined {
  if (isIdentChar(s[i - 1])) return undefined; // e.g. an identifier like a$b
  const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(s.slice(i, i + 64));
  return match?.[0];
}

function dollarQuoteEnd(s: string, i: number, tag: string): number {
  const close = s.indexOf(tag, i + tag.length);
  return close < 0 ? s.length : close + tag.length;
}

function isIdentChar(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9_$]/.test(c);
}
