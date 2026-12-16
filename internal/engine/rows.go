package engine

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"sqloupe/internal/lang"
)

// After a run, the rows beyond the row limit can still be read, page by page
// or all at once, whichever way the run got them:
//
//   - Rows that were read to the end anyway are kept: a statement that may
//     not stop early (a write, anything in a transaction), and every step of
//     a cross-database run. Up to keepMaxRows rows per result; beyond that
//     they are counted and dropped, as before.
//   - A read that stopped early at the limit is run again, on the same
//     connection, to as many rows as asked for. That costs another run of
//     the query, only when asked; the first run stays as cheap as before.
//
// What is kept belongs to the tab's last run and goes with the next one.

// keepMaxRows bounds the rows kept of one result.
const keepMaxRows = crossMaxRows

// runIDs numbers runs, so that rows asked for after another run are refused
// instead of coming from the wrong result.
var runIDs atomic.Int64

// kept is what stays of a run for reading more rows.
type kept struct {
	id      int64
	results []keptResult

	// A cross-database run: each result is a table of its local database.
	local *localDB

	// A batch: the connection its statements ran on. Any run replaces what
	// is kept, so the connection is still as the batch left it: its database
	// (a USE in the batch included), variables and temporary tables. This
	// holds as long as only Run, readAgain and Edit use the session's
	// connection (Explain and the catalog open their own); Edit names its
	// table in full and changes none of these.
	conn conn
}

type keptResult struct {
	rowCount int64
	atLeast  bool
	columns  int

	table string // cross-database: the step's table

	rows  [][]*string // batch: the rows read, all of them or the first
	sql   string      // batch: the statement, to run again
	again bool        // batch: it stopped early, or may, so it can run again
}

// complete reports whether r holds every row of its result.
func (r keptResult) complete() bool { return !r.atLeast && int64(len(r.rows)) == r.rowCount }

// Page is rows of a result read after its run: they replace the shown rows
// from From on. RowCount and RowCountAtLeast are as the reading found them.
type Page struct {
	Rows            [][]*string `json:"rows"`
	From            int         `json:"from"`
	RowCount        int64       `json:"rowCount"`
	RowCountAtLeast bool        `json:"rowCountAtLeast"`
}

// ErrRowsGone is returned for rows of a run that is no longer kept: another
// run replaced it, or the tab was closed.
var ErrRowsGone = errors.New("the rows of that run are gone")

// RefusedError is a request for rows that cannot be served now, with the
// reason for the user.
type RefusedError struct{ Msg string }

func (e *RefusedError) Error() string { return e.Msg }

// keep replaces what is kept of the last run; nil drops it.
func (s *Session) keep(k *kept) {
	s.keptMu.Lock()
	old := s.kept
	s.kept = k
	s.keptMu.Unlock()
	if old != nil && old.local != nil {
		old.local.close()
	}
}

// keepIfTruncated keeps k for b when one of its results has more rows than
// it shows, and drops the previous run's either way.
func (s *Session) keepIfTruncated(k *kept, b *Batch) {
	for _, r := range b.Results {
		if r.Truncated {
			k.id = runIDs.Add(1)
			b.RunID = k.id
			s.keep(k)
			return
		}
	}
	if k != nil && k.local != nil {
		k.local.close()
	}
	s.keep(nil)
}

// Rows reads rows of result index of the tab's last run, which must be run:
// from offset, at most limit of them, or all with limit 0 (at most
// keepMaxRows). A read that stopped early runs again and returns the rows
// from the first one, From 0, so that what is shown comes from one run.
func (s *Session) Rows(ctx context.Context, run int64, index, offset, limit int, timeout time.Duration) (Page, error) {
	s.keptMu.Lock()
	k := s.kept
	if k == nil || k.id != run || index < 0 || index >= len(k.results) {
		s.keptMu.Unlock()
		return Page{}, ErrRowsGone
	}
	r := k.results[index]
	offset = max(offset, 0)
	end := offset + limit
	if limit <= 0 {
		end = keepMaxRows
	}

	if k.local != nil {
		defer s.keptMu.Unlock()
		rows, err := k.local.rows(ctx, r.table, offset, end-offset)
		return Page{Rows: rows, From: offset, RowCount: r.rowCount}, err
	}
	if !r.again || r.complete() || end <= len(r.rows) {
		s.keptMu.Unlock()
		from := min(offset, len(r.rows))
		rows := append([][]*string{}, r.rows[from:min(end, len(r.rows))]...)
		return Page{Rows: rows, From: from, RowCount: r.rowCount, RowCountAtLeast: r.atLeast}, nil
	}
	conn := k.conn
	s.keptMu.Unlock()
	return s.readAgain(ctx, conn, r, end, timeout)
}

// readAgain runs a statement that stopped early again, on the connection it
// ran on, until n rows are in.
func (s *Session) readAgain(ctx context.Context, was conn, r keptResult, n int, timeout time.Duration) (Page, error) {
	refuse := func(zh, en string) error { return &RefusedError{lang.Pick(ctx, zh, en)} }
	if !s.running.TryLock() {
		return Page{}, ErrBusy
	}
	defer s.running.Unlock()

	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	if timeout > 0 {
		var stop context.CancelFunc
		ctx, stop = context.WithTimeout(ctx, timeout)
		defer stop()
	}
	s.setCancel(cancel)
	defer s.setCancel(nil)

	s.mu.Lock()
	c := s.conn
	s.mu.Unlock()
	// Variables and temporary tables of the session live on the connection:
	// a new one could give other rows, or none.
	if c == nil || c != was || !c.alive() {
		return Page{}, refuse("连接已经断开或换过，读不到后面的行了，请重新执行",
			"The connection was closed or replaced, so the rest cannot be read; run the query again")
	}
	// Cancelling at the limit is what keeps this cheap, and it would break
	// a transaction opened since.
	if !c.stopsEarly(r.sql) {
		return Page{}, refuse("现在在事务里，不能重新读取这条查询；请先提交或回滚，或重新执行",
			"A transaction is open now, so the query cannot be read again; commit or roll back first, or run it again")
	}
	results, err := c.exec(ctx, r.sql, n, true)
	s.saveTxState()
	if err == nil {
		err = context.Cause(ctx)
	}
	if err != nil {
		if !c.alive() {
			s.discard(c)
		}
		return Page{}, asError(err)
	}
	if len(results) != 1 || len(results[0].Columns) != r.columns {
		return Page{}, refuse("再次执行时结果的列变了，请重新执行", "The query returned other columns this time; run it again")
	}
	res := results[0]
	if res.Rows == nil {
		res.Rows = [][]*string{}
	}
	return Page{Rows: res.Rows, From: 0, RowCount: res.RowCount, RowCountAtLeast: res.RowCountAtLeast}, nil
}
