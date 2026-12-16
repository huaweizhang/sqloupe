package engine

import (
	"context"
	"encoding/hex"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"sqloupe/internal/lang"
)

// Edit is a set of changes to the rows of one table, made in a result grid.
// The changes are applied together, in the tab's session, or not at all.
type Edit struct {
	Schema string `json:"schema"`
	Table  string `json:"table"`
	// Key names the columns that pick out one row: the primary key, or a
	// unique key of NOT NULL columns.
	Key []string `json:"key"`
	// Columns are read back after each insert and update, in this order:
	// what the database stored, defaults and generated values included.
	Columns []string `json:"columns"`
	// Numbers are the columns of numeric types. Their integer values are
	// written as numbers: MySQL before 8.0 compares an integer column with a
	// string as doubles, which cannot tell large integers apart.
	Numbers []string `json:"numbers,omitempty"`
	Changes []Change `json:"changes"`
}

// Change is one row inserted, updated or deleted.
type Change struct {
	Op string `json:"op"` // insert | update | delete
	// Key holds the row's values of Edit.Key, as they were read: an update
	// may change them.
	Key []*string `json:"key,omitempty"`
	// Set are the values written. An insert leaves out the columns that get
	// their defaults.
	Set []Assign `json:"set,omitempty"`
}

type Assign struct {
	Column string  `json:"column"`
	Value  *string `json:"value"` // nil is NULL
}

// EditResult is the outcome of applying an Edit.
type EditResult struct {
	// Rows are the rows as stored after each change, Edit.Columns in order:
	// nil for a delete, and for an insert whose key is not known (generated
	// by something other than AUTO_INCREMENT, in MySQL). Only set on success.
	Rows  [][]*string `json:"rows,omitempty"`
	Error *Error      `json:"error,omitempty"`
	// Failed is the index of the failing change; -1 when the failure was not
	// one change's: starting, or committing.
	Failed int `json:"failed"`
	// Transaction is the session's state afterwards, as in Batch.
	Transaction TxState `json:"transaction,omitempty"`
	// Statements are what ran, for the history.
	Statements []string `json:"-"`
	DurationMs float64  `json:"durationMs"`
}

// editSavepoint marks where changes made inside the user's transaction start.
const editSavepoint = "sqloupe_edit"

// Edit applies the changes on the session's connection, as the tab's own
// statements would run: inside the user's transaction when one is open,
// which then stays open, and in a transaction of its own otherwise. Each
// update and delete must hit exactly one row, or nothing is applied.
// Database errors are reported in the result; the error returned is ErrBusy,
// a RefusedError or a malformed edit.
func (s *Session) Edit(ctx context.Context, req Request, e Edit) (EditResult, error) {
	if err := e.validate(); err != nil {
		return EditResult{}, err
	}
	if !s.running.TryLock() {
		return EditResult{}, ErrBusy
	}
	defer s.running.Unlock()

	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	if req.Timeout > 0 {
		var stop context.CancelFunc
		ctx, stop = context.WithTimeout(ctx, req.Timeout)
		defer stop()
	}
	s.setCancel(cancel)
	defer s.setCancel(nil)

	start := time.Now()
	res := EditResult{Failed: -1}
	finish := func() (EditResult, error) {
		res.Transaction = s.saveTxState()
		res.DurationMs = millis(time.Since(start))
		return res, nil
	}

	c, err := s.acquire(ctx, req)
	if err != nil {
		res.Error = asError(err)
		return finish()
	}
	ed := editor{c: c, e: e, driver: driverOf(c)}

	// How the changes are wrapped, so that they apply together: a
	// transaction of their own, a savepoint in the user's, or (MySQL with
	// autocommit off) the transaction their first statement opens.
	var begin, commit, rollback []string
	switch {
	case c.txState() == TxFailed:
		return EditResult{}, &RefusedError{lang.Pick(ctx,
			"当前事务已出错，请先回滚再提交修改", "The transaction has failed; roll it back before applying changes")}
	case c.txState() == TxActive:
		begin = []string{"SAVEPOINT " + editSavepoint}
		commit = []string{"RELEASE SAVEPOINT " + editSavepoint}
		rollback = []string{"ROLLBACK TO SAVEPOINT " + editSavepoint, "RELEASE SAVEPOINT " + editSavepoint}
	case c.autocommit():
		begin, commit, rollback = []string{"BEGIN"}, []string{"COMMIT"}, []string{"ROLLBACK"}
	default:
		rollback = []string{"ROLLBACK"}
	}

	fail := func(index int, err error) (EditResult, error) {
		res.Rows = nil
		res.Failed = index
		res.Error = asError(err)
		if ctx.Err() != nil {
			res.Error = &Error{Message: lang.Pick(ctx, "已取消或超时，修改没有写入", "Cancelled or timed out; nothing was changed")}
		}
		// The cancelled context must not stop the rollback too.
		rctx, stop := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer stop()
		rolledBack := c.alive()
		for _, sql := range rollback {
			if !rolledBack {
				break
			}
			res.Statements = append(res.Statements, sql)
			_, err := c.exec(rctx, sql, 0, false)
			rolledBack = err == nil
		}
		if !rolledBack || !c.alive() {
			// Nothing can be trusted about the connection now; closing it
			// rolls back whatever is open.
			s.discard(c)
		}
		return finish()
	}

	run := func(sql string) ([]Result, error) {
		res.Statements = append(res.Statements, sql)
		results, err := c.exec(ctx, sql, 2, false)
		if err == nil {
			err = context.Cause(ctx)
		}
		return results, err
	}

	for _, sql := range begin {
		if _, err := run(sql); err != nil {
			return fail(-1, err)
		}
	}
	for i, ch := range e.Changes {
		row, err := ed.apply(ctx, ch, run)
		if err != nil {
			return fail(i, err)
		}
		res.Rows = append(res.Rows, row)
	}
	for _, sql := range commit {
		if _, err := run(sql); err != nil {
			return fail(-1, err)
		}
	}
	return finish()
}

