import { describe, expect, it } from "vitest";
import type { Catalog, CatalogTable } from "../api/types";
import { checkNames } from "./sql-refs";

const table = (name: string, columns: string[], comment?: string): CatalogTable => ({
  name,
  kind: "table",
  comment,
  columns: columns.map((c) => ({ name: c, type: "varchar(32)", notNull: false, primaryKey: false })),
});

const catalog: Catalog = {
  defaultSchema: "sales",
  truncated: false,
  schemas: [
    {
      name: "sales",
      tables: [
        table("sa_bank_account", ["CUSTOMER_ID", "BANK_CARD", "BANK_CARD_HOLDER", "HOLDER_NAME", "BANK_NAME"]),
        table("sa_sales_customer", ["CUSTOMER_NO", "CUSTOMER_NAME", "ID_NUMBER"]),
        table("order", ["id", "status"]),
      ],
    },
    { name: "portal", tables: [table("web_customer", ["CUSTOMERNO", "CUSTOMERNAME"])] },
    { name: "partner", tables: [table("pt_bank_account", ["customer_id", "BANK_CARD"])] },
  ],
};

const check = (sql: string, driver: "mysql" | "postgres" = "mysql", schema = "sales") =>
  checkNames(sql, driver, catalog, schema).map((p) => `${p.name}: ${p.message}`);

