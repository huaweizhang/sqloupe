package store

import (
	"database/sql"
	"encoding/json"
	"strings"
	"testing"

	"sqloupe/internal/ai"
)

func TestAIConfig(t *testing.T) {
	s, path := openTestStore(t)

	cfg, err := s.GetAIConfig(ctx)
	if err != nil || cfg.Endpoint != ai.DefaultEndpoint || cfg.Model != ai.DefaultModel || cfg.HasKey {
		t.Fatalf("defaults = %+v, %v", cfg, err)
	}

	key := "sk-secret-123"
	cfg, err = s.PutAIConfig(ctx, AIConfigInput{Endpoint: " https://gw.example/ ", Model: "m", APIKey: &key})
	if err != nil || cfg.Endpoint != "https://gw.example" || cfg.Model != "m" || !cfg.HasKey {
		t.Fatalf("put = %+v, %v", cfg, err)
	}
	if got, _ := s.AIKey(ctx); got != key {
		t.Fatalf("AIKey = %q", got)
	}

	// Encrypted at rest.
	db, _ := sql.Open("sqlite", path)
	defer db.Close()
	var raw string
	db.QueryRow(`SELECT group_concat(value) FROM settings`).Scan(&raw)
	if strings.Contains(raw, key) {
		t.Fatal("key stored in clear text")
	}

	// nil keeps the key, "" removes it.
	if cfg, _ = s.PutAIConfig(ctx, AIConfigInput{Model: "m2"}); !cfg.HasKey || cfg.Endpoint != ai.DefaultEndpoint {
		t.Fatalf("keep = %+v", cfg)
	}
	empty := ""
	if cfg, _ = s.PutAIConfig(ctx, AIConfigInput{APIKey: &empty}); cfg.HasKey {
		t.Fatal("key not removed")
	}
	if got, _ := s.AIKey(ctx); got != "" {
		t.Fatalf("AIKey after removal = %q", got)
	}

	for _, bad := range []AIConfigInput{{Endpoint: "ftp://x"}, {Endpoint: "gw.example"}, {ExtraBody: "[1]"}, {ExtraBody: "{"}} {
		if _, err := s.PutAIConfig(ctx, bad); err == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
}

func TestAIMessagesGoWithTheirTab(t *testing.T) {
	s, _ := openTestStore(t)
	c, _ := s.CreateConnection(ctx, pgInput(nil))
	tab, _ := s.CreateTab(ctx, NewTab{Title: "q", ConnectionID: c.ID})
	other, _ := s.CreateTab(ctx, NewTab{Title: "q2", ConnectionID: c.ID})

	shown := "count orders"
	err := s.AddAIMessages(ctx, tab.ID,
		AIMessage{Role: "user", Content: "<editor/>count orders", Display: &shown},
		AIMessage{Role: "assistant", ToolCalls: json.RawMessage(`[{"id":"a","type":"function","function":{"name":"write_sql","arguments":"{}"}}]`)},
		AIMessage{Role: "tool", ToolCallID: "a", Content: "ok"},
	)
	if err != nil {
		t.Fatal(err)
	}
	s.AddAIMessages(ctx, other.ID, AIMessage{Role: "user", Content: "x"})

	msgs, err := s.AIMessages(ctx, tab.ID)
	if err != nil || len(msgs) != 3 {
		t.Fatalf("messages = %+v, %v", msgs, err)
	}
	if *msgs[0].Display != shown || string(msgs[1].ToolCalls) == "" || msgs[1].Display != nil || msgs[2].ToolCallID != "a" {
		t.Fatalf("messages = %+v", msgs)
	}

	if err := s.AddAIMessages(ctx, 9999, AIMessage{Role: "user"}); err != ErrNotFound {
		t.Fatalf("missing tab: %v", err)
	}

	if err := s.DeleteTab(ctx, tab.ID); err != nil {
		t.Fatal(err)
	}
	if msgs, _ := s.AIMessages(ctx, tab.ID); len(msgs) != 0 {
		t.Fatalf("messages after tab delete = %+v", msgs)
	}
	s.ClearAIMessages(ctx, other.ID)
	if msgs, _ := s.AIMessages(ctx, other.ID); len(msgs) != 0 {
		t.Fatal("clear left messages")
	}
}
