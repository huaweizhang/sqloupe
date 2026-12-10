package server

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"sqloupe/internal/engine"
	"sqloupe/internal/store"
)

func TestCrossRun(t *testing.T) {
	h := newTestServer(t)
	conn := `{"name":"down","driver":"postgres","host":"127.0.0.1","port":1,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":false}`
	for range 2 {
		call(h, "POST", "/api/connections", strings.Replace(conn, `"down"`, `"twin"`, 1))
	}
	call(h, "POST", "/api/connections", conn)
	call(h, "POST", "/api/tabs", `{"title":"q","connectionId":3}`)

	run := func(steps []engine.CrossStep) engine.Batch {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"steps": steps, "source": "-- @local\nselect 1"})
		rec := call(h, "POST", "/api/tabs/1/cross-run", string(body))
		if rec.Code != 200 {
			t.Fatalf("cross-run: %d %s", rec.Code, rec.Body)
		}
		var b engine.Batch
		json.NewDecoder(rec.Body).Decode(&b)
		return b
	}

	b := run([]engine.CrossStep{{Alias: "x", SQL: "VALUES (1), (2)"}, {SQL: "SELECT count(*) FROM x"}})
	if b.Status != "ok" || len(b.Results) != 2 || *b.Results[1].Rows[0][0] != "2" {
		t.Fatalf("local steps: %+v", b)
	}

	for name, want := range map[string]string{"nope": "没有叫", "twin": "有 2 个连接"} {
		b = run([]engine.CrossStep{{Connection: name, Alias: "x", SQL: "SELECT 1"}})
		if b.Status != "error" || b.ErrorStatement != 0 || !strings.Contains(b.Error.Message, want) {
			t.Fatalf("connection %q: %+v", name, b.Error)
		}
	}
	// A write is refused before connecting (nothing listens on port 1).
	b = run([]engine.CrossStep{{Connection: "down", Alias: "x", SQL: "DELETE FROM t"}})
	if b.Status != "error" || !strings.Contains(b.Error.Message, "只读") {
		t.Fatalf("write: %+v", b.Error)
	}

	var history []store.HistoryEntry
	json.NewDecoder(call(h, "GET", "/api/history", "").Body).Decode(&history)
	if len(history) != 4 || history[0].SQL != "-- @local\nselect 1" {
		t.Fatalf("history = %+v", history)
	}
}

func TestTabRows(t *testing.T) {
	h := newTestServer(t)
	call(h, "POST", "/api/connections", `{"name":"down","driver":"postgres","host":"127.0.0.1","port":1,"username":"u","password":null,"database":"","tls":"disable","color":"","readOnly":false}`)
	call(h, "POST", "/api/tabs", `{"title":"q","connectionId":1}`)
	body, _ := json.Marshal(map[string]any{
		"steps":  []engine.CrossStep{{SQL: "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) SELECT i FROM n"}},
		"source": "-- @local\nselect …",
	})
	var b engine.Batch
	json.NewDecoder(call(h, "POST", "/api/tabs/1/cross-run", string(body)).Body).Decode(&b)
	if b.RunID == 0 {
		t.Fatalf("no runId: %+v", b)
	}

	rec := call(h, "GET", fmt.Sprintf("/api/tabs/1/rows?run=%d&result=0&offset=10&limit=5", b.RunID), "")
	var page engine.Page
	json.NewDecoder(rec.Body).Decode(&page)
	if rec.Code != 200 || page.From != 10 || page.RowCount != 3000 || len(page.Rows) != 5 || *page.Rows[0][0] != "11" {
		t.Errorf("page: %d %+v", rec.Code, page)
	}
	if rec := call(h, "GET", fmt.Sprintf("/api/tabs/1/rows?run=%d&result=0&offset=0&limit=0", b.RunID+1), ""); rec.Code != 410 {
		t.Errorf("another run's rows: %d %s", rec.Code, rec.Body)
	}
	if rec := call(h, "GET", "/api/tabs/1/rows?run=x&result=0&offset=0&limit=0", ""); rec.Code != 400 {
		t.Errorf("bad run: %d", rec.Code)
	}
}
