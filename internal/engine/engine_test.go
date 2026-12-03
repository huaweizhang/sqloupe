package engine

// Integration tests against real servers. They run only when the matching
// environment variable is set, e.g.
//
//	SQLOUPE_TEST_POSTGRES=postgres://postgres:pw@127.0.0.1:5432/postgres
//	SQLOUPE_TEST_MYSQL=mysql://root:pw@127.0.0.1:3306/test

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// dialect holds the SQL that differs between servers.
type dialect struct {
	env        string
	sleep      string // a statement that takes ~30s
	series     string // returns 5000 rows
	slowRows   string // returns many rows, slowly: reading them all takes minutes
	values     string // one row: big int, decimal, timestamp, binary, json, null, empty string
	wantValues []*string
	createTemp string
	// counts statements started by sleep that are still running on the server
	runningSleeps string
	// a schema (PostgreSQL) or database (MySQL), and how to leave it by hand
	createSchema, dropSchema, leaveSchema string
}

var dialects = map[string]dialect{
	"postgres": {
		env:    "SQLOUPE_TEST_POSTGRES",
		sleep:  "SELECT pg_sleep(30)",
		series: "SELECT g FROM generate_series(1, 5000) g",
		// A row every 10ms: 30000 rows would take 5 minutes. Rows are wide so
		// that the server's send buffer fills, and sends, after a few of them.
		slowRows: "SELECT g, repeat('x', 1000), pg_sleep(0.01) FROM generate_series(1, 30000) g",
		values: `SELECT 9007199254740993::int8, 12345678901234567890.123456789::numeric,
			'2024-02-29 13:45:00+00'::timestamptz, '\xdeadbeef'::bytea, '{"a": [1, 2]}'::jsonb, NULL, ''`,
		wantValues: strs("9007199254740993", "12345678901234567890.123456789",
			"2024-02-29 13:45:00+00", `\xdeadbeef`, `{"a": [1, 2]}`, nil, ""),
		createTemp:    "CREATE TEMP TABLE t (id int)",
		runningSleeps: "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT pg_sleep%'",
		createSchema:  "CREATE SCHEMA IF NOT EXISTS ",
		dropSchema:    "DROP SCHEMA IF EXISTS %s CASCADE",
		leaveSchema:   "SET search_path TO public",
	},
	"mysql": {
		env:      "SQLOUPE_TEST_MYSQL",
		sleep:    "SELECT SLEEP(30)",
		series:   "WITH RECURSIVE s (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 5000) SELECT /*+ SET_VAR(cte_max_recursion_depth = 10000) */ n FROM s",
		slowRows: "WITH RECURSIVE s (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 30000) SELECT /*+ SET_VAR(cte_max_recursion_depth = 40000) */ n, REPEAT('x', 1000), SLEEP(0.01) FROM s",
		values: `SELECT CAST(9007199254740993 AS SIGNED), CAST('12345678901234567890.123456789' AS DECIMAL(40, 9)),
			CAST('2024-02-29 13:45:00' AS DATETIME), X'DEADBEEF', JSON_OBJECT('a', JSON_ARRAY(1, 2)), NULL, ''`,
		wantValues: strs("9007199254740993", "12345678901234567890.123456789",
			"2024-02-29 13:45:00", "0xdeadbeef", `{"a": [1, 2]}`, nil, ""),
		createTemp:    "CREATE TEMPORARY TABLE t (id int)",
		runningSleeps: "SELECT count(*) FROM information_schema.processlist WHERE info LIKE 'SELECT SLEEP%'",
		createSchema:  "CREATE DATABASE IF NOT EXISTS ",
		dropSchema:    "DROP DATABASE IF EXISTS %s",
		leaveSchema:   "USE test",
	},
}

func TestValuesKeepPrecision(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		b := r.ok(d.values)
		got := b.Results[0].Rows[0]
		for i, want := range d.wantValues {
			if !sameValue(got[i], want) {
				t.Errorf("column %d (%s) = %s, want %s", i, b.Results[0].Columns[i].Type, show(got[i]), show(want))
			}
		}
		if kind := b.Results[0].Columns[3].Kind; kind != KindBinary {
			t.Errorf("binary column kind = %s", kind)
		}
	})
}

