package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// Tab is an editor tab whose SQL text is autosaved and restored on restart.
type Tab struct {
	ID           int64     `json:"id"`
	Title        string    `json:"title"`
	Content      string    `json:"content"`
	ConnectionID *int64    `json:"connectionId"`
	Position     int       `json:"position"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

// TabPatch updates only the fields that are set.
type TabPatch struct {
	Title        *string `json:"title"`
	Content      *string `json:"content"`
	ConnectionID *int64  `json:"connectionId"` // 0 clears the connection
}

func (s *Store) ListTabs(ctx context.Context) ([]Tab, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+tabColumns+` FROM tabs ORDER BY position, id`)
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

func (s *Store) CreateTab(ctx context.Context, title string, connectionID *int64) (Tab, error) {
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO tabs (title, connection_id, position, updated_at)
		VALUES (?, ?, (SELECT coalesce(max(position), 0) + 1 FROM tabs), ?)`,
		title, connectionID, now())
	if err != nil {
		return Tab{}, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return Tab{}, err
	}
	return s.getTab(ctx, id)
}

func (s *Store) UpdateTab(ctx context.Context, id int64, p TabPatch) (Tab, error) {
	query := `UPDATE tabs SET updated_at = ?`
	args := []any{now()}
	if p.Title != nil {
		query += `, title = ?`
		args = append(args, *p.Title)
	}
	if p.Content != nil {
		query += `, content = ?`
		args = append(args, *p.Content)
	}
	if p.ConnectionID != nil {
		query += `, connection_id = ?`
		args = append(args, nullID(*p.ConnectionID))
	}
	query += ` WHERE id = ?`
	args = append(args, id)

	if err := checkAffected(s.db.ExecContext(ctx, query, args...)); err != nil {
		return Tab{}, err
	}
	return s.getTab(ctx, id)
}

func (s *Store) DeleteTab(ctx context.Context, id int64) error {
	return checkAffected(s.db.ExecContext(ctx, `DELETE FROM tabs WHERE id = ?`, id))
}

const tabColumns = `id, title, content, connection_id, position, updated_at`

func (s *Store) getTab(ctx context.Context, id int64) (Tab, error) {
	t, err := scanTab(s.db.QueryRowContext(ctx, `SELECT `+tabColumns+` FROM tabs WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Tab{}, ErrNotFound
	}
	return t, err
}

func scanTab(row scanner) (Tab, error) {
	var t Tab
	var updated string
	err := row.Scan(&t.ID, &t.Title, &t.Content, &t.ConnectionID, &t.Position, &updated)
	t.UpdatedAt = parseTime(updated)
	return t, err
}

func nullID(id int64) any {
	if id == 0 {
		return nil
	}
	return id
}
