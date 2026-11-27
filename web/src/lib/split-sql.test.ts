import { describe, expect, it } from "vitest";
import {
  codePointToIndex,
  delimiterAt,
  offsetStatement,
  sameSql,
  splitSql,
  statementAt,
  statementSource,
  withDelimiter,
} from "./split-sql";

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

describe("stored programs", () => {
  const proc = `CREATE PROCEDURE p(IN n INT)
BEGIN
  DECLARE i INT DEFAULT 0;
  DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN SET i = -1; END;
  IF n > 0 THEN
    SET i = CASE WHEN n > 9 THEN 9 ELSE n END;
  ELSEIF n < 0 THEN SET i = 0;
  END IF;
  CASE i WHEN 1 THEN SELECT 'one'; ELSE SELECT 'many'; END CASE;
  lbl: LOOP
    SET i = i - 1;
    IF i <= 0 THEN LEAVE lbl; END IF;
  END LOOP lbl;
  WHILE i < 3 DO SET i = i + 1; END WHILE;
  REPEAT SET i = i - 1; UNTIL i = 0 END REPEAT;
END`;

  it("keeps a BEGIN … END body whole", () => {
    expect(texts(`${proc};\nCALL p(1);`, "mysql")).toEqual([proc, "CALL p(1)"]);
  });

  it("recognises the other stored programs", () => {
    const fn = "CREATE DEFINER=`root`@`%` FUNCTION f() RETURNS INT DETERMINISTIC BEGIN RETURN 1; END";
    const trg = "create trigger t before insert on x for each row begin set new.a = 1; set new.b = 2; end";
    const ev = "CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO BEGIN DELETE FROM log; OPTIMIZE TABLE log; END";
    expect(texts(`${fn}; ${trg}; ${ev}; select 1`, "mysql")).toEqual([fn, trg, ev, "select 1"]);
  });

  it("covers PostgreSQL BEGIN ATOMIC bodies", () => {
    const fn = "create or replace function f() returns int language sql begin atomic select 1; select 2; end";
    expect(texts(`${fn}; select 3`)).toEqual([fn, "select 3"]);
  });

  it("still splits a transaction BEGIN … END", () => {
    expect(texts("BEGIN; UPDATE t SET a = 1; COMMIT;", "mysql")).toEqual(["BEGIN", "UPDATE t SET a = 1", "COMMIT"]);
    expect(texts("begin; select 1; end; select 2")).toEqual(["begin", "select 1", "end", "select 2"]);
  });

  it("does not take names for keywords", () => {
    const sql = "create table begin_log (id int, `end` int); select t.begin, @end from t; select 2";
    expect(texts(sql, "mysql")).toEqual([
      "create table begin_log (id int, `end` int)",
      "select t.begin, @end from t",
      "select 2",
    ]);
  });

  it("does not count a stray END in a body below zero", () => {
    expect(texts("create procedure p() begin select 1; end; select 2", "mysql")).toEqual([
      "create procedure p() begin select 1; end",
      "select 2",
    ]);
  });
});

