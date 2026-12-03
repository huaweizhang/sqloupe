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

	"golang.org/x/crypto/ssh"
)

// Supported values for Connection.Driver, Connection.TLS and SSHSettings.Auth.
var (
	Drivers  = []string{"postgres", "mysql"}
	TLSModes = []string{"disable", "prefer", "require", "verify-full"}
	SSHAuths = []string{"password", "key", "agent"}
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
	// SSH is the SSH server to reach the database through, when enabled.
	SSH SSHSettings `json:"ssh"`
}

// SSHSettings say how to tunnel to the database. They are kept while
// disabled, so turning the tunnel back on finds them again.
type SSHSettings struct {
	Enabled  bool   `json:"enabled"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username"`
	Auth     string `json:"auth"`    // password | key | agent
	KeyPath  string `json:"keyPath"` // the private key file, for auth "key"
	// HostKey is the server key the user trusts, in authorized_keys format;
	// "" means the one in their known_hosts.
	HostKey string `json:"hostKey"`
}

// Connection is a saved database connection. The password is never part of
// it; use ConnectionPassword when actually connecting.
type Connection struct {
	ID int64 `json:"id"`
	ConnectionSettings
	HasPassword bool `json:"hasPassword"`
	// HasSSHSecret: an SSH password or key passphrase is stored.
	HasSSHSecret bool `json:"hasSshSecret"`
	// KnowledgeBase is the knowledge base the connection uses. Connections
	// with the same one share it, on equal terms; see ShareKnowledge.
	KnowledgeBase int64     `json:"knowledgeBase"`
	CreatedAt     time.Time `json:"createdAt"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

// ConnectionInput is what a client sends to create or update a connection.
// A nil Password keeps the stored one; an empty string removes it. So does
// SSHSecret, the SSH password or key passphrase, for the stored one.
type ConnectionInput struct {
	ConnectionSettings
	Password  *string `json:"password"`
	SSHSecret *string `json:"sshSecret"`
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
	return in.SSH.validate()
}

func (in *SSHSettings) validate() error {
	in.Host = strings.TrimSpace(in.Host)
	in.Username = strings.TrimSpace(in.Username)
	in.KeyPath = strings.TrimSpace(in.KeyPath)
	in.HostKey = strings.TrimSpace(in.HostKey)
	// A client that knows nothing of SSH sends none of it.
	if in.Port == 0 {
		in.Port = 22
	}
	if in.Auth == "" {
		in.Auth = "password"
	}
	switch {
	case !slices.Contains(SSHAuths, in.Auth):
		return &ValidationError{Msg: fmt.Sprintf("ssh.auth must be one of %v", SSHAuths)}
	case in.Port < 1 || in.Port > 65535:
		return &ValidationError{Msg: "SSH port must be between 1 and 65535", Zh: "SSH 端口必须在 1 到 65535 之间"}
	case in.HostKey != "" && !validHostKey(in.HostKey):
		return &ValidationError{Msg: "ssh.hostKey is not a public key in authorized_keys format"}
	case !in.Enabled:
		return nil
	case in.Host == "":
		return &ValidationError{Msg: "SSH host is required", Zh: "请填写 SSH 主机"}
	case in.Username == "":
		return &ValidationError{Msg: "SSH username is required", Zh: "请填写 SSH 用户名"}
	case in.Auth == "key" && in.KeyPath == "":
		return &ValidationError{Msg: "SSH private key file is required", Zh: "请填写 SSH 私钥文件路径"}
	}
	return nil
}

func validHostKey(s string) bool {
	_, _, _, rest, err := ssh.ParseAuthorizedKey([]byte(s))
	return err == nil && len(rest) == 0
}

const connectionColumns = `id, name, driver, host, port, username, database, tls, color, readonly,
	ssh_enabled, ssh_host, ssh_port, ssh_username, ssh_auth, ssh_key_path, ssh_host_key,
	password_enc IS NOT NULL, ssh_secret_enc IS NOT NULL, knowledge_base_id, created_at, updated_at`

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
			INSERT INTO connections (name, driver, host, port, username, database, tls, color, readonly,
				ssh_enabled, ssh_host, ssh_port, ssh_username, ssh_auth, ssh_key_path, ssh_host_key,
				knowledge_base_id, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			in.Name, in.Driver, in.Host, in.Port, in.Username, in.Database, in.TLS, in.Color, in.ReadOnly,
			in.SSH.Enabled, in.SSH.Host, in.SSH.Port, in.SSH.Username, in.SSH.Auth, in.SSH.KeyPath, in.SSH.HostKey,
			base, ts, ts)
		if err != nil {
			return err
		}
		if id, err = res.LastInsertId(); err != nil {
			return err
		}
		// The ciphertext is bound to the row id, so it is written once the id exists.
		if err := s.setPassword(ctx, tx, id, in.Password); err != nil {
			return err
		}
		return s.setSSHSecret(ctx, tx, id, sshSecretFor(in.SSH.Auth, "", in.SSHSecret))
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
		var oldAuth string
		err := tx.QueryRowContext(ctx, `SELECT ssh_auth FROM connections WHERE id = ?`, id).Scan(&oldAuth)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		err = checkAffected(tx.ExecContext(ctx, `
			UPDATE connections
			SET name = ?, driver = ?, host = ?, port = ?, username = ?, database = ?, tls = ?, color = ?, readonly = ?,
				ssh_enabled = ?, ssh_host = ?, ssh_port = ?, ssh_username = ?, ssh_auth = ?, ssh_key_path = ?, ssh_host_key = ?,
				updated_at = ?
			WHERE id = ?`,
			in.Name, in.Driver, in.Host, in.Port, in.Username, in.Database, in.TLS, in.Color, in.ReadOnly,
			in.SSH.Enabled, in.SSH.Host, in.SSH.Port, in.SSH.Username, in.SSH.Auth, in.SSH.KeyPath, in.SSH.HostKey,
			now(), id))
		if err != nil {
			return err
		}
		if err := s.setPassword(ctx, tx, id, in.Password); err != nil {
			return err
		}
		return s.setSSHSecret(ctx, tx, id, sshSecretFor(in.SSH.Auth, oldAuth, in.SSHSecret))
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

// ConnectionSSHSecret decrypts the stored SSH password or key passphrase
// ("" when none is stored).
func (s *Store) ConnectionSSHSecret(ctx context.Context, id int64) (string, error) {
	var sealed []byte
	err := s.db.QueryRowContext(ctx, `SELECT ssh_secret_enc FROM connections WHERE id = ?`, id).Scan(&sealed)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil || sealed == nil {
		return "", err
	}
	plain, err := s.box.Open(sealed, sshSecretLabel(id))
	if err != nil {
		return "", fmt.Errorf("decrypt SSH secret for connection %d: %w", id, err)
	}
	return string(plain), nil
}

// sshSecretFor decides what becomes of the stored SSH secret. A password is
// no passphrase: when the auth method changes, the old secret goes unless a
// new one is given, and the agent needs none at all.
func sshSecretFor(auth, oldAuth string, secret *string) *string {
	none := ""
	switch {
	case auth == "agent":
		return &none
	case secret == nil && oldAuth != auth:
		return &none
	}
	return secret
}

func (s *Store) setSSHSecret(ctx context.Context, tx *sql.Tx, id int64, secret *string) error {
	if secret == nil {
		return nil
	}
	var sealed []byte
	if *secret != "" {
		sealed = s.box.Seal([]byte(*secret), sshSecretLabel(id))
	}
	_, err := tx.ExecContext(ctx, `UPDATE connections SET ssh_secret_enc = ? WHERE id = ?`, sealed, id)
	return err
}

func passwordLabel(id int64) []byte {
	return []byte("connection:" + strconv.FormatInt(id, 10))
}

func sshSecretLabel(id int64) []byte {
	return []byte("connection-ssh:" + strconv.FormatInt(id, 10))
}

type scanner interface{ Scan(dest ...any) error }

func scanConnection(row scanner) (Connection, error) {
	var c Connection
	var created, updated string
	err := row.Scan(&c.ID, &c.Name, &c.Driver, &c.Host, &c.Port, &c.Username, &c.Database,
		&c.TLS, &c.Color, &c.ReadOnly,
		&c.SSH.Enabled, &c.SSH.Host, &c.SSH.Port, &c.SSH.Username, &c.SSH.Auth, &c.SSH.KeyPath, &c.SSH.HostKey,
		&c.HasPassword, &c.HasSSHSecret, &c.KnowledgeBase, &created, &updated)
	c.CreatedAt, c.UpdatedAt = parseTime(created), parseTime(updated)
	return c, err
}
