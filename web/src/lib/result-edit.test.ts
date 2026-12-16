import { describe, expect, it } from "vitest";
import type { Catalog, Cell, Column } from "../api/types";
import {
  addRow,
  applyEditResult,
  buildEdit,
  changeCount,
  editTarget,
  emptyDraft,
  isTarget,
  keepLoaded,
  setCell,
  setNewCell,
  toggleDelete,
  type EditTarget,
} from "./result-edit";

const catalog: Catalog = {
  defaultSchema: "public",
  truncated: false,
  schemas: [
    {
      name: "public",
      tables: [
        {
          name: "users",
          kind: "table",
          oid: 100,
          columns: [
            { name: "id", type: "bigint", notNull: true, primaryKey: true, attnum: 1 },
            { name: "name", type: "text", notNull: false, primaryKey: false, attnum: 2 },
            { name: "avatar", type: "bytea", notNull: false, primaryKey: false, attnum: 4 },
          ],
        },
        {
          name: "pairs",
          kind: "table",
          oid: 200,
          columns: [
            { name: "a", type: "int", notNull: true, primaryKey: true, attnum: 1 },
            { name: "b", type: "int", notNull: true, primaryKey: true, attnum: 2 },
          ],
        },
        {
          name: "codes",
          kind: "table",
          oid: 300,
          columns: [
            { name: "code", type: "text", notNull: true, primaryKey: false, attnum: 1 },
            { name: "label", type: "text", notNull: false, primaryKey: false, attnum: 2 },
          ],
          indexes: [{ name: "codes_code", unique: true, columns: ["code"] }],
        },
        {
          name: "v",
          kind: "view",
          oid: 400,
          columns: [{ name: "id", type: "int", notNull: false, primaryKey: false, attnum: 1 }],
        },
      ],
    },
  ],
};

const pg = (name: string, oid: number, attnum: number, kind: Column["kind"] = "text"): Column => ({
  name,
  type: "",
  kind,
  source: { oid, attnum },
});
const expr = (name: string): Column => ({ name, type: "text", kind: "text" });

const usersColumns = [pg("id", 100, 1, "number"), pg("name", 100, 2), expr("upper"), pg("alias", 100, 2)];

function target(columns: Column[]): EditTarget {
  const t = editTarget(columns, catalog, "postgres");
  if (!isTarget(t)) throw new Error(`not editable: ${JSON.stringify(t)}`);
  return t;
}

describe("editTarget", () => {
  it("finds the table, its key and the columns that can change", () => {
    const t = target(usersColumns);
    expect(t).toMatchObject({ schema: "public", table: "users", key: ["id"], keyColumns: [0], numbers: ["id"] });
    expect(t.columns).toEqual(["id", "name"]);
    // An expression and a second copy of a column stay as they are.
    expect(t.editable).toEqual([true, true, false, false]);
  });

  it("says why a result cannot be edited", () => {
    expect(editTarget([expr("x")], catalog, "postgres")).toBeUndefined();
    expect(editTarget([pg("id", 100, 1), pg("a", 200, 1)], catalog, "postgres")).toEqual({ kind: "manyTables" });
    expect(editTarget([pg("id", 400, 1)], catalog, "postgres")).toMatchObject({ kind: "view" });
    expect(editTarget([pg("a", 200, 1)], catalog, "postgres")).toEqual({
      kind: "keyMissing",
      table: "pairs",
      columns: ["b"],
    });
  });

  it("uses a unique key of NOT NULL columns when there is no primary key", () => {
    const t = target([pg("label", 300, 2), pg("code", 300, 1)]);
    expect(t.key).toEqual(["code"]);
    expect(t.keyColumns).toEqual([1]);
  });

  it("keeps binary values as they are", () => {
    const t = target([pg("id", 100, 1, "number"), pg("avatar", 100, 4, "binary")]);
    expect(t.editable).toEqual([true, false]);
  });

  it("reads MySQL sources by name, whatever their case", () => {
    const my: Catalog = {
      ...catalog,
      schemas: [{ name: "shop", tables: [{ ...catalog.schemas[0].tables[0], oid: undefined }] }],
    };
    const cols: Column[] = [
      { name: "id", type: "bigint", kind: "number", source: { schema: "shop", table: "USERS", column: "id" } },
    ];
    expect(editTarget(cols, my, "mysql")).toMatchObject({ schema: "shop", table: "users", key: ["id"] });
  });
});

describe("drafts", () => {
  const rows: Cell[][] = [
    ["1", "ann", "ANN", "ann"],
    ["2", null, null, null],
    ["1", "ann", "ANN", "ann"], // the same row again
  ];
  const t = target(usersColumns);

  it("forgets a change written back to what it was", () => {
    let d = setCell(emptyDraft, rows[1], 1, "");
    expect(changeCount(d)).toBe(1);
    d = setCell(d, rows[1], 1, null);
    expect(changeCount(d)).toBe(0);
  });

  it("builds deletes, then updates, then inserts", () => {
    let d = setCell(emptyDraft, rows[1], 1, "");
    d = toggleDelete(d, rows[0]);
    d = toggleDelete(d, rows[2]);
    d = addRow(d, 4);
    d = setNewCell(d, 0, 1, null);
    d = setNewCell(d, 0, 2, "ignored: an expression");
    const { edit } = buildEdit(d, t);
    expect(edit.changes).toEqual([
      { op: "delete", key: ["1"] },
      { op: "update", key: ["2"], set: [{ column: "name", value: "" }] },
      { op: "insert", set: [{ column: "name", value: null }] },
    ]);
    expect(edit).toMatchObject({ table: "users", key: ["id"], columns: ["id", "name"], numbers: ["id"] });
  });

  it("puts the stored rows in place", () => {
    let d = setCell(emptyDraft, rows[1], 1, "bob");
    d = toggleDelete(d, rows[0]);
    d = addRow(d, 4);
    d = setNewCell(d, 0, 1, "new");
    const built = buildEdit(d, t);
    const out = applyEditResult(rows, d, t, built, {
      failed: -1,
      durationMs: 1,
      rows: [null, ["2", "bob"], ["3", "new"]],
    });
    expect(out.deleted).toBe(2);
    expect(out.inserted).toBe(1);
    expect(out.rows).toEqual([
      ["2", "bob", null, "bob"],
      ["3", "new", null, "new"],
    ]);
  });

  it("drops changes to rows that are gone", () => {
    const d = toggleDelete(setCell(emptyDraft, rows[1], 1, "x"), rows[0]);
    expect(keepLoaded(d, [rows[1]]).deletes.size).toBe(0);
    expect(keepLoaded(d, rows)).toBe(d);
  });
});
