import { describe, expect, it } from "vitest";
import type { Catalog, CatalogTable, Knowledge } from "../api/types";
import { asksAcrossDatabases, databaseContext, scopeCatalog } from "./ai-context";
import { entriesInScope } from "./ai-knowledge";
import { runTool, type ToolEnv } from "./ai-tools";

const table = (name: string, ...cols: string[]): CatalogTable => ({
  name,
  kind: "table",
  columns: cols.map((c) => ({ name: c, type: "varchar(32)", notNull: false, primaryKey: false, comment: "银行卡号" })),
});

const all: Catalog = {
  defaultSchema: "sales",
  truncated: false,
  schemas: [
    { name: "sales", tables: [table("sa_customer_bank_card", "BANKCARD"), table("sa_customer", "CUSTOMERNO")] },
    { name: "partner", tables: [table("pt_bank_account", "BANK_CARD")] },
    { name: "billing", tables: [table("bi_bank_account", "BANKCARD")] },
  ],
};

const env = (doc = ""): ToolEnv => ({
  driver: "mysql",
  editor: { doc, from: doc.length, to: doc.length, head: doc.length },
  catalog: scopeCatalog(all, "sales"),
  defaultSchema: "sales",
  scope: { name: "sales", all },
});

describe("a chat kept to the selected database", () => {
  it("tells when the user asks to look beyond it", () => {
    const asks = (text: string) => asksAcrossDatabases([text], all, "sales");
    expect(asks("查一下张三的银行卡号")).toBe(false);
    expect(asks("跨库查一下")).toBe(true);
    expect(asks("其他库里有没有")).toBe(true);
    expect(asks("看看所有数据库")).toBe(true);
    expect(asks("partner 里的外部账户也查一下")).toBe(true);
    expect(asks("在billing里找")).toBe(true);
    // Another database's name inside a longer word is not a mention.
    expect(asks("sa_csfoo 表")).toBe(false);
  });

  it("understands the request in English too", () => {
    const asks = (text: string) => asksAcrossDatabases([text], all, "sales");
    expect(asks("find Zhang San's bank card number")).toBe(false);
    expect(asks("search across all databases")).toBe(true);
    expect(asks("a cross-database query")).toBe(true);
    expect(asks("check the other schemas too")).toBe(true);
    expect(asks("is it in another database?")).toBe(true);
    // "database" alone is not a request to widen the scope.
    expect(asks("which database table holds orders")).toBe(false);
  });

  it("searches, lists and describes only it", () => {
    const search = runTool("search_schema", '{"keywords":["bank"]}', env());
    expect(search.result).toContain("sales.sa_customer_bank_card");
    expect(search.result).not.toContain("partner");
    expect(search.result).not.toContain("billing.");

    const refused = runTool("search_schema", '{"keywords":["bank"],"schema":"partner"}', env());
    expect(refused.ok).toBe(false);
    expect(refused.result).toContain("partner 不在这次的范围内");
    expect(runTool("list_tables", '{"schema":"billing"}', env()).ok).toBe(false);

    const described = runTool("describe_tables", '{"tables":["partner.pt_bank_account","sa_customer"]}', env());
    expect(described.result).toContain("partner.pt_bank_account：partner 不在这次的范围内");
    expect(described.result).toContain("sales.sa_customer");
  });

  it("flags SQL that reaches into another database", () => {
    const out = runTool(
      "write_sql",
      JSON.stringify({ sql: "SELECT BANK_CARD FROM partner.pt_bank_account;", mode: "replace_all" }),
      env(),
    );
    expect(out.warning).toBe(true);
    expect(out.result).toContain("partner.pt_bank_account：partner 不在这次的范围内");
  });

  it("describes only it, naming the others", () => {
    const text = databaseContext("mysql", scopeCatalog(all, "sales"), "sales", ["partner", "billing"]);
    expect(text).toContain("这次只在数据库sales 中查");
    expect(text).toContain("其他数据库（partner、billing）不在范围内");
    expect(text).toContain("sales.sa_customer_bank_card");
    expect(text).not.toContain("pt_bank_account");
  });

  it("brings only knowledge about it", () => {
    const k = (id: number, content: string): Knowledge => ({
      id,
      topic: `t${id}`,
      content,
      createdAt: "",
      updatedAt: "",
    });
    const kept = entriesInScope(
      [
        k(1, "在 sales.sa_customer_bank_card"),
        k(2, "在 partner.pt_bank_account"),
        k(3, "通用：金额单位是分"),
        k(4, "sales.a 和 billing.b"),
      ],
      all,
      "sales",
    );
    expect(kept.map((e) => e.id)).toEqual([1, 3, 4]);
  });
});
