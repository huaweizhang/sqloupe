package store

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestKnowledge(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()
	c, _ := s.CreateConnection(ctx, pgInput(nil))
	other, _ := s.CreateConnection(ctx, pgInput(nil))

	k, err := s.SaveKnowledge(ctx, c.ID, KnowledgeInput{Topic: " 客户银行卡 ", Content: "sales.sa_customer_bank_card"})
	if err != nil || k.ID == 0 || k.Topic != "客户银行卡" {
		t.Fatalf("add: %+v %v", k, err)
	}
	updated, err := s.SaveKnowledge(ctx, c.ID, KnowledgeInput{ID: &k.ID, Topic: "客户银行卡", Content: "按 CUSTOMERNO 关联"})
	if err != nil || updated.Content != "按 CUSTOMERNO 关联" || updated.ID != k.ID {
		t.Fatalf("update: %+v %v", updated, err)
	}
	// Entries belong to their connection.
	if _, err := s.SaveKnowledge(ctx, other.ID, KnowledgeInput{ID: &k.ID, Topic: "x", Content: "y"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("update across connections: %v", err)
	}
	if err := s.DeleteKnowledge(ctx, other.ID, k.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete across connections: %v", err)
	}
	if _, err := s.SaveKnowledge(ctx, 9999, KnowledgeInput{Topic: "x", Content: "y"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing connection: %v", err)
	}
	var invalid *ValidationError
	if _, err := s.SaveKnowledge(ctx, c.ID, KnowledgeInput{Topic: "x", Content: strings.Repeat("长", 8001)}); !errors.As(err, &invalid) {
		t.Fatalf("too long: %v", err)
	}

	list, _ := s.ListKnowledge(ctx, c.ID)
	if len(list) != 1 || list[0].Content != "按 CUSTOMERNO 关联" {
		t.Fatalf("list = %+v", list)
	}
	if err := s.DeleteKnowledge(ctx, c.ID, k.ID); err != nil {
		t.Fatal(err)
	}
	if list, _ := s.ListKnowledge(ctx, c.ID); len(list) != 0 {
		t.Fatalf("after delete = %+v", list)
	}

	// Deleting the connection deletes its knowledge.
	s.SaveKnowledge(ctx, other.ID, KnowledgeInput{Topic: "x", Content: "y"})
	if err := s.DeleteConnection(ctx, other.ID); err != nil {
		t.Fatal(err)
	}
	var n int
	s.db.QueryRow(`SELECT count(*) FROM ai_knowledge`).Scan(&n)
	if n != 0 {
		t.Fatalf("%d entries left after deleting the connection", n)
	}
}
