package engine

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgconn/ctxwatch"
	"github.com/jackc/pgx/v5/pgtype"
)

const connectTimeout = 10 * time.Second

// pgTypes resolves type OIDs to names. It is only read, so one map is shared.
var pgTypes = pgtype.NewMap()

// postgresConn uses pgconn directly: the simple query protocol returns every
// value as text and reports a command tag for each statement.
type postgresConn struct {
	pg   *pgconn.PgConn
	link link
	// searchPathSet records that useDatabase changed search_path.
	searchPathSet bool
}

func connectPostgres(ctx context.Context, t Target) (conn, error) {
	query := url.Values{
		"sslmode":          {t.TLS},
		"connect_timeout":  {strconv.Itoa(int(connectTimeout.Seconds()))},
		"application_name": {"sqloupe"},
	}
	dsn := url.URL{
		Scheme:   "postgres",
		User:     url.User(t.Username),
		Host:     net.JoinHostPort(t.Host, strconv.Itoa(t.Port)),
		Path:     "/" + t.Database,
		RawQuery: query.Encode(),
	}
	cfg, err := pgconn.ParseConfig(dsn.String())
	if err != nil {
		return nil, err
	}
	cfg.Password = t.Password
	if t.ReadOnly {
		cfg.RuntimeParams["default_transaction_read_only"] = "on"
	}
	// On cancellation ask the server to cancel the statement instead of
	// dropping the socket, so open transactions and session state survive.
	cfg.BuildContextWatcherHandler = func(pg *pgconn.PgConn) ctxwatch.Handler {
		return &pgconn.CancelRequestContextWatcherHandler{Conn: pg, DeadlineDelay: 5 * time.Second}
	}

	link, err := dialer(ctx, t)
	if err != nil {
		return nil, err
	}
	if t.SSH != nil {
		cfg.DialFunc = pgconn.DialFunc(link.dial)
		// The host is resolved where it is dialled: on the SSH server.
		cfg.LookupFunc = func(_ context.Context, host string) ([]string, error) { return []string{host}, nil }
	}

	pg, err := pgconn.ConnectConfig(ctx, cfg)
	if err != nil {
		link.release()
		return nil, postgresError(err)
	}
	return &postgresConn{pg: pg, link: link}, nil
}

// useDatabase puts the schema first on search_path, keeping public after it
// for the functions and types of extensions installed there.
func (c *postgresConn) useDatabase(ctx context.Context, schema string) error {
	// A failed transaction refuses everything but ROLLBACK; skipping here lets
	// that ROLLBACK through, and the next batch sets the path again.
	if c.pg.TxStatus() == 'E' {
		return nil
	}
	var sql string
	switch {
	case schema != "":
		sql = "SET search_path TO " + quotePostgres(schema) + ", public"
	case c.searchPathSet:
		sql = "RESET search_path"
	default:
		return nil
	}
	if _, err := c.pg.Exec(ctx, sql).ReadAll(); err != nil {
		return postgresError(err)
	}
	c.searchPathSet = schema != ""
	return nil
}

func quotePostgres(ident string) string {
	return `"` + strings.ReplaceAll(ident, `"`, `""`) + `"`
}

func (c *postgresConn) exec(ctx context.Context, sql string, rowLimit int, stopEarly bool) ([]Result, error) {
	mrr := c.pg.Exec(ctx, sql)
	results := []Result{}
	start := time.Now()
	stopped := false // a cancel request went out for the early stop

	for mrr.NextResult() {
		rr := mrr.ResultReader()
		res := Result{Columns: postgresColumns(rr.FieldDescriptions())}
		for rr.NextRow() {
			res.RowCount++
			if len(res.Rows) < rowLimit {
				res.Rows = append(res.Rows, textRow(rr.Values()))
			} else if stopEarly && !stopped {
				// A row beyond the limit: enough is known. CancelRequest
				// returns once the server has taken the request, so it lands
				// on this statement, never on the next one; rows already on
				// their way are still read and counted.
				stopped = true
				if c.pg.CancelRequest(ctx) != nil {
					stopped = false // read to the end instead
					stopEarly = false
				}
			}
		}
		tag, err := rr.Close()
		if err != nil && stopped && isQueryCanceled(err) {
			// The statement was cancelled by the early stop, not by the user.
			res.Truncated = true
			res.RowCountAtLeast = true
			res.Command = fmt.Sprintf("SELECT %d", res.RowCount)
			res.DurationMs = millis(time.Since(start))
			results = append(results, res)
			if err := mrr.Close(); err != nil && !isQueryCanceled(err) {
				return results, postgresError(err)
			}
			return results, nil
		}
		if err != nil {
			mrr.Close()
			return results, postgresError(err)
		}
		res.Truncated = res.RowCount > int64(len(res.Rows))
		res.Command = tag.String()
		res.AffectedRows = tag.RowsAffected()
		res.DurationMs = millis(time.Since(start))
		results = append(results, res)
		start = time.Now()
	}
	return results, postgresError(mrr.Close())
}

// isQueryCanceled reports PostgreSQL's query_canceled error (57014).
func isQueryCanceled(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "57014"
}

// txState reads the transaction status of the last ReadyForQuery.
func (c *postgresConn) txState() TxState {
	switch c.pg.TxStatus() {
	case 'T':
		return TxActive
	case 'E':
		return TxFailed
	default:
		return TxNone
	}
}

func (c *postgresConn) stopsEarly(sql string) bool {
	return c.pg.TxStatus() == 'I' && stopsSafely(sql, "postgres")
}

func (c *postgresConn) autocommit() bool { return true }

func (c *postgresConn) serverVersion() string {
	return "PostgreSQL " + c.pg.ParameterStatus("server_version")
}

func (c *postgresConn) alive() bool { return !c.pg.IsClosed() && c.link.up() }

func (c *postgresConn) close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	defer c.link.release()
	return c.pg.Close(ctx)
}

func postgresColumns(fields []pgconn.FieldDescription) []Column {
	if len(fields) == 0 {
		return nil
	}
	cols := make([]Column, len(fields))
	for i, f := range fields {
		name := fmt.Sprintf("oid:%d", f.DataTypeOID)
		if t, ok := pgTypes.TypeForOID(f.DataTypeOID); ok {
			name = t.Name
		}
		cols[i] = Column{Name: f.Name, Type: name, Kind: postgresKind(name)}
		if f.TableOID != 0 && f.TableAttributeNumber > 0 {
			cols[i].Source = &Source{OID: f.TableOID, Attnum: int(f.TableAttributeNumber)}
		}
	}
	return cols
}

func postgresKind(typeName string) Kind {
	switch typeName {
	case "int2", "int4", "int8", "float4", "float8", "numeric", "oid", "xid", "money":
		return KindNumber
	case "bool":
		return KindBool
	case "date", "time", "timetz", "timestamp", "timestamptz", "interval":
		return KindTime
	case "json", "jsonb":
		return KindJSON
	case "bytea":
		return KindBinary
	default:
		return KindText
	}
}

// textRow copies a row of text-format values; pgconn reuses the buffers.
func textRow(values [][]byte) []*string {
	row := make([]*string, len(values))
	for i, v := range values {
		if v != nil {
			s := string(v)
			row[i] = &s
		}
	}
	return row
}

func postgresError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return &Error{
			Message:  pgErr.Message,
			Code:     pgErr.Code,
			Detail:   pgErr.Detail,
			Hint:     pgErr.Hint,
			Position: int(pgErr.Position),
		}
	}
	return err
}
