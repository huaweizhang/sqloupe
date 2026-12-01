package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Supported values for Connection.Driver and Connection.TLS.
var (
	Drivers  = []string{"postgres", "mysql"}
	TLSModes = []string{"disable", "prefer", "require", "verify-full"}
)

// ConnectionSettings are the user-editable fields of a connection.
type ConnectionSettings struct {
	Name     string `json:"name"`
	Driver   string `json:"driver"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username"`
	Database string `json:"database"`
	TLS      string `json:"tls"`
	Color    string `json:"color"`
	ReadOnly bool   `json:"readOnly"`
}

// Connection is a saved database connection. The password is never part of
// it; use ConnectionPassword when actually connecting.
type Connection struct {
	ID int64 `json:"id"`
	ConnectionSettings
	HasPassword bool `json:"hasPassword"`
	// KnowledgeBase is the knowledge base the connection uses. Connections
	// with the same one share it, on equal terms; see ShareKnowledge.
	KnowledgeBase int64     `json:"knowledgeBase"`
	CreatedAt     time.Time `json:"createdAt"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

// ConnectionInput is what a client sends to create or update a connection.
// A nil Password keeps the stored one; an empty string removes it.
type ConnectionInput struct {
	ConnectionSettings
	Password *string `json:"password"`
}

// ValidationError reports bad client input; the server maps it to HTTP 400.
// ValidationError is bad input, reported to the user. Zh, when set, is the
// message in Chinese; Msg is in English.
type ValidationError struct{ Msg, Zh string }

func (e *ValidationError) Error() string { return e.Msg }

func (in *ConnectionSettings) Validate() error {
	in.Name = strings.TrimSpace(in.Name)
	in.Host = strings.TrimSpace(in.Host)
	switch {
	case in.Name == "":
		return &ValidationError{Msg: "name is required"}
	case !slices.Contains(Drivers, in.Driver):
		return &ValidationError{Msg: fmt.Sprintf("driver must be one of %v", Drivers)}
	case in.Host == "":
		return &ValidationError{Msg: "host is required"}
	case in.Port < 1 || in.Port > 65535:
		return &ValidationError{Msg: "port must be between 1 and 65535"}
	case !slices.Contains(TLSModes, in.TLS):
		return &ValidationError{Msg: fmt.Sprintf("tls must be one of %v", TLSModes)}
	}
	return nil
}

const connectionColumns = `id, name, driver, host, port, username, database, tls, color, readonly,
	password_enc IS NOT NULL, knowledge_base_id, created_at, updated_at`

func (s *Store) ListConnections(ctx context.Context) ([]Connection, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+connectionColumns+` FROM connections ORDER BY name COLLATE NOCASE, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	list := []Connection{}
	for rows.Next() {
		c, err := scanConnection(rows)
		if err != nil {
			return nil, err
		}
		list = append(list, c)
	}
	return list, rows.Err()
}

func (s *Store) GetConnection(ctx context.Context, id int64) (Connection, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+connectionColumns+` FROM connections WHERE id = ?`, id)
	c, err := scanConnection(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Connection{}, ErrNotFound
	}
	return c, err
}

func (s *Store) CreateConnection(ctx context.Context, in ConnectionInput) (Connection, error) {
	if err := in.Validate(); err != nil {
		return Connection{}, err
	}
	var id int64
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		ts := now()
		// Every connection has a knowledge base, at first one of its own.
		base, err := newKnowledgeBase(ctx, tx)
		if err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `
			INSERT INTO connections (name, driver, host, port, username, database, tls, color, readonly, knowledge_base_id, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			in.Name, in.Driver, in.Host, in.Port, in.Username, in.Database, in.TLS, in.Color, in.ReadOnly, base, ts, ts)
		if err != nil {
			return err
		}
		if id, err = res.LastInsertId(); err != nil {
			return err
		}
		// The ciphertext is bound to the row id, so it is written once the id exists.
		return s.setPassword(ctx, tx, id, in.Password)
	})
	if err != nil {
		return Connection{}, err
	}
	return s.GetConnection(ctx, id)
}

func (s *Store) UpdateConnection(ctx context.Context, id int64, in ConnectionInput) (Connection, error) {
	if err := in.Validate(); err != nil {
		return Connection{}, err
	}
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		err := checkAffected(tx.ExecContext(ctx, `
			UPDATE connections
			SET name = ?, driver = ?, host = ?, port = ?, username = ?, database = ?, tls = ?, color = ?, readonly = ?, updated_at = ?
			WHERE id = ?`,
			in.Name, in.Driver, in.Host, in.Port, in.Username, in.Database, in.TLS, in.Color, in.ReadOnly, now(), id))
		if err != nil {
			return err
		}
		return s.setPassword(ctx, tx, id, in.Password)
	})
	if err != nil {
		return Connection{}, err
	}
	return s.GetConnection(ctx, id)
}

// DeleteConnection deletes a connection with its tabs and chats. Its
// knowledge base stays while another connection uses it, and goes with the
// last one.
func (s *Store) DeleteConnection(ctx context.Context, id int64) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		if err := checkAffected(tx.ExecContext(ctx, `DELETE FROM connections WHERE id = ?`, id)); err != nil {
			return err
		}
		return dropUnusedKnowledgeBases(ctx, tx)
	})
}

// ConnectionPassword decrypts the stored password ("" when none is stored).
func (s *Store) ConnectionPassword(ctx context.Context, id int64) (string, error) {
	var sealed []byte
	err := s.db.QueryRowContext(ctx, `SELECT password_enc FROM connections WHERE id = ?`, id).Scan(&sealed)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil || sealed == nil {
		return "", err
	}
	plain, err := s.box.Open(sealed, passwordLabel(id))
	if err != nil {
		return "", fmt.Errorf("decrypt password for connection %d: %w", id, err)
	}
	return string(plain), nil
}

func (s *Store) setPassword(ctx context.Context, tx *sql.Tx, id int64, password *string) error {
	if password == nil {
		return nil
	}
	var sealed []byte
	if *password != "" {
		sealed = s.box.Seal([]byte(*password), passwordLabel(id))
	}
	_, err := tx.ExecContext(ctx, `UPDATE connections SET password_enc = ? WHERE id = ?`, sealed, id)
	return err
}

func passwordLabel(id int64) []byte {
	return []byte("connection:" + strconv.FormatInt(id, 10))
}

type scanner interface{ Scan(dest ...any) error }

func scanConnection(row scanner) (Connection, error) {
	var c Connection
	var created, updated string
	err := row.Scan(&c.ID, &c.Name, &c.Driver, &c.Host, &c.Port, &c.Username, &c.Database,
		&c.TLS, &c.Color, &c.ReadOnly, &c.HasPassword, &c.KnowledgeBase, &created, &updated)
	c.CreatedAt, c.UpdatedAt = parseTime(created), parseTime(updated)
	return c, err
}
