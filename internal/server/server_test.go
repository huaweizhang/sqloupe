package server

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"sqloupe/internal/engine"
	"sqloupe/internal/secret"
	"sqloupe/internal/store"
)

func TestGuard(t *testing.T) {
	h := newTestServer(t)
	cases := []struct {
		name   string
		host   string
		origin string
		ctype  string
		method string
		want   int
	}{
		{"same origin read", "127.0.0.1:4580", "", "", "GET", 200},
		{"localhost name", "localhost:4580", "", "", "GET", 200},
		{"rebinding host", "evil.example:4580", "", "", "GET", 403},
		{"cross origin", "127.0.0.1:4580", "https://evil.example", "", "GET", 403},
		{"allowed dev origin", "127.0.0.1:4580", "http://localhost:5173", "", "GET", 200},
		{"form post", "127.0.0.1:4580", "", "application/x-www-form-urlencoded", "POST", 415},
		// Past the guard, the handler refuses a tab without a connection.
		{"json post", "127.0.0.1:4580", "http://127.0.0.1:4580", "application/json", "POST", 400},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, "/api/tabs", strings.NewReader(`{"title":"q"}`))
			req.Host = tc.host
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.ctype != "" {
				req.Header.Set("Content-Type", tc.ctype)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d (%s)", rec.Code, tc.want, rec.Body)
			}
		})
	}
}

func TestConnectionResponsesOmitPassword(t *testing.T) {
	h := newTestServer(t)
	body := `{"name":"pg","driver":"postgres","host":"127.0.0.1","port":5432,"username":"u","password":"pa55-secret","database":"","tls":"disable","color":"","readOnly":false,` +
		`"ssh":{"enabled":true,"host":"bastion","port":22,"username":"me","auth":"password","keyPath":"","hostKey":""},"sshSecret":"tunn3l-secret"}`
	rec := call(h, "POST", "/api/connections", body)
	if rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	list := call(h, "GET", "/api/connections", "")
	for _, out := range []string{rec.Body.String(), list.Body.String()} {
		for _, leak := range []string{"pa55-secret", "tunn3l-secret", `"password":`, `"sshSecret"`} {
			if strings.Contains(out, leak) {
				t.Fatalf("response leaks a secret (%s): %s", leak, out)
			}
		}
	}
	if !strings.Contains(list.Body.String(), `"hasPassword":true`) || !strings.Contains(list.Body.String(), `"hasSshSecret":true`) {
		t.Fatalf("list = %s", list.Body)
	}
}

func TestUnknownFieldsAndIDsAreRejected(t *testing.T) {
	h := newTestServer(t)
	if rec := call(h, "POST", "/api/tabs", `{"title":"q","bogus":1}`); rec.Code != 400 {
		t.Fatalf("unknown field: %d", rec.Code)
	}
	if rec := call(h, "PATCH", "/api/tabs/abc", `{}`); rec.Code != 400 {
		t.Fatalf("bad id: %d", rec.Code)
	}
	if rec := call(h, "DELETE", "/api/tabs/999", ""); rec.Code != 404 {
		t.Fatalf("missing tab: %d", rec.Code)
	}
	if rec := call(h, "DELETE", "/api/history/999", ""); rec.Code != 404 {
		t.Fatalf("missing history entry: %d", rec.Code)
	}
	if rec := call(h, "GET", "/api/nope", ""); rec.Code != 404 {
		t.Fatalf("unknown endpoint: %d", rec.Code)
	}
}

func TestSPAFallback(t *testing.T) {
	h := newTestServer(t)
	for path, want := range map[string]string{"/": "<app>", "/some/route": "<app>", "/assets/app.js": "js"} {
		rec := call(h, "GET", path, "")
		if body, _ := io.ReadAll(rec.Body); rec.Code != 200 || string(body) != want {
			t.Fatalf("GET %s = %d %q", path, rec.Code, body)
		}
	}
}

func newTestServer(t *testing.T) http.Handler {
	t.Helper()
	box, _ := secret.New(bytes.Repeat([]byte{3}, 32))
	st, err := store.Open(filepath.Join(t.TempDir(), "data.db"), box)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return New(Config{
		Store:  st,
		Engine: engine.NewManager(),
		Assets: fstest.MapFS{
			"index.html":    {Data: []byte("<app>")},
			"assets/app.js": {Data: []byte("js")},
		},
		Log:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		AllowedOrigins: []string{"http://localhost:5173"},
	})
}

