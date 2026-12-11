import { describe, expect, it } from "vitest";
import type { Catalog, Connection } from "../api/types";
import { connectionsContext, databaseContext, userContent } from "./ai-context";
import { applyChange, ERROR_PREFIX, findTable, runTool, type NamedConnection, type ToolEnv } from "./ai-tools";

const catalog: Catalog = {
  defaultSchema: "public",
  truncated: false,
  schemas: [
    {
      name: "crm",
      tables: [
        {
          name: "leads",
          kind: "table",
          columns: [
            { name: "id", type: "int4", notNull: true, primaryKey: true },
            { name: "email", type: "text", notNull: true, primaryKey: false },
          ],
        },
        {
          name: "lead_cards",
          kind: "table",
          comment: "线索的\n银行卡",
          columns: [
            { name: "card_no", type: "text", notNull: true, primaryKey: true, comment: "银行卡号" },
            { name: "lead_id", type: "int4", notNull: true, primaryKey: false },
            { name: "holder", type: "text", notNull: false, primaryKey: false, comment: "持卡人户名" },
          ],
          indexes: [
            { name: "lead_cards_pkey", unique: true, columns: ["card_no"] },
            { name: "lead_cards_lead", columns: ["lead_id"] },
          ],
          foreignKeys: [{ name: "fk", columns: ["lead_id"], refSchema: "crm", refTable: "leads", refColumns: ["id"] }],
        },
      ],
    },
    {
      name: "public",
      tables: [
        { name: "orders", kind: "table", columns: [{ name: "id", type: "int8", notNull: true, primaryKey: true }] },
        { name: "leads", kind: "view", columns: [{ name: "id", type: "int4", notNull: false, primaryKey: false }] },
      ],
    },
    { name: "empty", tables: [] },
  ],
};

const env = (doc: string, from = doc.length, to = from, head = to): ToolEnv => ({
  driver: "postgres",
  editor: { doc, from, to, head },
  catalog,
  defaultSchema: "public",
});

const write = (e: ToolEnv, sql: string, mode: string) => {
  const out = runTool("write_sql", JSON.stringify({ sql, mode }), e);
  return { out, text: out.change ? applyChange(e.editor.doc, out.change) : e.editor.doc };
};

describe("write_sql", () => {
  it("replaces everything", () => {
    const { out, text } = write(env("select 1;\n"), "SELECT 2;", "replace_all");
    expect(text).toBe("SELECT 2;\n");
    expect(out.result).toContain("第 1 行");
  });

  it("inserts at the cursor on lines of its own, never inside a statement", () => {
    const doc = "select 1;\nselect 2;";
    // Cursor in the middle of the first statement: after its line.
    const { text } = write(env(doc, 3, 3, 3), "SELECT 9;", "insert_at_cursor");
    expect(text).toBe("select 1;\nSELECT 9;\nselect 2;");
    // Inside a statement spread over lines: after its last line.
    const multi = "select *\nfrom orders\nwhere id = 1;\n\nselect 2;";
    expect(write(env(multi, 9, 9, 9), "SELECT 9;", "insert_at_cursor").text).toBe(
      "select *\nfrom orders\nwhere id = 1;\nSELECT 9;\n\nselect 2;",
    );
    // On the empty line between statements: on that line.
    expect(write(env(multi, 35, 35, 35), "SELECT 9;", "insert_at_cursor").text).toBe(
      "select *\nfrom orders\nwhere id = 1;\nSELECT 9;\nselect 2;",
    );
    const end = write(env(doc), "SELECT 9;", "insert_at_cursor");
    expect(end.text).toBe("select 1;\nselect 2;\nSELECT 9;\n");
    expect(end.out.result).toContain("第 3 行");
  });

  it("replaces the selection, or inserts when nothing is selected", () => {
    const doc = "select 1;\nselect 2;\n";
    const { text, out } = write(env(doc, 0, 9), "SELECT 1 + 1;", "replace_selection");
    expect(text).toBe("SELECT 1 + 1;\nselect 2;\n");
    expect(out.note).toContain("替换了选中部分");
    const none = write(env(doc, 10, 10, 10), "SELECT 3;", "replace_selection");
    expect(none.text).toBe("select 1;\nSELECT 3;\nselect 2;\n");
    expect(none.out.note).toContain("插入到光标处");
  });

  it("rejects bad arguments", () => {
    for (const args of [
      "{",
      "[]",
      '{"sql":"x"}',
      '{"sql":"","mode":"replace_all"}',
      '{"sql":"x","mode":"overwrite"}',
    ]) {
      const out = runTool("write_sql", args, env(""));
      expect(out.ok).toBe(false);
      expect(out.result.startsWith(ERROR_PREFIX)).toBe(true);
      expect(out.change).toBeUndefined();
    }
  });
});

