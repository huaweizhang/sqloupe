package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"sqloupe/internal/engine"
	"sqloupe/internal/lang"
	"sqloupe/internal/store"
)

// crossRunTab runs a cross-database script in the tab: each step on the
// saved connection it names, or locally. The client splits the script into
// steps, as it splits statements; the engine checks them again.
func (s *Server) crossRunTab(w http.ResponseWriter, r *http.Request) {
	tabID, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var req struct {
		Steps  []engine.CrossStep `json:"steps"`
		Source string             `json:"source"`
	}
	if err := decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if len(req.Steps) == 0 {
		s.fail(w, r, badRequest{errors.New("no steps to run")})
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
	conns, err := s.store.ListConnections(ctx)
	if err != nil {
		s.fail(w, r, err)
		return
	}

	started := time.Now()
	batch, err := s.engine.Session(tabID).RunCross(ctx, engine.CrossRequest{
		Steps: req.Steps,
		Target: func(ctx context.Context, name string) (engine.Target, error) {
			c, err := connectionNamed(ctx, conns, name)
			if err != nil {
				return engine.Target{}, err
			}
			return s.savedTarget(ctx, c)
		},
		RowLimit: settings.RowLimit,
		Timeout:  time.Duration(settings.TimeoutSeconds) * time.Second,
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}

	s.record(ctx, conn, historyText(req.Source, nil), batch, started)
	writeJSON(w, http.StatusOK, batch)
}

// crossRows returns rows of a step of the tab's last cross-database run:
// ?run=<crossId>&step=<result index>&offset=<n>&limit=<n, 0 = all>.
func (s *Server) crossRows(w http.ResponseWriter, r *http.Request) {
	tabID, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	q := r.URL.Query()
	var n [4]int64
	for i, name := range []string{"run", "step", "offset", "limit"} {
		v, err := strconv.ParseInt(q.Get(name), 10, 64)
		if err != nil || v < 0 {
			s.fail(w, r, badRequest{fmt.Errorf("bad %s: %q", name, q.Get(name))})
			return
		}
		n[i] = v
	}
	rows, err := s.engine.Session(tabID).CrossRows(r.Context(), n[0], int(n[1]), int(n[2]), int(n[3]))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rows": rows})
}

// connectionNamed finds a saved connection by its exact name. Names are not
// unique in the store, so two connections with the name are an error.
func connectionNamed(ctx context.Context, conns []store.Connection, name string) (store.Connection, error) {
	var found []store.Connection
	for _, c := range conns {
		if c.Name == name {
			found = append(found, c)
		}
	}
	switch len(found) {
	case 1:
		return found[0], nil
	case 0:
		return store.Connection{}, fmt.Errorf(lang.Pick(ctx, "没有叫 %q 的连接", "no connection is named %q"), name)
	default:
		return store.Connection{}, fmt.Errorf(lang.Pick(ctx, "有 %d 个连接都叫 %q，请先改名", "%d connections are named %q; rename them first"), len(found), name)
	}
}
