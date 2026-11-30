import { describe, expect, it } from "vitest";
import type { Column } from "../api/types";
import { describeResult, userContent } from "./ai-context";
import { ERROR_PREFIX, explainSql } from "./ai-tools";
import { addUsage } from "./usage";

const columns: Column[] = [
  { name: "id", type: "int8", kind: "number" },
  { name: "note", type: "text", kind: "text" },
];

describe("describeResult", () => {
  it("gives the statement, columns, count and first rows", () => {
    const rows = Array.from({ length: 8 }, (_, i) => [String(i), i === 1 ? null : `n\t${i}`]);
    const text = describeResult({
      statement: "SELECT id, note FROM t",
      columns,
      rows,
      loaded: 8,
      rowCount: 8,
      view: "",
    });
    expect(text).toContain("SELECT id, note FROM t");
    expect(text).toContain("共 8 行");
    expect(text).toContain("id int8, note text");
    expect(text).toContain("id\tnote");
    expect(text).toContain("1\tNULL");
    expect(text).toContain("0\tn 0"); // tabs inside values cannot shift columns
    expect(text).not.toContain("\n5\t"); // only the first five rows
  });

  it("says when the count is a lower bound, and how the grid was filtered", () => {
    const text = describeResult({
      statement: "SELECT 1",
      columns,
      rows: [],
      loaded: 1000,
      rowCount: 1001,
      rowCountAtLeast: true,
      view: "筛选了含“x”的行",
    });
    expect(text).toContain("至少 1001 行");
    expect(text).toContain("筛选了含“x”的行，剩 0 行");
    expect(text).toContain("没有数据行");
  });

  it("cuts long values short", () => {
    const text = describeResult({
      statement: "SELECT 1",
      columns,
      rows: [["1", "x".repeat(5000)]],
      loaded: 1,
      rowCount: 1,
      view: "",
    });
    expect(text.length).toBeLessThan(1000);
  });

  it("goes into the message as <result>", () => {
    const content = userContent("对吗", { doc: "", from: 0, to: 0, head: 0 }, undefined, "R");
    expect(content).toContain("<result>\nR\n</result>");
    expect(content.endsWith("对吗")).toBe(true);
  });
});

describe("addUsage", () => {
  it("adds up requests, with either gateway's cache field", () => {
    let sum = addUsage(undefined, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 80 });
    sum = addUsage(sum, { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } });
    expect(sum).toEqual({ prompt: 150, completion: 15, cached: 120, requests: 2 });
  });
});

describe("explainSql", () => {
  it("returns the plan", async () => {
    const outcome = await explainSql(JSON.stringify({ sql: "SELECT 1" }), async (sql) => ({ plan: `plan of ${sql}` }));
    expect(outcome.ok).toBe(true);
    expect(outcome.result).toContain("plan of SELECT 1");
  });

  it("reports refusals and bad arguments as failures", async () => {
    const refused = await explainSql(JSON.stringify({ sql: "ANALYZE SELECT 1" }), async () => ({ error: "no" }));
    expect(refused.ok).toBe(false);
    expect(refused.result.startsWith(ERROR_PREFIX)).toBe(true);
    const empty = await explainSql("{}", async () => ({ plan: "x" }));
    expect(empty.ok).toBe(false);
    const thrown = await explainSql(JSON.stringify({ sql: "SELECT 1" }), async () => {
      throw new Error("offline");
    });
    expect(thrown.result).toContain("offline");
  });
});
