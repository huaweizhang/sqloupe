package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// Tab is an editor tab whose SQL text is autosaved and restored on restart.
// It belongs to one connection for its whole life.
type Tab struct {
	ID           int64  `json:"id"`
	ConnectionID int64  `json:"connectionId"`
	Title        string `json:"title"`
	Content      string `json:"content"`
	// Database is selected before each run: a database in MySQL, a schema in
	// PostgreSQL. "" leaves the connection's default.
	Database  string    `json:"database"`
	Position  int       `json:"position"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// TabPatch updates only the fields that are set.
type TabPatch struct {
	Title    *string `json:"title"`
	Content  *string `json:"content"`
	Database *string `json:"database"`
}

func (s *Store) ListTabs(ctx context.Context) ([]Tab, error) {
	return s.listTabs(ctx, `SELECT `+tabColumns+` FROM tabs ORDER BY position, id`)
}

// ConnectionTabIDs lists the tabs of a connection, which go when it is deleted.
func (s *Store) ConnectionTabIDs(ctx context.Context, connectionID int64) ([]int64, error) {
	tabs, err := s.listTabs(ctx, `SELECT `+tabColumns+` FROM tabs WHERE connection_id = ?`, connectionID)
	ids := make([]int64, len(tabs))
	for i, t := range tabs {
		ids[i] = t.ID
	}
	return ids, err
}

func (s *Store) listTabs(ctx context.Context, query string, args ...any) ([]Tab, error) {
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	list := []Tab{}
	for rows.Next() {
		t, err := scanTab(rows)
		if err != nil {
			return nil, err
		}
		list = append(list, t)
	}
	return list, rows.Err()
}

// NewTab is what a client sends to open a tab; it is appended after the others.
type NewTab struct {
	ConnectionID int64  `json:"connectionId"`
	Title        string `json:"title"`
	Content      string `json:"content"`
}

func (s *Store) CreateTab(ctx context.Context, t NewTab) (Tab, error) {
	if _, err := s.GetConnection(ctx, t.ConnectionID); errors.Is(err, ErrNotFound) {
		return Tab{}, &ValidationError{Msg: "connection does not exist"}
	} else if err != nil {
		return Tab{}, err
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO tabs (connection_id, title, content, position, updated_at)
		VALUES (?, ?, ?, (SELECT coalesce(max(position), 0) + 1 FROM tabs), ?)`,
		t.ConnectionID, t.Title, t.Content, now())
	if err != nil {
		return Tab{}, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return Tab{}, err
	}
	return s.GetTab(ctx, id)
}

func (s *Store) UpdateTab(ctx context.Context, id int64, p TabPatch) (Tab, error) {
	query := `UPDATE tabs SET updated_at = ?`
	args := []any{now()}
	for _, f := range []struct {
		column string
		value  *string
	}{{"title", p.Title}, {"content", p.Content}, {"database", p.Database}} {
		if f.value != nil {
			query += `, ` + f.column + ` = ?`
			args = append(args, *f.value)
		}
	}
	query += ` WHERE id = ?`
	args = append(args, id)

	if err := checkAffected(s.db.ExecContext(ctx, query, args...)); err != nil {
		return Tab{}, err
	}
	return s.GetTab(ctx, id)
}

func (s *Store) DeleteTab(ctx context.Context, id int64) error {
	return checkAffected(s.db.ExecContext(ctx, `DELETE FROM tabs WHERE id = ?`, id))
}

const tabColumns = `id, connection_id, title, content, database, position, updated_at`

func (s *Store) GetTab(ctx context.Context, id int64) (Tab, error) {
	t, err := scanTab(s.db.QueryRowContext(ctx, `SELECT `+tabColumns+` FROM tabs WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Tab{}, ErrNotFound
	}
	return t, err
}

func scanTab(row scanner) (Tab, error) {
	var t Tab
	var updated string
	err := row.Scan(&t.ID, &t.ConnectionID, &t.Title, &t.Content, &t.Database, &t.Position, &updated)
	t.UpdatedAt = parseTime(updated)
	return t, err
}
