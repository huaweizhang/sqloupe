package server

import (
	"context"
	"errors"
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
// form leaves the password or SSH secret untouched (null) for an existing
// connection, the stored one is used. An SSH server whose key is not trusted
// fails the test with the key, for the user to check and trust.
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

	password, sshSecret := "", ""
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
	switch {
	case req.SSHSecret != nil:
		sshSecret = *req.SSHSecret
	case req.ID != 0:
		var err error
		if sshSecret, err = s.store.ConnectionSSHSecret(r.Context(), req.ID); err != nil {
			s.fail(w, r, err)
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	version, err := engine.Ping(ctx, target(req.ConnectionSettings, password, sshSecret))
	var hostKey *engine.HostKeyError
	if errors.As(err, &hostKey) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": engine.Error{Message: hostKey.Error()}, "sshHostKey": hostKey})
		return
	}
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
	t, err := s.savedTarget(r.Context(), conn)
	if err != nil {
		s.fail(w, r, err)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	catalog, err := engine.LoadCatalog(ctx, t)
	if err != nil {
		// A database error is the expected outcome here, not a server fault.
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, catalog)
}

// savedTarget is how to reach a saved connection, its secrets decrypted.
func (s *Server) savedTarget(ctx context.Context, c store.Connection) (engine.Target, error) {
	password, err := s.store.ConnectionPassword(ctx, c.ID)
	if err != nil {
		return engine.Target{}, err
	}
	sshSecret := ""
	if c.SSH.Enabled {
		if sshSecret, err = s.store.ConnectionSSHSecret(ctx, c.ID); err != nil {
			return engine.Target{}, err
		}
	}
	return target(c.ConnectionSettings, password, sshSecret), nil
}

func target(c store.ConnectionSettings, password, sshSecret string) engine.Target {
	t := engine.Target{
		Driver:   c.Driver,
		Host:     c.Host,
		Port:     c.Port,
		Username: c.Username,
		Password: password,
		Database: c.Database,
		TLS:      c.TLS,
		ReadOnly: c.ReadOnly,
	}
	if c.SSH.Enabled {
		t.SSH = &engine.SSH{
			Host:     c.SSH.Host,
			Port:     c.SSH.Port,
			Username: c.SSH.Username,
			Auth:     c.SSH.Auth,
			KeyPath:  c.SSH.KeyPath,
			Secret:   sshSecret,
			HostKey:  c.SSH.HostKey,
		}
	}
	return t
}
