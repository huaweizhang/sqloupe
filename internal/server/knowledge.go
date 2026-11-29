package server

import (
	"errors"
	"net/http"
	"strconv"

	"sqloupe/internal/store"
)

func (s *Server) listKnowledge(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	list, err := s.store.ListKnowledge(r.Context(), id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) saveKnowledge(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var in store.KnowledgeInput
	if err := decode(w, r, &in); err != nil {
		s.fail(w, r, err)
		return
	}
	k, err := s.store.SaveKnowledge(r.Context(), id, in)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, k)
}

func (s *Server) deleteKnowledge(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	entry, err := strconv.ParseInt(r.PathValue("entry"), 10, 64)
	if err != nil || entry <= 0 {
		s.fail(w, r, badRequest{errors.New("invalid entry id")})
		return
	}
	if err := s.store.DeleteKnowledge(r.Context(), id, entry); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
