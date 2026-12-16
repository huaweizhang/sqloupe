package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"sqloupe/internal/engine"
	"sqloupe/internal/lang"
	"sqloupe/internal/store"
)

func (s *Server) listTabs(w http.ResponseWriter, r *http.Request) {
	tabs, err := s.store.ListTabs(r.Context())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, tabs)
}

func (s *Server) createTab(w http.ResponseWriter, r *http.Request) {
	var req store.NewTab
	if err := decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	tab, err := s.store.CreateTab(r.Context(), req)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, tab)
}

func (s *Server) updateTab(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var patch store.TabPatch
	if err := decode(w, r, &patch); err != nil {
		s.fail(w, r, err)
		return
	}
	tab, err := s.store.UpdateTab(r.Context(), id, patch)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, tab)
}

func (s *Server) deleteTab(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if err := s.store.DeleteTab(r.Context(), id); err != nil {
		s.fail(w, r, err)
		return
	}
	go s.engine.Close(id)
	w.WriteHeader(http.StatusNoContent)
}

// runTab executes statements in the tab's session, on the tab's connection.
// Statements are split by the client, which also knows where each one sits in
// the editor.
func (s *Server) runTab(w http.ResponseWriter, r *http.Request) {
	tabID, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var req struct {
		Statements []string `json:"statements"`
		// Source is the script as written, comments included; history records it.
		Source string `json:"source"`
		// Database is the tab's selection, sent along because the request to
		// save it may still be in flight.
		Database string `json:"database"`
	}
	if err := decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if len(req.Statements) == 0 {
		s.fail(w, r, badRequest{errors.New("no statements to run")})
		return
	}

	ctx := r.Context()
	tab, err := s.store.GetTab(ctx, tabID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	conn, err := s.store.GetConnection(ctx, tab.ConnectionID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	settings, err := s.store.GetSettings(ctx)
	if err != nil {
		s.fail(w, r, err)
		return
	}

	started := time.Now()
	batch, err := s.engine.Session(tabID).Run(ctx, engine.Request{
		ConnectionID: conn.ID,
		Target: func(ctx context.Context) (engine.Target, error) {
			return s.savedTarget(ctx, conn)
		},
		Database:   req.Database,
		Statements: req.Statements,
		RowLimit:   settings.RowLimit,
		Timeout:    time.Duration(settings.TimeoutSeconds) * time.Second,
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}

	s.record(ctx, conn, historyText(req.Source, req.Statements), batch, started)
	writeJSON(w, http.StatusOK, batch)
}

// editTab applies changes made to a result's rows, in the tab's session:
// inside its transaction if one is open, else in one of their own. What ran
// goes into the history, like the user's own statements.
func (s *Server) editTab(w http.ResponseWriter, r *http.Request) {
	tabID, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var edit engine.Edit
	if err := decode(w, r, &edit); err != nil {
		s.fail(w, r, err)
		return
	}
	ctx := r.Context()
	tab, err := s.store.GetTab(ctx, tabID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	conn, err := s.store.GetConnection(ctx, tab.ConnectionID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if conn.ReadOnly {
		s.fail(w, r, &engine.RefusedError{Msg: lang.Pick(ctx, "这是只读连接，不能修改数据", "This connection is read-only")})
		return
	}
	settings, err := s.store.GetSettings(ctx)
	if err != nil {
		s.fail(w, r, err)
		return
	}

	started := time.Now()
	res, err := s.engine.Session(tabID).Edit(ctx, engine.Request{
		ConnectionID: conn.ID,
		Target: func(ctx context.Context) (engine.Target, error) {
			return s.savedTarget(ctx, conn)
		},
		Timeout: time.Duration(settings.TimeoutSeconds) * time.Second,
	}, edit)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if len(res.Statements) > 0 {
		b := engine.Batch{Status: engine.StatusOK, Error: res.Error, DurationMs: res.DurationMs}
		if res.Error != nil {
			b.Status = engine.StatusError
		}
		s.record(ctx, conn, strings.Join(res.Statements, ";\n")+";", b, started)
	}
	writeJSON(w, http.StatusOK, res)
}

// listTransactions reports the tabs whose session holds an open transaction,
// by tab id. Sessions outlive a page reload, so the page asks on load.
func (s *Server) listTransactions(w http.ResponseWriter, r *http.Request) {
	open := map[string]engine.TxState{}
	for id, tx := range s.engine.Transactions() {
		open[strconv.FormatInt(id, 10)] = tx
	}
	writeJSON(w, http.StatusOK, open)
}

// explainTab shows the plan of one statement on the tab's connection, in
// the given database, without running it. The AI's explain_sql tool calls
// it; engine.Explain decides what may be explained. Nothing is recorded in
// the history: the user did not run anything.
func (s *Server) explainTab(w http.ResponseWriter, r *http.Request) {
	tabID, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var req struct {
		SQL      string `json:"sql"`
		Database string `json:"database"`
	}
	if err := decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	ctx := r.Context()
	tab, err := s.store.GetTab(ctx, tabID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	conn, err := s.store.GetConnection(ctx, tab.ConnectionID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	t, err := s.savedTarget(ctx, conn)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	plan, err := engine.Explain(ctx, t, req.Database, req.SQL)
	if err != nil {
		// Refusals and database errors are answers for the model, not faults.
		writeJSON(w, http.StatusOK, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"plan": plan})
}

// tabRows reads more rows of a result of the tab's last run:
// ?run=<runId>&result=<index>&offset=<n>&limit=<n, 0 = all>. A query that
// stopped at the row limit runs again; other rows were kept.
func (s *Server) tabRows(w http.ResponseWriter, r *http.Request) {
	tabID, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	q := r.URL.Query()
	var n [4]int64
	for i, name := range []string{"run", "result", "offset", "limit"} {
		v, err := strconv.ParseInt(q.Get(name), 10, 64)
		if err != nil || v < 0 {
			s.fail(w, r, badRequest{fmt.Errorf("bad %s: %q", name, q.Get(name))})
			return
		}
		n[i] = v
	}
	settings, err := s.store.GetSettings(r.Context())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	timeout := time.Duration(settings.TimeoutSeconds) * time.Second
	page, err := s.engine.Session(tabID).Rows(r.Context(), n[0], int(n[1]), int(n[2]), int(n[3]), timeout)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, page)
}

func (s *Server) cancelTab(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"cancelled": s.engine.Cancel(id)})
}

// record adds the batch to the history. Failing to do so must not fail the
// query the user is waiting for, so it is only logged.
func (s *Server) record(ctx context.Context, conn store.Connection, sql string, b engine.Batch, started time.Time) {
	entry := store.HistoryEntry{
		ConnectionID:    &conn.ID,
		ConnectionName:  conn.Name,
		SQL:             sql,
		Status:          string(b.Status),
		RowCount:        b.RowCount(),
		RowCountAtLeast: b.RowCountAtLeast(),
		DurationMs:      b.DurationMs,
		StartedAt:       started,
	}
	if b.Error != nil {
		entry.Error = b.Error.Message
	}
	if err := s.store.AddHistory(context.WithoutCancel(ctx), entry); err != nil {
		s.log.Error("record history", "err", err)
	}
}

// historyText is what history shows for a run: the script as written, or the
// executed statements when a client does not send it.
func historyText(source string, stmts []string) string {
	if strings.TrimSpace(source) != "" {
		return source
	}
	return strings.Join(stmts, ";\n")
}
