package engine

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"strings"
	"testing"
)

func TestExtraStatement(t *testing.T) {
	for _, c := range []struct {
		sql, driver string
		want        bool
	}{
		{"SELECT 1", "mysql", false},
		{"SELECT 1;", "mysql", false},
		{"SELECT 1;  \n -- done\n", "mysql", false},
		{"SELECT 1; SELECT 2", "mysql", true},
		{"SELECT 1; DELETE FROM t", "postgres", true},
		{"SELECT ';' AS x", "mysql", false},
		{`SELECT 'it''s; fine'`, "postgres", false},
		{`SELECT 'a\'; DROP TABLE t; -- '`, "mysql", false}, // backslash escape in MySQL
		{`SELECT 'a\'; DROP TABLE t`, "postgres", true},     // not an escape in PostgreSQL
		{"SELECT `a;b` FROM t", "mysql", false},
		{`SELECT "a;b" FROM t`, "sqlite", false},
		{"SELECT [a;b] FROM t", "sqlite", false},
		{"SELECT 1 -- ; SELECT 2", "mysql", false},
		{"SELECT 1 # ; SELECT 2", "mysql", false},
		{"SELECT 1 /* ; */", "postgres", false},
		{"SELECT 1 /* unterminated", "postgres", true},
		{"SELECT $$a;b$$", "postgres", false},
		{"SELECT $x$a;b$x$", "postgres", false},
		{"SELECT $1", "postgres", false},
	} {
		if got := extraStatement(c.sql, c.driver); got != c.want {
			t.Errorf("extraStatement(%q, %s) = %v, want %v", c.sql, c.driver, got, c.want)
		}
	}
}