func (e Edit) validate() error {
	bad := func(format string, args ...any) error { return &EditError{fmt.Sprintf(format, args...)} }
	if e.Table == "" || len(e.Key) == 0 {
		return bad("an edit needs a table and its key")
	}
	for i, ch := range e.Changes {
		switch ch.Op {
		case "insert":
		case "update", "delete":
			if len(ch.Key) != len(e.Key) {
				return bad("change %d: %d key values for %d key columns", i, len(ch.Key), len(e.Key))
			}
			if slices.Contains(ch.Key, nil) {
				return bad("change %d: a key value is NULL", i)
			}
			if ch.Op == "update" && len(ch.Set) == 0 {
				return bad("change %d: nothing to update", i)
			}
		default:
			return bad("change %d: unknown op %q", i, ch.Op)
		}
	}
	return nil
}

// EditError is a malformed Edit.
type EditError struct{ Msg string }

func (e *EditError) Error() string { return e.Msg }

func driverOf(c conn) string {
	if _, ok := c.(*mysqlConn); ok {
		return "mysql"
	}
	return "postgres"
}

// editor writes the SQL of an Edit's changes.
type editor struct {
	c      conn
	e      Edit
	driver string
}

type runFunc func(sql string) ([]Result, error)

// apply makes one change and returns the row as stored afterwards.
func (ed editor) apply(ctx context.Context, ch Change, run runFunc) ([]*string, error) {
	switch ch.Op {
	case "delete":
		results, err := run("DELETE FROM " + ed.table() + " WHERE " + ed.where(ch.Key))
		if err != nil {
			return nil, err
		}
		return nil, ed.oneRow(ctx, affected(results))
	case "update":
		return ed.update(ctx, ch, run)
	default:
		return ed.insert(ch, run)
	}
}

func (ed editor) update(ctx context.Context, ch Change, run runFunc) ([]*string, error) {
	sets := make([]string, len(ch.Set))
	for i, a := range ch.Set {
		sets[i] = ed.ident(a.Column) + " = " + ed.literal(a.Column, a.Value)
	}
	sql := "UPDATE " + ed.table() + " SET " + strings.Join(sets, ", ") + " WHERE " + ed.where(ch.Key)
	if ed.driver == "postgres" {
		results, err := run(sql + " RETURNING " + ed.columns())
		if err != nil {
			return nil, err
		}
		if err := ed.oneRow(ctx, affected(results)); err != nil {
			return nil, err
		}
		return firstRow(results), nil
	}

	results, err := run(sql)
	if err != nil {
		return nil, err
	}
	switch n := affected(results); {
	case n == 1:
		// Read back under the key as it is now.
		key := slices.Clone(ch.Key)
		for _, a := range ch.Set {
			if i := slices.Index(ed.e.Key, a.Column); i >= 0 {
				key[i] = a.Value
			}
		}
		return ed.readBack(key, run)
	case n == 0:
		// MySQL counts the rows it changed, not those it found: a row
		// written with the values it had counts 0. It is still there then.
		row, err := ed.readBack(ch.Key, run)
		if err == nil && row == nil {
			err = ed.oneRow(ctx, 0)
		}
		return row, err
	default:
		return nil, ed.oneRow(ctx, n)
	}
}

