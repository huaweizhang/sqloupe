import type { Driver } from "../api/types";

// Words that need quoting as identifiers in PostgreSQL or MySQL. Quoting a
// name that would not need it is harmless, so the list errs on the long side.
const reserved = new Set(
  `accessible add all alter analyse analyze and any array as asc asymmetric authorization before between bigint binary
  blob both by call cascade case cast change char character check collate column condition constraint continue convert
  create cross cube current_date current_role current_time current_timestamp current_user cursor database databases
  day_hour default delayed delete desc describe deterministic distinct distinctrow div do double drop dual each else
  elseif enclosed end escaped except exists exit explain false fetch float for force foreign freeze from full fulltext
  function generated grant group groups having high_priority if ignore ilike in index infile inner inout insensitive
  insert int integer intersect interval into is isnull iterate join key keys kill lateral leading leave left like limit
  linear lines load localtime localtimestamp lock long loop low_priority match minus mod modifies natural not notnull
  null numeric of offset on only optimize option optionally or order out outer outfile over overlaps partition placing
  precision primary procedure purge range rank read reads real recursive references regexp release rename repeat
  replace require resignal restrict return returning revoke right rlike row rows schema schemas select sensitive
  separator session_user set show signal similar smallint some spatial sql sqlexception sqlstate sqlwarning ssl
  starting stored straight_join symmetric system table tablesample terminated then to trailing trigger true undo union
  unique unlock unsigned update usage use user using utc_date utc_time utc_timestamp values varbinary varchar varying
  variadic verbose virtual when where while window with write xor year_month zerofill`.split(/\s+/),
);

/** Quotes an identifier only when it has to be quoted. */
export function quoteIdent(driver: Driver, name: string): string {
  // PostgreSQL folds unquoted names to lower case, so any capital needs quotes.
  const plain = driver === "mysql" ? /^[A-Za-z_][A-Za-z0-9_$]*$/ : /^[a-z_][a-z0-9_$]*$/;
  if (plain.test(name) && !reserved.has(name.toLowerCase())) return name;
  const quote = driver === "mysql" ? "`" : '"';
  return quote + name.replaceAll(quote, quote + quote) + quote;
}

/** `schema.table`, or just `table` when it lives in the default schema. */
export function qualifiedName(driver: Driver, schema: string, table: string, defaultSchema: string): string {
  const name = quoteIdent(driver, table);
  return schema === defaultSchema ? name : `${quoteIdent(driver, schema)}.${name}`;
}