func TestCheckCrossQuery(t *testing.T) {
	allowed := []struct{ sql, driver string }{
		{"SELECT * FROM t WHERE id IN (NULL)", "mysql"},
		{"  -- note\nWITH x AS (SELECT 1) SELECT * FROM x", "postgres"},
		{"SHOW TABLES", "mysql"},
		{"VALUES (1), (2)", "sqlite"},
		{"select update_time from t", "mysql"},
	}
	for _, c := range allowed {
		if err := checkCrossQuery(context.Background(), c.sql, c.driver); err != nil {
			t.Errorf("checkCrossQuery(%q) refused: %v", c.sql, err)
		}
	}
	refused := []struct{ sql, driver string }{
		{"DELETE FROM t", "mysql"},
		{"UPDATE t SET a = 1", "postgres"},
		{"WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "postgres"},
		{"SELECT * INTO OUTFILE '/tmp/x' FROM t", "mysql"},
		{"SELECT 1; SELECT 2", "mysql"},
		{"/*!50000 DELETE FROM t */ SELECT 1", "mysql"},
		{"SELECT 1 /*! , (SELECT 1) */", "mysql"},
		{"ATTACH DATABASE '/tmp/x.db' AS x", "sqlite"},
		{"VACUUM INTO '/tmp/x.db'", "sqlite"},
		{"WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x", "sqlite"},
		{"PRAGMA query_only = 0", "sqlite"},
		{"CREATE TABLE x AS SELECT 1", "sqlite"},
		{"SHOW TABLES", "sqlite"},
		{"/* open", "postgres"},
	}
	for _, c := range refused {
		if err := checkCrossQuery(context.Background(), c.sql, c.driver); err == nil {
			t.Errorf("checkCrossQuery(%q, %s) allowed", c.sql, c.driver)
		}
	}
}

func TestQuoting(t *testing.T) {
	escaping := quoteString(true)  // MySQL by default
	standard := quoteString(false) // PostgreSQL, or MySQL with NO_BACKSLASH_ESCAPES
	for _, c := range []struct{ in, escaped, std string }{
		{"abc", "'abc'", "'abc'"},
		{"it's", "'it''s'", "'it''s'"},
		{`a\b`, `'a\\b'`, `'a\b'`},
		{`end\`, `'end\\'`, `'end\'`}, // a trailing backslash must not escape the quote
		{`\'; DROP TABLE t; --`, `'\\''; DROP TABLE t; --'`, `'\''; DROP TABLE t; --'`},
		{"1 OR 1=1", "'1 OR 1=1'", "'1 OR 1=1'"},
	} {
		if got := escaping(c.in); got != c.escaped {
			t.Errorf("escaping(%q) = %s, want %s", c.in, got, c.escaped)
		}
		if got := standard(c.in); got != c.std {
			t.Errorf("standard(%q) = %s, want %s", c.in, got, c.std)
		}
		// Whatever the value, the literal is one string to the statement scanner.
		if extraStatement("SELECT "+escaping(c.in)+" AS x", "mysql") {
			t.Errorf("literal %s breaks out of its quotes (mysql)", escaping(c.in))
		}
		if extraStatement("SELECT "+standard(c.in)+" AS x", "postgres") {
			t.Errorf("literal %s breaks out of its quotes (postgres)", standard(c.in))
		}
	}

	// Only canonical numbers of number columns go unquoted.
	for _, c := range []struct {
		v    string
		kind Kind
		want string
	}{
		{"42", KindNumber, "42"},
		{"-0.50", KindNumber, "-0.50"},
		{"0123", KindNumber, "'0123'"},
		{"1e5", KindNumber, "'1e5'"},
		{"1 OR 1=1", KindNumber, "'1 OR 1=1'"},
		{"42", KindText, "'42'"},
	} {
		if got := literal(c.v, c.kind, standard); got != c.want {
			t.Errorf("literal(%q, %s) = %s, want %s", c.v, c.kind, got, c.want)
		}
	}
}

func newLocal(t *testing.T) *localDB {
	t.Helper()
	l, err := openLocal(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(l.close)
	return l
}

func cols(spec ...string) []Column {
	out := make([]Column, len(spec))
	for i, s := range spec {
		name, kind, _ := strings.Cut(s, ":")
		out[i] = Column{Name: name, Kind: KindText}
		if kind == "n" {
			out[i].Kind = KindNumber
		}
	}
	return out
}

func rowsOf(values ...[]any) [][]*string {
	out := make([][]*string, len(values))
	for i, v := range values {
		out[i] = strs(v...)
	}
	return out
}

func queryLocal(t *testing.T, l *localDB, sql string) Result {
	t.Helper()
	if err := checkCrossQuery(context.Background(), sql, "sqlite"); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	res, _, err := l.query(context.Background(), sql, 1000, false, crossMaxRows)
	if err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return res
}

func column(res Result, i int) []string {
	out := make([]string, len(res.Rows))
	for j, row := range res.Rows {
		out[j] = show(row[i])
	}
	return out
}

func TestLocalNumberColumnsCompareAsNumbers(t *testing.T) {
	l := newLocal(t)
	ctx := context.Background()
	err := l.load(ctx, "t", cols("code", "amt:n"), rowsOf(
		[]any{"0123", "100"}, []any{"20", "20"}, []any{"9", "1.0"}, []any{"x", nil}, []any{"y", "1.00"},
	))
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(column(queryLocal(t, l, "SELECT amt FROM t WHERE amt IS NOT NULL ORDER BY amt, code"), 0), " "); got != `"1.0" "1.00" "20" "100"` {
		t.Errorf("ORDER BY amt = %s", got)
	}
	if got := column(queryLocal(t, l, "SELECT MAX(amt), MIN(amt) FROM t"), 0)[0]; got != `"100"` {
		t.Errorf("MAX(amt) = %s, want 100", got)
	}
	if got := column(queryLocal(t, l, "SELECT count(*) FROM t WHERE amt > 25"), 0)[0]; got != `"1"` {
		t.Errorf("amt > 25 counted %s rows, want 1 (100)", got)
	}
	if got := column(queryLocal(t, l, "SELECT count(*) FROM t WHERE amt = '1'"), 0)[0]; got != `"2"` {
		t.Errorf("amt = '1' counted %s rows, want 2 (1.0 and 1.00)", got)
	}
	// Text columns stay text: "0123" is kept as written and sorts as text.
	res := queryLocal(t, l, "SELECT code FROM t ORDER BY code")
	if got := strings.Join(column(res, 0), " "); got != `"0123" "20" "9" "x" "y"` {
		t.Errorf("ORDER BY code = %s", got)
	}
	if res.Columns[0].Kind != KindText {
		t.Errorf("code kind = %s, want text", res.Columns[0].Kind)
	}
	if k := queryLocal(t, l, "SELECT amt FROM t").Columns[0].Kind; k != KindNumber {
		t.Errorf("amt kind = %s, want number", k)
	}
}

func TestDecFunctions(t *testing.T) {
	l := newLocal(t)
	ctx := context.Background()
	if err := l.load(ctx, "m", cols("g", "v:n"), rowsOf(
		[]any{"a", "0.1"}, []any{"a", "0.2"}, []any{"a", nil}, []any{"b", "6853876.84"}, []any{"b", "0.01"},
	)); err != nil {
		t.Fatal(err)
	}
	res := queryLocal(t, l, "SELECT g, dec_sum(v), sum(v) FROM m GROUP BY g ORDER BY g")
	if got := fmt.Sprint(column(res, 1)); got != `["0.3" "6853876.85"]` {
		t.Errorf("dec_sum = %s", got)
	}
	if res.Columns[1].Kind != KindNumber {
		t.Errorf("dec_sum kind = %s, want number", res.Columns[1].Kind)
	}
	running := queryLocal(t, l, "SELECT dec_sum(v) OVER (PARTITION BY g ORDER BY rowid) FROM m WHERE v IS NOT NULL ORDER BY g, rowid")
	if got := fmt.Sprint(column(running, 0)); got != `["0.1" "0.3" "6853876.84" "6853876.85"]` {
		t.Errorf("running dec_sum = %s", got)
	}
	sliding := queryLocal(t, l, "SELECT dec_sum(v) OVER (ORDER BY rowid ROWS 1 PRECEDING) FROM m WHERE v IS NOT NULL ORDER BY rowid")
	if got := fmt.Sprint(column(sliding, 0)); got != `["0.1" "0.3" "6853877.04" "6853876.85"]` {
		t.Errorf("sliding dec_sum = %s", got)
	}
	for sql, want := range map[string]string{
		"SELECT dec_add('0.1', '0.2', 1)":  `"1.3"`,
		"SELECT dec_sub('100', '0.01')":    `"99.99"`,
		"SELECT dec_mul('1.5', 3)":         `"4.5"`,
		"SELECT dec_div(1, 3, 4)":          `"0.3333"`,
		"SELECT dec_div(1, 0, 2)":          "NULL",
		"SELECT dec_round('2.345', 2)":     `"2.35"`,
		"SELECT dec_cmp('20', '100')":      `"-1"`,
		"SELECT dec_cmp('1.0', '1.00')":    `"0"`,
		"SELECT dec_add('1', NULL)":        "NULL",
		"SELECT dec_sum(v) FROM m WHERE 0": "NULL",
	} {
		if got := column(queryLocal(t, l, sql), 0)[0]; got != want {
			t.Errorf("%s = %s, want %s", sql, got, want)
		}
	}
	if _, _, err := l.query(ctx, "SELECT dec_add('abc', 1)", 10, false, 10); err == nil || !strings.Contains(err.Error(), "not a number") {
		t.Errorf("dec_add('abc') error = %v", err)
	}
}

func TestLocalQueryIsReadOnly(t *testing.T) {
	l := newLocal(t)
	ctx := context.Background()
	if err := l.load(ctx, "t", cols("a"), rowsOf([]any{"1"})); err != nil {
		t.Fatal(err)
	}
	// checkCrossQuery refuses writes; query_only is the second fence.
	if _, _, err := l.query(ctx, "DELETE FROM t", 10, false, 10); err == nil {
		t.Fatal("DELETE ran in a local step")
	}
	if got := column(queryLocal(t, l, "SELECT count(*) FROM t"), 0)[0]; got != `"1"` {
		t.Fatalf("rows after the refused DELETE = %s", got)
	}
	// Loading the next step's table still works afterwards.
	if err := l.load(ctx, "u", cols("b"), rowsOf([]any{"2"})); err != nil {
		t.Fatalf("load after a query: %v", err)
	}
}

func TestLocalRowCap(t *testing.T) {
	l := newLocal(t)
	ctx := context.Background()
	if err := l.load(ctx, "t", cols("a"), rowsOf([]any{"1"}, []any{"2"}, []any{"3"})); err != nil {
		t.Fatal(err)
	}
	if _, _, err := l.query(ctx, "SELECT a FROM t", 10, true, 2); err == nil {
		t.Fatal("kept more rows than the cap")
	}
	res, all, err := l.query(ctx, "SELECT a FROM t", 1, true, 3)
	if err != nil || len(all) != 3 || len(res.Rows) != 1 || !res.Truncated || res.RowCount != 3 {
		t.Fatalf("query = %+v, %d rows kept, %v", res, len(all), err)
	}
}

func TestExpandRefs(t *testing.T) {
	l := newLocal(t)
	ctx := context.Background()
	if err := l.load(ctx, "src", cols("id:n", "code", "Name"), rowsOf(
		[]any{"3", "0123", "it's"}, []any{"1", "a", nil}, []any{"3", "0123", "x"}, []any{nil, "b", "y"},
	)); err != nil {
		t.Fatal(err)
	}
	if err := l.load(ctx, "empty", cols("id:n"), nil); err != nil {
		t.Fatal(err)
	}
	q := quoteString(false)
	expand := func(sql string, batch int) ([]string, error) { return expandRefs(ctx, l, sql, q, batch) }

	got, err := expand("SELECT * FROM t WHERE id IN ({{src.id}}) AND code IN ({{ SRC.code }}) AND n IN ({{src.name}})", 0)
	if err != nil {
		t.Fatal(err)
	}
	want := "SELECT * FROM t WHERE id IN (3, 1) AND code IN ('0123', 'a', 'b') AND n IN ('it''s', 'x', 'y')"
	if len(got) != 1 || got[0] != want {
		t.Errorf("expanded to %q,\nwant %q", got, want)
	}
	if got, _ := expand("SELECT * FROM t WHERE id IN ({{empty.id}})", 0); got[0] != "SELECT * FROM t WHERE id IN (NULL)" {
		t.Errorf("empty list expanded to %q", got[0])
	}
	for _, bad := range []string{"{{nope.id}}", "{{src.nope}}"} {
		if _, err := expand("SELECT "+bad, 0); err == nil {
			t.Errorf("%s expanded", bad)
		}
	}

	// Batches: the long list is split, the short one repeated in each part.
	var big [][]*string
	for i := 1; i <= 5; i++ {
		big = append(big, strs(fmt.Sprint(i)))
	}
	if err := l.load(ctx, "many", cols("v:n"), big); err != nil {
		t.Fatal(err)
	}
	parts, err := expand("SELECT * FROM t WHERE v IN ({{many.v}}) AND id IN ({{src.id}}) OR w IN ({{many.v}})", 2)
	if err != nil {
		t.Fatal(err)
	}
	wantParts := []string{
		"SELECT * FROM t WHERE v IN (1, 2) AND id IN (3, 1) OR w IN (1, 2)",
		"SELECT * FROM t WHERE v IN (3, 4) AND id IN (3, 1) OR w IN (3, 4)",
		"SELECT * FROM t WHERE v IN (5) AND id IN (3, 1) OR w IN (5)",
	}
	if fmt.Sprint(parts) != fmt.Sprint(wantParts) {
		t.Errorf("batches = %q,\nwant %q", parts, wantParts)
	}
	if _, err := expand("SELECT {{many.v}}, {{src.code}}", 2); err == nil {
		t.Error("two lists over the batch size were accepted")
	}
}

func TestValidateCross(t *testing.T) {
	ctx := context.Background()
	ok := []CrossStep{{Connection: "a", Alias: "x", SQL: "SELECT 1"}, {SQL: "SELECT * FROM x"}}
	if i, err := validateCross(ctx, ok); err != nil {
		t.Fatalf("step %d: %v", i, err)
	}
	for _, steps := range [][]CrossStep{
		nil,
		{{Connection: "a", SQL: "SELECT 1"}}, // remote without alias
		{{Connection: "a", Alias: "x", SQL: " "}},                                       // empty
		{{Connection: "a", Alias: "1x", SQL: "SELECT 1"}},                               // bad alias
		{{Connection: "a", Alias: "sqlite_master", SQL: "SELECT 1"}},                    // reserved
		{{Connection: "a", Alias: "x", SQL: "SELECT 1"}, {Alias: "X", SQL: "SELECT 1"}}, // duplicate
	} {
		if _, err := validateCross(ctx, steps); err == nil {
			t.Errorf("validateCross(%+v) passed", steps)
		}
	}
}

// TestRunCrossLocal runs a script of local steps through a session: results
// come back per step, a failing step is reported by index, and the session's
// transaction state is left alone.
func TestRunCrossLocal(t *testing.T) {
	s := &Session{tx: TxActive}
	b, err := s.RunCross(context.Background(), CrossRequest{
		Steps: []CrossStep{
			{Alias: "a", SQL: "VALUES (1, '10.5'), (2, '0.25')"},
			{SQL: "SELECT dec_sum(column2) AS total FROM a"},
		},
		RowLimit: 100,
	})
	if err != nil || b.Status != StatusOK {
		t.Fatalf("RunCross = %+v, %v", b, err)
	}
	if len(b.Results) != 2 || *b.Results[1].Rows[0][0] != "10.75" || b.Results[0].Label != "a" {
		t.Fatalf("results = %+v", b.Results)
	}
	if b.Transaction != TxActive {
		t.Errorf("transaction = %q, want the session's own (active)", b.Transaction)
	}

	b, _ = s.RunCross(context.Background(), CrossRequest{
		Steps:    []CrossStep{{Alias: "a", SQL: "SELECT 1"}, {SQL: "SELECT * FROM nope"}},
		RowLimit: 100,
	})
	if b.Status != StatusError || b.ErrorStatement != 1 || len(b.Results) != 1 {
		t.Fatalf("failing step: %+v", b)
	}
}

// TestGreedyDeductionInSQL checks that a local step can do a sequential
// simulation exactly: each customer's items take from a balance in order,
// an item larger than what is left fails and is skipped, and later, smaller
// items still go through. The SQL is compared with a plain Go loop.
func TestGreedyDeductionInSQL(t *testing.T) {
	l := newLocal(t)
	ctx := context.Background()
	rnd := rand.New(rand.NewSource(1))
	var items, balances [][]*string
	type item struct {
		cust, amt string
		seq       int
	}
	var all []item
	bal := map[string]decimal{}
	for c := 0; c < 60; c++ {
		cust := fmt.Sprintf("c%02d", c)
		if c%7 != 0 { // some customers have no balance row at all
			b := fmt.Sprintf("%d.%02d", rnd.Intn(500), rnd.Intn(100))
			balances = append(balances, strs(cust, b))
			bal[cust], _ = parseDecimal(b)
		}
		for i := 0; i < 1+rnd.Intn(6); i++ {
			amt := fmt.Sprintf("%d.%02d", 1+rnd.Intn(200), rnd.Intn(100))
			seq := rnd.Intn(1000)*10 + i // unique per customer
			items = append(items, strs(cust, fmt.Sprint(seq), amt))
			all = append(all, item{cust, amt, seq})
		}
	}
	if err := l.load(ctx, "need", cols("cust", "seq:n", "amt:n"), items); err != nil {
		t.Fatal(err)
	}
	if err := l.load(ctx, "bal", cols("cust", "amt:n"), balances); err != nil {
		t.Fatal(err)
	}

	const sim = `WITH RECURSIVE
  ordered AS (
    SELECT cust, seq, amt, ROW_NUMBER() OVER (PARTITION BY cust ORDER BY seq) AS n FROM need
  ),
  walk (cust, n, seq, amt, left_after, ok) AS (
    SELECT o.cust, o.n, o.seq, o.amt,
           CASE WHEN dec_cmp(o.amt, COALESCE(b.amt, '0')) <= 0 THEN dec_sub(COALESCE(b.amt, '0'), o.amt) ELSE COALESCE(b.amt, '0') END,
           dec_cmp(o.amt, COALESCE(b.amt, '0')) <= 0
    FROM ordered o LEFT JOIN bal b ON b.cust = o.cust
    WHERE o.n = 1
    UNION ALL
    SELECT o.cust, o.n, o.seq, o.amt,
           CASE WHEN dec_cmp(o.amt, w.left_after) <= 0 THEN dec_sub(w.left_after, o.amt) ELSE w.left_after END,
           dec_cmp(o.amt, w.left_after) <= 0
    FROM walk w JOIN ordered o ON o.cust = w.cust AND o.n = w.n + 1
  )
SELECT cust, seq, ok FROM walk ORDER BY cust, seq`
	res := queryLocal(t, l, sim)

	// The reference: the same rule as a loop.
	byCust := map[string][]item{}
	for _, it := range all {
		byCust[it.cust] = append(byCust[it.cust], it)
	}
	want := map[string]string{}
	for cust, list := range byCust {
		for i := range list {
			for j := i + 1; j < len(list); j++ {
				if list[j].seq < list[i].seq {
					list[i], list[j] = list[j], list[i]
				}
			}
		}
		left, ok := bal[cust]
		if !ok {
			left, _ = parseDecimal("0")
		}
		for _, it := range list {
			amt, _ := parseDecimal(it.amt)
			if amt.cmp(left) <= 0 {
				left = left.sub(amt)
				want[fmt.Sprint(cust, "/", it.seq)] = "1"
			} else {
				want[fmt.Sprint(cust, "/", it.seq)] = "0"
			}
		}
	}
	if len(res.Rows) != len(all) {
		t.Fatalf("simulation returned %d rows, want %d", len(res.Rows), len(all))
	}
	failed, skippedThenOK := 0, false
	prevFailed := map[string]bool{}
	for _, row := range res.Rows {
		key := fmt.Sprint(*row[0], "/", *row[1])
		if *row[2] != want[key] {
			t.Errorf("%s: SQL says %s, loop says %s", key, *row[2], want[key])
		}
		if *row[2] == "0" {
			failed++
			prevFailed[*row[0]] = true
		} else if prevFailed[*row[0]] {
			skippedThenOK = true
		}
	}
	// Make sure the data exercised the interesting case.
	if failed == 0 || !skippedThenOK {
		t.Fatalf("test data too easy: %d failures, a success after a failure: %v", failed, skippedThenOK)
	}
}

// dec_* results are text without a collation: ORDER BY needs COLLATE
// decimal to sort them as numbers (the README says so).
func TestDecResultsSortWithCollate(t *testing.T) {
	l := newLocal(t)
	ctx := context.Background()
	if err := l.load(ctx, "d", cols("g", "v:n"), rowsOf([]any{"a", "9.99"}, []any{"b", "500"}, []any{"b", "30"}, []any{"c", "150"})); err != nil {
		t.Fatal(err)
	}
	plain := column(queryLocal(t, l, "SELECT dec_sum(v) AS s FROM d GROUP BY g ORDER BY s DESC"), 0)
	if fmt.Sprint(plain) != `["9.99" "530" "150"]` {
		t.Errorf("without COLLATE: %v (expected text order, to show why COLLATE is needed)", plain)
	}
	sorted := column(queryLocal(t, l, "SELECT dec_sum(v) AS s FROM d GROUP BY g ORDER BY s COLLATE decimal DESC"), 0)
	if fmt.Sprint(sorted) != `["530" "150" "9.99"]` {
		t.Errorf("with COLLATE decimal: %v", sorted)
	}
	top := column(queryLocal(t, l, "SELECT max(s COLLATE decimal) FROM (SELECT dec_sum(v) AS s FROM d GROUP BY g)"), 0)
	if top[0] != `"530"` {
		t.Errorf("max(... COLLATE decimal) = %v", top)
	}
}

// TestReferencesStandWhereValuesGo: a reference inside a string, a quoted
// name or a comment could let a value end the quoting and add code, so it
// is refused before anything runs.
func TestReferencesStandWhereValuesGo(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct {
		driver, sql string
		ok          bool
	}{
		{"postgres", "SELECT * FROM t WHERE id IN ({{a.id}})", true},
		{"postgres", "SELECT $1, {{a.id}}", true},
		{"mysql", "SELECT * FROM t WHERE name = '{{a.s}}'", false},
		{"mysql", `SELECT * FROM t WHERE name = "{{a.s}}"`, false},
		{"mysql", "SELECT `{{a.s}}` FROM t", false},
		{"mysql", "SELECT 'it\\'s {{a.s}}'", false},
		{"mysql", "SELECT 1 # {{a.s}}", false},
		{"postgres", "SELECT 1 -- {{a.s}}", false},
		{"postgres", "SELECT /* {{a.s}} */ 1", false},
		{"postgres", "SELECT $q${{a.s}}$q$", false},
		{"sqlite", "SELECT [{{a.s}}] FROM t", false},
		{"sqlite", "SELECT * FROM t WHERE x IN ({{a.s}})", true},
	} {
		err := checkCrossTemplate(ctx, c.sql, c.driver)
		if (err == nil) != c.ok {
			t.Errorf("%s %q: err = %v, want ok = %v", c.driver, c.sql, err, c.ok)
		}
	}
}

// TestCrossValuesAreData: values with semicolons, quotes, comment markers
// and write words go through as data, in a local step too.
func TestCrossValuesAreData(t *testing.T) {
	b, err := (&Session{}).RunCross(context.Background(), CrossRequest{
		Steps: []CrossStep{
			{Alias: "w", SQL: `VALUES ('Into the Wild'), ('x''; DELETE FROM w; --'), ('/* a */'), ('}}{{')`},
			{SQL: "SELECT count(*) FROM w WHERE column1 IN ({{w.column1}})"},
			{SQL: "SELECT '{{w.column1}}'"},
		},
		RowLimit: 100,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(b.Results) < 2 || *b.Results[1].Rows[0][0] != "4" {
		t.Fatalf("results = %+v, error = %+v", b.Results, b.Error)
	}
	if b.Status != StatusError || b.ErrorStatement != 2 {
		t.Fatalf("a quoted reference ran: %+v", b)
	}
}

// TestExpandCheckedRefusesExtraStatements is the second line of defence:
// should a value ever end up outside its quotes, a second statement is
// refused rather than run.
func TestExpandCheckedRefusesExtraStatements(t *testing.T) {
	l := newLocal(t)
	ctx := context.Background()
	if err := l.load(ctx, "w", cols("s"), rowsOf([]any{"x"})); err != nil {
		t.Fatal(err)
	}
	broken := func(v string) string { return v + "; SELECT 2" } // a quoter that does not quote
	if _, err := expandChecked(ctx, l, "SELECT {{w.s}}", "postgres", broken, 0); err == nil {
		t.Fatal("expanded into two statements without an error")
	}
	if q, err := expandChecked(ctx, l, "SELECT {{w.s}}", "postgres", quoteSQLite, 0); err != nil || q[0] != "SELECT 'x'" {
		t.Fatalf("expandChecked = %q, %v", q, err)
	}
}

// TestCrossUsesAllRowsAndPages: the row limit only bounds what is shown;
// later steps see every row, and every step's rows can be paged through
// until the next run.
func TestCrossUsesAllRowsAndPages(t *testing.T) {
	s := &Session{}
	ctx := context.Background()
	b, err := s.RunCross(ctx, CrossRequest{
		Steps: []CrossStep{
			{Alias: "a", SQL: "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500) SELECT i, i || '.25' AS amt FROM n"},
			{SQL: "SELECT x.i, y.amt FROM a x JOIN a y ON y.i = 2501 - x.i"},
			{SQL: "SELECT count(*) AS n, dec_sum(amt) AS total FROM a"},
		},
		RowLimit: 3,
	})
	if err != nil || b.Status != StatusOK || b.RunID == 0 {
		t.Fatalf("RunCross = %+v, %v", b, err)
	}
	if r := b.Results[1]; r.RowCount != 2500 || len(r.Rows) != 3 || !r.Truncated {
		t.Errorf("join: %d rows, %d shown", r.RowCount, len(r.Rows))
	}
	if got := fmt.Sprint(column(b.Results[2], 0), column(b.Results[2], 1)); got != `["2500"] ["3126875.00"]` {
		t.Errorf("summary over all rows = %s", got)
	}

	page, err := s.Rows(ctx, b.RunID, 1, 3, 2, 0)
	if err != nil || page.From != 3 || page.RowCount != 2500 || len(page.Rows) != 2 || *page.Rows[0][0] != "4" || *page.Rows[0][1] != "2497.25" || *page.Rows[1][0] != "5" {
		t.Fatalf("page = %+v, %v", page, err)
	}
	all, err := s.Rows(ctx, b.RunID, 0, 0, 0, 0)
	if err != nil || len(all.Rows) != 2500 || *all.Rows[2499][1] != "2500.25" {
		t.Fatalf("all = %d rows, %v", len(all.Rows), err)
	}
	if _, err := s.Rows(ctx, b.RunID, 3, 0, 0, 0); !errors.Is(err, ErrRowsGone) {
		t.Errorf("result out of range: %v", err)
	}

	// A run whose results all fit keeps nothing, and drops the last one's.
	next, _ := s.RunCross(ctx, CrossRequest{Steps: []CrossStep{{SQL: "SELECT 1"}}, RowLimit: 3})
	if next.RunID != 0 {
		t.Errorf("RunID = %d for a run that shows every row", next.RunID)
	}
	if _, err := s.Rows(ctx, b.RunID, 0, 0, 0, 0); !errors.Is(err, ErrRowsGone) {
		t.Errorf("rows of a replaced run: %v", err)
	}
	again, _ := s.RunCross(ctx, CrossRequest{Steps: []CrossStep{{SQL: "VALUES (1), (2), (3), (4)"}}, RowLimit: 3})
	s.reset(true)
	if _, err := s.Rows(ctx, again.RunID, 0, 0, 0, 0); again.RunID == 0 || !errors.Is(err, ErrRowsGone) {
		t.Errorf("rows after the tab closed: %d %v", again.RunID, err)
	}
}

func TestCrossLocalStepCannotNameDatabase(t *testing.T) {
	if step, err := validateCross(context.Background(), []CrossStep{{SQL: "SELECT 1", Database: "x"}}); err == nil || step != 0 {
		t.Errorf("validateCross = %d, %v", step, err)
	}
}