describe("edit_sql", () => {
  const doc = "select *\nfrom orders o\njoin users u on u.id = o.user_id;\n";
  it("replaces a unique piece", () => {
    const e = env(doc);
    const out = runTool("edit_sql", JSON.stringify({ old: "join users", new: "left join users" }), e);
    expect(applyChange(doc, out.change!)).toContain("left join users u");
    expect(out.result).toContain("第 3 行");
  });
  it("refuses missing or repeated text and shows the current editor", () => {
    const missing = runTool("edit_sql", JSON.stringify({ old: "join accounts", new: "x" }), env(doc));
    expect(missing.ok).toBe(false);
    expect(missing.result).toContain("找不到");
    expect(missing.result).toContain("from orders o");
    const twice = runTool("edit_sql", JSON.stringify({ old: "o", new: "x" }), env(doc));
    expect(twice.result).toContain("出现了");
  });
});

describe("catalog tools", () => {
  it("lists tables, filtered", () => {
    const all = runTool("list_tables", "{}", env(""));
    expect(all.result.split("\n")).toEqual([
      "crm.leads",
      "crm.lead_cards「线索的 银行卡」",
      "public.orders",
      "public.leads（视图）",
    ]);
    expect(runTool("list_tables", '{"schema":"CRM","pattern":"leads"}', env("")).result).toBe("crm.leads");
    expect(runTool("list_tables", '{"pattern":"ORD"}', env("")).result).toBe("public.orders");
    expect(runTool("list_tables", '{"schema":"nope"}', env("")).ok).toBe(false);
  });

  it("describes tables, preferring the default schema", () => {
    const out = runTool("describe_tables", '{"tables":["leads","crm.leads","missing"]}', env(""));
    expect(out.result.split("\n")).toEqual([
      "public.leads（视图）",
      "  id int4",
      "crm.leads",
      "  id int4 pk",
      "  email text 非空",
      "  被引用：crm.lead_cards(lead_id) → (id)",
      "missing：找不到这张表",
    ]);
    expect(findTable(catalog, '"crm"."LEADS"', "public")?.table.name).toBe("leads");
    expect(runTool("describe_tables", '{"tables":["cards"]}', env("")).result).toBe(
      "cards：找不到这张表。名字相近的表：crm.lead_cards",
    );
  });

  it("describes comments, indexes and foreign keys", () => {
    expect(runTool("describe_tables", '{"tables":["crm.lead_cards"]}', env("")).result.split("\n")).toEqual([
      "crm.lead_cards「线索的 银行卡」",
      "  card_no text pk —— 银行卡号",
      "  lead_id int4 非空",
      "  holder text —— 持卡人户名",
      "  索引：lead_cards_pkey（唯一）(card_no)；lead_cards_lead(lead_id)",
      "  外键：(lead_id) → crm.leads(id)",
    ]);
  });

  it("searches names and comments", () => {
    const out = runTool("search_schema", '{"keywords":["银行卡","户名","leadid"]}', env(""));
    expect(out.ok).toBe(true);
    expect(out.result).toBe(
      "crm.lead_cards「线索的 银行卡」，共 3 列；命中列：card_no「银行卡号」, lead_id, holder「持卡人户名」",
    );
    expect(out.note).toBe("搜索了“银行卡、户名、leadid”，1 张表");
    expect(runTool("search_schema", '{"keywords":["id"],"schema":"public"}', env("")).result.split("\n")).toEqual([
      "public.orders，共 1 列；命中列：id",
      "public.leads（视图），共 1 列；命中列：id",
    ]);
    expect(runTool("search_schema", '{"keywords":["nothing"]}', env("")).result).toContain("没有找到");
    expect(runTool("search_schema", '{"keywords":[]}', env("")).ok).toBe(false);
  });

  it("reports a catalog that is not loaded", () => {
    expect(runTool("list_tables", "{}", { ...env(""), catalog: undefined }).ok).toBe(false);
  });
});

