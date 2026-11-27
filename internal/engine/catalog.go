package engine

import (
	"context"
	"fmt"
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
	Name    string        `json:"name"`
	Kind    string        `json:"kind"` // table | view
	Columns []TableColumn `json:"columns"`
}

type TableColumn struct {
	Name       string `json:"name"`
	Type       string `json:"type"`
	NotNull    bool   `json:"notNull"`
	PrimaryKey bool   `json:"primaryKey"`
}

// maxCatalogColumns bounds the catalog for very large databases.
const maxCatalogColumns = 100_000

// catalogQueries: schemas lists every schema, empty ones too, which can
// still be selected; columns returns one row per column, in this order:
// schema, table, kind (table|view), column, type, not null, primary key.
var catalogQueries = map[string]struct{ defaultSchema, schemas, columns string }{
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
			       coalesce(a.attnum = ANY (pk.indkey), false)
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
			LEFT JOIN pg_index pk ON pk.indrelid = c.oid AND pk.indisprimary
			WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
			  AND NOT c.relispartition
			  AND n.nspname <> 'information_schema'
			  AND n.nspname NOT LIKE 'pg\_%'
			ORDER BY n.nspname, c.relname, a.attnum`,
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
			       c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE = 'NO', c.COLUMN_KEY = 'PRI'
			FROM information_schema.COLUMNS c
			JOIN information_schema.TABLES t
			  ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
			WHERE c.TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
			ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`,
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
	results, err := c.exec(ctx, queries.defaultSchema, 1)
	if err != nil {
		return Catalog{}, asError(err)
	}
	if rows := results[0].Rows; len(rows) > 0 && rows[0][0] != nil {
		cat.DefaultSchema = *rows[0][0]
	}

	results, err = c.exec(ctx, queries.schemas, maxCatalogColumns)
	if err != nil {
		return Catalog{}, asError(err)
	}
	names := make([]string, 0, len(results[0].Rows))
	for _, row := range results[0].Rows {
		if row[0] != nil {
			names = append(names, *row[0])
		}
	}

	results, err = c.exec(ctx, queries.columns, maxCatalogColumns)
	if err != nil {
		return Catalog{}, asError(err)
	}
	cat.Schemas = withEmptySchemas(names, groupCatalog(results[0].Rows))
	cat.Truncated = results[0].Truncated
	return cat, nil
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
		v := func(i int) string {
			if row[i] == nil {
				return ""
			}
			return *row[i]
		}
		schema, table := v(0), v(1)

		if n := len(schemas); n == 0 || schemas[n-1].Name != schema {
			schemas = append(schemas, Schema{Name: schema, Tables: []Table{}})
		}
		s := &schemas[len(schemas)-1]
		if n := len(s.Tables); n == 0 || s.Tables[n-1].Name != table {
			s.Tables = append(s.Tables, Table{Name: table, Kind: v(2), Columns: []TableColumn{}})
		}
		t := &s.Tables[len(s.Tables)-1]
		t.Columns = append(t.Columns, TableColumn{
			Name: v(3), Type: v(4), NotNull: isTrue(v(5)), PrimaryKey: isTrue(v(6)),
		})
	}
	return schemas
}

// isTrue reads a boolean in text form: PostgreSQL sends t/f, MySQL 1/0.
func isTrue(s string) bool { return s == "t" || s == "1" || s == "true" }
