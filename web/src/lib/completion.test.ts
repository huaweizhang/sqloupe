import { describe, expect, it } from "vitest";
import type { Catalog } from "../api/types";
import { catalogNamespace } from "./completion";

const catalog: Catalog = {
  defaultSchema: "public",
  truncated: false,
  schemas: [
    {
      name: "public",
      tables: [
        {
          name: "user",
          kind: "table",
          columns: [
            { name: "id", type: "bigint", notNull: true, primaryKey: true },
            { name: "Email", type: "text", notNull: false, primaryKey: false },
          ],
        },
        { name: "v.active", kind: "view", columns: [] },
      ],
    },
  ],
};

describe("catalogNamespace", () => {
  const ns = catalogNamespace(catalog, "postgres") as Record<string, any>;
  const users = ns.public.children.user;

  it("nests schemas, tables and typed columns", () => {
    expect(ns.public.self).toMatchObject({ label: "public", type: "namespace" });
    expect(users.self).toMatchObject({ label: "user", detail: "表", apply: '"user"' });
    expect(users.children).toEqual([
      { label: "id", type: "property", detail: "bigint", boost: 1 },
      { label: "Email", type: "property", detail: "text", boost: 0, apply: '"Email"' },
    ]);
  });

  it("escapes dots so they are not read as nesting", () => {
    expect(ns.public.children["v\\.active"].self).toMatchObject({ label: "v.active", detail: "视图" });
  });

  it("is cached per catalog", () => {
    expect(catalogNamespace(catalog, "postgres")).toBe(ns);
  });
});