describe("name check after writing", () => {
  it("tells the model about names that do not exist", () => {
    const out = runTool(
      "write_sql",
      JSON.stringify({ sql: "SELECT c.card_number FROM crm.lead_cards c;", mode: "replace_all" }),
      env("select 1;"),
    );
    expect(out.ok).toBe(true);
    expect(out.warning).toBe(true);
    expect(out.result).toContain("- c.card_number：crm.lead_cards 没有列 card_number");
    expect(out.note).toContain("1 个名称在表结构里找不到");
  });

  it("checks the statement an edit touched, as it reads afterwards", () => {
    const doc = "SELECT holder FROM crm.lead_cards;\nSELECT nope FROM public.orders;";
    const fine = runTool("edit_sql", JSON.stringify({ old: "holder", new: "card_no" }), env(doc));
    expect(fine.warning).toBeUndefined();
    const bad = runTool("edit_sql", JSON.stringify({ old: "SELECT holder", new: "SELECT holder, cvv" }), env(doc));
    expect(bad.result).toContain("cvv：crm.lead_cards 没有列 cvv");
    expect(bad.result).not.toContain("nope");
  });
});

describe("name check of a cross-database script", () => {
  const shop: Catalog = {
    defaultSchema: "shop",
    truncated: false,
    schemas: [
      {
        name: "shop",
        tables: [
          {
            name: "customers",
            kind: "table",
            columns: [
              { name: "id", type: "int", notNull: true, primaryKey: true },
              { name: "name", type: "varchar(50)", notNull: true, primaryKey: false },
            ],
          },
        ],
      },
      { name: "archive", tables: [] },
    ],
  };
  const connections: Record<string, NamedConnection> = {
    订单库: { driver: "postgres", catalog },
    客户库: { driver: "mysql", catalog: shop },
    冷库: { driver: "mysql" },
  };
  const crossEnv = (doc: string): ToolEnv => ({
    ...env(doc),
    // Kept to crm, as if the user had selected it on the tab: steps ignore that.
    catalog: { ...catalog, schemas: catalog.schemas.filter((s) => s.name === "crm") },
    defaultSchema: "crm",
    connection: (name) => connections[name],
  });
  const script = (customers: string) =>
    [
      "-- @conn 订单库 AS o",
      "SELECT id FROM orders;",
      "-- @conn 客户库 AS c",
      `SELECT ${customers} FROM customers WHERE id IN ({{o.id}});`,
      "-- @local",
      "SELECT nothing_checked FROM o JOIN c ON c.id = o.id;",
    ].join("\n");

  it("checks each step against its own connection, with references and local steps left alone", () => {
    const out = runTool("write_sql", JSON.stringify({ sql: script("id, name"), mode: "replace_all" }), crossEnv(""));
    expect(out.warning).toBeUndefined();
    expect(out.needs).toBeUndefined();
    expect(out.result).not.toContain("没有核对");
  });

  it("names the step and connection of a missing name", () => {
    const out = runTool("write_sql", JSON.stringify({ sql: script("id, phone"), mode: "replace_all" }), crossEnv(""));
    expect(out.warning).toBe(true);
    expect(out.result).toContain("- 第 2 步（客户库） phone：");
    expect(out.result).not.toContain("第 1 步");
  });

  it("resolves unqualified names in the step's IN database", () => {
    const sql = "-- @conn 客户库 AS c IN archive\nSELECT id FROM customers;";
    const out = runTool("write_sql", JSON.stringify({ sql, mode: "replace_all" }), crossEnv(""));
    expect(out.warning).toBe(true);
    expect(out.result).toContain("第 1 步（客户库 的 archive）");
  });

  it("asks for catalogs not loaded, and says what went unchecked", () => {
    const sql = "-- @conn 冷库 AS x\nSELECT a FROM b;";
    const out = runTool("write_sql", JSON.stringify({ sql, mode: "replace_all" }), crossEnv(""));
    expect(out.needs).toEqual(["冷库"]);
    expect(out.result).toContain("第 1 步（冷库）所在连接的表结构没有加载成功");
  });

  it("reports a script that cannot run", () => {
    const unknown = runTool(
      "write_sql",
      JSON.stringify({ sql: "-- @conn 别处 AS x\nSELECT 1;", mode: "replace_all" }),
      crossEnv(""),
    );
    expect(unknown.warning).toBe(true);
    expect(unknown.result).toContain("没有叫“别处”的连接");
    // Inserted after the user's own SQL, the whole editor no longer runs.
    const mixed = runTool(
      "write_sql",
      JSON.stringify({ sql: "-- @conn 客户库 AS c\nSELECT id FROM customers;", mode: "insert_at_cursor" }),
      crossEnv("SELECT 1;"),
    );
    expect(mixed.result).toContain("第一步之前不能有 SQL");
  });

  it("checks plain SQL as before", () => {
    const out = runTool(
      "write_sql",
      JSON.stringify({ sql: "SELECT nope FROM leads;", mode: "replace_all" }),
      crossEnv(""),
    );
    expect(out.result).toContain("nope");
    expect(out.result).not.toContain("步");
  });
});