func TestCommandsReportAffectedRows(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		b := r.ok(d.createTemp, "INSERT INTO t VALUES (1), (2), (3)", "UPDATE t SET id = id + 10 WHERE id > 1", "SELECT * FROM t ORDER BY id")
		if len(b.Results) != 4 {
			t.Fatalf("got %d results", len(b.Results))
		}
		if got := b.Results[2].AffectedRows; got != 2 {
			t.Errorf("UPDATE affected %d rows, want 2", got)
		}
		if res := b.Results[3]; res.RowCount != 3 || *res.Rows[2][0] != "13" || res.Statement != 3 {
			t.Errorf("SELECT result = %+v", res)
		}
	})
}

func TestRowLimitTruncates(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		r.rowLimit = 100
		// Inside a transaction a cancel would abort it, so everything is read.
		b := r.ok("BEGIN", d.series, "ROLLBACK")
		res := b.Results[1]
		if len(res.Rows) != 100 || res.RowCount != 5000 || !res.Truncated || res.RowCountAtLeast {
			t.Fatalf("in a transaction: rows=%d rowCount=%d truncated=%v atLeast=%v",
				len(res.Rows), res.RowCount, res.Truncated, res.RowCountAtLeast)
		}
	})
}

func TestRowLimitStopsEarly(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		r.rowLimit = 100
		start := time.Now()
		b := r.ok(d.slowRows, "SELECT 7")
		res := b.Results[0]
		if len(res.Rows) != 100 || !res.Truncated || !res.RowCountAtLeast || res.RowCount < 101 {
			t.Fatalf("rows=%d rowCount=%d truncated=%v atLeast=%v",
				len(res.Rows), res.RowCount, res.Truncated, res.RowCountAtLeast)
		}
		if elapsed := time.Since(start); elapsed > 10*time.Second {
			t.Fatalf("early stop took %s", elapsed)
		}
		if got := *b.Results[1].Rows[0][0]; got != "7" {
			t.Fatalf("statement after the early stop = %s", got)
		}
		if b.Transaction != TxNone {
			t.Fatalf("transaction = %q after the early stop", b.Transaction)
		}
	})
}

// The early stop's cancel must land on its own statement, never on the one
// after it, also when the statement finished before the cancel arrived.
func TestEarlyStopNeverHitsTheNextStatement(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		r.rowLimit = 100
		for i := 0; i < 40; i++ {
			b := r.run(d.series, "SELECT 1", d.series, "SELECT 2")
			if b.Status != StatusOK {
				t.Fatalf("round %d: %s at statement %d: %+v", i, b.Status, b.ErrorStatement, b.Error)
			}
		}
	})
}

func TestEarlyStopOnlyForReads(t *testing.T) {
	cases := map[string]bool{
		"SELECT * FROM t":                      true,
		"  -- note\n/* block */ select 1":      true,
		"WITH a AS (SELECT 1) SELECT * FROM a": true,
		"TABLE t":                              true,
		"SHOW TABLES":                          true,
		"WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d": false,
		"INSERT INTO t SELECT * FROM u RETURNING id":            false,
		"UPDATE t SET a = 1 RETURNING *":                        false,
		"SELECT * FROM t FOR UPDATE":                            false,
		"SELECT a INTO new_t FROM t":                            false,
		"CALL p()":                                              false,
		"EXPLAIN ANALYZE DELETE FROM t":                         false,
		"FETCH ALL FROM c":                                      false,
		"/* unterminated SELECT":                                false,
		"SELECT * FROM t; DROP TABLE t":                         false,
		"SELECT * FROM t;":                                      true,
	}
	for sql, want := range cases {
		for _, driver := range []string{"postgres", "mysql"} {
			if got := stopsSafely(sql, driver); got != want {
				t.Errorf("%s %q: stopsSafely = %v, want %v", driver, sql, got, want)
			}
		}
	}
	if stopsSafely("/*!50000 SELECT */ 1", "mysql") {
		t.Error("an executable comment counts as safe")
	}
	if !stopsSafely("# hash comment\nSELECT 1", "mysql") {
		t.Error("a MySQL # comment is not skipped")
	}
}

