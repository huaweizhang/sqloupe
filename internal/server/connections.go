package server

import (
	"context"
	"net/http"
	"time"

	"sqloupe/internal/engine"
	"sqloupe/internal/store"
)

func (s *Server) listConnections(w http.ResponseWriter, r *http.Request) {
	list, err := s.store.ListConnections(r.Context())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) createConnection(w http.ResponseWriter, r *http.Request) {
	var in store.ConnectionInput
	if err := decode(w, r, &in); err != nil {
		s.fail(w, r, err)
		return
	}
	c, err := s.store.CreateConnection(r.Context(), in)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, c)
}

func (s *Server) updateConnection(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var in store.ConnectionInput
	if err := decode(w, r, &in); err != nil {
		s.fail(w, r, err)
		return
	}
	c, err := s.store.UpdateConnection(r.Context(), id, in)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	// Open sessions still use the old settings; let them reconnect.
	go s.engine.Disconnect(id)
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) deleteConnection(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	// The connection's tabs are deleted with it; so are their sessions.
	tabs, err := s.store.ConnectionTabIDs(r.Context(), id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if err := s.store.DeleteConnection(r.Context(), id); err != nil {
		s.fail(w, r, err)
		return
	}
	go func() {
		for _, tab := range tabs {
			s.engine.Close(tab)
		}
	}()
	w.WriteHeader(http.StatusNoContent)
}

// testConnection tries the submitted settings without saving them. When the
// form leaves the password untouched (null) for an existing connection, the
// stored password is used.
func (s *Server) testConnection(w http.ResponseWriter, r *http.Request) {
	var req struct {
		store.ConnectionInput
		ID int64 `json:"id"`
	}
	if err := decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if err := req.Validate(); err != nil {
		s.fail(w, r, err)
		return
	}

	password := ""
	switch {
	case req.Password != nil:
		password = *req.Password
	case req.ID != 0:
		var err error
		if password, err = s.store.ConnectionPassword(r.Context(), req.ID); err != nil {
			s.fail(w, r, err)
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	version, err := engine.Ping(ctx, target(req.ConnectionSettings, password))
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "serverVersion": version})
}

// connectionCatalog returns the tables and columns the connection can see.
func (s *Server) connectionCatalog(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	conn, err := s.store.GetConnection(r.Context(), id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	password, err := s.store.ConnectionPassword(r.Context(), id)
	if err != nil {
		s.fail(w, r, err)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	catalog, err := engine.LoadCatalog(ctx, target(conn.ConnectionSettings, password))
	if err != nil {
		// A database error is the expected outcome here, not a server fault.
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, catalog)
}

func target(c store.ConnectionSettings, password string) engine.Target {
	return engine.Target{
		Driver:   c.Driver,
		Host:     c.Host,
		Port:     c.Port,
		Username: c.Username,
		Password: password,
		Database: c.Database,
		TLS:      c.TLS,
		ReadOnly: c.ReadOnly,
	}
}
