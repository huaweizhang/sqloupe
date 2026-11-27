import type { CompletionSource } from "@codemirror/autocomplete";
import { keywordCompletionSource, MySQL, PostgreSQL, schemaCompletionSource } from "@codemirror/lang-sql";
import { LanguageSupport } from "@codemirror/language";
import type { Catalog, Driver } from "../../api/types";
import { catalogNamespace } from "../../lib/completion";

const dialects = { postgres: PostgreSQL, mysql: MySQL };

/**
 * SQL highlighting plus completion of keywords, schemas, tables and columns.
 * Built by hand instead of with lang-sql's `sql()` so that keywords are not
 * offered after a dot, where only a table or column can follow.
 */
/** `defaultSchema` is where unqualified names resolve, so its tables complete without a prefix. */
export function sqlLanguage(
  driver: Driver,
  catalog: Catalog | undefined,
  defaultSchema: string | undefined,
): LanguageSupport {
  const dialect = dialects[driver];
  const sources: CompletionSource[] = [notAfterDot(keywordCompletionSource(dialect))];
  if (catalog) {
    sources.unshift(
      schemaCompletionSource({
        dialect,
        schema: catalogNamespace(catalog, driver),
        defaultSchema: defaultSchema || undefined,
      }),
    );
  }
  return new LanguageSupport(
    dialect.language,
    sources.map((source) => dialect.language.data.of({ autocomplete: source })),
  );
}

function notAfterDot(source: CompletionSource): CompletionSource {
  return (context) => (context.matchBefore(/\.["`]?[\w$]*$/) ? null : source(context));
}