func TestTransactionState(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		if b := r.ok("SELECT 1"); b.Transaction != TxNone {
			t.Fatalf("outside a transaction: %q", b.Transaction)
		}
		if b := r.ok("BEGIN"); b.Transaction != TxActive || r.session.TxState() != TxActive {
			t.Fatalf("after BEGIN: %q / %q", b.Transaction, r.session.TxState())
		}
		b := r.run("SELEC oops")
		want := TxActive // MySQL keeps the transaction going
		if d.env == "SQLOUPE_TEST_POSTGRES" {
			want = TxFailed
		}
		if b.Transaction != want {
			t.Fatalf("after an error in the transaction: %q, want %q", b.Transaction, want)
		}
		if b := r.ok("ROLLBACK"); b.Transaction != TxNone {
			t.Fatalf("after ROLLBACK: %q", b.Transaction)
		}

		// Closing the connection ends the transaction.
		m := NewManager()
		r.session = m.Session(5)
		r.ok("BEGIN")
		if got := m.Transactions(); got[5] != TxActive {
			t.Fatalf("Transactions() = %v", got)
		}
		m.Disconnect(1)
		if got := m.Transactions(); len(got) != 0 {
			t.Fatalf("Transactions() after Disconnect = %v", got)
		}
	})
}

func TestExplain(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		ctx := context.Background()
		plan, err := Explain(ctx, r.target, "", "SELECT 1 + 1;")
		if err != nil || plan == "" {
			t.Fatalf("Explain = %q, %v", plan, err)
		}

		// Nothing that runs the statement, or another one, gets through.
		r.ok("CREATE TABLE IF NOT EXISTS sqloupe_explain (id int)", "DELETE FROM sqloupe_explain", "INSERT INTO sqloupe_explain VALUES (1)")
		t.Cleanup(func() { r.run("DROP TABLE IF EXISTS sqloupe_explain") })
		for _, sql := range []string{
			"ANALYZE SELECT 1",
			"(ANALYZE) DELETE FROM sqloupe_explain",
			"ANALYZE DELETE FROM sqloupe_explain",
			"SELECT 1; DELETE FROM sqloupe_explain",
			"DELETE FROM sqloupe_explain; SELECT 1",
			"EXPLAIN ANALYZE DELETE FROM sqloupe_explain",
			"DROP TABLE sqloupe_explain",
		} {
			if _, err := Explain(ctx, r.target, "", sql); err == nil {
				t.Errorf("Explain(%q) succeeded", sql)
			}
		}
		if d.env == "SQLOUPE_TEST_MYSQL" {
			// An executable comment would turn the EXPLAIN into EXPLAIN ANALYZE.
			sql := "/*!80018 ANALYZE */ SELECT * FROM sqloupe_explain"
			if _, err := Explain(ctx, r.target, "", sql); err == nil {
				t.Errorf("Explain(%q) succeeded", sql)
			}
		}
		// A plain EXPLAIN plans without running anything. The connection is
		// read-only, which MySQL also applies to EXPLAIN of a write.
		writes := map[string]bool{"SQLOUPE_TEST_POSTGRES": true}[d.env]
		if _, err := Explain(ctx, r.target, "", "DELETE FROM sqloupe_explain"); (err == nil) != writes {
			t.Errorf("Explain(DELETE) = %v", err)
		}
		if _, err := Explain(ctx, r.target, "", "SELECT * FROM sqloupe_explain WHERE id = 1"); err != nil {
			t.Errorf("Explain(SELECT) = %v", err)
		}
		if n := *r.ok("SELECT count(*) FROM sqloupe_explain").Results[0].Rows[0][0]; n != "1" {
			t.Fatalf("%s rows left: something was executed", n)
		}
	})
}

func TestCheckExplainable(t *testing.T) {
	for _, sql := range []string{"ANALYZE SELECT 1", "(ANALYZE) SELECT 1", "EXPLAIN SELECT 1", "DROP TABLE t", "/* x"} {
		if checkExplainable("postgres", sql) == nil {
			t.Errorf("postgres accepts %q", sql)
		}
	}
	for _, sql := range []string{"/*!80018 ANALYZE */ SELECT 1", "SELECT /*M! 1 */ 1", "DESC t"} {
		if checkExplainable("mysql", sql) == nil {
			t.Errorf("mysql accepts %q", sql)
		}
	}
	for _, sql := range []string{"-- why\nSELECT 1", "with a as (select 1) select * from a", "UPDATE t SET a = 1"} {
		if err := checkExplainable("postgres", sql); err != nil {
			t.Errorf("postgres refuses %q: %v", sql, err)
		}
	}
}

