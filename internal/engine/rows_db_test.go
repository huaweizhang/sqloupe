package engine

import (
	"context"
	"errors"
	"fmt"
	"testing"
)

func rowsOrFail(t *testing.T, r *runner, b Batch, index, offset, limit int) Page {
	t.Helper()
	p, err := r.session.Rows(context.Background(), b.RunID, index, offset, limit, 0)
	if err != nil {
		t.Fatalf("Rows(%d, %d, %d): %v", index, offset, limit, err)
	}
	return p
}

// TestMoreRowsOfAnEarlyStop: a read that stopped at the limit runs again
// for more, and the rows come from its first one.
func TestMoreRowsOfAnEarlyStop(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		b := r.ok(d.series)
		// The count may be exact: a fast server can send every row before
		// the early stop lands. Only the first rows are kept either way.
		if res := b.Results[0]; !res.Truncated || !res.Rereads || len(res.Rows) != 1000 || b.RunID == 0 {
			t.Fatalf("first run: %d rows, truncated %v, run %d", len(res.Rows), res.Truncated, b.RunID)
		}
		p := rowsOrFail(t, r, b, 0, 1000, 1000)
		if p.From != 0 || len(p.Rows) != 2000 || *p.Rows[1999][0] != "2000" || !(p.RowCountAtLeast || p.RowCount == 5000) {
			t.Errorf("next page: from %d, %d rows, %d at least %v", p.From, len(p.Rows), p.RowCount, p.RowCountAtLeast)
		}
		p = rowsOrFail(t, r, b, 0, 0, 0)
		if len(p.Rows) != 5000 || p.RowCount != 5000 || p.RowCountAtLeast || *p.Rows[4999][0] != "5000" {
			t.Errorf("all: %d rows of %d, at least %v", len(p.Rows), p.RowCount, p.RowCountAtLeast)
		}
		if r.session.TxState() != TxNone {
			t.Errorf("transaction = %q", r.session.TxState())
		}
	})
}

// TestNoReadingAgainInATransaction: once a transaction is open, a read is
// not run again (its early stop would break the transaction); rows read
// inside one were read to the end and are kept instead.
func TestNoReadingAgainInATransaction(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		b := r.ok(d.series, "BEGIN")
		_, err := r.session.Rows(context.Background(), b.RunID, 0, 0, 0, 0)
		var refused *RefusedError
		if !errors.As(err, &refused) {
			t.Fatalf("read again after BEGIN: %v", err)
		}
		if tx := r.session.TxState(); tx != TxActive {
			t.Fatalf("transaction = %q after the refusal, want active", tx)
		}

		b = r.ok(d.series)
		if res := b.Results[0]; res.RowCountAtLeast || res.Rereads || res.RowCount != 5000 || len(res.Rows) != 1000 {
			t.Fatalf("in a transaction: %d of %d rows, at least %v", len(res.Rows), res.RowCount, res.RowCountAtLeast)
		}
		p := rowsOrFail(t, r, b, 0, 0, 0)
		if len(p.Rows) != 5000 || p.From != 0 {
			t.Errorf("kept rows: %d from %d", len(p.Rows), p.From)
		}
		if tx := r.session.TxState(); tx != TxActive {
			t.Errorf("transaction = %q, want active", tx)
		}
		r.ok("ROLLBACK")
	})
}

// TestRowsOfAWriteAreKept: a write that returns rows never runs again.
func TestRowsOfAWriteAreKept(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		if r.target.Driver != "postgres" {
			t.Skip("needs RETURNING")
		}
		r.ok("CREATE TEMP TABLE w (n int)")
		b := r.ok("INSERT INTO w SELECT g FROM generate_series(1, 2500) g RETURNING n")
		p := rowsOrFail(t, r, b, 0, 1000, 1000)
		if p.From != 1000 || len(p.Rows) != 1000 || *p.Rows[0][0] != "1001" {
			t.Errorf("page: from %d, %d rows", p.From, len(p.Rows))
		}
		if p = rowsOrFail(t, r, b, 0, 0, 0); len(p.Rows) != 2500 {
			t.Errorf("all: %d rows", len(p.Rows))
		}
		if got := *r.ok("SELECT count(*) FROM w").Results[0].Rows[0][0]; got != "2500" {
			t.Errorf("the table has %s rows after reading more: the INSERT ran again", got)
		}
	})
}

// TestReadingAgainKeepsTheSession: the query runs again on the same
// connection, as the batch left it: the database it chose or switched to,
// and its variables.
func TestReadingAgainKeepsTheSession(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		const schema = "sqloupe_rows"
		r.ok(d.createSchema + schema)
		t.Cleanup(func() { r.database = ""; r.ok(d.leaveSchema, fmt.Sprintf(d.dropSchema, schema)) })
		setVar, query := "SET sqloupe.a = '2500'", "SELECT n FROM t3 WHERE n <= current_setting('sqloupe.a')::int ORDER BY n"
		use := "SET search_path TO " + schema
		if r.target.Driver == "mysql" {
			r.ok("CREATE TABLE "+schema+".t3 (n int)",
				"INSERT INTO "+schema+".t3 WITH RECURSIVE s (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 3000) SELECT /*+ SET_VAR(cte_max_recursion_depth = 10000) */ n FROM s")
			setVar, query, use = "SET @a := 2500", "SELECT n FROM t3 WHERE n <= @a ORDER BY n", "USE "+schema
		} else {
			r.ok("CREATE TABLE " + schema + ".t3 AS SELECT g AS n FROM generate_series(1, 3000) g")
		}

		// The database picked for the batch.
		r.database = schema
		b := r.ok(setVar, query)
		r.database = ""
		if p := rowsOrFail(t, r, b, 1, 0, 0); len(p.Rows) != 2500 || *p.Rows[2499][0] != "2500" {
			t.Errorf("picked database: %d rows", len(p.Rows))
		}

		// A database the batch switched to itself.
		r.ok(d.leaveSchema)
		b = r.ok(use, setVar, query)
		if p := rowsOrFail(t, r, b, 2, 1000, 1000); len(p.Rows) != 2000 || p.From != 0 {
			t.Errorf("switched database: %d rows from %d", len(p.Rows), p.From)
		}

		// Another run replaces what was kept.
		r.ok("SELECT 1")
		if _, err := r.session.Rows(context.Background(), b.RunID, 2, 0, 0, 0); !errors.Is(err, ErrRowsGone) {
			t.Errorf("rows of a replaced run: %v", err)
		}
	})
}