describe("DELIMITER", () => {
  it("splits on the delimiter it sets until it is reset", () => {
    const sql =
      "DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; END //\nCALL p() //\nDELIMITER ;\nSELECT 2; SELECT 3";
    expect(texts(sql, "mysql")).toEqual([
      "CREATE PROCEDURE p() BEGIN SELECT 1; END",
      "CALL p()",
      "SELECT 2",
      "SELECT 3",
    ]);
  });

  it("handles mysqldump's ;; and executable comments", () => {
    const body = "/*!50003 CREATE*/ /*!50003 TRIGGER t BEFORE INSERT ON x FOR EACH ROW SET NEW.a = 1; */";
    const sql = `/*!40101 SET NAMES utf8 */;\nDELIMITER ;;\n${body};;\nDELIMITER ;\nSELECT 1;`;
    expect(texts(sql, "mysql")).toEqual(["/*!40101 SET NAMES utf8 */", body, "SELECT 1"]);
  });

  it("accepts $$ and lower case", () => {
    expect(texts("delimiter $$\nselect 1; select 2$$ select 3", "mysql")).toEqual(["select 1; select 2", "select 3"]);
  });

  it("ends a word at the delimiter, even one made of name characters", () => {
    const sql =
      "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nCOMMIT$$\nselect a$$\nDELIMITER ;\nselect b$c;";
    expect(texts(sql, "mysql")).toEqual([
      "CREATE PROCEDURE p() BEGIN SELECT 1; END",
      "COMMIT",
      "select a",
      "select b$c",
    ]);
  });

  it("is only a directive at the start of a statement, and only in MySQL", () => {
    expect(texts("select a,\ndelimiter x\nfrom t; select 2", "mysql")).toEqual([
      "select a,\ndelimiter x\nfrom t",
      "select 2",
    ]);
    expect(texts("delimiter //\nselect 1")).toEqual(["delimiter //\nselect 1"]);
  });

  it("keeps the directive out of the next statement's source", () => {
    const sql = "-- procs\nDELIMITER //\nCALL p() // -- run\n";
    expect(splitSql(sql, "mysql").map((s) => statementSource(sql, s))).toEqual(["CALL p() // -- run"]);
  });

  it("can start from a delimiter set earlier", () => {
    const doc = "DELIMITER //\nselect 1; select 2 //\nselect 3 //";
    const from = doc.indexOf("select 3");
    expect(delimiterAt(doc, from, "mysql")).toBe("//");
    expect(delimiterAt(doc, from, "postgres")).toBe(";");
    expect(splitSql(doc.slice(from), "mysql", "//").map((s) => s.text)).toEqual(["select 3"]);
  });

  it("makes a piece replayable on its own", () => {
    const doc = "DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END //\nDELIMITER ;";
    const [s] = splitSql(doc, "mysql");
    const piece = withDelimiter(statementSource(doc, s), delimiterAt(doc, s.source.from, "mysql"));
    expect(piece).toBe("DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END //");
    expect(splitSql(piece, "mysql").map((x) => x.text)).toEqual([s.text]);
    expect(withDelimiter("select 1;", ";")).toBe("select 1;");
  });
});

describe("statement source", () => {
  const sources = (sql: string, driver: "postgres" | "mysql" = "postgres") =>
    splitSql(sql, driver).map((s) => statementSource(sql, s));

  it("keeps leading comments, the semicolon and a same-line trailing comment", () => {
    const sql = "-- 活跃用户\n/* 最近 7 天 */\nselect * from users; -- 慢\n\n-- 订单数\nselect count(*) from orders;";
    expect(sources(sql)).toEqual([
      "-- 活跃用户\n/* 最近 7 天 */\nselect * from users; -- 慢",
      "-- 订单数\nselect count(*) from orders;",
    ]);
  });

  it("executes only the code", () => {
    expect(texts("-- note\nselect 1; -- tail")).toEqual(["select 1"]);
  });

  it("keeps comments inside the statement and before its semicolon", () => {
    expect(sources("select 1 -- one\n, 2 /* two */\n;")).toEqual(["select 1 -- one\n, 2 /* two */\n;"]);
  });

  it("gives a comment on the next line to the next statement", () => {
    expect(sources("select 1;\n-- for two\nselect 2;")).toEqual(["select 1;", "-- for two\nselect 2;"]);
  });

  it("keeps trailing comments of a final statement without a semicolon", () => {
    expect(sources("select 1 -- note\n-- end")).toEqual(["select 1 -- note\n-- end"]);
  });

  it("uses MySQL comment syntax", () => {
    expect(sources("# 说明\nselect 1; # 尾注", "mysql")).toEqual(["# 说明\nselect 1; # 尾注"]);
  });

  it("moves with offsetStatement", () => {
    const [s] = splitSql("-- c\nselect 1;", "postgres");
    const moved = offsetStatement(s, 10);
    expect([moved.from, moved.source.from, moved.source.to]).toEqual([s.from + 10, 10, s.source.to + 10]);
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

  it("picks the statement below when the cursor is on its leading comment", () => {
    const src = "select 1;\n-- next\nselect 2;";
    expect(statementAt(splitSql(src, "postgres"), src.indexOf("next"))?.text).toBe("select 2");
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

describe("sameSql", () => {
  it("ignores layout and trailing semicolons", () => {
    expect(sameSql("select 1;\nselect  2", "  select 1; select 2;;\n")).toBe(true);
    expect(sameSql("select\n  id\nfrom t;", "select id from t")).toBe(true);
  });

  it("still tells different queries apart", () => {
    expect(sameSql("select 1", "select 2")).toBe(false);
    expect(sameSql("select 1", "")).toBe(false);
  });
});
