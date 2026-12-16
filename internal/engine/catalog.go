package engine

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Catalog describes the tables a connection can see, for the schema browser
// and for autocompletion.
type Catalog struct {
	// DefaultSchema is where unqualified names resolve: current_schema() in
	// PostgreSQL, the selected database in MySQL ("" when none is selected).
	DefaultSchema string   `json:"defaultSchema"`
	Schemas       []Schema `json:"schemas"`
	// Truncated is set when the database has more columns than are loaded.
	Truncated bool `json:"truncated"`
}

type Schema struct {
	Name   string  `json:"name"`
	Tables []Table `json:"tables"`
}

type Table struct {
	Name string `json:"name"`
	Kind string `json:"kind"` // table | view
	// OID identifies the table in PostgreSQL, as result columns name it.
	OID     uint32        `json:"oid,omitempty"`
	Comment string        `json:"comment,omitempty"`
	Columns []TableColumn `json:"columns"`
	Indexes []Index       `json:"indexes,omitempty"`
	// ForeignKeys are the references this table makes.
	ForeignKeys []ForeignKey `json:"foreignKeys,omitempty"`
}

type TableColumn struct {
	Name       string `json:"name"`
	Type       string `json:"type"`
	NotNull    bool   `json:"notNull"`
	PrimaryKey bool   `json:"primaryKey"`
	Comment    string `json:"comment,omitempty"`
	// Attnum is the column's number in PostgreSQL, as result columns name it.
	Attnum int `json:"attnum,omitempty"`
}

// Index is a primary key, unique constraint or index; an expression in it is
// left out of Columns.
type Index struct {
	Name    string   `json:"name"`
	Unique  bool     `json:"unique,omitempty"`
	Columns []string `json:"columns"`
}

type ForeignKey struct {
	Name       string   `json:"name"`
	Columns    []string `json:"columns"`
	RefSchema  string   `json:"refSchema"`
	RefTable   string   `json:"refTable"`
	RefColumns []string `json:"refColumns"`
}

// maxCatalogColumns bounds the catalog for very large databases.
const maxCatalogColumns = 100_000

