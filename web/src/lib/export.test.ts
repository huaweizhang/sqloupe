import { describe, expect, it } from "vitest";
import type { Column, Kind } from "../api/types";
import { delimitedLine, resultsToJSON, rowToJSON, toDelimited, toJSON } from "./export";

const col = (name: string, kind: Kind = "text"): Column => ({ name, type: kind, kind });

describe("toJSON", () => {
  it("writes pretty objects keyed by column name", () => {
    const json = toJSON([col("id", "number"), col("name")], [["1", "Ann"]]);
    expect(json).toBe('[\n  {\n    "id": 1,\n    "name": "Ann"\n  }\n]');
  });

  it("keeps big integers and decimals exact", () => {
    const json = toJSON(
      [col("big", "number"), col("dec", "number")],
      [["9007199254740993", "12345678901234567890.123456789"]],
    );
    expect(json).toContain('"big": 9007199254740993');
    expect(json).toContain('"dec": 12345678901234567890.123456789');
  });

  it("maps NULL, booleans, JSON and non-numeric numbers", () => {
    const columns = [col("n"), col("ok", "bool"), col("doc", "json"), col("nan", "number"), col("cash", "number")];
    const parsed = JSON.parse(toJSON(columns, [[null, "t", '{"a": [1, 2]}', "NaN", "$1.00"]]));
    expect(parsed).toEqual([{ n: null, ok: true, doc: { a: [1, 2] }, nan: "NaN", cash: "$1.00" }]);
  });

  it("escapes strings and keeps invalid JSON as a string", () => {
    const parsed = JSON.parse(toJSON([col("s"), col("bad", "json")], [['say "hi"\n', "{oops"]]));
    expect(parsed).toEqual([{ s: 'say "hi"\n', bad: "{oops" }]);
  });

  it("renames repeated column names instead of overwriting them", () => {
    const parsed = JSON.parse(toJSON([col("id"), col("id"), col("id_2"), col("id")], [["a", "b", "c", "d"]]));
    expect(parsed).toEqual([{ id: "a", id_2: "b", id_2_2: "c", id_3: "d" }]);
  });

  it("writes an empty result as []", () => {
    expect(toJSON([col("id")], [])).toBe("[]");
  });
});

describe("resultsToJSON", () => {
  it("combines result sets with their statements into valid JSON", () => {
    const json = resultsToJSON([
      { statement: "select 1 as a", columns: [col("a", "number")], rows: [["1"]] },
      { statement: "select 'x' as b where false", columns: [col("b")], rows: [] },
    ]);
    expect(JSON.parse(json)).toEqual([
      { statement: "select 1 as a", rows: [{ a: 1 }] },
      { statement: "select 'x' as b where false", rows: [] },
    ]);
    expect(json).toContain('\n    "rows": [\n      {\n        "a": 1\n      }\n    ]');
  });
});

describe("toDelimited", () => {
  it("quotes fields that need it and leaves NULL empty", () => {
    expect(toDelimited([col("a"), col("b")], [["x,y", null]], ",")).toBe('a,b\r\n"x,y",');
  });
});

describe("delimitedLine", () => {
  it("writes one row without the header", () => {
    expect(delimitedLine(["a\tb", null, "c"], "\t")).toBe('"a\tb"\t\tc');
  });
});

describe("rowToJSON", () => {
  it("writes one typed object", () => {
    const json = rowToJSON([col("id", "number"), col("data", "json"), col("note")], ["1", '{"a":1}', null]);
    expect(json).toBe('{\n  "id": 1,\n  "data": {"a":1},\n  "note": null\n}');
  });
});
