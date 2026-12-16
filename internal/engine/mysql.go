package engine

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/go-mysql-org/go-mysql/client"
	"github.com/go-mysql-org/go-mysql/mysql"
)

// binaryCharset is MySQL's charset id for "binary" (no character set).
const binaryCharset = 63

// mysqlConn uses go-mysql's low-level client: it streams rows and reports the
// affected-row count of every statement, which database/sql cannot do for a
// statement whose kind is not known in advance.
type mysqlConn struct {
	c      *client.Conn
	target Target
	// link reaches the server again, for KILL QUERY.
	link   link
	broken atomic.Bool // set from the kill goroutine too
	// databaseSet records that useDatabase left the connection's default.
	databaseSet bool
}

func connectMySQL(ctx context.Context, t Target) (conn, error) {
	link, err := dialer(ctx, t)
	if err != nil {
		return nil, err
	}
	c, err := dialMySQL(ctx, t, link.dial)
	if err != nil {
		link.release()
		return nil, mysqlError(err)
	}
	if t.ReadOnly {
		if _, err := c.Execute("SET SESSION TRANSACTION READ ONLY"); err != nil {
			c.Close()
			link.release()
			return nil, mysqlError(err)
		}
	}
	return &mysqlConn{c: c, target: t, link: link}, nil
}

// dialMySQL opens a raw connection. "prefer" tries TLS and falls back to
// plain text when the server has no TLS support, like libpq does.
func dialMySQL(ctx context.Context, t Target, dial dialFunc) (*client.Conn, error) {
	c, err := dialMySQLWith(ctx, t, t.TLS, dial)
	if t.TLS == "prefer" && err != nil && strings.Contains(err.Error(), "does not support TLS") {
		c, err = dialMySQLWith(ctx, t, "disable", dial)
	}
	return c, err
}

func dialMySQLWith(ctx context.Context, t Target, tlsMode string, dial dialFunc) (*client.Conn, error) {
	addr := net.JoinHostPort(t.Host, strconv.Itoa(t.Port))
	configure := func(c *client.Conn) error {
		switch tlsMode {
		case "prefer", "require":
			c.UseSSL(true) // encrypted, certificate not verified (like libpq)
		case "verify-full":
			c.UseSSL(false)
		}
		// Without this the server refuses to let procedures return result sets.
		return c.SetCapability(mysql.CLIENT_MULTI_RESULTS)
	}
	ctx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	return client.ConnectWithDialer(ctx, "", addr, t.Username, t.Password, t.Database, client.Dialer(dial), configure)
}

// useDatabase sends COM_INIT_DB, the protocol's form of USE. MySQL cannot
// deselect a database, so "" returns to the connection's own one, if it has one.
func (m *mysqlConn) useDatabase(ctx context.Context, name string) error {
	if name == "" {
		if !m.databaseSet || m.target.Database == "" {
			return nil
		}
		name = m.target.Database
	}
	if err := m.c.UseDB(name); err != nil {
		return m.fail(err)
	}
	m.databaseSet = name != m.target.Database
	return nil
}

func (m *mysqlConn) exec(ctx context.Context, sql string, rowLimit int, stopEarly bool) ([]Result, error) {
	// go-mysql has no context support: cancel by killing the statement from a
	// second connection, then wait for the kill before returning so it can
	// never hit a later statement.
	killed := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(killed)
		m.kill()
	})
	defer func() {
		if !stop() {
			<-killed
		}
	}()

	start := time.Now()
	if isCall(sql) {
		return m.execMulti(sql, rowLimit, start)
	}

	res := Result{}
	var result mysql.Result
	// The early stop kills the statement from another goroutine, like a
	// cancel, and is waited for before returning for the same reason.
	var early chan bool // reports whether the kill went through
	defer func() {
		if early != nil {
			<-early
		}
	}()
	err := m.c.ExecuteSelectStreaming(sql, &result,
		func(row []mysql.FieldValue) error {
			res.RowCount++
			if len(res.Rows) < rowLimit {
				res.Rows = append(res.Rows, mysqlRow(res.Columns, row))
			} else if stopEarly && early == nil {
				early = make(chan bool, 1)
				go func() { early <- m.killQuery() == nil }()
			}
			return nil
		},
		func(r *mysql.Result) error {
			res.Columns = mysqlColumns(r.Fields)
			return nil
		})
	if err != nil && early != nil && isQueryInterrupted(err) && ctx.Err() == nil {
		// Killed by the early stop, not by the user: the rows read are the
		// result. Wait for the kill first so it cannot be confused with
		// anything later.
		if <-early {
			early = nil
			res.Truncated = true
			res.RowCountAtLeast = true
			res.DurationMs = millis(time.Since(start))
			res.Command = fmt.Sprintf("SELECT %d", res.RowCount)
			return []Result{res}, nil
		}
		early = nil
	}
	if err != nil {
		return nil, m.fail(err)
	}
	finishMySQLResult(&res, &result, sql, start)
	return []Result{res}, nil
}

