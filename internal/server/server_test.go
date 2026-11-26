package server

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"db-web/internal/engine"
	"db-web/internal/secret"
	"db-web/internal/store"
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
		{"json post", "127.0.0.1:4580", "http://127.0.0.1:4580", "application/json", "POST", 201},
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
	body := `{"name":"pg","driver":"postgres","host":"127.0.0.1","port":5432,"username":"u","password":"pa55-secret","database":"","tls":"disable","color":"","readOnly":false}`
	rec := call(h, "POST", "/api/connections", body)
	if rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	list := call(h, "GET", "/api/connections", "")
	for _, out := range []string{rec.Body.String(), list.Body.String()} {
		if strings.Contains(out, "pa55-secret") || strings.Contains(out, `"password"`) {
			t.Fatalf("response leaks the password: %s", out)
		}
	}
	if !strings.Contains(list.Body.String(), `"hasPassword":true`) {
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
