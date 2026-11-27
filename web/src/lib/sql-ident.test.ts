import { describe, expect, it } from "vitest";
import { qualifiedName, quoteIdent } from "./sql-ident";

describe("quoteIdent", () => {
  it("leaves plain names alone", () => {
    expect(quoteIdent("postgres", "order_items")).toBe("order_items");
    expect(quoteIdent("mysql", "OrderItems")).toBe("OrderItems");
  });

  it("quotes reserved words, capitals in PostgreSQL and special characters", () => {
    expect(quoteIdent("postgres", "user")).toBe('"user"');
    expect(quoteIdent("mysql", "order")).toBe("`order`");
    expect(quoteIdent("postgres", "OrderItems")).toBe('"OrderItems"');
    expect(quoteIdent("postgres", "订单")).toBe('"订单"');
    expect(quoteIdent("mysql", "my-table")).toBe("`my-table`");
    expect(quoteIdent("postgres", "1st")).toBe('"1st"');
  });

  it("doubles embedded quotes", () => {
    expect(quoteIdent("postgres", 'a"b')).toBe('"a""b"');
    expect(quoteIdent("mysql", "a`b")).toBe("`a``b`");
  });
});

describe("qualifiedName", () => {
  it("omits the default schema", () => {
    expect(qualifiedName("postgres", "public", "users", "public")).toBe("users");
    expect(qualifiedName("postgres", "Sales", "user", "public")).toBe('"Sales"."user"');
    expect(qualifiedName("mysql", "shop", "orders", "")).toBe("shop.orders");
  });
});
