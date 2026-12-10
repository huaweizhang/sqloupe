package engine

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"sqloupe/internal/lang"
)

// ErrBusy is returned when a tab already has a batch running.
var ErrBusy = errors.New("a query is already running in this tab")

var (
	errCancelled = errors.New("cancelled by user")
	errClosed    = errors.New("session closed")
)

type Status string

const (
	StatusOK        Status = "ok"
	StatusError     Status = "error"
	StatusCancelled Status = "cancelled"
	StatusTimeout   Status = "timeout"
)

// Request is one batch of statements to run in a session.
type Request struct {
	ConnectionID int64
	// Target is resolved only when a new connection has to be opened, so the
	// stored password is decrypted as rarely as possible.
	Target func(context.Context) (Target, error)
	// Database is selected before the statements run, every time, so that it
	// wins over a USE left behind by an earlier batch. "" = the default.
	Database   string
	Statements []string
	RowLimit   int
	Timeout    time.Duration // 0 = none
}

// Batch is the outcome of a Request. Statements run in order and stop at the
// first error; Results holds everything produced before that.
type Batch struct {
	Status  Status   `json:"status"`
	Results []Result `json:"results"`
	Error   *Error   `json:"error,omitempty"`
	// ErrorStatement is the index of the failing statement, or -1 when the
	// batch failed before its first statement: connecting or selecting the
	// database.
	ErrorStatement int     `json:"errorStatement"`
	DurationMs     float64 `json:"durationMs"`
	// Transaction is the session's state once the batch is over, whatever
	// the outcome: an error or a lost connection can end a transaction too.
	Transaction TxState `json:"transaction,omitempty"`
	// RunID is set when a result has more rows than it shows: they can be
	// read with Session.Rows until the tab runs something else.
	RunID int64 `json:"runId,omitempty"`
}

// RowCount is the total number of rows returned across all result sets.
func (b Batch) RowCount() int64 {
	var n int64
	for _, r := range b.Results {
		n += r.RowCount
	}
	return n
}

// RowCountAtLeast reports whether any result stopped reading early, which
// makes RowCount a lower bound.
func (b Batch) RowCountAtLeast() bool {
	for _, r := range b.Results {
		if r.RowCountAtLeast {
			return true
		}
	}
	return false
}

// Session pins one database connection to one editor tab.
type Session struct {
	running sync.Mutex // held for the whole of a batch

	mu     sync.Mutex // guards the fields below
	connID int64
	conn   conn
	cancel context.CancelCauseFunc
	closed bool
	// tx is the transaction state after the last batch, kept here because
	// the driver's own may only be read by the goroutine running statements.
	tx TxState

	keptMu sync.Mutex // guards kept, and is held while its kept rows are read
	kept   *kept      // what the last run left to read more rows from
}

// Run executes req, reusing the session's connection when it still points at
// the same saved connection. Database errors are reported in the Batch; the
// returned error is only ErrBusy.
func (s *Session) Run(ctx context.Context, req Request) (Batch, error) {
	if !s.running.TryLock() {
		return Batch{}, ErrBusy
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
	b := Batch{Status: StatusOK, Results: []Result{}, ErrorStatement: -1}

	c, err := s.acquire(ctx, req)
	if err == nil {
		if useErr := c.useDatabase(ctx, req.Database); useErr != nil {
			err = databaseError(ctx, req.Database, useErr)
		}
	}
	k := &kept{conn: c}
	if err == nil {
		for i, stmt := range req.Statements {
			stopEarly := c.stopsEarly(stmt)
			// A statement read to the end anyway keeps its rows (up to
			// keepMaxRows) for reading more later; one that stops early can
			// run again instead. Either way the batch shows RowLimit rows.
			limit := req.RowLimit
			if !stopEarly {
				limit = max(limit, keepMaxRows)
			}
			results, execErr := c.exec(ctx, stmt, limit, stopEarly)
			for j := range results {
				r := &results[j]
				r.Statement = i
				kr := keptResult{
					rowCount: r.RowCount, atLeast: r.RowCountAtLeast, columns: len(r.Columns),
					rows: r.Rows, sql: stmt, again: stopEarly,
				}
				k.results = append(k.results, kr)
				if len(r.Rows) > req.RowLimit {
					r.Rows = r.Rows[:req.RowLimit]
				}
				r.Truncated = r.RowCountAtLeast || r.RowCount > int64(len(r.Rows))
				r.Rereads = r.Truncated && kr.again && !kr.complete()
			}
			b.Results = append(b.Results, results...)
			// A cancelled statement may still "succeed" (MySQL's SLEEP returns 1
			// when killed), so a done context ends the batch either way.
			if execErr == nil {
				execErr = context.Cause(ctx)
			}
			if execErr != nil {
				err, b.ErrorStatement = execErr, i
				break
			}
		}
		if err != nil && !c.alive() {
			s.discard(c)
		}
	}
	if err != nil {
		b.Status = statusOf(ctx)
		b.Error = asError(err)
	}
	b.Transaction = s.saveTxState()
	s.keepIfTruncated(k, &b)
	b.DurationMs = millis(time.Since(start))
	return b, nil
}

// saveTxState records the transaction state of the session's connection;
// without one there is no transaction. Called while running is held.
func (s *Session) saveTxState() TxState {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tx = TxNone
	if s.conn != nil && s.conn.alive() {
		s.tx = s.conn.txState()
	}
	return s.tx
}

// TxState is the transaction state after the last batch.
func (s *Session) TxState() TxState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.tx
}

