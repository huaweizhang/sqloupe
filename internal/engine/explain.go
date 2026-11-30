package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// explainTimeout bounds planning, which can be slow on huge schemas or with
// many partitions; nothing is executed.
const explainTimeout = 10 * time.Second

// maxPlanChars bounds the plan handed back; the model gets to read it.
const maxPlanChars = 20_000

// ErrNotExplainable is returned for SQL that Explain refuses to touch.
type ErrNotExplainable struct{ Reason string }

func (e *ErrNotExplainable) Error() string { return e.Reason }

// explainable are the statements Explain accepts, by first keyword. It adds
// the EXPLAIN itself, so anything else (ANALYZE, a second EXPLAIN, an option
// list) is refused rather than spliced into the command.
var explainable = map[string]map[string]bool{
	"postgres": {"SELECT": true, "WITH": true, "TABLE": true, "VALUES": true, "INSERT": true, "UPDATE": true, "DELETE": true, "MERGE": true},
	// MySQL refuses even a plain EXPLAIN of a write on a read-only
	// connection, which is worth more than explaining writes.
	"mysql": {"SELECT": true, "WITH": true, "TABLE": true},
}

// checkExplainable refuses what could make EXPLAIN execute the statement or
// run another one. The checks are on the server side on purpose: the SQL
// comes from the model, whose input includes table comments and data.
func checkExplainable(driver, sql string) error {
	if driver == "mysql" && (strings.Contains(sql, "/*!") || strings.Contains(sql, "/*M!")) {
		return &ErrNotExplainable{"executable comments (/*! … */) are not allowed"}
	}
	rest, ok := skipComments(sql, driver)
	if !ok {
		return &ErrNotExplainable{"unterminated comment"}
	}
	word := strings.ToUpper(firstWord.FindString(rest))
	if !explainable[driver][word] {
		what := "SELECT, WITH, INSERT, UPDATE, DELETE or MERGE"
		if driver == "mysql" {
			what = "SELECT or WITH … SELECT"
		}
		return &ErrNotExplainable{fmt.Sprintf("only %s can be explained, without EXPLAIN or ANALYZE in front (got %q)", what, firstLine(rest, 40))}
	}
	return nil
}

func firstLine(s string, n int) string {
	s, _, _ = strings.Cut(s, "\n")
	if len(s) > n {
		s = s[:n] + "…"
	}
	return s
}

// Explain shows how the server would run sql, a single statement, in
// database ("" = the connection's default) without running it: plain
// EXPLAIN, never ANALYZE. It uses a short-lived read-only connection of its
// own, so it never waits for, or sees into, a tab's session.
func Explain(ctx context.Context, t Target, database, sql string) (string, error) {
	sql = strings.TrimSpace(sql)
	sql = strings.TrimSpace(strings.TrimSuffix(sql, ";"))
	if err := checkExplainable(t.Driver, sql); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, explainTimeout)
	defer cancel()

	t.ReadOnly = true // a second fence, should anything get through
	c, err := connect(ctx, t)
	if err != nil {
		return "", asError(err)
	}
	defer c.close()
	if err := c.useDatabase(ctx, database); err != nil {
		return "", databaseError(ctx, database, err)
	}

	var plan string
	switch pc := c.(type) {
	case *postgresConn:
		plan, err = pc.explain(ctx, sql)
	case *mysqlConn:
		plan, err = pc.explain(ctx, sql)
	default:
		err = errors.New("unsupported driver")
	}
	if err != nil {
		return "", asError(err)
	}
	if len(plan) > maxPlanChars {
		plan = plan[:maxPlanChars] + "\n…"
	}
	return plan, nil
}

// explain uses the extended protocol, which takes exactly one statement:
// "SELECT 1; DELETE …" is refused by the server instead of run.
func (c *postgresConn) explain(ctx context.Context, sql string) (string, error) {
	timeout := fmt.Sprintf("SET statement_timeout = %d", explainTimeout.Milliseconds())
	if _, err := c.pg.Exec(ctx, timeout).ReadAll(); err != nil {
		return "", postgresError(err)
	}
	res := c.pg.ExecParams(ctx, "EXPLAIN (FORMAT TEXT) "+sql, nil, nil, nil, nil).Read()
	if res.Err != nil {
		return "", postgresError(res.Err)
	}
	lines := make([]string, 0, len(res.Rows))
	for _, row := range res.Rows {
		if len(row) > 0 {
			lines = append(lines, string(row[0]))
		}
	}
	return strings.Join(lines, "\n"), nil
}

// explain relies on the connection not having CLIENT_MULTI_STATEMENTS:
// without it the server refuses a second statement as a syntax error.
func (m *mysqlConn) explain(ctx context.Context, sql string) (string, error) {
	results, err := m.exec(ctx, "EXPLAIN "+sql, 500, false)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	for _, res := range results {
		for i, row := range res.Rows {
			if i > 0 {
				b.WriteString("\n")
			}
			fmt.Fprintf(&b, "%d:", i+1)
			for j, v := range row {
				if v == nil || *v == "" {
					continue
				}
				fmt.Fprintf(&b, " %s=%s", res.Columns[j].Name, *v)
			}
		}
	}
	return b.String(), nil
}