func (ed editor) insert(ch Change, run runFunc) ([]*string, error) {
	var sql string
	switch {
	case len(ch.Set) > 0:
		cols := make([]string, len(ch.Set))
		values := make([]string, len(ch.Set))
		for i, a := range ch.Set {
			cols[i] = ed.ident(a.Column)
			values[i] = ed.literal(a.Column, a.Value)
		}
		sql = "INSERT INTO " + ed.table() + " (" + strings.Join(cols, ", ") + ") VALUES (" + strings.Join(values, ", ") + ")"
	case ed.driver == "postgres":
		sql = "INSERT INTO " + ed.table() + " DEFAULT VALUES"
	default:
		sql = "INSERT INTO " + ed.table() + " () VALUES ()"
	}
	if ed.driver == "postgres" {
		results, err := run(sql + " RETURNING " + ed.columns())
		if err != nil {
			return nil, err
		}
		return firstRow(results), nil
	}

	results, err := run(sql)
	if err != nil {
		return nil, err
	}
	// The key: the values written, and an AUTO_INCREMENT value for the
	// one left out. Without that the row cannot be found again.
	key := make([]*string, len(ed.e.Key))
	missing := 0
	for i, col := range ed.e.Key {
		for _, a := range ch.Set {
			if a.Column == col {
				key[i] = a.Value
			}
		}
		if key[i] == nil {
			missing++
		}
	}
	if missing > 0 {
		var id uint64
		if len(results) > 0 {
			id = results[0].insertID
		}
		if missing > 1 || id == 0 {
			return nil, nil
		}
		v := strconv.FormatUint(id, 10)
		key[slices.Index(key, nil)] = &v
	}
	return ed.readBack(key, run)
}

// readBack reads the row under key; nil if there is none.
func (ed editor) readBack(key []*string, run runFunc) ([]*string, error) {
	results, err := run("SELECT " + ed.columns() + " FROM " + ed.table() + " WHERE " + ed.where(key))
	if err != nil || len(results) == 0 || len(results[0].Rows) != 1 {
		return nil, err
	}
	return results[0].Rows[0], nil
}

// oneRow checks that a change hit exactly one row.
func (ed editor) oneRow(ctx context.Context, n int64) error {
	switch {
	case n == 1:
		return nil
	case n == 0:
		return &Error{Message: lang.Pick(ctx,
			"没有找到这一行：可能已被删除，或主键已被修改。请重新执行查询",
			"The row was not found: it may have been deleted, or its key changed. Run the query again")}
	default:
		return &Error{Message: fmt.Sprintf(lang.Pick(ctx,
			"这处修改会影响 %d 行，没有执行（键不唯一？）",
			"This change would affect %d rows, so it was not made (is the key unique?)"), n)}
	}
}

func affected(results []Result) int64 {
	if len(results) == 0 {
		return 0
	}
	return results[0].AffectedRows
}

func firstRow(results []Result) []*string {
	if len(results) == 0 || len(results[0].Rows) == 0 {
		return nil
	}
	return results[0].Rows[0]
}

func (ed editor) table() string {
	if ed.e.Schema == "" {
		return ed.ident(ed.e.Table)
	}
	return ed.ident(ed.e.Schema) + "." + ed.ident(ed.e.Table)
}

func (ed editor) columns() string {
	cols := make([]string, len(ed.e.Columns))
	for i, c := range ed.e.Columns {
		cols[i] = ed.ident(c)
	}
	return strings.Join(cols, ", ")
}

func (ed editor) where(key []*string) string {
	conds := make([]string, len(ed.e.Key))
	for i, col := range ed.e.Key {
		conds[i] = ed.ident(col) + " = " + ed.literal(col, key[i])
	}
	return strings.Join(conds, " AND ")
}

func (ed editor) ident(name string) string {
	if ed.driver == "mysql" {
		return "`" + strings.ReplaceAll(name, "`", "``") + "`"
	}
	return quotePostgres(name)
}

var integer = regexp.MustCompile(`^-?[0-9]+$`)

// literal writes a value as SQL. Values are text, as they were read, and
// the database converts them to the column's type, exactly: an untyped
// string literal in PostgreSQL, a string in MySQL. Only integers of numeric
// columns are written as numbers (see Edit.Numbers).
func (ed editor) literal(column string, v *string) string {
	if v == nil {
		return "NULL"
	}
	s := *v
	if integer.MatchString(s) && slices.Contains(ed.e.Numbers, column) {
		return s
	}
	if ed.driver == "mysql" {
		// A backslash means something else with NO_BACKSLASH_ESCAPES, and
		// NUL is best not sent raw: either goes as hex, which needs neither.
		if strings.ContainsAny(s, "\\\x00") {
			return "_utf8mb4 X'" + hex.EncodeToString([]byte(s)) + "'"
		}
		return "'" + strings.ReplaceAll(s, "'", "''") + "'"
	}
	// E'' reads backslashes as escapes whatever standard_conforming_strings says.
	if strings.Contains(s, `\`) {
		return "E'" + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), "'", "''") + "'"
	}
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}
