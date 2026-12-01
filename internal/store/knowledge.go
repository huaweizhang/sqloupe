package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode/utf8"
)

// Knowledge is one entry of a knowledge base: a topic and what is known
// about it, written by the AI. Entries belong to the base, which one
// connection uses or several share; the functions here take a connection
// and work on the base it uses, whichever of its members that is.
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
		SELECT k.id, k.topic, k.content, k.created_at, k.updated_at
		FROM ai_knowledge k JOIN connections c ON c.knowledge_base_id = k.base_id
		WHERE c.id = ? ORDER BY k.id`, connectionID)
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
		base, err := knowledgeBaseOf(ctx, tx, connectionID)
		if err != nil {
			return err
		}
		ts := now()
		if in.ID != nil {
			res, err := tx.ExecContext(ctx, `
				UPDATE ai_knowledge SET topic = ?, content = ?, updated_at = ?
				WHERE id = ? AND base_id = ?`, in.Topic, in.Content, ts, *in.ID, base)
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
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM ai_knowledge WHERE base_id = ?`,
			base).Scan(&count); err != nil {
			return err
		}
		if count >= maxKnowledge {
			return ErrKnowledgeFull
		}
		res, err := tx.ExecContext(ctx, `
			INSERT INTO ai_knowledge (base_id, topic, content, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?)`, base, in.Topic, in.Content, ts, ts)
		if err != nil {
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
	return checkAffected(s.db.ExecContext(ctx, `
		DELETE FROM ai_knowledge
		WHERE id = ? AND base_id = (SELECT knowledge_base_id FROM connections WHERE id = ?)`, id, connectionID))
}

// knowledgeBaseOf is the knowledge base a connection uses.
func knowledgeBaseOf(ctx context.Context, tx *sql.Tx, connectionID int64) (int64, error) {
	var base int64
	err := tx.QueryRowContext(ctx, `SELECT knowledge_base_id FROM connections WHERE id = ?`, connectionID).Scan(&base)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	return base, err
}

func newKnowledgeBase(ctx context.Context, tx *sql.Tx) (int64, error) {
	res, err := tx.ExecContext(ctx, `INSERT INTO knowledge_bases DEFAULT VALUES`)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// dropUnusedKnowledgeBases deletes the bases no connection uses any more,
// and with them their entries.
func dropUnusedKnowledgeBases(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `
		DELETE FROM knowledge_bases
		WHERE id NOT IN (SELECT knowledge_base_id FROM connections WHERE knowledge_base_id IS NOT NULL)`)
	return err
}

// ShareKnowledge makes connection id use the knowledge base that connection
// with uses, together with every connection already using it. The entries
// id had go along (but for those the other base has word for word): the
// two bases become one, and from then on no member is any different from
// another. A connection that already shares a base
// leaves it first (LeaveKnowledge).
func (s *Store) ShareKnowledge(ctx context.Context, id, with int64) (Connection, error) {
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		mine, err := knowledgeMember(ctx, tx, id)
		if err != nil {
			return err
		}
		theirs, err := knowledgeMember(ctx, tx, with)
		switch {
		case errors.Is(err, ErrNotFound):
			return &ValidationError{Msg: "the connection to share with does not exist", Zh: "要共用的连接不存在"}
		case err != nil:
			return err
		case id == with || mine.base == theirs.base:
			return &ValidationError{Msg: "these connections already use the same knowledge base", Zh: "这两个连接已经在用同一个知识库"}
		case mine.driver != theirs.driver:
			return &ValidationError{Msg: "only connections of the same database type can share a knowledge base", Zh: "只有数据库类型相同的连接才能共用知识库"}
		case mine.members > 1:
			return &ValidationError{Msg: "this connection already shares a knowledge base: leave it first", Zh: "这个连接已经在共用一个知识库，请先退出"}
		}
		// Entries both have word for word, such as the copy a connection took
		// along when it left, are not doubled.
		res, err := tx.ExecContext(ctx, `
			DELETE FROM ai_knowledge WHERE base_id = ?1 AND EXISTS (
				SELECT 1 FROM ai_knowledge t
				WHERE t.base_id = ?2 AND t.topic = ai_knowledge.topic AND t.content = ai_knowledge.content)`,
			mine.base, theirs.base)
		if err != nil {
			return err
		}
		same, _ := res.RowsAffected()
		if mine.entries-int(same)+theirs.entries > maxKnowledge {
			return &ValidationError{
				Msg: "together the two knowledge bases have more than 500 entries: delete some first",
				Zh:  "两个知识库合起来超过 500 条，请先删掉一些",
			}
		}
		for _, q := range []string{
			`UPDATE ai_knowledge SET base_id = ?1 WHERE base_id = ?2`,
			`UPDATE connections SET knowledge_base_id = ?1 WHERE knowledge_base_id = ?2`,
		} {
			if _, err := tx.ExecContext(ctx, q, theirs.base, mine.base); err != nil {
				return err
			}
		}
		return dropUnusedKnowledgeBases(ctx, tx)
	})
	if err != nil {
		return Connection{}, err
	}
	return s.GetConnection(ctx, id)
}

// LeaveKnowledge gives a connection a knowledge base of its own again,
// starting as a copy of the shared one, which the others keep using.
// Nothing changes for a connection that shares with nobody.
func (s *Store) LeaveKnowledge(ctx context.Context, id int64) (Connection, error) {
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		mine, err := knowledgeMember(ctx, tx, id)
		if err != nil || mine.members <= 1 {
			return err
		}
		base, err := newKnowledgeBase(ctx, tx)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO ai_knowledge (base_id, topic, content, created_at, updated_at)
			SELECT ?, topic, content, created_at, updated_at FROM ai_knowledge WHERE base_id = ? ORDER BY id`,
			base, mine.base); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE connections SET knowledge_base_id = ? WHERE id = ?`, base, id)
		return err
	})
	if err != nil {
		return Connection{}, err
	}
	return s.GetConnection(ctx, id)
}

type knowledgeMembership struct {
	driver  string
	base    int64
	members int // connections using the base, this one included
	entries int
}

func knowledgeMember(ctx context.Context, tx *sql.Tx, connectionID int64) (knowledgeMembership, error) {
	var m knowledgeMembership
	err := tx.QueryRowContext(ctx, `
		SELECT c.driver, c.knowledge_base_id,
		       (SELECT count(*) FROM connections WHERE knowledge_base_id = c.knowledge_base_id),
		       (SELECT count(*) FROM ai_knowledge WHERE base_id = c.knowledge_base_id)
		FROM connections c WHERE c.id = ?`, connectionID).Scan(&m.driver, &m.base, &m.members, &m.entries)
	if errors.Is(err, sql.ErrNoRows) {
		return m, ErrNotFound
	}
	return m, err
}
