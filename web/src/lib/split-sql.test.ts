import { describe, expect, it } from "vitest";
import { codePointToIndex, splitSql, statementAt } from "./split-sql";

const texts = (sql: string, driver: "postgres" | "mysql" = "postgres") => splitSql(sql, driver).map((s) => s.text);

describe("splitSql", () => {
  it("splits on top-level semicolons and trims", () => {
    expect(texts("select 1;\n\n  select 2 ;select 3")).toEqual(["select 1", "select 2", "select 3"]);
  });

  it("reports offsets into the source", () => {
    const src = "  select 1;\nselect 2;";
    for (const s of splitSql(src, "postgres")) expect(src.slice(s.from, s.to)).toBe(s.text);
  });

  it("ignores semicolons inside strings and identifiers", () => {
    expect(texts(`select ';', "a;b", 'it''s;' ;select 2`)).toEqual([`select ';', "a;b", 'it''s;'`, "select 2"]);
    expect(texts("select `a;b` from t; select 2", "mysql")).toEqual(["select `a;b` from t", "select 2"]);
  });

  it("handles backslash escapes per dialect", () => {
    expect(texts(String.raw`select 'a\';b'; select 2`, "mysql")).toEqual([String.raw`select 'a\';b'`, "select 2"]);
    // In PostgreSQL a plain string has no backslash escapes...
    expect(texts(String.raw`select 'a\'; select 2`)).toEqual([String.raw`select 'a\'`, "select 2"]);
    // ...but an E'' string does.
    expect(texts(String.raw`select E'a\';b'; select 2`)).toEqual([String.raw`select E'a\';b'`, "select 2"]);
  });

  it("skips comments and drops comment-only fragments", () => {
    expect(texts("-- leading; comment\nselect 1; /* block; */ ; -- tail")).toEqual(["select 1"]);
    expect(texts("select 1 -- trailing; note\n, 2;")).toEqual(["select 1 -- trailing; note\n, 2"]);
    expect(texts("# hash; comment\nselect 1", "mysql")).toEqual(["select 1"]);
  });

  it("follows MySQL comment rules", () => {
    // "--" needs a following space in MySQL, so this is arithmetic, not a comment.
    expect(texts("select 1--1; select 2", "mysql")).toEqual(["select 1--1", "select 2"]);
    expect(texts("/*!40101 SET NAMES utf8 */; select 2", "mysql")).toEqual(["/*!40101 SET NAMES utf8 */", "select 2"]);
  });

  it("nests PostgreSQL block comments", () => {
    expect(texts("/* a /* b; */ c; */ select 1")).toEqual(["select 1"]);
  });

  it("keeps dollar-quoted bodies whole", () => {
    const fn = "create function f() returns int as $body$ begin; return 1; end $body$ language plpgsql";
    expect(texts(`${fn}; select 2`)).toEqual([fn, "select 2"]);
    expect(texts("do $$ begin perform 1; end $$; select $1")).toEqual(["do $$ begin perform 1; end $$", "select $1"]);
  });

  it("runs an unterminated string to the end", () => {
    expect(texts("select 'oops; select 2")).toEqual(["select 'oops; select 2"]);
  });
});

describe("statementAt", () => {
  const src = "select 1;\n\nselect 2;\n";
  const stmts = splitSql(src, "postgres");

  it("finds the statement under the cursor", () => {
    expect(statementAt(stmts, src.indexOf("2"))?.text).toBe("select 2");
  });

  it("picks the previous statement from the blank space after it", () => {
    expect(statementAt(stmts, src.indexOf("\n\n") + 1)?.text).toBe("select 1");
  });

  it("picks the first statement before any code", () => {
    expect(statementAt(splitSql("  select 1", "postgres"), 0)?.text).toBe("select 1");
  });
});

describe("codePointToIndex", () => {
  it("counts astral characters as one position", () => {
    const text = "select '😀', nope";
    // "n" is code point 13 (1-based) but UTF-16 index 13, not 12: the emoji is two units.
    expect(codePointToIndex(text, 13)).toBe(text.indexOf("nope"));
    expect(codePointToIndex("abc", 1)).toBe(0);
  });
});