func call(h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Host = "127.0.0.1:4580"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestRunRecordsScriptAsWritten(t *testing.T) {
	h := newTestServer(t)
	// Nothing listens on port 1, so the run fails fast without a database;
	// it is still recorded in the history.
	conn := `{"name":"down","driver":"postgres","host":"127.0.0.1","port":1,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":false}`
	if rec := call(h, "POST", "/api/connections", conn); rec.Code != 201 {
		t.Fatalf("create connection: %d %s", rec.Code, rec.Body)
	}
	call(h, "POST", "/api/tabs", `{"title":"q","connectionId":1}`)

	source := "-- 活跃用户\nselect 1; -- 尾注"
	body, _ := json.Marshal(map[string]any{"statements": []string{"select 1"}, "source": source, "database": ""})
	if rec := call(h, "POST", "/api/tabs/1/run", string(body)); rec.Code != 200 {
		t.Fatalf("run: %d %s", rec.Code, rec.Body)
	}
	if rec := call(h, "POST", "/api/tabs/999/run", string(body)); rec.Code != 404 {
		t.Fatalf("run in a missing tab: %d %s", rec.Code, rec.Body)
	}

	var history []store.HistoryEntry
	json.NewDecoder(call(h, "GET", "/api/history", "").Body).Decode(&history)
	if len(history) != 1 || history[0].SQL != source || history[0].Status != "error" {
		t.Fatalf("history = %+v", history)
	}
}

func TestTabsGoWithTheirConnection(t *testing.T) {
	h := newTestServer(t)
	conn := `{"name":"pg","driver":"postgres","host":"127.0.0.1","port":1,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":false}`
	call(h, "POST", "/api/connections", conn)
	if rec := call(h, "POST", "/api/tabs", `{"title":"q","connectionId":1}`); rec.Code != 201 {
		t.Fatalf("create tab: %d %s", rec.Code, rec.Body)
	}
	if rec := call(h, "POST", "/api/tabs", `{"title":"q","connectionId":2}`); rec.Code != 400 {
		t.Fatalf("tab on a missing connection: %d %s", rec.Code, rec.Body)
	}
	// The connection is fixed for the tab's life; only the database can change.
	if rec := call(h, "PATCH", "/api/tabs/1", `{"connectionId":2}`); rec.Code != 400 {
		t.Fatalf("patch connection: %d %s", rec.Code, rec.Body)
	}
	if rec := call(h, "PATCH", "/api/tabs/1", `{"database":"shop"}`); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"database":"shop"`) {
		t.Fatalf("patch database: %d %s", rec.Code, rec.Body)
	}
	if rec := call(h, "DELETE", "/api/connections/1", ""); rec.Code != 204 {
		t.Fatalf("delete connection: %d %s", rec.Code, rec.Body)
	}
	if rec := call(h, "GET", "/api/tabs", ""); strings.TrimSpace(rec.Body.String()) != "[]" {
		t.Fatalf("tabs after deleting their connection: %s", rec.Body)
	}
}

func TestHistoryTextFallsBackToStatements(t *testing.T) {
	if got := historyText("  ", []string{"select 1", "select 2"}); got != "select 1;\nselect 2" {
		t.Fatalf("historyText = %q", got)
	}
}

func TestExplainRefusesWithoutConnecting(t *testing.T) {
	h := newTestServer(t)
	conn := `{"name":"down","driver":"postgres","host":"127.0.0.1","port":1,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":false}`
	if rec := call(h, "POST", "/api/connections", conn); rec.Code != 201 {
		t.Fatalf("create connection: %d %s", rec.Code, rec.Body)
	}
	call(h, "POST", "/api/tabs", `{"title":"q","connectionId":1}`)

	// Refused before any connection is made (nothing listens on port 1).
	rec := call(h, "POST", "/api/tabs/1/explain", `{"sql":"ANALYZE SELECT 1","database":""}`)
	var out struct{ Plan, Error string }
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || rec.Code != 200 {
		t.Fatalf("explain: %d %s", rec.Code, rec.Body)
	}
	if out.Plan != "" || !strings.Contains(out.Error, "only SELECT") {
		t.Fatalf("explain = %+v", out)
	}
	// Explaining is not running: nothing goes into the history.
	if list := call(h, "GET", "/api/history", ""); strings.TrimSpace(list.Body.String()) != "[]" {
		t.Fatalf("history = %s", list.Body)
	}
}

func TestTransactionsStartEmpty(t *testing.T) {
	h := newTestServer(t)
	rec := call(h, "GET", "/api/transactions", "")
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != "{}" {
		t.Fatalf("transactions: %d %s", rec.Code, rec.Body)
	}
}

func TestEditRefusals(t *testing.T) {
	h := newTestServer(t)
	for _, ro := range []string{"false", "true"} {
		conn := `{"name":"c` + ro + `","driver":"postgres","host":"127.0.0.1","port":1,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":` + ro + `}`
		if rec := call(h, "POST", "/api/connections", conn); rec.Code != 201 {
			t.Fatalf("create connection: %d %s", rec.Code, rec.Body)
		}
	}
	call(h, "POST", "/api/tabs", `{"title":"q","connectionId":1}`)
	call(h, "POST", "/api/tabs", `{"title":"q","connectionId":2}`)

	edit := `{"schema":"public","table":"t","key":["id"],"columns":["id"],"changes":[{"op":"delete","key":["1"]}]}`
	if rec := call(h, "POST", "/api/tabs/2/edit", edit); rec.Code != 409 {
		t.Fatalf("edit on a read-only connection: %d %s", rec.Code, rec.Body)
	}
	// Malformed: a delete without its key, checked before connecting.
	bad := `{"schema":"public","table":"t","key":["id"],"columns":["id"],"changes":[{"op":"delete"}]}`
	if rec := call(h, "POST", "/api/tabs/1/edit", bad); rec.Code != 400 {
		t.Fatalf("malformed edit: %d %s", rec.Code, rec.Body)
	}
	// Connecting fails (nothing listens on port 1): reported, nothing recorded.
	rec := call(h, "POST", "/api/tabs/1/edit", edit)
	var out engine.EditResult
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || rec.Code != 200 || out.Error == nil || out.Failed != -1 {
		t.Fatalf("edit without a database: %d %s", rec.Code, rec.Body)
	}
	if list := call(h, "GET", "/api/history", ""); strings.TrimSpace(list.Body.String()) != "[]" {
		t.Fatalf("history = %s", list.Body)
	}
}