// isQueryInterrupted reports ER_QUERY_INTERRUPTED (1317), what a statement
// stopped by KILL QUERY ends with.
func isQueryInterrupted(err error) bool {
	var myErr *mysql.MyError
	return errors.As(err, &myErr) && myErr.Code == mysql.ER_QUERY_INTERRUPTED
}

// txState: MySQL has no failed state, a transaction survives its errors.
func (m *mysqlConn) txState() TxState {
	if m.c.IsInTransaction() {
		return TxActive
	}
	return TxNone
}

func (m *mysqlConn) autocommit() bool { return m.c.IsAutoCommit() }

// stopsEarly: with autocommit off, the next statement opens a transaction.
func (m *mysqlConn) stopsEarly(sql string) bool {
	return !m.c.IsInTransaction() && m.c.IsAutoCommit() && stopsSafely(sql, "mysql")
}

// execMulti handles CALL, which can return several result sets. Each set is
// buffered by the driver, which is fine for procedure output.
func (m *mysqlConn) execMulti(sql string, rowLimit int, start time.Time) ([]Result, error) {
	results := []Result{}
	var firstErr error
	_, err := m.c.ExecuteMultiple(sql, func(r *mysql.Result, err error) {
		if err != nil {
			firstErr = firstError(firstErr, err)
			return
		}
		res := Result{}
		if r.Resultset != nil && len(r.Fields) > 0 {
			res.Columns = mysqlColumns(r.Fields)
			res.RowCount = int64(len(r.Values))
			for _, row := range r.Values[:min(len(r.Values), rowLimit)] {
				res.Rows = append(res.Rows, mysqlRow(res.Columns, row))
			}
		}
		finishMySQLResult(&res, r, sql, start)
		results = append(results, res)
		start = time.Now()
	})
	if err = firstError(firstErr, err); err != nil {
		return results, m.fail(err)
	}
	return results, nil
}

func finishMySQLResult(res *Result, r *mysql.Result, sql string, start time.Time) {
	res.Truncated = res.RowCount > int64(len(res.Rows))
	res.DurationMs = millis(time.Since(start))
	if len(res.Columns) > 0 {
		res.Command = fmt.Sprintf("SELECT %d", res.RowCount)
		return
	}
	res.AffectedRows = int64(r.AffectedRows)
	res.insertID = r.InsertId
	res.Command = mysqlCommand(sql, res.AffectedRows)
}

// mysqlCommand builds a PostgreSQL-style command tag ("UPDATE 3", "CREATE"),
// which MySQL does not send.
// The first keyword, also inside an executable comment as mysqldump writes
// them: /*!50003 CREATE*/ /*!50003 TRIGGER …
var commandVerb = regexp.MustCompile(`^[\s(]*(?:/\*!\d*\s*)?([A-Za-z]+)`)

func mysqlCommand(sql string, affected int64) string {
	verb := "OK"
	if m := commandVerb.FindStringSubmatch(sql); m != nil {
		verb = strings.ToUpper(m[1])
	}
	switch verb {
	case "INSERT", "REPLACE", "UPDATE", "DELETE":
		return fmt.Sprintf("%s %d", verb, affected)
	}
	return verb
}

// kill runs KILL QUERY for this connection's thread. If that is impossible
// the socket is closed, which also unblocks the waiting read.
func (m *mysqlConn) kill() {
	if err := m.killQuery(); err != nil {
		m.broken.Store(true)
		m.c.Close()
	}
}

// killQuery runs KILL QUERY for this connection's thread from a second one.
func (m *mysqlConn) killQuery() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	killer, err := dialMySQL(ctx, m.target, m.link.dial)
	if err != nil {
		return err
	}
	defer killer.Close()
	_, err = killer.Execute(fmt.Sprintf("KILL QUERY %d", m.c.GetConnectionID()))
	return err
}

// fail records whether err left the connection unusable. Server-reported
// errors (bad SQL, killed query) do not; I/O errors do.
func (m *mysqlConn) fail(err error) error {
	var myErr *mysql.MyError
	if !errors.As(err, &myErr) {
		m.broken.Store(true)
	}
	return mysqlError(err)
}

func (m *mysqlConn) serverVersion() string { return "MySQL " + m.c.GetServerVersion() }

func (m *mysqlConn) alive() bool { return !m.broken.Load() && m.link.up() }

func (m *mysqlConn) close() error {
	defer m.link.release()
	return m.c.Close()
}

func isCall(sql string) bool {
	fields := strings.Fields(sql)
	return len(fields) > 0 && strings.EqualFold(fields[0], "call")
}