// Cancel stops the running batch, if any.
func (s *Session) Cancel() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cancel == nil {
		return false
	}
	s.cancel(errCancelled)
	return true
}

// reset cancels any running batch, waits for it to stop and closes the
// connection. A final reset also makes the session refuse to reconnect.
func (s *Session) reset(final bool) {
	s.Cancel()
	s.running.Lock()
	defer s.running.Unlock()

	s.mu.Lock()
	c := s.conn
	s.conn = nil
	s.tx = TxNone
	s.closed = s.closed || final
	s.mu.Unlock()

	if c != nil {
		c.close()
	}
	if final {
		s.keep(nil)
	}
}

func (s *Session) acquire(ctx context.Context, req Request) (conn, error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, errClosed
	}
	if s.conn != nil && s.connID == req.ConnectionID && s.conn.alive() {
		c := s.conn
		s.mu.Unlock()
		return c, nil
	}
	stale := s.conn
	s.conn = nil
	s.mu.Unlock()

	if stale != nil {
		stale.close()
	}
	target, err := req.Target(ctx)
	if err != nil {
		return nil, err
	}
	c, err := connect(ctx, target)
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		c.close()
		return nil, errClosed
	}
	s.conn, s.connID = c, req.ConnectionID
	return c, nil
}

func (s *Session) discard(c conn) {
	s.mu.Lock()
	if s.conn == c {
		s.conn = nil
		s.tx = TxNone
	}
	s.mu.Unlock()
	c.close()
}

func (s *Session) setCancel(cancel context.CancelCauseFunc) {
	s.mu.Lock()
	s.cancel = cancel
	s.mu.Unlock()
}

func (s *Session) connectionID() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == nil {
		return 0
	}
	return s.connID
}

// databaseError says which database could not be selected; "" was a return
// to the connection's default.
func databaseError(ctx context.Context, name string, err error) *Error {
	e := *asError(err)
	if name == "" {
		e.Message = lang.Pick(ctx, "切回默认库失败：", "Could not return to the default database: ") + e.Message
	} else {
		e.Message = fmt.Sprintf(lang.Pick(ctx, "切换到 %s 失败：%s", "Could not switch to %s: %s"), name, e.Message)
	}
	return &e
}

func statusOf(ctx context.Context) Status {
	switch {
	case errors.Is(context.Cause(ctx), errCancelled):
		return StatusCancelled
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return StatusTimeout
	default:
		return StatusError
	}
}

func millis(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

// Manager owns the sessions of all open tabs, keyed by tab id.
type Manager struct {
	mu       sync.Mutex
	sessions map[int64]*Session
}

func NewManager() *Manager {
	return &Manager{sessions: map[int64]*Session{}}
}

// Session returns the tab's session, creating it on first use.
func (m *Manager) Session(tabID int64) *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[tabID]
	if !ok {
		s = &Session{}
		m.sessions[tabID] = s
	}
	return s
}

// Cancel stops the tab's running batch and reports whether there was one.
func (m *Manager) Cancel(tabID int64) bool {
	m.mu.Lock()
	s := m.sessions[tabID]
	m.mu.Unlock()
	return s != nil && s.Cancel()
}

// Close drops the tab's session and its connection.
func (m *Manager) Close(tabID int64) {
	m.mu.Lock()
	s := m.sessions[tabID]
	delete(m.sessions, tabID)
	m.mu.Unlock()
	if s != nil {
		s.reset(true)
	}
}

// Disconnect closes every connection opened from a saved connection, e.g.
// after it was edited or deleted. Tabs reconnect on their next run.
func (m *Manager) Disconnect(connectionID int64) {
	for _, s := range m.snapshot() {
		if s.connectionID() == connectionID {
			s.reset(false)
		}
	}
}

// Transactions lists the tabs whose session holds an open transaction.
func (m *Manager) Transactions() map[int64]TxState {
	m.mu.Lock()
	defer m.mu.Unlock()
	open := map[int64]TxState{}
	for id, s := range m.sessions {
		if tx := s.TxState(); tx != TxNone {
			open[id] = tx
		}
	}
	return open
}

// CloseAll closes every session; used on shutdown.
func (m *Manager) CloseAll() {
	m.mu.Lock()
	all := m.sessions
	m.sessions = map[int64]*Session{}
	m.mu.Unlock()
	for _, s := range all {
		s.reset(true)
	}
}

func (m *Manager) snapshot() []*Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	return list
}
