package engine

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
)

// crossTargets returns both test servers by name, skipping unless both are set.
func crossTargets(t *testing.T) map[string]Target {
	t.Helper()
	out := map[string]Target{}
	for driver, d := range dialects {
		raw := os.Getenv(d.env)
		if raw == "" {
			t.Skipf("%s not set", d.env)
		}
		out[driver] = parseTarget(t, driver, raw)
	}
	return out
}

func runCrossSteps(t *testing.T, targets map[string]Target, steps ...CrossStep) Batch {
	t.Helper()
	b, err := (&Session{}).RunCross(context.Background(), CrossRequest{
		Steps: steps,
		Target: func(_ context.Context, name string) (Target, error) {
			tg, ok := targets[name]
			if !ok {
				return Target{}, fmt.Errorf("no connection %q", name)
			}
			return tg, nil
		},
		RowLimit: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// TestCrossAcrossServers moves values from MySQL to PostgreSQL and back
// through {{alias.column}}, in batches, and joins the results locally.
func TestCrossAcrossServers(t *testing.T) {
	targets := crossTargets(t)
	tricky := []string{"plain", "it's", `back\slash`, `end\`, `\'; SELECT 1; --`, "多字节"}
	var values []string
	for _, v := range tricky {
		values = append(values, "SELECT "+quoteString(true)(v)+" AS s")
	}
	b := runCrossSteps(t, targets,
		// MySQL: 2500 ids, and the tricky strings.
		CrossStep{Connection: "mysql", Alias: "ids", SQL: "WITH RECURSIVE s (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 2500) " +
			"SELECT /*+ SET_VAR(cte_max_recursion_depth = 10000) */ n, CAST(n * 1.25 AS DECIMAL(12, 2)) AS amt FROM s"},
		CrossStep{Connection: "mysql", Alias: "words", SQL: strings.Join(values, " UNION ALL ")},
		// PostgreSQL: the ids in 3 batches; the strings back unchanged.
		CrossStep{Connection: "postgres", Alias: "pg", SQL: "SELECT g, g % 7 AS bucket FROM generate_series(1, 3000) g WHERE g IN ({{ids.n}})"},
		CrossStep{Connection: "postgres", Alias: "echo", SQL: "SELECT x FROM unnest(ARRAY[{{words.s}}]::text[]) AS x"},
		// MySQL again, reading the strings PostgreSQL returned.
		CrossStep{Connection: "mysql", Alias: "echo2", SQL: "SELECT JSON_LENGTH(JSON_ARRAY({{echo.x}})) AS n"},
		CrossStep{SQL: `SELECT p.bucket, count(*) AS n, dec_sum(i.amt) AS total
			FROM pg p JOIN ids i ON i.n = p.g GROUP BY p.bucket ORDER BY p.bucket`},
		CrossStep{SQL: "SELECT count(*) FROM words w JOIN echo e ON e.x = w.s"},
	)
	if b.Status != StatusOK {
		t.Fatalf("step %d: %+v", b.ErrorStatement, b.Error)
	}
	pg := b.Results[2]
	if pg.RowCount != 2500 || pg.Batches != 3 || len(pg.Rows) != 10 || !pg.Truncated {
		t.Errorf("pg step: %d rows in %d batches, %d shown", pg.RowCount, pg.Batches, len(pg.Rows))
	}
	if got := *b.Results[4].Rows[0][0]; got != fmt.Sprint(len(tricky)) {
		t.Errorf("MySQL read back %s strings, want %d", got, len(tricky))
	}
	var total decimal
	for i, row := range b.Results[5].Rows {
		d, _ := parseDecimal(*row[2])
		if i == 0 {
			total = d
		} else {
			total = total.add(d)
		}
	}
	// 1.25 × (1 + … + 2500) = 3907812.50
	if total.String() != "3907812.50" {
		t.Errorf("total = %s, want 3907812.50", total)
	}
	if got := *b.Results[6].Rows[0][0]; got != fmt.Sprint(len(tricky)) {
		t.Errorf("%s strings survived the round trip through PostgreSQL, want %d", got, len(tricky))
	}
}

// TestCrossStepsAreReadOnly: the step's connection is read-only even when
// the saved connection is not, so a write hidden in a function is refused.
func TestCrossStepsAreReadOnly(t *testing.T) {
	targets := crossTargets(t)
	b := runCrossSteps(t, targets,
		CrossStep{Connection: "postgres", Alias: "x", SQL: "SELECT nextval('sqloupe_cross_seq')"},
	)
	if b.Status != StatusError {
		t.Fatalf("expected an error, got %+v", b)
	}
	// The sequence does not exist either way; make one in a normal session and retry.
	r := &runner{t: t, target: targets["postgres"], session: &Session{}, rowLimit: 10}
	t.Cleanup(func() { r.ok("DROP SEQUENCE IF EXISTS sqloupe_cross_seq"); r.session.reset(true) })
	r.ok("CREATE SEQUENCE IF NOT EXISTS sqloupe_cross_seq")
	b = runCrossSteps(t, targets,
		CrossStep{Connection: "postgres", Alias: "x", SQL: "SELECT nextval('sqloupe_cross_seq')"},
	)
	if b.Status != StatusError || !strings.Contains(b.Error.Message, "read-only") {
		t.Fatalf("nextval ran in a cross step: %+v %+v", b.Status, b.Error)
	}
}

// TestCrossStepDatabase: a step's database is selected before it runs, a
// database in MySQL and a schema in PostgreSQL; an unknown one fails the step.
func TestCrossStepDatabase(t *testing.T) {
	targets := crossTargets(t)
	b := runCrossSteps(t, targets,
		CrossStep{Connection: "mysql", Alias: "m", Database: "mysql", SQL: "SELECT DATABASE() AS db"},
		CrossStep{Connection: "postgres", Alias: "p", Database: "pg_catalog", SQL: "SELECT current_schema() AS s"},
	)
	if b.Status != StatusOK {
		t.Fatalf("step %d: %+v", b.ErrorStatement, b.Error)
	}
	if got := *b.Results[0].Rows[0][0] + " " + *b.Results[1].Rows[0][0]; got != "mysql pg_catalog" {
		t.Errorf("selected = %s", got)
	}
	if !strings.HasSuffix(b.Results[0].Label, " / mysql") {
		t.Errorf("label = %q", b.Results[0].Label)
	}
	b = runCrossSteps(t, targets, CrossStep{Connection: "mysql", Alias: "m", Database: "no_such_db", SQL: "SELECT 1"})
	if b.Status != StatusError || b.ErrorStatement != 0 || !strings.Contains(b.Error.Message, "no_such_db") {
		t.Fatalf("unknown database: %+v", b.Error)
	}
}
