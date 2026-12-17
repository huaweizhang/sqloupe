import { describe, expect, it } from "vitest";
import type { Catalog, Cell, Column } from "../api/types";
import {
  addRow,
  applyEditResult,
  buildEdit,
  changeCount,
  editTarget,
  emptyDraft,
  groupsRows,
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

  it("keeps grouped rows read-only, though their columns name a table", () => {
    const cols = [pg("id", 100, 1, "number"), pg("name", 100, 2), expr("orders")];
    const sql = "SELECT u.id, u.name, count(*) AS orders FROM users u JOIN o ON o.user_id = u.id GROUP BY u.id, u.name";
    expect(editTarget(cols, catalog, "postgres", sql)).toEqual({ kind: "grouped" });
    expect(isTarget(editTarget(cols.slice(0, 2), catalog, "postgres", "SELECT id, name FROM users"))).toBe(true);
    // Nothing from a table: nothing to explain, as before.
    expect(editTarget([expr("n")], catalog, "postgres", "SELECT count(*) AS n FROM users")).toBeUndefined();
  });

  it("tells grouped rows from plain ones", () => {
    const grouped = [
      "SELECT id, name FROM users GROUP BY id, name",
      "select id from users group by id having count(*) > 1",
      // MySQL allows plain columns next to an aggregate without GROUP BY.
      "SELECT id, name, COUNT(*) FROM users",
      "SELECT id, coalesce(sum(score), 0) FROM users",
      "SELECT id, GROUP_CONCAT(tag SEPARATOR ',') FROM users",
      "SELECT id, count(*) FILTER (WHERE x) FROM users",
      "SELECT id, percentile_cont(0.5) WITHIN GROUP (ORDER BY score) FROM users",
      // A window over an aggregate still groups.
      "SELECT id, sum(count(*)) OVER () FROM users GROUP BY id",
      // Rows read from a grouped subquery or CTE.
      "SELECT * FROM (SELECT id, max(score) AS top FROM users GROUP BY id) t",
      "SELECT u.* FROM users u JOIN (SELECT id FROM users GROUP BY id) g ON g.id = u.id",
      "SELECT u.* FROM a JOIN b ON a.x = b.x, (SELECT id FROM users GROUP BY id) u",
      "WITH g AS (SELECT id FROM users GROUP BY id) SELECT * FROM g",
      "SELECT id FROM users UNION SELECT max(id) FROM users",
    ];
    const plain = [
      "SELECT * FROM users",
      "SELECT u.id, u.name FROM users u JOIN o ON o.user_id = u.id",
      // Subqueries that filter or compute a value leave the rows alone.
      "SELECT * FROM users WHERE id IN (SELECT user_id FROM o GROUP BY user_id HAVING count(*) > 1)",
      "SELECT id, (SELECT count(*) FROM o WHERE o.user_id = users.id) AS n FROM users",
      "SELECT * FROM users WHERE EXISTS (SELECT 1 FROM o GROUP BY x)",
      // Window calls keep one row per table row.
      "SELECT id, count(*) OVER (PARTITION BY name ORDER BY id) FROM users",
      "SELECT id, sum(score) FILTER (WHERE score > 0) OVER w FROM users WINDOW w AS (ORDER BY id)",
      // Words, not calls.
      "SELECT id, \"count\", 'group by' AS note FROM users -- sum(x)\n WHERE max > 1",
      "SELECT id, count FROM users ORDER BY count",
      "SELECT id FROM users WITH ORDINALITY",
    ];
    for (const sql of grouped) expect([sql, groupsRows(sql, "postgres")]).toEqual([sql, true]);
    for (const sql of plain) expect([sql, groupsRows(sql, "postgres")]).toEqual([sql, false]);
    expect(groupsRows('SELECT id, `count`, "group by" FROM users # sum(x)', "mysql")).toBe(false);
    expect(groupsRows("SELECT id FROM users GROUP BY id WITH ROLLUP", "mysql")).toBe(true);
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