func TestErrorStopsBatch(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		b := r.run("SELECT 1", "SELEC oops", "SELECT 2")
		if b.Status != StatusError || b.ErrorStatement != 1 || len(b.Results) != 1 {
			t.Fatalf("batch = %+v", b)
		}
		if b.Error.Code == "" || b.Error.Message == "" {
			t.Errorf("error lacks detail: %+v", b.Error)
		}
		if d.env == "SQLOUPE_TEST_POSTGRES" && b.Error.Position != 1 {
			t.Errorf("postgres error position = %d, want 1", b.Error.Position)
		}
	})
}

func TestSessionKeepsState(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		r.ok(d.createTemp)
		r.ok("BEGIN", "INSERT INTO t VALUES (42)")
		r.ok("ROLLBACK")
		if res := r.ok("SELECT count(*) FROM t").Results[0]; *res.Rows[0][0] != "0" {
			t.Fatalf("count after rollback = %s; transaction did not span runs", *res.Rows[0][0])
		}
	})
}

func TestCancelStopsServerQuery(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		r.ok("SELECT 1") // open the connection first
		time.AfterFunc(300*time.Millisecond, func() { r.session.Cancel() })

		start := time.Now()
		b := r.run(d.sleep)
		if b.Status != StatusCancelled {
			t.Fatalf("status = %s, error = %+v", b.Status, b.Error)
		}
		if elapsed := time.Since(start); elapsed > 5*time.Second {
			t.Fatalf("cancel took %s", elapsed)
		}
		// The same connection must still work afterwards.
		if res := r.ok("SELECT 7").Results[0]; *res.Rows[0][0] != "7" {
			t.Fatal("session unusable after cancel")
		}
		// And the server must really have stopped the statement.
		observer := &runner{t: t, target: r.target, session: &Session{}, rowLimit: 10}
		defer observer.session.reset(true)
		if n := *observer.ok(d.runningSleeps).Results[0].Rows[0][0]; n != "0" {
			t.Fatalf("%s sleep statements still running on the server", n)
		}
	})
}

// A dropped tunnel is noticed before the next run, which reconnects instead
// of failing on a dead stream.
func TestReconnectsAfterTunnelDrops(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		if r.ssh == nil {
			t.Skip("no tunnel")
		}
		r.ok("SELECT 1")
		alive := func() bool {
			r.session.mu.Lock()
			defer r.session.mu.Unlock()
			return r.session.conn != nil && r.session.conn.alive()
		}
		r.ssh.drop()
		deadline := time.Now().Add(5 * time.Second)
		for alive() {
			if time.Now().After(deadline) {
				t.Fatal("the session did not notice the tunnel drop")
			}
			time.Sleep(10 * time.Millisecond)
		}
		if res := r.ok("SELECT 7").Results[0]; *res.Rows[0][0] != "7" {
			t.Fatal("no result after reconnecting")
		}
		if conns, _ := r.ssh.stats(); conns != 2 {
			t.Fatalf("SSH connections = %d, want 2", conns)
		}
	})
}

func TestTimeout(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		r.timeout = 300 * time.Millisecond
		if b := r.run(d.sleep); b.Status != StatusTimeout {
			t.Fatalf("status = %s, error = %+v", b.Status, b.Error)
		}
	})
}

func TestReadOnlyRejectsWrites(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		r.target.ReadOnly = true
		if b := r.run("CREATE TABLE sqloupe_should_fail (id int)"); b.Status != StatusError {
			t.Fatalf("write succeeded on a read-only connection: %+v", b)
		}
	})
}

func TestPing(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		version, err := Ping(context.Background(), r.target)
		if err != nil || version == "" {
			t.Fatalf("Ping = %q, %v", version, err)
		}
		r.target.Password = "wrong"
		if _, err := Ping(context.Background(), r.target); err == nil {
			t.Fatal("Ping succeeded with a wrong password")
		}
	})
}

// --- helpers ---

type runner struct {
	t        *testing.T
	target   Target
	session  *Session
	rowLimit int
	timeout  time.Duration
	database string
	ssh      *sshServer // the tunnel's server, when there is one
}

func (r *runner) run(stmts ...string) Batch {
	r.t.Helper()
	b, err := r.session.Run(context.Background(), Request{
		ConnectionID: 1,
		Target:       func(context.Context) (Target, error) { return r.target, nil },
		Database:     r.database,
		Statements:   stmts,
		RowLimit:     r.rowLimit,
		Timeout:      r.timeout,
	})
	if err != nil {
		r.t.Fatal(err)
	}
	return b
}

