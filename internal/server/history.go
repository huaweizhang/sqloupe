package server

import (
	"net/http"
	"strconv"

	"sqloupe/internal/store"
)

func (s *Server) listHistory(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	filter := store.HistoryFilter{Search: q.Get("q")}
	filter.ConnectionID, _ = strconv.ParseInt(q.Get("connectionId"), 10, 64)
	filter.BeforeID, _ = strconv.ParseInt(q.Get("before"), 10, 64)
	filter.Limit, _ = strconv.Atoi(q.Get("limit"))

	list, err := s.store.ListHistory(r.Context(), filter)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) deleteHistory(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if err := s.store.DeleteHistory(r.Context(), id); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// clearHistory clears the history of ?connectionId=…, or all of it.
func (s *Server) clearHistory(w http.ResponseWriter, r *http.Request) {
	connectionID, _ := strconv.ParseInt(r.URL.Query().Get("connectionId"), 10, 64)
	if err := s.store.ClearHistory(r.Context(), connectionID); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