// catalogQueries: schemas lists every schema, empty ones too, which can
// still be selected; columns returns one row per column, in this order:
// schema, table, kind (table|view), column, type, not null, primary key,
// column comment, table comment, and for PostgreSQL the table's OID and the
// column's number. indexes returns one row per index column:
// schema, table, index, unique, column (NULL for an expression);
// foreignKeys one per column: schema, table, constraint, column, referenced
// schema, table and column.
var catalogQueries = map[string]struct{ defaultSchema, schemas, columns, indexes, foreignKeys string }{
	"postgres": {
		defaultSchema: `SELECT current_schema()`,
		schemas: `
			SELECT nspname FROM pg_namespace
			WHERE nspname <> 'information_schema' AND nspname NOT LIKE 'pg\_%'
			ORDER BY nspname`,
		columns: `
			SELECT n.nspname, c.relname,
			       CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END,
			       a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
			       coalesce(a.attnum = ANY (pk.indkey), false),
			       col_description(c.oid, a.attnum), obj_description(c.oid, 'pg_class'),
			       c.oid, a.attnum
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
			LEFT JOIN pg_index pk ON pk.indrelid = c.oid AND pk.indisprimary
			WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
			  AND NOT c.relispartition
			  AND n.nspname <> 'information_schema'
			  AND n.nspname NOT LIKE 'pg\_%'
			ORDER BY n.nspname, c.relname, a.attnum`,
		indexes: `
			SELECT n.nspname, c.relname, i.relname, ix.indisunique, a.attname
			FROM pg_index ix
			JOIN pg_class c ON c.oid = ix.indrelid
			JOIN pg_class i ON i.oid = ix.indexrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			CROSS JOIN LATERAL unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
			LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum AND k.attnum > 0
			WHERE NOT c.relispartition
			  AND n.nspname <> 'information_schema'
			  AND n.nspname NOT LIKE 'pg\_%'
			ORDER BY n.nspname, c.relname, NOT ix.indisprimary, i.relname, k.ord`,
		foreignKeys: `
			SELECT n.nspname, c.relname, con.conname, a.attname, rn.nspname, rc.relname, ra.attname
			FROM pg_constraint con
			JOIN pg_class c ON c.oid = con.conrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			JOIN pg_class rc ON rc.oid = con.confrelid
			JOIN pg_namespace rn ON rn.oid = rc.relnamespace
			CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(col, refcol, ord)
			JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.col
			JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = k.refcol
			WHERE con.contype = 'f'
			  AND n.nspname <> 'information_schema'
			  AND n.nspname NOT LIKE 'pg\_%'
			ORDER BY n.nspname, c.relname, con.conname, k.ord`,
	},
	"mysql": {
		defaultSchema: `SELECT DATABASE()`,
		schemas: `
			SELECT SCHEMA_NAME FROM information_schema.SCHEMATA
			WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
			ORDER BY SCHEMA_NAME`,
		columns: `
			SELECT c.TABLE_SCHEMA, c.TABLE_NAME,
			       IF(t.TABLE_TYPE = 'VIEW', 'view', 'table'),
			       c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE = 'NO', c.COLUMN_KEY = 'PRI',
			       c.COLUMN_COMMENT, IF(t.TABLE_TYPE = 'VIEW', '', t.TABLE_COMMENT)
			FROM information_schema.COLUMNS c
			JOIN information_schema.TABLES t
			  ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
			WHERE c.TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
			ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`,
		indexes: `
			SELECT TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, NON_UNIQUE = 0, COLUMN_NAME
			FROM information_schema.STATISTICS
			WHERE TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
			ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME <> 'PRIMARY', INDEX_NAME, SEQ_IN_INDEX`,
		foreignKeys: `
			SELECT TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME,
			       REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
			FROM information_schema.KEY_COLUMN_USAGE
			WHERE REFERENCED_TABLE_NAME IS NOT NULL
			  AND TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
			ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
	},
}

// LoadCatalog reads the catalog over a short-lived connection of its own, so
// it never waits for (or disturbs) a tab's session.
func LoadCatalog(ctx context.Context, t Target) (Catalog, error) {
	queries, ok := catalogQueries[t.Driver]
	if !ok {
		return Catalog{}, fmt.Errorf("unsupported driver %q", t.Driver)
	}
	c, err := connect(ctx, t)
	if err != nil {
		return Catalog{}, asError(err)
	}
	defer c.close()

	var cat Catalog
	results, err := c.exec(ctx, queries.defaultSchema, 1, false)
	if err != nil {
		return Catalog{}, asError(err)
	}
	if rows := results[0].Rows; len(rows) > 0 && rows[0][0] != nil {
		cat.DefaultSchema = *rows[0][0]
	}

	results, err = c.exec(ctx, queries.schemas, maxCatalogColumns, false)
	if err != nil {
		return Catalog{}, asError(err)
	}
	names := make([]string, 0, len(results[0].Rows))
	for _, row := range results[0].Rows {
		if row[0] != nil {
			names = append(names, *row[0])
		}
	}

	results, err = c.exec(ctx, queries.columns, maxCatalogColumns, false)
	if err != nil {
		return Catalog{}, asError(err)
	}
	cat.Schemas = withEmptySchemas(names, groupCatalog(results[0].Rows))
	cat.Truncated = results[0].Truncated

	// Keys help but are not needed: without the privilege to read them, or
	// when they take too long, the tables still load.
	optional := func(sql string, add func([]Schema, [][]*string)) {
		octx, cancel := context.WithTimeout(ctx, optionalQueryTimeout)
		defer cancel()
		if results, err := c.exec(octx, sql, maxCatalogColumns, false); err == nil {
			add(cat.Schemas, results[0].Rows)
		}
	}
	optional(queries.indexes, addIndexes)
	optional(queries.foreignKeys, addForeignKeys)
	if err := ctx.Err(); err != nil {
		return Catalog{}, asError(err)
	}
	return cat, nil
}

// optionalQueryTimeout bounds each query for indexes and foreign keys.
const optionalQueryTimeout = 15 * time.Second

// tableIndex finds tables by schema and name.
func tableIndex(schemas []Schema) map[[2]string]*Table {
	byName := map[[2]string]*Table{}
	for i := range schemas {
		for j := range schemas[i].Tables {
			byName[[2]string{schemas[i].Name, schemas[i].Tables[j].Name}] = &schemas[i].Tables[j]
		}
	}
	return byName
}

// addIndexes folds the ordered index rows into the tables they belong to.
func addIndexes(schemas []Schema, rows [][]*string) {
	tables := tableIndex(schemas)
	for _, row := range rows {
		v := rowValue(row)
		t := tables[[2]string{v(0), v(1)}]
		if t == nil {
			continue
		}
		if n := len(t.Indexes); n == 0 || t.Indexes[n-1].Name != v(2) {
			t.Indexes = append(t.Indexes, Index{Name: v(2), Unique: isTrue(v(3)), Columns: []string{}})
		}
		if row[4] != nil {
			ix := &t.Indexes[len(t.Indexes)-1]
			ix.Columns = append(ix.Columns, v(4))
		}
	}
}

// addForeignKeys folds the ordered foreign key rows into their tables.
func addForeignKeys(schemas []Schema, rows [][]*string) {
	tables := tableIndex(schemas)
	for _, row := range rows {
		v := rowValue(row)
		t := tables[[2]string{v(0), v(1)}]
		if t == nil {
			continue
		}
		if n := len(t.ForeignKeys); n == 0 || t.ForeignKeys[n-1].Name != v(2) {
			t.ForeignKeys = append(t.ForeignKeys, ForeignKey{
				Name: v(2), RefSchema: v(4), RefTable: v(5), Columns: []string{}, RefColumns: []string{},
			})
		}
		fk := &t.ForeignKeys[len(t.ForeignKeys)-1]
		fk.Columns = append(fk.Columns, v(3))
		fk.RefColumns = append(fk.RefColumns, v(6))
	}
}

// rowValue reads a row's cells, NULL as "".
func rowValue(row []*string) func(int) string {
	return func(i int) string {
		if i >= len(row) || row[i] == nil {
			return ""
		}
		return *row[i]
	}
}

// withEmptySchemas orders schemas as names lists them, adding those that
// have no tables.
func withEmptySchemas(names []string, schemas []Schema) []Schema {
	byName := make(map[string]Schema, len(schemas))
	for _, s := range schemas {
		byName[s.Name] = s
	}
	all := make([]Schema, 0, len(names))
	for _, name := range names {
		s, ok := byName[name]
		if !ok {
			s = Schema{Name: name, Tables: []Table{}}
		}
		all = append(all, s)
		delete(byName, name)
	}
	// Anything the schema list missed (it should not happen) is still shown.
	for _, s := range schemas {
		if _, left := byName[s.Name]; left {
			all = append(all, s)
		}
	}
	return all
}

// groupCatalog folds the ordered column rows into schemas and tables.
func groupCatalog(rows [][]*string) []Schema {
	schemas := []Schema{}
	for _, row := range rows {
		v := rowValue(row)
		schema, table := v(0), v(1)

		if n := len(schemas); n == 0 || schemas[n-1].Name != schema {
			schemas = append(schemas, Schema{Name: schema, Tables: []Table{}})
		}
		s := &schemas[len(schemas)-1]
		if n := len(s.Tables); n == 0 || s.Tables[n-1].Name != table {
			oid, _ := strconv.ParseUint(v(9), 10, 32)
			s.Tables = append(s.Tables, Table{
				Name: table, Kind: v(2), Comment: strings.TrimSpace(v(8)), OID: uint32(oid), Columns: []TableColumn{},
			})
		}
		t := &s.Tables[len(s.Tables)-1]
		attnum, _ := strconv.Atoi(v(10))
		t.Columns = append(t.Columns, TableColumn{
			Name: v(3), Type: v(4), NotNull: isTrue(v(5)), PrimaryKey: isTrue(v(6)), Comment: strings.TrimSpace(v(7)),
			Attnum: attnum,
		})
	}
	return schemas
}

// isTrue reads a boolean in text form: PostgreSQL sends t/f, MySQL 1/0.
func isTrue(s string) bool { return s == "t" || s == "1" || s == "true" }
