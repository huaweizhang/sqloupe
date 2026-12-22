package server

import (
	"errors"
	"net/http"
	"sync"

	"sqloupe/internal/lang"
	"sqloupe/internal/picker"
)

// pickerOpen allows one native file chooser at a time.
var pickerOpen sync.Mutex

type pickFileRequest struct {
	Title string `json:"title"`
	Dir   string `json:"dir"` // where to start; "~/" is the home directory
}

// pickFile opens the system's file chooser on the user's desktop and answers
// with the chosen path, or "" if they cancelled. It blocks until they decide;
// a client that goes away closes the dialog.
func (s *Server) pickFile(w http.ResponseWriter, r *http.Request) {
	var req pickFileRequest
	if err := decode(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if !pickerOpen.TryLock() {
		writeError(w, http.StatusConflict, lang.Pick(r.Context(), "已经打开了一个文件选择窗口", "A file chooser is already open"))
		return
	}
	defer pickerOpen.Unlock()

	path, err := picker.OpenFile(r.Context(), req.Title, req.Dir)
	switch {
	case errors.Is(err, picker.ErrUnsupported):
		writeError(w, http.StatusNotImplemented, lang.Pick(r.Context(), "这台机器上打不开文件选择窗口，请直接填写路径", "No file chooser is available on this machine: type the path instead"))
	case err != nil:
		if r.Context().Err() != nil {
			return // the client went away
		}
		s.log.Error("file chooser failed", "err", err)
		writeError(w, http.StatusInternalServerError, lang.Pick(r.Context(), "文件选择窗口出错了：", "The file chooser failed: ")+err.Error())
	default:
		writeJSON(w, http.StatusOK, map[string]string{"path": path})
	}
}
