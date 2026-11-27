// Package server exposes the store and the engine as a JSON API and serves
// the embedded single-page frontend.
package server

import (
	"io/fs"
	"log/slog"
	"net/http"

	"db-web/internal/engine"
	"db-web/internal/store"
)

type Config struct {
	Store  *store.Store
	Engine *engine.Manager
	Assets fs.FS // the built frontend (index.html at its root)
	Log    *slog.Logger
	// AllowedOrigins lists extra origins allowed to call the API, e.g. the
	// Vite dev server. The app's own origin is always allowed.
	AllowedOrigins []string
}

type Server struct {
	store  *store.Store
	engine *engine.Manager
	log    *slog.Logger
}

func New(cfg Config) http.Handler {
	s := &Server{store: cfg.Store, engine: cfg.Engine, log: cfg.Log}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/connections", s.listConnections)
	mux.HandleFunc("POST /api/connections", s.createConnection)
	mux.HandleFunc("PUT /api/connections/{id}", s.updateConnection)
	mux.HandleFunc("DELETE /api/connections/{id}", s.deleteConnection)
	mux.HandleFunc("POST /api/connections/test", s.testConnection)
	mux.HandleFunc("GET /api/connections/{id}/catalog", s.connectionCatalog)

	mux.HandleFunc("GET /api/tabs", s.listTabs)
	mux.HandleFunc("POST /api/tabs", s.createTab)
	mux.HandleFunc("PATCH /api/tabs/{id}", s.updateTab)
	mux.HandleFunc("DELETE /api/tabs/{id}", s.deleteTab)
	mux.HandleFunc("POST /api/tabs/{id}/run", s.runTab)
	mux.HandleFunc("POST /api/tabs/{id}/cancel", s.cancelTab)

	mux.HandleFunc("GET /api/history", s.listHistory)
	mux.HandleFunc("DELETE /api/history", s.clearHistory)
	mux.HandleFunc("DELETE /api/history/{id}", s.deleteHistory)

	mux.HandleFunc("GET /api/settings", s.getSettings)
	mux.HandleFunc("PUT /api/settings", s.putSettings)

	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, "no such endpoint")
	})
	mux.Handle("/", spa(cfg.Assets))

	return guard(cfg.AllowedOrigins, mux)
}