describe("connections for the prompt", () => {
  const conn = (id: number, name: string, driver: "postgres" | "mysql", database = "") =>
    ({ id, name, driver, database }) as Connection;

  it("is empty with a single connection", () => {
    expect(connectionsContext([conn(1, "a", "postgres")], 1)).toBe("");
  });

  it("lists every connection, marking the current one and duplicate names", () => {
    const text = connectionsContext(
      [conn(1, "订单库", "postgres", "orders"), conn(2, "客户库", "mysql", "shop"), conn(3, "客户库", "mysql")],
      1,
    );
    expect(text.split("\n")).toEqual([
      "- 订单库（PostgreSQL，默认数据库 orders，当前）",
      "- 客户库（MySQL，默认库 shop，有重名，不能用在跨库脚本里）",
      "- 客户库（MySQL，有重名，不能用在跨库脚本里）",
    ]);
  });
});

describe("context", () => {
  it("describes the database with columns when small", () => {
    const text = databaseContext("postgres", catalog, "crm");
    expect(text).toContain("PostgreSQL");
    expect(text).toContain("查询在 schema crm 中执行（用户在标签页上选择的）");
    expect(text).toContain("crm.leads(id int4 pk, email text)");
    expect(text).toContain(
      "crm.lead_cards「线索的 银行卡」(card_no text pk「银行卡号」, lead_id int4, holder text「持卡人户名」)",
    );
    expect(text).toContain("empty：（空）");
    expect(databaseContext("mysql", undefined, "")).toContain("没有选定数据库");
  });

  it("lists only names when the structure is large", () => {
    const big: Catalog = {
      defaultSchema: "public",
      truncated: false,
      schemas: [
        {
          name: "public",
          tables: Array.from({ length: 3000 }, (_, i) => ({
            name: `t${i}`,
            kind: "table" as const,
            columns: [
              { name: "some_long_column_name", type: "character varying(255)", notNull: false, primaryKey: false },
            ],
          })),
        },
      ],
    };
    big.schemas.push({ name: "other", tables: [{ name: "elsewhere", kind: "table", columns: [] }] });
    big.schemas[0].tables[1].comment = "第二张";
    const text = databaseContext("postgres", big, "");
    expect(text).toContain("表太多");
    expect(text).toContain("共 2 个 schema、3001 张表");
    expect(text).toContain("各 schema 的表数：public 3000，other 1");
    expect(text).toContain("t0，t1「第二张」，t2");
    expect(text.length).toBeLessThan(26_000);
    expect(text).not.toContain("some_long_column_name");
    expect(text).not.toContain("elsewhere");
  });

  it("puts the editor and the last error ahead of the question", () => {
    const content = userContent(
      "改成按天统计",
      { doc: "select 1;\nselect 2;", from: 10, to: 19, head: 19 },
      {
        message: 'relation "x" does not exist',
        statement: "select * from x",
      },
    );
    expect(content).toContain("共 2 行，光标在第 2 行，选中了第 2–2 行");
    expect(content).toContain("<selection>\nselect 2;\n</selection>");
    expect(content).toContain('上次执行报错：relation "x" does not exist');
    expect(content.endsWith("\n\n改成按天统计")).toBe(true);
    expect(userContent("hi", { doc: "  ", from: 0, to: 0, head: 0 })).toContain("编辑器是空的");
  });
});
