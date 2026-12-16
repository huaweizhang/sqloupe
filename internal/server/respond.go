package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"

	"sqloupe/internal/engine"
	"sqloupe/internal/lang"
	"sqloupe/internal/store"
)

const maxBodyBytes = 8 << 20

// badRequest marks an error caused by malformed client input.
type badRequest struct{ err error }

func (e badRequest) Error() string { return e.err.Error() }

func decode(w http.ResponseWriter, r *http.Request, v any) error {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return badRequest{fmt.Errorf("invalid request body: %w", err)}
	}
	return nil
}

func pathID(r *http.Request) (int64, error) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		return 0, badRequest{errors.New("invalid id")}
	}
	return id, nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

// fail maps an error to an HTTP status. Unexpected errors are logged and
// reported without internals.
func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	var validation *store.ValidationError
	var bad badRequest
	var refused *engine.RefusedError
	var dbErr *engine.Error
	var badEdit *engine.EditError
	switch {
	case errors.As(err, &validation):
		msg := validation.Msg
		if validation.Zh != "" {
			msg = lang.Pick(r.Context(), validation.Zh, validation.Msg)
		}
		writeError(w, http.StatusBadRequest, msg)
	case errors.As(err, &bad), errors.As(err, &badEdit):
		writeError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, "not found")
	case errors.Is(err, engine.ErrBusy):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, engine.ErrRowsGone):
		writeError(w, http.StatusGone, lang.Pick(r.Context(), "这次执行的结果已经不在了（标签页又执行过别的语句），请重新执行", "These results are gone (the tab has run something else since); run the query again"))
	case errors.As(err, &refused):
		writeError(w, http.StatusConflict, refused.Msg)
	case errors.As(err, &dbErr):
		// A query run again for more rows failed in the database.
		writeError(w, http.StatusUnprocessableEntity, dbErr.Message)
	default:
		s.log.Error("request failed", "method", r.Method, "path", r.URL.Path, "err", err)
		writeError(w, http.StatusInternalServerError, "internal error")
	}
}
