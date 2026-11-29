package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode/utf8"
)

// Knowledge is one entry of a connection's knowledge base: a topic and what
// is known about it, written by the AI.
type Knowledge struct {
	ID        int64     `json:"id"`
	Topic     string    `json:"topic"`
	Content   string    `json:"content"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// KnowledgeInput adds an entry, or with ID replaces one.
type KnowledgeInput struct {
	ID      *int64 `json:"id"`
	Topic   string `json:"topic"`
	Content string `json:"content"`
}

const (
	maxTopicChars   = 100
	maxContentChars = 8000
	// maxKnowledge bounds a connection's entries; the AI is asked to merge.
	maxKnowledge = 500
)

func (in *KnowledgeInput) Validate() error {
	in.Topic = strings.TrimSpace(in.Topic)
	in.Content = strings.TrimSpace(in.Content)
	switch {
	case in.Topic == "":
		return &ValidationError{Msg: "topic is required"}
	case utf8.RuneCountInString(in.Topic) > maxTopicChars:
		return &ValidationError{Msg: "topic is too long (at most 100 characters)"}
	case in.Content == "":
		return &ValidationError{Msg: "content is required"}
	case utf8.RuneCountInString(in.Content) > maxContentChars:
		return &ValidationError{Msg: "content is too long (at most 8000 characters)"}
	}
	return nil
}

func (s *Store) ListKnowledge(ctx context.Context, connectionID int64) ([]Knowledge, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, topic, content, created_at, updated_at
		FROM ai_knowledge WHERE connection_id = ? ORDER BY id`, connectionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Knowledge{}
	for rows.Next() {
		var k Knowledge
		var created, updated string
		if err := rows.Scan(&k.ID, &k.Topic, &k.Content, &created, &updated); err != nil {
			return nil, err
		}
		k.CreatedAt, k.UpdatedAt = parseTime(created), parseTime(updated)
		list = append(list, k)
	}
	return list, rows.Err()
}

// ErrKnowledgeFull is returned when a connection has maxKnowledge entries.
var ErrKnowledgeFull = &ValidationError{Msg: "the knowledge base is full (500 entries): merge or delete entries first"}

// SaveKnowledge adds an entry, or replaces the one with in.ID.
func (s *Store) SaveKnowledge(ctx context.Context, connectionID int64, in KnowledgeInput) (Knowledge, error) {
	if err := in.Validate(); err != nil {
		return Knowledge{}, err
	}
	var id int64
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		ts := now()
		if in.ID != nil {
			res, err := tx.ExecContext(ctx, `
				UPDATE ai_knowledge SET topic = ?, content = ?, updated_at = ?
				WHERE id = ? AND connection_id = ?`, in.Topic, in.Content, ts, *in.ID, connectionID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n == 0 {
				return ErrNotFound
			}
			id = *in.ID
			return nil
		}
		var count int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM ai_knowledge WHERE connection_id = ?`,
			connectionID).Scan(&count); err != nil {
			return err
		}
		if count >= maxKnowledge {
			return ErrKnowledgeFull
		}
		res, err := tx.ExecContext(ctx, `
			INSERT INTO ai_knowledge (connection_id, topic, content, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?)`, connectionID, in.Topic, in.Content, ts, ts)
		if err != nil {
			if strings.Contains(err.Error(), "FOREIGN KEY") {
				return ErrNotFound
			}
			return err
		}
		id, err = res.LastInsertId()
		return err
	})
	if err != nil {
		return Knowledge{}, err
	}
	var k Knowledge
	var created, updated string
	err = s.db.QueryRowContext(ctx, `SELECT id, topic, content, created_at, updated_at FROM ai_knowledge WHERE id = ?`,
		id).Scan(&k.ID, &k.Topic, &k.Content, &created, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return Knowledge{}, ErrNotFound
	}
	k.CreatedAt, k.UpdatedAt = parseTime(created), parseTime(updated)
	return k, err
}

func (s *Store) DeleteKnowledge(ctx context.Context, connectionID, id int64) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM ai_knowledge WHERE id = ? AND connection_id = ?`, id, connectionID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}
