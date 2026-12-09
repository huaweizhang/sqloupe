import type { CrossStep, Driver } from "../api/types";

/** A statement and where it sits in the source text (UTF-16 offsets). */
export interface Statement {
  /** The code that is executed, without surrounding comments or the semicolon. */
  text: string;
  from: number;
  to: number;
  /**
   * The statement as written: its leading comments, the code, the semicolon
   * and a comment on the same line after it. History records this range.
   */
  source: { from: number; to: number };
}

/** What one run executes, plus the text as written, which history records. */
export interface Script {
  statements: Statement[];
  source: string;
  /** Set for a cross-database script: its steps, one per statement. */
  cross?: CrossStep[];
}

/**
 * Splits a script into statements on top-level semicolons, the way psql and
 * the mysql CLI do. Quotes, comments and PostgreSQL dollar-quoted bodies are
 * respected. Comment-only fragments are dropped; MySQL `/*! … *\/` and
 * `/*+ … *\/` comments count as code because the server executes them.
 *
 * Stored programs work without extra syntax: in `CREATE PROCEDURE`,
 * `FUNCTION`, `TRIGGER` or `EVENT`, semicolons inside `BEGIN … END` do not
 * split. For MySQL the mysql CLI's `DELIMITER` lines are honoured as well;
 * pass `delimiter` to start from one set earlier in the document.
 */
export function splitSql(source: string, driver: Driver, delimiter = ";"): Statement[] {
  return scan(source, driver, delimiter).statements;
}

/** The delimiter in effect at `pos`, as set by MySQL `DELIMITER` lines before it. */
export function delimiterAt(source: string, pos: number, driver: Driver): string {
  return driver === "mysql" ? scan(source.slice(0, pos), driver, ";").delimiter : ";";
}

/**
 * Makes a piece of a script written under a custom delimiter replay on its
 * own, e.g. from history, by restating the `DELIMITER` line it relies on.
 */
export function withDelimiter(text: string, delimiter: string): string {
  return delimiter === ";" || !text ? text : `DELIMITER ${delimiter}\n${text}`;
}

// `CREATE … PROCEDURE` and friends, whose BEGIN … END body may hold semicolons.
const STORED_PROGRAM =
  /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*\S+\s+)?(?:AGGREGATE\s+)?(?:PROCEDURE|FUNCTION|TRIGGER|EVENT)\b/i;
// `END IF`, `END LOOP`, … close blocks whose opening keyword is not counted.
const UNCOUNTED_END = /^\s+(IF|LOOP|WHILE|REPEAT)\b/i;
const END_CASE = /^\s+CASE\b/i;
const DELIMITER_LINE = /^delimiter[ \t]+(\S+)/i;