func (r *runner) ok(stmts ...string) Batch {
	r.t.Helper()
	b := r.run(stmts...)
	if b.Status != StatusOK {
		r.t.Fatalf("%v: %s %+v", stmts, b.Status, b.Error)
	}
	return b
}

// forEachDriver runs test against each server, directly and again through
// an SSH tunnel, which cancel requests and KILL QUERY must go through too.
func forEachDriver(t *testing.T, test func(*testing.T, dialect, *runner)) {
	for driver, d := range dialects {
		for _, via := range []string{"direct", "ssh"} {
			t.Run(driver+"/"+via, func(t *testing.T) {
				raw := os.Getenv(d.env)
				if raw == "" {
					t.Skipf("%s not set", d.env)
				}
				r := &runner{t: t, target: parseTarget(t, driver, raw), session: &Session{}, rowLimit: 1000}
				if via == "ssh" {
					noRealSSH(t)
					r.ssh = startSSHServer(t)
					r.target.SSH = r.ssh.via()
				}
				t.Cleanup(func() { r.session.reset(true) })
				test(t, d, r)
			})
		}
	}
}

func parseTarget(t *testing.T, driver, raw string) Target {
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	port, _ := strconv.Atoi(u.Port())
	password, _ := u.User.Password()
	return Target{
		Driver: driver, Host: u.Hostname(), Port: port, Username: u.User.Username(),
		Password: password, Database: strings.TrimPrefix(u.Path, "/"), TLS: "prefer",
	}
}

func strs(values ...any) []*string {
	out := make([]*string, len(values))
	for i, v := range values {
		if s, ok := v.(string); ok {
			out[i] = &s
		}
	}
	return out
}

func sameValue(a, b *string) bool {
	return (a == nil) == (b == nil) && (a == nil || *a == *b)
}

func show(s *string) string {
	if s == nil {
		return "NULL"
	}
	return strconv.Quote(*s)
}

func TestMySQLCommand(t *testing.T) {
	cases := map[string]string{
		"update t set a = 1":                   "UPDATE 3",
		"  insert into t values ":              "INSERT 3",
		"create table t (id int)":              "CREATE",
		"set @x = 1":                           "SET",
		"(select 1)":                           "SELECT",
		"/*!50003 CREATE*/ /*!50003 TRIGGER t": "CREATE",
		"/*!40101 SET NAMES utf8 */":           "SET",
		"":                                     "OK",
	}
	for sql, want := range cases {
		if got := mysqlCommand(sql, 3); got != want {
			t.Errorf("mysqlCommand(%q) = %q, want %q", sql, got, want)
		}
	}
}

func TestMySQLCallReturnsEveryResultSet(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		if d.env != "SQLOUPE_TEST_MYSQL" {
			t.Skip("CALL with multiple result sets is MySQL-specific")
		}
		r.ok("DROP PROCEDURE IF EXISTS sqloupe_two_sets",
			"CREATE PROCEDURE sqloupe_two_sets() BEGIN SELECT 1 AS a; SELECT 'x' AS b, 2 AS c; END")
		t.Cleanup(func() { r.run("DROP PROCEDURE IF EXISTS sqloupe_two_sets") })

		b := r.ok("CALL sqloupe_two_sets()")
		var sets []Result
		for _, res := range b.Results {
			if len(res.Columns) > 0 {
				sets = append(sets, res)
			}
		}
		if len(sets) != 2 || *sets[0].Rows[0][0] != "1" || *sets[1].Rows[0][1] != "2" {
			t.Fatalf("CALL results = %+v", b.Results)
		}
		// The protocol must be back in sync for the next statement.
		if res := r.ok("SELECT 3").Results[0]; *res.Rows[0][0] != "3" {
			t.Fatalf("statement after CALL returned %+v", res)
		}
	})
}

