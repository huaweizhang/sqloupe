package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"db-web/internal/engine"
	"db-web/internal/store"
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
	var req struct {
		Title        string `json:"title"`
		ConnectionID *int64 `json:"connectionId"`
	}
	if err := decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	tab, err := s.store.CreateTab(r.Context(), req.Title, req.ConnectionID)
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

// runTab executes statements in the tab's session. Statements are split by
// the client, which also knows where each one sits in the editor.
func (s *Server) runTab(w http.ResponseWriter, r *http.Request) {
	tabID, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var req struct {
		ConnectionID int64    `json:"connectionId"`
		Statements   []string `json:"statements"`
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
	conn, err := s.store.GetConnection(ctx, req.ConnectionID)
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
			password, err := s.store.ConnectionPassword(ctx, conn.ID)
			return target(conn.ConnectionSettings, password), err
		},
		Statements: req.Statements,
		RowLimit:   settings.RowLimit,
		Timeout:    time.Duration(settings.TimeoutSeconds) * time.Second,
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}

	s.record(ctx, conn, req.Statements, batch, started)
	writeJSON(w, http.StatusOK, batch)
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
func (s *Server) record(ctx context.Context, conn store.Connection, stmts []string, b engine.Batch, started time.Time) {
	entry := store.HistoryEntry{
		ConnectionID:   &conn.ID,
		ConnectionName: conn.Name,
		SQL:            strings.Join(stmts, ";\n"),
		Status:         string(b.Status),
		RowCount:       b.RowCount(),
		DurationMs:     b.DurationMs,
		StartedAt:      started,
	}
	if b.Error != nil {
		entry.Error = b.Error.Message
	}
	if err := s.store.AddHistory(context.WithoutCancel(ctx), entry); err != nil {
		s.log.Error("record history", "err", err)
	}
}
