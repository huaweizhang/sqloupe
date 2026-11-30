package store

import (
	"context"
	"database/sql"
	"time"
)

// historyLimit is how many entries are kept; older ones are pruned on insert.
const historyLimit = 10_000

type HistoryEntry struct {
	ID             int64  `json:"id"`
	ConnectionID   *int64 `json:"connectionId"`
	ConnectionName string `json:"connectionName"`
	SQL            string `json:"sql"`
	Status         string `json:"status"` // ok | error | cancelled | timeout
	Error          string `json:"error"`
	RowCount       int64  `json:"rowCount"`
	// RowCountAtLeast: reading stopped at the row limit, RowCount is a lower bound.
	RowCountAtLeast bool      `json:"rowCountAtLeast,omitempty"`
	DurationMs      float64   `json:"durationMs"`
	StartedAt       time.Time `json:"startedAt"`
}

type HistoryFilter struct {
	ConnectionID int64  // 0 = all connections
	Search       string // substring match on SQL, case-insensitive
	BeforeID     int64  // 0 = newest; otherwise entries older than this id (paging)
	Limit        int
}

func (s *Store) AddHistory(ctx context.Context, e HistoryEntry) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO history (connection_id, connection_name, sql, status, error, row_count, row_count_at_least, duration_ms, started_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			e.ConnectionID, e.ConnectionName, e.SQL, e.Status, e.Error, e.RowCount, e.RowCountAtLeast, e.DurationMs,
			e.StartedAt.UTC().Format(timeLayout))
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `
			DELETE FROM history
			WHERE id <= (SELECT id FROM history ORDER BY id DESC LIMIT 1 OFFSET ?)`, historyLimit)
		return err
	})
}

func (s *Store) ListHistory(ctx context.Context, f HistoryFilter) ([]HistoryEntry, error) {
	if f.Limit <= 0 || f.Limit > 500 {
		f.Limit = 100
	}
	query := `SELECT id, connection_id, connection_name, sql, status, error, row_count, row_count_at_least, duration_ms, started_at
		FROM history WHERE 1 = 1`
	var args []any
	if f.ConnectionID != 0 {
		query += ` AND connection_id = ?`
		args = append(args, f.ConnectionID)
	}
	if f.Search != "" {
		query += ` AND instr(lower(sql), lower(?)) > 0`
		args = append(args, f.Search)
	}
	if f.BeforeID != 0 {
		query += ` AND id < ?`
		args = append(args, f.BeforeID)
	}
	query += ` ORDER BY id DESC LIMIT ?`
	args = append(args, f.Limit)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	list := []HistoryEntry{}
	for rows.Next() {
		var e HistoryEntry
		var started string
		if err := rows.Scan(&e.ID, &e.ConnectionID, &e.ConnectionName, &e.SQL, &e.Status, &e.Error,
			&e.RowCount, &e.RowCountAtLeast, &e.DurationMs, &started); err != nil {
			return nil, err
		}
		e.StartedAt = parseTime(started)
		list = append(list, e)
	}
	return list, rows.Err()
}

func (s *Store) DeleteHistory(ctx context.Context, id int64) error {
	return checkAffected(s.db.ExecContext(ctx, `DELETE FROM history WHERE id = ?`, id))
}

// ClearHistory deletes the history of one connection, or of all with 0.
func (s *Store) ClearHistory(ctx context.Context, connectionID int64) error {
	if connectionID != 0 {
		_, err := s.db.ExecContext(ctx, `DELETE FROM history WHERE connection_id = ?`, connectionID)
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM history`)
	return err
}