func TestGroupCatalog(t *testing.T) {
	row := func(v ...string) []*string { return strs(anySlice(v)...) }
	schemas := groupCatalog([][]*string{
		row("public", "orders", "table", "id", "bigint", "t", "t", " 订单号 ", "订单"),
		row("public", "orders", "table", "note", "text", "f", "f", "", "订单"),
		row("public", "v_orders", "view", "id", "bigint", "f", "f"),
		row("sales", "items", "table", "sku", "varchar(32)", "1", "0"),
	})
	if len(schemas) != 2 || len(schemas[0].Tables) != 2 || len(schemas[0].Tables[0].Columns) != 2 {
		t.Fatalf("schemas = %+v", schemas)
	}
	id := schemas[0].Tables[0].Columns[0]
	if !id.NotNull || !id.PrimaryKey || schemas[0].Tables[1].Kind != "view" || !schemas[1].Tables[0].Columns[0].NotNull {
		t.Fatalf("flags lost: %+v", schemas)
	}
	if id.Comment != "订单号" || schemas[0].Tables[0].Comment != "订单" || schemas[1].Tables[0].Comment != "" {
		t.Fatalf("comments = %+v", schemas)
	}

	addIndexes(schemas, [][]*string{
		row("public", "orders", "orders_pkey", "t", "id"),
		row("public", "orders", "orders_x", "f", "id"),
		{strs("public")[0], strs("orders")[0], strs("orders_x")[0], strs("f")[0], nil}, // an expression
		row("public", "orders", "orders_note", "f", "note"),
		row("gone", "t", "t_pkey", "t", "id"),
	})
	ix := schemas[0].Tables[0].Indexes
	if len(ix) != 3 || !ix[0].Unique || ix[1].Unique || len(ix[1].Columns) != 1 || ix[2].Columns[0] != "note" {
		t.Fatalf("indexes = %+v", ix)
	}
	addForeignKeys(schemas, [][]*string{
		row("sales", "items", "items_fk", "sku", "public", "orders", "id"),
		row("sales", "items", "items_fk", "sku2", "public", "orders", "id2"),
	})
	fk := schemas[1].Tables[0].ForeignKeys
	if len(fk) != 1 || fk[0].RefTable != "orders" || len(fk[0].Columns) != 2 || fk[0].RefColumns[1] != "id2" {
		t.Fatalf("foreign keys = %+v", fk)
	}
}

func TestUseDatabase(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		r.ok(fmt.Sprintf(d.dropSchema, "sqloupe_use"), d.createSchema+"sqloupe_use",
			"CREATE TABLE sqloupe_use.sqloupe_u (x int)", "INSERT INTO sqloupe_use.sqloupe_u VALUES (7)")
		t.Cleanup(func() { r.database = ""; r.run(fmt.Sprintf(d.dropSchema, "sqloupe_use")) })
		value := func(b Batch) string { return *b.Results[len(b.Results)-1].Rows[0][0] }

		r.database = "sqloupe_use"
		if got := value(r.ok("SELECT x FROM sqloupe_u")); got != "7" {
			t.Fatalf("x = %s", got)
		}
		// A switch left behind by the script itself is undone on the next run.
		r.ok(d.leaveSchema)
		r.ok("SELECT x FROM sqloupe_u")

		// A failed transaction must still accept ROLLBACK.
		if b := r.run("BEGIN", "SELECT * FROM sqloupe_no_such_table"); b.Status != StatusError || b.ErrorStatement != 1 {
			t.Fatalf("missing table = %s %+v", b.Status, b.Error)
		}
		r.ok("ROLLBACK")
		r.ok("SELECT x FROM sqloupe_u")

		// Back to the default, where the table is not visible unqualified.
		r.database = ""
		if b := r.run("SELECT x FROM sqloupe_u"); b.Status != StatusError {
			t.Fatalf("unqualified table found after leaving the schema: %+v", b)
		}

		if d.env == "SQLOUPE_TEST_MYSQL" {
			r.database = "sqloupe_missing"
			b := r.run("SELECT 1")
			if b.Status != StatusError || b.ErrorStatement != -1 || !strings.Contains(b.Error.Message, "sqloupe_missing") {
				t.Fatalf("missing database: %s %d %+v", b.Status, b.ErrorStatement, b.Error)
			}
		}
	})
}

