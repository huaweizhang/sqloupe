import type { Completion } from "@codemirror/autocomplete";
import type { SQLNamespace } from "@codemirror/lang-sql";
import type { Catalog, Driver } from "../api/types";
import { quoteIdent } from "./sql-ident";

const cache = new WeakMap<Catalog, SQLNamespace>();

/**
 * The catalog as a lang-sql completion namespace: schema → table → columns,
 * each labelled with its kind or type and inserted quoted when necessary.
 */
export function catalogNamespace(catalog: Catalog, driver: Driver): SQLNamespace {
  const cached = cache.get(catalog);
  if (cached) return cached;

  const item = (label: string, type: string, detail: string, boost = 0, info?: string): Completion => {
    const quoted = quoteIdent(driver, label);
    return { label, type, detail, boost, ...(info && { info }), ...(quoted !== label && { apply: quoted }) };
  };

  const namespace: Record<string, SQLNamespace> = {};
  for (const schema of catalog.schemas) {
    const tables: Record<string, SQLNamespace> = {};
    for (const table of schema.tables) {
      tables[key(table.name)] = {
        self: item(
          table.name,
          table.kind === "view" ? "type" : "class",
          table.kind === "view" ? "视图" : "表",
          0,
          table.comment,
        ),
        children: table.columns.map((c) => item(c.name, "property", c.type, c.primaryKey ? 1 : 0, c.comment)),
      };
    }
    namespace[key(schema.name)] = {
      self: item(schema.name, "namespace", driver === "mysql" ? "数据库" : "schema"),
      children: tables,
    };
  }
  cache.set(catalog, namespace);
  return namespace;
}

/** lang-sql reads dots in keys as nesting; escape them in real names. */
function key(name: string): string {
  return name.replaceAll(".", "\\.");
}