func mysqlColumns(fields []*mysql.Field) []Column {
	cols := make([]Column, len(fields))
	for i, f := range fields {
		name, kind := mysqlType(f)
		cols[i] = Column{Name: string(f.Name), Type: name, Kind: kind}
		if len(f.OrgTable) > 0 && len(f.OrgName) > 0 {
			cols[i].Source = &Source{Schema: string(f.Schema), Table: string(f.OrgTable), Column: string(f.OrgName)}
		}
	}
	return cols
}

func mysqlType(f *mysql.Field) (string, Kind) {
	binary := f.Charset == binaryCharset
	unsigned := ""
	if f.Flag&mysql.UNSIGNED_FLAG != 0 {
		unsigned = " unsigned"
	}

	switch f.Type {
	case mysql.MYSQL_TYPE_TINY:
		return "tinyint" + unsigned, KindNumber
	case mysql.MYSQL_TYPE_SHORT:
		return "smallint" + unsigned, KindNumber
	case mysql.MYSQL_TYPE_INT24:
		return "mediumint" + unsigned, KindNumber
	case mysql.MYSQL_TYPE_LONG:
		return "int" + unsigned, KindNumber
	case mysql.MYSQL_TYPE_LONGLONG:
		return "bigint" + unsigned, KindNumber
	case mysql.MYSQL_TYPE_FLOAT:
		return "float", KindNumber
	case mysql.MYSQL_TYPE_DOUBLE:
		return "double", KindNumber
	case mysql.MYSQL_TYPE_DECIMAL, mysql.MYSQL_TYPE_NEWDECIMAL:
		return "decimal", KindNumber
	case mysql.MYSQL_TYPE_YEAR:
		return "year", KindNumber
	case mysql.MYSQL_TYPE_DATE, mysql.MYSQL_TYPE_NEWDATE:
		return "date", KindTime
	case mysql.MYSQL_TYPE_TIME, mysql.MYSQL_TYPE_TIME2:
		return "time", KindTime
	case mysql.MYSQL_TYPE_DATETIME, mysql.MYSQL_TYPE_DATETIME2:
		return "datetime", KindTime
	case mysql.MYSQL_TYPE_TIMESTAMP, mysql.MYSQL_TYPE_TIMESTAMP2:
		return "timestamp", KindTime
	case mysql.MYSQL_TYPE_JSON:
		return "json", KindJSON
	case mysql.MYSQL_TYPE_BIT:
		return "bit", KindBinary
	case mysql.MYSQL_TYPE_GEOMETRY:
		return "geometry", KindBinary
	case mysql.MYSQL_TYPE_VECTOR:
		return "vector", KindBinary
	case mysql.MYSQL_TYPE_VARCHAR, mysql.MYSQL_TYPE_VAR_STRING:
		if binary {
			return "varbinary", KindBinary
		}
		return "varchar", KindText
	case mysql.MYSQL_TYPE_STRING:
		switch {
		case f.Flag&mysql.ENUM_FLAG != 0:
			return "enum", KindText
		case f.Flag&mysql.SET_FLAG != 0:
			return "set", KindText
		case binary:
			return "binary", KindBinary
		}
		return "char", KindText
	case mysql.MYSQL_TYPE_TINY_BLOB, mysql.MYSQL_TYPE_MEDIUM_BLOB, mysql.MYSQL_TYPE_LONG_BLOB, mysql.MYSQL_TYPE_BLOB:
		if binary {
			return "blob", KindBinary
		}
		return "text", KindText
	default:
		return fmt.Sprintf("type:%d", f.Type), KindText
	}
}

func mysqlRow(cols []Column, values []mysql.FieldValue) []*string {
	row := make([]*string, len(values))
	for i := range values {
		row[i] = mysqlValue(cols[i].Kind, &values[i])
	}
	return row
}

func mysqlValue(kind Kind, v *mysql.FieldValue) *string {
	var s string
	switch v.Type {
	case mysql.FieldValueTypeNull:
		return nil
	case mysql.FieldValueTypeUnsigned:
		s = strconv.FormatUint(v.AsUint64(), 10)
	case mysql.FieldValueTypeSigned:
		s = strconv.FormatInt(v.AsInt64(), 10)
	case mysql.FieldValueTypeFloat:
		s = formatFloat(v.AsFloat64())
	case mysql.FieldValueTypeString:
		if kind == KindBinary {
			s = "0x" + hex.EncodeToString(v.AsString())
		} else {
			s = string(v.AsString()) // copies the driver's reused buffer
		}
	}
	return &s
}

// formatFloat prints like JavaScript: plain digits for ordinary magnitudes,
// exponent notation only for very large or very small numbers.
func formatFloat(f float64) string {
	if abs := math.Abs(f); abs != 0 && (abs < 1e-6 || abs >= 1e21) {
		return strconv.FormatFloat(f, 'g', -1, 64)
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}

func mysqlError(err error) error {
	var myErr *mysql.MyError
	if errors.As(err, &myErr) {
		return &Error{Message: myErr.Message, Code: strconv.Itoa(int(myErr.Code))}
	}
	return err
}

func firstError(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}