func TestLoadCatalog(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		comments := []string{
			"COMMENT ON TABLE sqloupe_cat IS '客户'",
			"COMMENT ON COLUMN sqloupe_cat.name IS '户名'",
		}
		if d.env == "SQLOUPE_TEST_MYSQL" {
			comments = []string{
				"ALTER TABLE sqloupe_cat COMMENT = '客户'",
				"ALTER TABLE sqloupe_cat MODIFY name varchar(20) NOT NULL COMMENT '户名'",
			}
		}
		r.ok(append([]string{"DROP VIEW IF EXISTS sqloupe_cat_v", "DROP TABLE IF EXISTS sqloupe_cat_card", "DROP TABLE IF EXISTS sqloupe_cat",
			"CREATE TABLE sqloupe_cat (id int PRIMARY KEY, name varchar(20) NOT NULL, note text)",
			"CREATE TABLE sqloupe_cat_card (no varchar(20) PRIMARY KEY, cat_id int NOT NULL, CONSTRAINT sqloupe_cat_card_fk FOREIGN KEY (cat_id) REFERENCES sqloupe_cat (id))",
			"CREATE INDEX sqloupe_cat_name ON sqloupe_cat (name, id)",
			"CREATE VIEW sqloupe_cat_v AS SELECT id FROM sqloupe_cat",
			fmt.Sprintf(d.dropSchema, "sqloupe_empty"), d.createSchema + "sqloupe_empty"}, comments...)...)
		t.Cleanup(func() {
			r.run("DROP VIEW IF EXISTS sqloupe_cat_v", "DROP TABLE IF EXISTS sqloupe_cat_card", "DROP TABLE IF EXISTS sqloupe_cat",
				fmt.Sprintf(d.dropSchema, "sqloupe_empty"))
		})

		cat, err := LoadCatalog(context.Background(), r.target)
		if err != nil {
			t.Fatal(err)
		}
		if cat.DefaultSchema == "" {
			t.Error("no default schema")
		}
		tables := map[string]Table{}
		for _, s := range cat.Schemas {
			if s.Name == cat.DefaultSchema {
				for _, tb := range s.Tables {
					tables[tb.Name] = tb
				}
			}
		}
		tb, v := tables["sqloupe_cat"], tables["sqloupe_cat_v"]
		if tb.Kind != "table" || v.Kind != "view" || len(tb.Columns) != 3 {
			t.Fatalf("catalog for %q: table=%+v view=%+v", cat.DefaultSchema, tb, v)
		}
		if c := tb.Columns[0]; c.Name != "id" || !c.PrimaryKey || !c.NotNull {
			t.Errorf("id column = %+v", c)
		}
		if c := tb.Columns[1]; !c.NotNull || c.PrimaryKey || !strings.Contains(c.Type, "20") {
			t.Errorf("name column = %+v", c)
		}
		if c := tb.Columns[2]; c.NotNull {
			t.Errorf("note column = %+v", c)
		}
		if tb.Comment != "客户" || tb.Columns[1].Comment != "户名" || tb.Columns[0].Comment != "" || v.Comment != "" {
			t.Errorf("comments: table %q, columns %+v, view %q", tb.Comment, tb.Columns, v.Comment)
		}
		var names []string
		for _, ix := range tb.Indexes {
			names = append(names, fmt.Sprintf("%s%v%v", ix.Name, ix.Unique, ix.Columns))
		}
		if len(tb.Indexes) != 2 || !tb.Indexes[0].Unique || tb.Indexes[0].Columns[0] != "id" ||
			tb.Indexes[1].Name != "sqloupe_cat_name" || strings.Join(tb.Indexes[1].Columns, ",") != "name,id" {
			t.Errorf("indexes = %v", names)
		}
		fk := tables["sqloupe_cat_card"].ForeignKeys
		if len(fk) != 1 || fk[0].Name != "sqloupe_cat_card_fk" || fk[0].RefTable != "sqloupe_cat" ||
			fk[0].RefSchema != cat.DefaultSchema || fk[0].Columns[0] != "cat_id" || fk[0].RefColumns[0] != "id" {
			t.Errorf("foreign keys = %+v", fk)
		}
		empty := false
		for _, s := range cat.Schemas {
			empty = empty || (s.Name == "sqloupe_empty" && len(s.Tables) == 0)
		}
		if !empty {
			t.Error("a schema without tables is missing from the catalog")
		}
	})
}

func TestWithEmptySchemas(t *testing.T) {
	got := withEmptySchemas([]string{"a", "b", "c"}, []Schema{{Name: "c", Tables: []Table{{Name: "t"}}}, {Name: "z"}})
	names := []string{}
	for _, s := range got {
		names = append(names, fmt.Sprintf("%s:%d", s.Name, len(s.Tables)))
	}
	if strings.Join(names, " ") != "a:0 b:0 c:1 z:0" {
		t.Fatalf("schemas = %v", names)
	}
}

func anySlice(v []string) []any {
	out := make([]any, len(v))
	for i, s := range v {
		out[i] = s
	}
	return out
}
