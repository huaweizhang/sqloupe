package engine

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"modernc.org/sqlite"
)

// The local step runs on an in-memory SQLite database that holds the results
// of the earlier steps, one table per alias. Every value is stored as the
// text the server sent (BLOB affinity keeps it untouched); number columns
// get the "decimal" collation so that =, <, ORDER BY, MIN and MAX compare
// them as numbers, exactly.

// numberDeclType marks number columns. It contains TEXT, so the column has
// TEXT affinity: a literal compared with it is turned into text and then
// compared with the decimal collation. The name lets a local step's result
// tell number columns from text ones.
const numberDeclType = "DECTEXT"

func init() {
	sqlite.MustRegisterCollationUtf8("decimal", compareDecimalText)
	registerDecimalFunctions()
}

// localDB is the in-memory database of one cross-database run.
type localDB struct {
	db *sql.DB
	// tables are the columns of the tables loaded so far, by lower-case alias.
	tables map[string][]Column
}

func openLocal(ctx context.Context) (*localDB, error) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		return nil, err
	}
	// One connection: each new one would be a new, empty memory database.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return &localDB{db: db, tables: map[string][]Column{}}, nil
}

func (l *localDB) close() { l.db.Close() }

// load creates the table alias and fills it with rows. Column names are made
// unique the way the export does (id, id_2); empty ones become column_N.
func (l *localDB) load(ctx context.Context, alias string, cols []Column, rows [][]*string) error {
	cols = uniqueColumns(cols)
	defs := make([]string, len(cols))
	for i, c := range cols {
		if c.Kind == KindNumber {
			defs[i] = quoteIdent(c.Name) + " " + numberDeclType + " COLLATE decimal"
		} else {
			defs[i] = quoteIdent(c.Name) + " TEXT"
		}
	}
	tx, err := l.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, fmt.Sprintf("CREATE TABLE %s (%s)", quoteIdent(alias), strings.Join(defs, ", "))); err != nil {
		return err
	}
	if len(cols) > 0 && len(rows) > 0 {
		marks := strings.TrimSuffix(strings.Repeat("?, ", len(cols)), ", ")
		insert, err := tx.PrepareContext(ctx, fmt.Sprintf("INSERT INTO %s VALUES (%s)", quoteIdent(alias), marks))
		if err != nil {
			return err
		}
		defer insert.Close()
		args := make([]any, len(cols))
		for _, row := range rows {
			for i := range args {
				args[i] = nil
				if i < len(row) && row[i] != nil {
					args[i] = *row[i]
				}
			}
			if _, err := insert.ExecContext(ctx, args...); err != nil {
				return err
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	l.tables[strings.ToLower(alias)] = cols
	return nil
}

// rows reads a loaded table from offset, at most limit rows (0 = all), in
// the order they were loaded.
func (l *localDB) rows(ctx context.Context, table string, offset, limit int) ([][]*string, error) {
	if limit <= 0 {
		limit = -1 // SQLite: no limit
	}
	rows, err := l.db.QueryContext(ctx, fmt.Sprintf("SELECT * FROM %s ORDER BY rowid LIMIT ? OFFSET ?", quoteIdent(table)), limit, max(offset, 0))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	values := make([]any, len(names))
	ptrs := make([]any, len(names))
	for i := range values {
		ptrs[i] = &values[i]
	}
	out := [][]*string{}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := make([]*string, len(values))
		for i, v := range values {
			row[i] = localText(v)
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

// columns returns the columns of a loaded table.
func (l *localDB) columns(alias string) ([]Column, bool) {
	cols, ok := l.tables[strings.ToLower(alias)]
	return cols, ok
}

// values lists the distinct non-NULL values of a column in the order the
// rows were loaded.
func (l *localDB) values(ctx context.Context, alias, column string) ([]string, error) {
	rows, err := l.db.QueryContext(ctx, fmt.Sprintf("SELECT %s FROM %s WHERE %[1]s IS NOT NULL ORDER BY rowid",
		quoteIdent(column), quoteIdent(alias)))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := map[string]bool{}
	var list []string
	for rows.Next() {
		var v any
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		s := localText(v)
		if s != nil && !seen[*s] {
			seen[*s] = true
			list = append(list, *s)
		}
	}
	return list, rows.Err()
}

// query runs one read-only statement. The first displayLimit rows are
// returned for display; with keepAll every row is kept, up to maxRows, so
// the result can be loaded as a table.
func (l *localDB) query(ctx context.Context, query string, displayLimit int, keepAll bool, maxRows int) (Result, [][]*string, error) {
	start := time.Now()
	// query_only makes SQLite refuse anything that would change a database.
	if _, err := l.db.ExecContext(ctx, "PRAGMA query_only = 1"); err != nil {
		return Result{}, nil, err
	}
	defer l.db.ExecContext(context.WithoutCancel(ctx), "PRAGMA query_only = 0")

	rows, err := l.db.QueryContext(ctx, query)
	if err != nil {
		return Result{}, nil, err
	}
	defer rows.Close()
	names, err := rows.Columns()
	if err != nil {
		return Result{}, nil, err
	}
	types, err := rows.ColumnTypes()
	if err != nil {
		return Result{}, nil, err
	}

	res := Result{Columns: make([]Column, len(names))}
	var all [][]*string
	// Columns without a declared type (expressions) get a kind from their
	// values: number when every value is one.
	numeric := make([]bool, len(names))
	for i := range numeric {
		numeric[i] = true
	}
	values := make([]any, len(names))
	ptrs := make([]any, len(names))
	for i := range values {
		ptrs[i] = &values[i]
	}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return Result{}, nil, err
		}
		row := make([]*string, len(values))
		for i, v := range values {
			row[i] = localText(v)
			if row[i] != nil && !looksNumeric(v) {
				numeric[i] = false
			}
		}
		res.RowCount++
		if keepAll {
			if res.RowCount > int64(maxRows) {
				return Result{}, nil, &rowCapError{maxRows}
			}
			all = append(all, row)
		}
		if len(res.Rows) < displayLimit {
			res.Rows = append(res.Rows, row)
		}
	}
	if err := rows.Err(); err != nil {
		return Result{}, nil, err
	}
	for i, name := range names {
		decl := strings.ToUpper(types[i].DatabaseTypeName())
		col := Column{Name: name, Kind: KindText, Type: "text"}
		switch {
		case decl == numberDeclType:
			col.Kind, col.Type = KindNumber, "decimal"
		case decl == "TEXT":
		case decl == "" && numeric[i] && res.RowCount > 0:
			col.Kind, col.Type = KindNumber, "numeric"
		case decl != "":
			col.Type = strings.ToLower(decl)
		}
		res.Columns[i] = col
	}
	res.Truncated = res.RowCount > int64(len(res.Rows))
	res.Command = fmt.Sprintf("SELECT %d", res.RowCount)
	res.DurationMs = millis(time.Since(start))
	return res, all, nil
}

// looksNumeric: SQLite integers and reals, and text in canonical decimal
// form. "0123" is not, so codes with leading zeros stay text.
func looksNumeric(v any) bool {
	switch v := v.(type) {
	case int64, float64:
		return true
	case string:
		return canonicalNumber.MatchString(v)
	}
	return false
}

// localText converts a value read from SQLite to the engine's text form.
func localText(v any) *string {
	var s string
	switch v := v.(type) {
	case nil:
		return nil
	case string:
		s = v
	case []byte:
		if utf8.Valid(v) {
			s = string(v)
		} else {
			s = "0x" + hex.EncodeToString(v)
		}
	case int64:
		s = strconv.FormatInt(v, 10)
	case float64:
		s = formatFloat(v)
	case bool:
		s = strconv.FormatBool(v)
	case time.Time:
		s = v.Format("2006-01-02 15:04:05.999999999")
	default:
		s = fmt.Sprint(v)
	}
	return &s
}

// uniqueColumns renames duplicate column names (id, id_2) and empty ones.
func uniqueColumns(cols []Column) []Column {
	out := make([]Column, len(cols))
	used := map[string]bool{}
	for i, c := range cols {
		name := c.Name
		if strings.TrimSpace(name) == "" {
			name = fmt.Sprintf("column_%d", i+1)
		}
		base := name
		for n := 2; used[strings.ToLower(name)]; n++ {
			name = fmt.Sprintf("%s_%d", base, n)
		}
		used[strings.ToLower(name)] = true
		c.Name = name
		out[i] = c
	}
	return out
}

func quoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

// rowCapError is a step result over the limit of rows a step may hold.
type rowCapError struct{ max int }

func (e *rowCapError) Error() string { return fmt.Sprintf("more than %d rows", e.max) }

// --- dec_* functions ----------------------------------------------------------

// decArg reads a function argument as a decimal; ok is false for NULL.
func decArg(fn string, v driver.Value) (d decimal, ok bool, err error) {
	var s string
	switch v := v.(type) {
	case nil:
		return decimal{}, false, nil
	case string:
		s = v
	case []byte:
		s = string(v)
	case int64:
		s = strconv.FormatInt(v, 10)
	case float64:
		s = strconv.FormatFloat(v, 'f', -1, 64)
	default:
		return decimal{}, false, fmt.Errorf("%s: unsupported value %v", fn, v)
	}
	d, ok = parseDecimal(s)
	if !ok {
		return decimal{}, false, fmt.Errorf("%s: %q is not a number", fn, s)
	}
	return d, true, nil
}

// decArgs reads every argument; ok is false when any of them is NULL.
func decArgs(fn string, args []driver.Value) ([]decimal, bool, error) {
	out := make([]decimal, len(args))
	for i, a := range args {
		d, ok, err := decArg(fn, a)
		if err != nil || !ok {
			return nil, false, err
		}
		out[i] = d
	}
	return out, true, nil
}

func scaleArg(fn string, v driver.Value) (int, error) {
	n, ok := v.(int64)
	if !ok || n < 0 || n > maxDecimalScale {
		return 0, fmt.Errorf("%s: the scale must be an integer from 0 to %d", fn, maxDecimalScale)
	}
	return int(n), nil
}

func scalar(fn string, nArgs int32, f func(args []decimal, raw []driver.Value) (driver.Value, error)) {
	sqlite.MustRegisterFunction(fn, &sqlite.FunctionImpl{
		NArgs:         nArgs,
		Deterministic: true,
		Scalar: func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			// dec_div and dec_round take a scale as last argument, read by f.
			n := len(args)
			if fn == "dec_div" || fn == "dec_round" {
				n--
			}
			if n < 1 {
				return nil, fmt.Errorf("%s: missing arguments", fn)
			}
			ds, ok, err := decArgs(fn, args[:n])
			if err != nil || !ok {
				return nil, err // NULL in, NULL out
			}
			return f(ds, args[n:])
		},
	})
}

func registerDecimalFunctions() {
	scalar("dec_add", -1, func(ds []decimal, _ []driver.Value) (driver.Value, error) {
		sum := ds[0]
		for _, d := range ds[1:] {
			sum = sum.add(d)
		}
		return sum.String(), nil
	})
	scalar("dec_sub", 2, func(ds []decimal, _ []driver.Value) (driver.Value, error) {
		return ds[0].sub(ds[1]).String(), nil
	})
	scalar("dec_mul", 2, func(ds []decimal, _ []driver.Value) (driver.Value, error) {
		return ds[0].mul(ds[1]).String(), nil
	})
	scalar("dec_cmp", 2, func(ds []decimal, _ []driver.Value) (driver.Value, error) {
		return int64(ds[0].cmp(ds[1])), nil
	})
	scalar("dec_div", 3, func(ds []decimal, rest []driver.Value) (driver.Value, error) {
		scale, err := scaleArg("dec_div", rest[0])
		if err != nil {
			return nil, err
		}
		q, ok := ds[0].div(ds[1], scale)
		if !ok {
			return nil, nil // like SQLite's own x / 0
		}
		return q.String(), nil
	})
	scalar("dec_round", 2, func(ds []decimal, rest []driver.Value) (driver.Value, error) {
		scale, err := scaleArg("dec_round", rest[0])
		if err != nil {
			return nil, err
		}
		return ds[0].round(scale).String(), nil
	})
	sqlite.MustRegisterFunction("dec_sum", &sqlite.FunctionImpl{
		NArgs:         1,
		Deterministic: true,
		MakeAggregate: func(sqlite.FunctionContext) (sqlite.AggregateFunction, error) {
			return &decSum{}, nil
		},
	})
}

// decSum is dec_sum, an aggregate and window function. NULLs are skipped;
// with no other value the sum is NULL, like SUM.
type decSum struct {
	sum   decimal
	count int
}

func (s *decSum) Step(_ *sqlite.FunctionContext, args []driver.Value) error {
	return s.apply(args, decimal.add, 1)
}

func (s *decSum) WindowInverse(_ *sqlite.FunctionContext, args []driver.Value) error {
	return s.apply(args, decimal.sub, -1)
}

func (s *decSum) apply(args []driver.Value, op func(decimal, decimal) decimal, step int) error {
	d, ok, err := decArg("dec_sum", args[0])
	if err != nil || !ok {
		return err
	}
	if s.count == 0 && step > 0 {
		s.sum = d
	} else {
		s.sum = op(s.sum, d)
	}
	s.count += step
	return nil
}

func (s *decSum) WindowValue(*sqlite.FunctionContext) (driver.Value, error) {
	if s.count == 0 {
		return nil, nil
	}
	return s.sum.String(), nil
}

func (s *decSum) Final(*sqlite.FunctionContext) {}