function scan(source: string, driver: Driver, delimiter: string): { statements: Statement[]; delimiter: string } {
  const mysql = driver === "mysql";
  const statements: Statement[] = [];
  let firstToken = -1; // first comment or code of the statement being read
  let lastTokenEnd = -1;
  let codeFrom = -1;
  let codeTo = -1;
  // The statement just terminated, while we are still on the line of its
  // semicolon: a comment there belongs to it, not to the next statement.
  let tail: Statement | undefined;
  // Nesting of BEGIN/CASE … END in a stored program; semicolons split only at 0.
  let depth = 0;
  let storedProgram: boolean | undefined; // decided at the statement's first BEGIN
  let lineStart = true; // only whitespace so far on this line
  let i = 0;

  const markCode = (from: number, to: number) => {
    tail = undefined;
    if (firstToken < 0) firstToken = from;
    if (codeFrom < 0) codeFrom = from;
    codeTo = lastTokenEnd = to;
  };
  const markComment = (from: number, to: number) => {
    if (tail) {
      tail.source.to = to;
    } else {
      if (firstToken < 0) firstToken = from;
      lastTokenEnd = to;
    }
  };
  const flush = (end: number) => {
    tail = undefined;
    if (codeFrom >= 0) {
      tail = {
        text: source.slice(codeFrom, codeTo),
        from: codeFrom,
        to: codeTo,
        source: { from: firstToken, to: end },
      };
      statements.push(tail);
    }
    firstToken = lastTokenEnd = codeFrom = codeTo = -1;
    depth = 0;
    storedProgram = undefined;
  };
  // Counts the block keyword `word` ending at `end`; returns where scanning resumes.
  const block = (word: string, end: number): number => {
    if (word === "BEGIN") {
      if (depth === 0) storedProgram ??= codeFrom >= 0 && STORED_PROGRAM.test(source.slice(codeFrom, end));
      if (storedProgram) depth++;
    } else if (depth > 0 && word === "CASE") {
      depth++;
    } else if (depth > 0 && word === "END") {
      const rest = source.slice(end, end + 16);
      if (!UNCOUNTED_END.test(rest)) {
        depth--;
        // The CASE of `END CASE` closes a block; it must not open another.
        const endCase = END_CASE.exec(rest);
        if (endCase) return end + endCase[0].length;
      }
    }
    return end;
  };

  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];

    if (/\s/.test(c)) {
      if (c === "\n") {
        tail = undefined;
        lineStart = true;
      }
      i++;
      continue;
    }
    const atLineStart = lineStart;
    lineStart = false;

    if (delimiter === ";" ? c === ";" && depth === 0 : source.startsWith(delimiter, i)) {
      flush(i + delimiter.length);
      i += delimiter.length;
    } else if (mysql && atLineStart && codeFrom < 0 && DELIMITER_LINE.test(source.slice(i, i + 64))) {
      // A mysql CLI directive, never sent to the server; comments before it
      // are dropped with it so that they do not lead the next statement.
      delimiter = DELIMITER_LINE.exec(source.slice(i, i + 64))![1];
      tail = undefined;
      firstToken = lastTokenEnd = -1;
      i = lineCommentEnd(source, i);
    } else if ((c === "-" && next === "-" && (!mysql || isSpaceOrEnd(source[i + 2]))) || (c === "#" && mysql)) {
      // The newline itself is left to the whitespace branch, which ends `tail`.
      const end = lineCommentEnd(source, i);
      markComment(i, end);
      i = end;
    } else if (c === "/" && next === "*") {
      const end = blockCommentEnd(source, i, !mysql);
      if (mysql && (source[i + 2] === "!" || source[i + 2] === "+")) markCode(i, end);
      else markComment(i, end);
      i = end;
    } else if (c === "'" || c === '"' || (c === "`" && mysql)) {
      // MySQL strings take backslash escapes; PostgreSQL only in E'...'.
      const escapes = c !== "`" && (mysql || (c === "'" && isEscapeStringPrefix(source, i)));
      const end = quoteEnd(source, i, c, escapes);
      markCode(i, end);
      i = end;
    } else if (/[A-Za-z_]/.test(c) && !isIdentChar(source[i - 1])) {
      let end = i + 1;
      // `$` is part of a name, but `END$$` under DELIMITER $$ ends at the delimiter.
      while (isIdentChar(source[end]) && (delimiter === ";" || !source.startsWith(delimiter, end))) end++;
      // `t.end` or `@begin` name things; they are not keywords.
      const prev = source[i - 1];
      if (prev !== "." && prev !== "@") end = block(source.slice(i, end).toUpperCase(), end);
      markCode(i, end);
      i = end;
    } else {
      const tag = !mysql && c === "$" ? dollarTag(source, i) : undefined;
      const end = tag ? dollarQuoteEnd(source, i, tag) : i + 1;
      markCode(i, end);
      i = end;
    }
  }
  // A last statement without a semicolon keeps any comments that follow it.
  flush(lastTokenEnd);
  return { statements, delimiter };
}

/** The statement's source text as written in the editor. */
export function statementSource(script: string, statement: Statement): string {
  return script.slice(statement.source.from, statement.source.to);
}

/** Moves a statement found in a slice of a document to document offsets. */
export function offsetStatement(s: Statement, offset: number): Statement {
  return {
    ...s,
    from: s.from + offset,
    to: s.to + offset,
    source: { from: s.source.from + offset, to: s.source.to + offset },
  };
}

/**
 * The statement the cursor is "in": the last one starting at or before it
 * (counting its leading comments), so a cursor in the blank space after a
 * statement still selects it.
 */
export function statementAt(statements: Statement[], pos: number): Statement | undefined {
  let found = statements[0];
  for (const s of statements) {
    if (s.source.from > pos) break;
    found = s;
  }
  return found;
}

/**
 * Whether two scripts are the same query, ignoring layout: surrounding and
 * repeated whitespace and trailing semicolons.
 */
export function sameSql(a: string, b: string): boolean {
  return normalize(a) === normalize(b);
}

function normalize(sql: string): string {
  return sql
    .replace(/\s+/g, " ")
    .replace(/[\s;]+$/, "")
    .trim();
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

/** End of a line comment: the index of its newline, or the end of the text. */
function lineCommentEnd(s: string, i: number): number {
  const nl = s.indexOf("\n", i);
  return nl < 0 ? s.length : nl;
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
