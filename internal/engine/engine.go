// Package engine talks to the user's databases: it opens connections, runs
// statements and turns driver results into a uniform, display-ready shape.
//
// Every value is returned as text (nil for NULL) so nothing loses precision on
// its way to the browser, and every editor tab owns one pinned connection
// (a Session) so BEGIN, SET and temporary tables behave as they would in psql
// or the mysql CLI.
package engine

import (
	"context"
	"errors"
	"fmt"
)

// Target describes how to reach a database.
type Target struct {
	Driver   string // postgres | mysql
	Host     string
	Port     int
	Username string
	Password string
	Database string
	TLS      string // disable | prefer | require | verify-full
	ReadOnly bool
	// SSH, when set, is the server the database is reached through.
	SSH *SSH
}

// Kind is a coarse value category the UI uses for alignment and styling.
type Kind string

const (
	KindText   Kind = "text"
	KindNumber Kind = "number"
	KindBool   Kind = "bool"
	KindTime   Kind = "time"
	KindJSON   Kind = "json"
	KindBinary Kind = "binary"
)

type Column struct {
	Name string `json:"name"`
	Type string `json:"type"` // database type name, e.g. int8, varchar
	Kind Kind   `json:"kind"`
	// Source is the table column the values come from unchanged, as the
	// server reports it; nil for expressions. The UI edits rows through it.
	Source *Source `json:"source,omitempty"`
}

// Source is where a result column comes from. MySQL names the table and
// column; PostgreSQL gives the table's OID and the column's number, which
// the catalog (Table.OID, TableColumn.Attnum) turns into names.
type Source struct {
	Schema string `json:"schema,omitempty"`
	Table  string `json:"table,omitempty"`
	Column string `json:"column,omitempty"`
	OID    uint32 `json:"oid,omitempty"`
	Attnum int    `json:"attnum,omitempty"`
}

// Result is the outcome of one statement (or one result set of it).
type Result struct {
	Statement int         `json:"statement"`         // index into the submitted statements
	Columns   []Column    `json:"columns,omitempty"` // empty for commands such as UPDATE
	Rows      [][]*string `json:"rows,omitempty"`
	RowCount  int64       `json:"rowCount"`  // rows the server returned; may exceed len(Rows)
	Truncated bool        `json:"truncated"` // Rows holds only the first RowLimit rows
	// RowCountAtLeast is set when reading stopped early, once more rows than
	// the limit had arrived: RowCount is then only a lower bound.
	RowCountAtLeast bool    `json:"rowCountAtLeast,omitempty"`
	Command         string  `json:"command"` // e.g. "UPDATE 3" (postgres) or "OK" (mysql)
	AffectedRows    int64   `json:"affectedRows"`
	DurationMs      float64 `json:"durationMs"`
	// Label names a step of a cross-database run: its alias and connection.
	Label string `json:"label,omitempty"`
	// Batches is how many statements a cross-database step was split into,
	// when more than one.
	Batches int `json:"batches,omitempty"`
	// Rereads is set when the rows beyond those shown were not kept: reading
	// them runs the statement again.
	Rereads bool `json:"rereads,omitempty"`

	// insertID is the AUTO_INCREMENT value an INSERT generated (MySQL), 0 if none.
	insertID uint64
}

// Error is a database error with whatever detail the server provided.
type Error struct {
	Message string `json:"message"`
	Code    string `json:"code,omitempty"` // SQLSTATE (postgres) or error number (mysql)
	Detail  string `json:"detail,omitempty"`
	Hint    string `json:"hint,omitempty"`
	// Position is the 1-based character offset of the error inside the
	// statement, when the server reports one (postgres only).
	Position int `json:"position,omitempty"`
}

func (e *Error) Error() string { return e.Message }

// asError converts any error to *Error, keeping server-provided detail.
func asError(err error) *Error {
	var e *Error
	if errors.As(err, &e) {
		return e
	}
	return &Error{Message: err.Error()}
}

// TxState says whether a session holds an open transaction.
type TxState string

const (
	TxNone   TxState = ""       // no transaction open
	TxActive TxState = "active" // inside BEGIN … COMMIT
	// TxFailed is a PostgreSQL transaction that hit an error: it refuses
	// everything until ROLLBACK.
	TxFailed TxState = "failed"
)

// conn is one live database connection, implemented per driver.
type conn interface {
	// exec runs a single statement and returns its result sets (usually one).
	// Only the first rowLimit rows of each result set are kept; with
	// stopEarly the statement is cancelled once a row beyond them arrives,
	// instead of being read to the end.
	exec(ctx context.Context, sql string, rowLimit int, stopEarly bool) ([]Result, error)
	// txState reports the transaction state after the last statement. It
	// reads driver state, so only the goroutine running statements may call it.
	txState() TxState
	// stopsEarly reports whether sql, the next statement, may stop early: it
	// only reads, and runs outside a transaction without opening one.
	stopsEarly(sql string) bool
	// useDatabase makes unqualified names resolve in name: a database in
	// MySQL, a schema in PostgreSQL. "" goes back to the connection's default
	// if an earlier call changed it.
	useDatabase(ctx context.Context, name string) error
	// autocommit reports whether a statement outside a transaction commits
	// on its own; MySQL can turn that off.
	autocommit() bool
	serverVersion() string
	// alive reports whether the connection can still be used after an error.
	alive() bool
	close() error
}

func connect(ctx context.Context, t Target) (conn, error) {
	switch t.Driver {
	case "postgres":
		return connectPostgres(ctx, t)
	case "mysql":
		return connectMySQL(ctx, t)
	default:
		return nil, fmt.Errorf("unsupported driver %q", t.Driver)
	}
}

// Ping opens a connection, reports the server version and closes it again.
func Ping(ctx context.Context, t Target) (string, error) {
	c, err := connect(ctx, t)
	var hostKey *HostKeyError
	if errors.As(err, &hostKey) {
		return "", hostKey // the caller may offer to trust the key
	}
	if err != nil {
		return "", asError(err)
	}
	defer c.close()
	return c.serverVersion(), nil
}
