import { describe, expect, it } from "vitest";
import type { Driver } from "../api/types";
import { isCrossScript, parseCross } from "./cross-sql";

const drivers: Record<string, Driver> = { "orders db": "mysql", crm: "postgres" };
const driverOf = (name: string) => drivers[name];

const script = `-- @conn orders db AS o
SELECT customer_id, amount FROM orders WHERE created_at >= '2024-01-01';

-- @CONN crm as c
-- customers of those orders
SELECT id, name FROM customers WHERE id IN ({{o.customer_id}});

-- @local
SELECT c.name, dec_sum(o.amount) AS total
FROM o JOIN c ON c.id = o.customer_id
GROUP BY c.name;
`;

describe("isCrossScript", () => {
  it("needs a directive line", () => {
    expect(isCrossScript(script)).toBe(true);
    expect(isCrossScript("SELECT 1; -- @conn x AS y")).toBe(false);
    expect(isCrossScript("SELECT '@local'")).toBe(false);
    expect(isCrossScript("  --@local\nSELECT 1")).toBe(true);
  });
});

describe("parseCross", () => {
  it("splits the script into steps", () => {
    const parsed = parseCross(script, driverOf);
    if ("problem" in parsed) throw new Error(JSON.stringify(parsed.problem));
    const { cross, statements, source } = parsed.script;
    expect(cross).toEqual([
      {
        connection: "orders db",
        alias: "o",
        sql: "SELECT customer_id, amount FROM orders WHERE created_at >= '2024-01-01'",
      },
      { connection: "crm", alias: "c", sql: "SELECT id, name FROM customers WHERE id IN ({{o.customer_id}})" },
      {
        connection: "",
        alias: "",
        sql: "SELECT c.name, dec_sum(o.amount) AS total\nFROM o JOIN c ON c.id = o.customer_id\nGROUP BY c.name",
      },
    ]);
    // Offsets point at the code in the script, for underlining errors.
    for (const s of statements) expect(script.slice(s.from, s.to)).toBe(s.text);
    expect(script.slice(statements[1].source.from).startsWith("-- @CONN crm")).toBe(true);
    expect(source).toBe(script.trim());
  });

  it("runs up to the step at the cursor", () => {
    const cursor = script.indexOf("FROM customers");
    const parsed = parseCross(script, driverOf, cursor);
    if ("problem" in parsed) throw new Error(JSON.stringify(parsed.problem));
    expect(parsed.script.cross.map((s) => s.alias)).toEqual(["o", "c"]);
    expect(parsed.script.source.endsWith("({{o.customer_id}});")).toBe(true);

    const first = parseCross(script, driverOf, 0);
    if ("problem" in first) throw new Error(JSON.stringify(first.problem));
    expect(first.script.cross).toHaveLength(1);
  });

  it("selects a database with IN", () => {
    const parsed = parseCross(
      "-- @conn orders db AS o IN shop\nSELECT 1\n-- @conn crm AS c in `my db`\nSELECT 2\n-- @conn crm AS d\nSELECT 3",
      driverOf,
    );
    if ("problem" in parsed) throw new Error(JSON.stringify(parsed.problem));
    expect(parsed.script.cross.map((s) => [s.connection, s.alias, s.database])).toEqual([
      ["orders db", "o", "shop"],
      ["crm", "c", "my db"],
      ["crm", "d", undefined],
    ]);
  });

  it("names a local step with AS", () => {
    const parsed = parseCross("-- @local AS t\nVALUES (1)\n-- @local\nSELECT * FROM t", driverOf);
    if ("problem" in parsed) throw new Error(JSON.stringify(parsed.problem));
    expect(parsed.script.cross.map((s) => s.alias)).toEqual(["t", ""]);
  });

  it("reads Windows line endings", () => {
    const parsed = parseCross("-- @conn crm AS c\r\nSELECT 1\r\n-- @local\r\nSELECT * FROM c\r\n", driverOf);
    if ("problem" in parsed) throw new Error(JSON.stringify(parsed.problem));
    expect(parsed.script.cross.map((s) => [s.connection, s.alias, s.sql])).toEqual([
      ["crm", "c", "SELECT 1"],
      ["", "", "SELECT * FROM c"],
    ]);
  });

  it("uses the connection's quoting rules", () => {
    // In MySQL a backslash escapes the quote, so the semicolon is inside the string.
    const parsed = parseCross("-- @conn orders db AS o\nSELECT 'a\\'; b' AS x", driverOf);
    expect("script" in parsed && parsed.script.cross[0].sql).toBe("SELECT 'a\\'; b' AS x");
  });

  it.each([
    ["SELECT 1;\n-- @local\nSELECT 2", "codeBeforeFirstStep"],
    ["-- @conn crm\nSELECT 1", "badDirective"],
    ["-- @local t\nSELECT 1", "badDirective"],
    ["-- @conn crm AS x IN\nSELECT 1", "badDirective"],
    ["-- @local AS t IN db\nSELECT 1", "badDirective"],
    ["-- @conn nowhere AS x\nSELECT 1", "unknownConnection"],
    ["-- @conn crm AS x\n-- nothing\n-- @local\nSELECT 1", "emptyStep"],
    ["-- @conn crm AS x\nSELECT 1; SELECT 2", "manyStatements"],
  ])("reports %j as %s", (text, kind) => {
    const parsed = parseCross(text, driverOf);
    expect("problem" in parsed && parsed.problem.kind).toBe(kind);
  });

  it("allows comments before the first step", () => {
    const parsed = parseCross("/* monthly report */\n-- @local\nSELECT 1", driverOf);
    expect("script" in parsed).toBe(true);
  });
});