describe("checkNames", () => {
  it("accepts names that exist", () => {
    expect(
      check(`SELECT b.BANK_CARD, c.CUSTOMER_NAME AS name, count(*) n
             FROM sa_bank_account b
             JOIN sales.sa_sales_customer AS c ON c.ID_NUMBER = b.CUSTOMER_ID
             WHERE b.BANK_CARD_HOLDER LIKE '%张%' AND BANK_NAME = 'x'
             GROUP BY 1, 2 ORDER BY n DESC, name LIMIT 10`),
    ).toEqual([]);
  });

  it("reports the made-up names of the example", () => {
    const problems = check(`
      SELECT CUSTOMERNO, SIGNUP_NAME FROM portal.web_customer WHERE SIGNUP_NAME LIKE '%张三%';
      SELECT 'sa_bank_balance' AS SRC, CUSTOMER_ID FROM sales.sa_bank_balance WHERE ACCOUNT_NAME LIKE '%x%';
      SELECT c.DISPLAY_NAME, b.BANK_CARD_ID FROM sales.sa_sales_customer c
        JOIN sales.sa_bank_account b ON b.ID_NUMBER = c.ID_NUMBER;
    `);
    expect(problems).toEqual([
      "SIGNUP_NAME: portal.web_customer 没有列 SIGNUP_NAME",
      "sales.sa_bank_balance: sales 中没有表 sa_bank_balance",
      "c.DISPLAY_NAME: sales.sa_sales_customer 没有列 DISPLAY_NAME",
      "b.BANK_CARD_ID: sales.sa_bank_account 没有列 BANK_CARD_ID",
      "b.ID_NUMBER: sales.sa_bank_account 没有列 ID_NUMBER",
    ]);
  });

  it("says where a table without a prefix lives", () => {
    expect(check("SELECT customer_id FROM pt_bank_account")).toEqual([
      "pt_bank_account: 当前库 sales 中没有表 pt_bank_account；partner 中有，需要写上前缀",
    ]);
    expect(check("SELECT * FROM sales.pt_bank_account")[0]).toContain("partner 中有同名的表");
  });

  it("still checks inside a subquery in FROM", () => {
    expect(check("SELECT s.x FROM (SELECT a.NOPE_COL x FROM sales.sa_bank_account a) s")).toEqual([
      "a.NOPE_COL: sales.sa_bank_account 没有列 NOPE_COL",
    ]);
    expect(check("SELECT * FROM (SELECT 1 FROM sales.nope) s")).toEqual(["sales.nope: sales 中没有表 nope"]);
  });

  it("reports an alias that was never defined", () => {
    expect(check("SELECT x.CUSTOMER_ID FROM sa_bank_account b")).toEqual(["x.CUSTOMER_ID: x 不是这条语句里的表或别名"]);
  });

  it("leaves alone what it cannot see into", () => {
    const fine = [
      "WITH t AS (SELECT CUSTOMER_ID AS id FROM sa_bank_account) SELECT id, whatever FROM t",
      "SELECT s.id FROM (SELECT CUSTOMER_ID id FROM sa_bank_account) s WHERE s.id > 1",
      "SELECT s.id FROM (SELECT a.CUSTOMER_ID id FROM sales.sa_bank_account a) s",
      "SELECT * FROM sa_bank_account x JOIN (SELECT c.CUSTOMER_NO FROM sa_sales_customer c) y ON y.CUSTOMER_NO = x.CUSTOMER_ID",
      "SELECT * FROM sa_bank_account x LEFT JOIN (sa_sales_customer c JOIN `order` o ON o.id = c.CUSTOMER_NO) ON c.CUSTOMER_NO = x.CUSTOMER_ID",
      "SELECT * FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'sales'",
      "SELECT 1 FROM dual",
      "SELECT NOW(), @x := 1, ? , :name",
      "SELECT EXTRACT(YEAR FROM CUSTOMER_ID) FROM sa_bank_account",
      "SELECT CUSTOMER_ID FROM sa_bank_account WHERE CUSTOMER_ID >= NOW() - INTERVAL 7 DAY FOR UPDATE",
      "SELECT CAST(CUSTOMER_ID AS UNSIGNED), CONVERT(CUSTOMER_ID USING utf8mb4) FROM sa_bank_account",
      "SELECT CUSTOMER_ID COLLATE utf8mb4_bin FROM sa_bank_account",
      "SELECT `status`, id FROM `order` o WHERE o.`status` = 1",
      "CREATE TABLE x (nope int)",
      "INSERT INTO sa_sales_customer (CUSTOMER_NO, CUSTOMER_NAME) VALUES ('1', N'张') ON DUPLICATE KEY UPDATE CUSTOMER_NAME = VALUES(CUSTOMER_NAME)",
      "UPDATE sa_sales_customer c SET c.CUSTOMER_NAME = 'x' WHERE c.CUSTOMER_NO = '1'",
      "DELETE FROM sa_sales_customer WHERE CUSTOMER_NO = '1'",
      "SELECT CUSTOMER_ID, count(*) cnt FROM sa_bank_account GROUP BY CUSTOMER_ID HAVING cnt > 1 ORDER BY cnt",
      "SELECT CASE WHEN CUSTOMER_ID = '1' THEN 'a' ELSE 'b' END kind FROM sa_bank_account ORDER BY kind",
      "-- NOPE_COL in a comment\nSELECT CUSTOMER_ID /* NOPE_COL */ FROM sa_bank_account WHERE BANK_NAME = 'NOPE_COL'",
    ];
    for (const sql of fine) expect(check(sql), sql).toEqual([]);
  });

  it("reads PostgreSQL quoting and casts", () => {
    expect(
      check(`SELECT "CUSTOMER_ID"::text, CUSTOMER_ID::numeric(10,2) FROM sales.sa_bank_account`, "postgres"),
    ).toEqual([]);
    expect(check(`SELECT "NOPE_COL" FROM sales.sa_bank_account`, "postgres")).toEqual([
      "NOPE_COL: sales.sa_bank_account 没有列 NOPE_COL",
    ]);
    // MySQL reads "…" as a string.
    expect(check(`SELECT "NOPE_COL" FROM sa_bank_account`)).toEqual([]);
  });

  it("does not check a truncated catalog", () => {
    expect(checkNames("SELECT x FROM nope", "mysql", { ...catalog, truncated: true }, "sales")).toEqual([]);
  });
});
