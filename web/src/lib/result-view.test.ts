import { describe, expect, it } from "vitest";
import type { Cell, Column } from "../api/types";
import { compareNumbers, nextSort, viewRows } from "./result-view";

const num: Column = { name: "n", type: "numeric", kind: "number" };
const txt: Column = { name: "t", type: "text", kind: "text" };

describe("compareNumbers", () => {
  it("compares big integers exactly", () => {
    // Both are 9007199254740992 as doubles.
    expect(compareNumbers("9007199254740993", "9007199254740992")).toBe(1);
    expect(compareNumbers("-9007199254740993", "-9007199254740992")).toBe(-1);
  });

  it("compares decimals digit by digit", () => {
    expect(compareNumbers("12345678901234567890.123456789", "12345678901234567890.12345678")).toBe(1);
    expect(compareNumbers("0.10", "0.1")).toBe(0);
    expect(compareNumbers("-0.0", "0")).toBe(0);
    expect(compareNumbers("007", "7")).toBe(0);
    expect(compareNumbers(".5", "0.4")).toBe(1);
    expect(compareNumbers("-2", "1")).toBe(-1);
  });

  it("falls back for exponents, money and special values", () => {
    expect(compareNumbers("1e21", "999")).toBe(1);
    expect(compareNumbers("$1,234.00", "$999.99")).toBe(1);
    expect(compareNumbers("-$5.00", "$1.00")).toBe(-1);
    expect(compareNumbers("NaN", "1e308")).toBe(1);
    expect(compareNumbers("-Infinity", "-1e308")).toBe(-1);
    expect(compareNumbers("Infinity", "NaN")).toBe(-1);
  });
});

describe("viewRows", () => {
  const rows: Cell[][] = [
    ["10", "b"],
    [null, "A"],
    ["9", "c"],
    ["10", null],
  ];
  const columns = [num, txt];

  it("sorts numbers as numbers, NULLs last, keeping ties in order", () => {
    expect(viewRows(columns, rows, { column: 0, dir: "asc" }, "")).toEqual([2, 0, 3, 1]);
    expect(viewRows(columns, rows, { column: 0, dir: "desc" }, "")).toEqual([0, 3, 2, 1]);
  });

  it("sorts text case-insensitively", () => {
    expect(viewRows(columns, rows, { column: 1, dir: "asc" }, "")).toEqual([1, 0, 2, 3]);
  });

  it("filters on any cell, NULL included", () => {
    expect(viewRows(columns, rows, undefined, "C")).toEqual([2]);
    expect(viewRows(columns, rows, undefined, "null")).toEqual([1, 3]);
    expect(viewRows(columns, rows, { column: 0, dir: "desc" }, "1")).toEqual([0, 3]);
  });

  it("leaves the rows alone", () => {
    const copy = rows.map((r) => [...r]);
    viewRows(columns, rows, { column: 0, dir: "asc" }, "1");
    expect(rows).toEqual(copy);
  });
});

describe("nextSort", () => {
  it("cycles ascending, descending, off", () => {
    const asc = nextSort(undefined, 2);
    expect(asc).toEqual({ column: 2, dir: "asc" });
    const desc = nextSort(asc, 2);
    expect(desc).toEqual({ column: 2, dir: "desc" });
    expect(nextSort(desc, 2)).toBeUndefined();
    expect(nextSort(desc, 1)).toEqual({ column: 1, dir: "asc" });
  });
});
