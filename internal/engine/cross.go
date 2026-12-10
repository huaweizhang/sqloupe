package engine

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"sqloupe/internal/lang"
)

// A cross-database run executes a script step by step. A remote step runs
// one query on a saved connection and keeps its rows under an alias; a local
// step runs one query on an in-memory SQLite database that holds those rows
// as tables. A remote step can use the values of an earlier column as an IN
// list: {{alias.column}}.

const (
	// crossMaxSteps bounds the steps of one script.
	crossMaxSteps = 32
	// crossMaxRows bounds the rows one step may keep, across its batches.
	crossMaxRows = 1_000_000
	// crossBatchSize is the most values one {{alias.column}} expands to in a
	// remote statement; more are split into batches.
	crossBatchSize = 1000
)

// CrossStep is one step of a cross-database script.
type CrossStep struct {
	// Connection is the name of a saved connection; "" runs the step locally.
	Connection string `json:"connection"`
	// Alias names the step's rows for later steps. Required for remote steps.
	Alias string `json:"alias"`
	// Database is selected on the connection before the step runs, like the
	// toolbar's picker: a database in MySQL, a schema in PostgreSQL. "" =
	// the connection's default.
	Database string `json:"database,omitempty"`
	SQL      string `json:"sql"`
}

// CrossRequest is a cross-database script to run in a tab's session.
type CrossRequest struct {
	Steps []CrossStep
	// Target resolves a saved connection by name. It is called once per
	// remote step; the step always connects read-only.
	Target   func(ctx context.Context, name string) (Target, error)
	RowLimit int           // rows of each step shown
	Timeout  time.Duration // for the whole script; 0 = none
}

// RunCross runs a cross-database script. It holds the tab's session like a
// batch does, so cancelling the tab stops it and two runs cannot overlap,
// but it never uses the session's connection: an open transaction there is
// left as it is. Each result is one step, and Batch.ErrorStatement is the
// failing step. The returned error is only ErrBusy.
func (s *Session) RunCross(ctx context.Context, req CrossRequest) (Batch, error) {
	if !s.running.TryLock() {
		return Batch{}, ErrBusy
	}
	defer s.running.Unlock()

	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	if req.Timeout > 0 {
		var stop context.CancelFunc
		ctx, stop = context.WithTimeout(ctx, req.Timeout)
		defer stop()
	}
	s.setCancel(cancel)
	defer s.setCancel(nil)

	start := time.Now()
	b := Batch{Status: StatusOK, Results: []Result{}, ErrorStatement: -1}
	kept, step, err := runCross(ctx, req, &b)
	if kept != nil {
		// The full rows of each step stay for paging and copying, until the
		// next run or the tab closes; the results so far even after an error.
		kept.id = crossRunIDs.Add(1)
		b.CrossID = kept.id
		s.keepCross(kept)
	}
	if err != nil {
		if ctx.Err() != nil {
			err = context.Cause(ctx)
		}
		b.Status = statusOf(ctx)
		b.Error = asError(err)
		b.ErrorStatement = step
	}
	b.Transaction = s.TxState()
	b.DurationMs = millis(time.Since(start))
	return b, nil
}

var aliasPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,62}$`)

// validateCross checks the script before anything runs. It returns the
// index of the offending step, or -1.
func validateCross(ctx context.Context, steps []CrossStep) (int, error) {
	msg := func(zh, en string, args ...any) error {
		return errors.New(fmt.Sprintf(lang.Pick(ctx, zh, en), args...))
	}
	if len(steps) == 0 {
		return -1, msg("没有要执行的步骤", "no steps to run")
	}
	if len(steps) > crossMaxSteps {
		return -1, msg("步骤太多：最多 %d 步", "too many steps: at most %d", crossMaxSteps)
	}
	seen := map[string]bool{}
	for i, st := range steps {
		if strings.TrimSpace(st.SQL) == "" {
			return i, msg("第 %d 步没有 SQL", "step %d has no SQL", i+1)
		}
		if st.Database != "" && st.Connection == "" {
			return i, msg("第 %d 步是本地步骤，不能指定库", "step %d runs locally and cannot name a database", i+1)
		}
		if st.Alias == "" {
			if st.Connection != "" {
				return i, msg("第 %d 步要用 AS 起个名字，后面的步骤才能引用它的结果", "step %d needs a name (AS …) for later steps to use its rows", i+1)
			}
			continue
		}
		if !aliasPattern.MatchString(st.Alias) || strings.HasPrefix(strings.ToLower(st.Alias), "sqlite_") {
			return i, msg("第 %d 步的名字 %q 不能用：只能用字母、数字和下划线，不能以数字或 sqlite_ 开头", "step %d: %q cannot be used as a name: use letters, digits and underscores, not starting with a digit or sqlite_", i+1, st.Alias)
		}
		key := strings.ToLower(st.Alias)
		if seen[key] {
			return i, msg("第 %d 步的名字 %s 和前面的步骤重复", "step %d: the name %s is already used by an earlier step", i+1, st.Alias)
		}
		seen[key] = true
	}
	return -1, nil
}

// crossRunIDs numbers runs, so that a page asked for after another run is
// refused instead of coming from the wrong rows.
var crossRunIDs atomic.Int64

// crossKept is what stays of a run: its local database, where each step's
// rows are a table, by result index.
type crossKept struct {
	id     int64
	local  *localDB
	tables []string
}

// runCross runs the steps into b. The returned crossKept, nil when nothing
// ran, holds the rows of the steps that did.
func runCross(ctx context.Context, req CrossRequest, b *Batch) (*crossKept, int, error) {
	if step, err := validateCross(ctx, req.Steps); err != nil {
		return nil, step, err
	}
	local, err := openLocal(ctx)
	if err != nil {
		return nil, -1, err
	}
	kept := &crossKept{local: local}

	for i, st := range req.Steps {
		var res Result
		var rows [][]*string
		if st.Connection == "" {
			res, rows, err = runLocalStep(ctx, local, st, req.RowLimit)
		} else {
			res, rows, err = runRemoteStep(ctx, local, req, st)
		}
		if err == nil && ctx.Err() != nil {
			err = context.Cause(ctx)
		}
		if err != nil {
			return kept, i, stepError(ctx, err)
		}
		// Every step's rows become a table: named ones for later steps, the
		// others (#1, #2: not a name a step can take) only for paging.
		table := st.Alias
		if table == "" {
			table = fmt.Sprintf("#%d", i+1)
		}
		if err := local.load(ctx, table, res.Columns, rows); err != nil {
			return kept, i, err
		}
		kept.tables = append(kept.tables, table)
		res.Statement = i
		res.Label = st.Alias
		if st.Connection != "" {
			res.Label += " · " + st.Connection
			if st.Database != "" {
				res.Label += " / " + st.Database
			}
		} else if res.Label == "" {
			res.Label = lang.Pick(ctx, "本地", "local")
		}
		b.Results = append(b.Results, res)
	}
	return kept, -1, nil
}

// ErrCrossGone is returned for rows of a cross-database run that is no
// longer kept: another run replaced it, or the tab was closed.
var ErrCrossGone = errors.New("cross-database rows are gone")

// CrossRows returns rows of step (a result index) of the tab's last
// cross-database run, which must be run: from offset, at most limit of them
// (0 = all), in the order the step returned them.
func (s *Session) CrossRows(ctx context.Context, run int64, step, offset, limit int) ([][]*string, error) {
	s.crossMu.Lock()
	defer s.crossMu.Unlock()
	k := s.cross
	if k == nil || k.id != run || step < 0 || step >= len(k.tables) {
		return nil, ErrCrossGone
	}
	return k.local.rows(ctx, k.tables[step], offset, limit)
}

// keepCross replaces the kept rows of the last cross-database run; nil
// drops them.
func (s *Session) keepCross(k *crossKept) {
	s.crossMu.Lock()
	old := s.cross
	s.cross = k
	s.crossMu.Unlock()
	if old != nil {
		old.local.close()
	}
}

func stepError(ctx context.Context, err error) error {
	var capErr *rowCapError
	if errors.As(err, &capErr) {
		return fmt.Errorf(lang.Pick(ctx, "结果超过 %d 行，跨库查询的一步最多保留这么多行；请加条件缩小范围", "the result has more than %d rows, the most a step of a cross-database query keeps; narrow it down"), capErr.max)
	}
	return err
}

// --- local steps --------------------------------------------------------------

func runLocalStep(ctx context.Context, local *localDB, st CrossStep, rowLimit int) (Result, [][]*string, error) {
	if err := checkCrossTemplate(ctx, st.SQL, "sqlite"); err != nil {
		return Result{}, nil, err
	}
	query, err := expandChecked(ctx, local, st.SQL, "sqlite", quoteSQLite, 0)
	if err != nil {
		return Result{}, nil, err
	}
	return local.query(ctx, query[0], rowLimit, true, crossMaxRows)
}

// --- remote steps -------------------------------------------------------------

func runRemoteStep(ctx context.Context, local *localDB, req CrossRequest, st CrossStep) (Result, [][]*string, error) {
	t, err := req.Target(ctx, st.Connection)
	if err != nil {
		return Result{}, nil, err
	}
	if err := checkCrossTemplate(ctx, st.SQL, t.Driver); err != nil {
		return Result{}, nil, err
	}
	t.ReadOnly = true // whatever the saved connection says
	c, err := connect(ctx, t)
	if err != nil {
		return Result{}, nil, asError(err)
	}
	defer c.close()
	if st.Database != "" {
		if err := c.useDatabase(ctx, st.Database); err != nil {
			return Result{}, nil, databaseError(ctx, st.Database, err)
		}
	}

	quote, err := quoterFor(ctx, c, t.Driver)
	if err != nil {
		return Result{}, nil, err
	}
	queries, err := expandChecked(ctx, local, st.SQL, t.Driver, quote, crossBatchSize)
	if err != nil {
		return Result{}, nil, err
	}

	start := time.Now()
	var res Result
	var rows [][]*string
	for _, q := range queries {
		left := crossMaxRows - len(rows)
		sets, err := c.exec(ctx, q, left+1, c.stopsEarly(q))
		if err != nil {
			e := asError(err)
			if len(queries) > 1 || q != st.SQL {
				// The position is in the expanded text, not in the editor.
				copied := *e
				copied.Position = 0
				e = &copied
			}
			return Result{}, nil, e
		}
		if len(sets) != 1 || sets[0].Columns == nil {
			return Result{}, nil, errors.New(lang.Pick(ctx, "远端步骤要返回一个结果集", "a remote step must return one result set"))
		}
		set := sets[0]
		if res.Columns == nil {
			res.Columns = set.Columns
		} else if len(set.Columns) != len(res.Columns) {
			return Result{}, nil, errors.New(lang.Pick(ctx, "各批返回的列不一致", "the batches returned different columns"))
		}
		if set.RowCount > int64(left) {
			return Result{}, nil, &rowCapError{crossMaxRows}
		}
		rows = append(rows, set.Rows...)
	}
	res.RowCount = int64(len(rows))
	res.Rows = rows[:min(len(rows), req.RowLimit)]
	res.Truncated = len(rows) > len(res.Rows)
	res.Command = fmt.Sprintf("SELECT %d", res.RowCount)
	res.DurationMs = millis(time.Since(start))
	if len(queries) > 1 {
		res.Batches = len(queries)
	}
	return res, rows, nil
}

// checkCrossTemplate checks a step before its {{alias.column}} references
// are filled in. They are checked as NULL: the values become literals quoted
// for the server and must not decide whether the statement is allowed. So a
// reference must stand where a value can, not inside a string, a quoted name
// or a comment, where a value could end the quoting and add code.
func checkCrossTemplate(ctx context.Context, sql, driver string) error {
	if err := checkCrossQuery(ctx, refPattern.ReplaceAllString(sql, "NULL"), driver); err != nil {
		return err
	}
	code := map[int]bool{}
	scanCode(sql, driver, func(i int) { code[i] = true })
	for _, m := range refPattern.FindAllStringIndex(sql, -1) {
		if !code[m[0]] {
			return &Error{Message: lang.Pick(ctx,
				fmt.Sprintf("%s 写在了字符串、带引号的名字或注释里；引用会自动加引号，请直接写在值的位置，例如 IN (%s)", sql[m[0]:m[1]], sql[m[0]:m[1]]),
				fmt.Sprintf("%s is inside a string, a quoted name or a comment; references are quoted for you, so write it where a value goes, e.g. IN (%s)", sql[m[0]:m[1]], sql[m[0]:m[1]]))}
		}
	}
	return nil
}

// expandChecked fills in the references and makes sure each statement it
// produces is still a single one, as a second line of defence.
func expandChecked(ctx context.Context, local *localDB, sql, driver string, quote quoter, batch int) ([]string, error) {
	queries, err := expandRefs(ctx, local, sql, quote, batch)
	if err != nil {
		return nil, err
	}
	for _, q := range queries {
		if extraStatement(q, driver) {
			return nil, &Error{Message: lang.Pick(ctx, "填入引用的值之后变成了多条语句", "filling in the references made more than one statement")}
		}
	}
	return queries, nil
}

// checkCrossQuery allows one statement that only reads, the way the early
// stop decides it: SELECT, WITH, TABLE, VALUES (or SHOW, remotely) with no
// INSERT, UPDATE, DELETE, MERGE or INTO anywhere. MySQL's executable
// comments are refused, since what they run cannot be told from the text.
func checkCrossQuery(ctx context.Context, sql, driver string) error {
	refuse := func(zh, en string) error { return &Error{Message: lang.Pick(ctx, zh, en)} }
	if driver == "mysql" && (strings.Contains(sql, "/*!") || strings.Contains(sql, "/*M!")) {
		return refuse("跨库查询的步骤里不能用可执行注释（/*! … */）", "executable comments (/*! … */) are not allowed in a cross-database step")
	}
	if extraStatement(sql, driver) {
		return refuse("每一步只能有一条语句", "a step must be a single statement")
	}
	rest, ok := skipComments(sql, driver)
	if !ok {
		return refuse("注释没有结束", "unterminated comment")
	}
	word := strings.ToUpper(firstWord.FindString(rest))
	allowed := word == "SELECT" || word == "WITH" || word == "VALUES"
	if driver != "sqlite" {
		allowed = allowed || word == "TABLE" || word == "SHOW"
	}
	// Write words count only in code: a string may well say "DELETE".
	code := make([]byte, len(sql))
	for i := range code {
		code[i] = ' '
	}
	scanCode(sql, driver, func(i int) { code[i] = sql[i] })
	if !allowed || writeWord.Match(code) {
		if driver == "sqlite" {
			return refuse("本地步骤只能是一条 SELECT、WITH … SELECT 或 VALUES 查询",
				"a local step must be one SELECT, WITH … SELECT or VALUES statement")
		}
		return refuse("跨库查询的步骤只读：只能是一条 SELECT、WITH … SELECT、TABLE、VALUES 或 SHOW（不能有 INSERT、UPDATE、DELETE、MERGE 或 INTO）",
			"a cross-database step only reads: one SELECT, WITH … SELECT, TABLE, VALUES or SHOW statement (no INSERT, UPDATE, DELETE, MERGE or INTO)")
	}
	return nil
}

// extraStatement reports whether sql holds a second statement after a
// top-level semicolon, or cannot be read to the end.
func extraStatement(sql, driver string) bool {
	end, extra := -1, false
	ok := scanCode(sql, driver, func(i int) {
		switch {
		case sql[i] == ';':
			end = i
		case end >= 0 && !isSpace(sql[i]):
			extra = true
		}
	})
	return extra || !ok
}

// scanCode calls code for each byte of sql that is outside quotes and
// comments, with each driver's rules: backslash escapes in MySQL strings,
// dollar quoting in PostgreSQL, [names] in SQLite. It reports false when a
// comment or dollar-quoted string does not end.
func scanCode(sql, driver string, code func(i int)) bool {
	for i := 0; i < len(sql); i++ {
		switch ch := sql[i]; {
		case ch == '\'' || ch == '"' || ch == '`' || (ch == '[' && driver == "sqlite"):
			close := ch
			if ch == '[' {
				close = ']'
			}
			for i++; i < len(sql); i++ {
				if driver == "mysql" && sql[i] == '\\' && ch != '`' {
					i++
					continue
				}
				if sql[i] == close {
					if i+1 < len(sql) && sql[i+1] == close && ch != '[' {
						i++
						continue
					}
					break
				}
			}
		case ch == '-' && strings.HasPrefix(sql[i:], "--"), ch == '#' && driver == "mysql":
			for i < len(sql) && sql[i] != '\n' {
				i++
			}
		case ch == '/' && strings.HasPrefix(sql[i:], "/*"):
			j := strings.Index(sql[i+2:], "*/")
			if j < 0 {
				return false
			}
			i += 2 + j + 1
		case ch == '$' && driver == "postgres" && dollarTag.MatchString(sql[i:]):
			tag := dollarTag.FindString(sql[i:])
			j := strings.Index(sql[i+len(tag):], tag)
			if j < 0 {
				return false
			}
			i += len(tag) + j + len(tag) - 1
		default:
			code(i)
		}
	}
	return true
}

var dollarTag = regexp.MustCompile(`^\$([A-Za-z_][A-Za-z0-9_]*)?\$`)

func isSpace(ch byte) bool {
	return ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' || ch == '\f' || ch == '\v'
}

// --- {{alias.column}} ---------------------------------------------------------

var (
	refPattern = regexp.MustCompile(`\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*([^{}]*?)\s*\}\}`)
	// canonicalNumber is a number as a server prints it: no leading zeros
	// or plus sign, no exponent. Only such values of number columns are
	// written as number literals; everything else is quoted.
	canonicalNumber = regexp.MustCompile(`^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`)
)

// A quoter writes a value as a literal of the target's SQL.
type quoter func(value string) string

func quoteSQLite(v string) string { return "'" + strings.ReplaceAll(v, "'", "''") + "'" }

// quoterFor asks the server how its string literals read: MySQL treats a
// backslash as an escape unless sql_mode has NO_BACKSLASH_ESCAPES;
// PostgreSQL does only with standard_conforming_strings off.
func quoterFor(ctx context.Context, c conn, driver string) (quoter, error) {
	var probe, escapingWhen string
	switch driver {
	case "mysql":
		probe = "SELECT @@SESSION.sql_mode"
	case "postgres":
		probe = "SHOW standard_conforming_strings"
		escapingWhen = "off"
	default:
		return quoteSQLite, nil
	}
	sets, err := c.exec(ctx, probe, 1, false)
	if err != nil {
		return nil, asError(err)
	}
	value := ""
	if len(sets) > 0 && len(sets[0].Rows) > 0 && len(sets[0].Rows[0]) > 0 && sets[0].Rows[0][0] != nil {
		value = *sets[0].Rows[0][0]
	}
	backslash := false
	switch driver {
	case "mysql":
		backslash = !strings.Contains(strings.ToUpper(value), "NO_BACKSLASH_ESCAPES")
	case "postgres":
		backslash = strings.EqualFold(value, escapingWhen)
	}
	return quoteString(backslash), nil
}

func quoteString(backslash bool) quoter {
	return func(v string) string {
		if backslash {
			v = strings.ReplaceAll(v, `\`, `\\`)
		}
		return "'" + strings.ReplaceAll(v, "'", "''") + "'"
	}
}

// literal writes one value: a number column's canonical numbers stay bare,
// everything else is a quoted string.
func literal(v string, kind Kind, quote quoter) string {
	if kind == KindNumber && canonicalNumber.MatchString(v) {
		return v
	}
	return quote(v)
}

// expandRefs replaces each {{alias.column}} with the column's distinct
// values as a comma-separated list of literals, NULL when there are none.
// With batch > 0, a list longer than batch is split, and one statement is
// returned per part; only one list may be that long.
func expandRefs(ctx context.Context, local *localDB, sql string, quote quoter, batch int) ([]string, error) {
	matches := refPattern.FindAllStringSubmatchIndex(sql, -1)
	if len(matches) == 0 {
		return []string{sql}, nil
	}
	type list struct{ items []string }
	lists := map[string]*list{}
	split := ""
	for _, m := range matches {
		alias, column := sql[m[2]:m[3]], sql[m[4]:m[5]]
		key := strings.ToLower(alias) + "." + column
		if lists[key] != nil {
			continue
		}
		cols, ok := local.columns(alias)
		if !ok {
			return nil, fmt.Errorf(lang.Pick(ctx, "{{%s.%s}}：前面没有叫 %s 的步骤", "{{%s.%s}}: no earlier step is named %s"), alias, column, alias)
		}
		col, ok := findColumn(cols, column)
		if !ok {
			return nil, fmt.Errorf(lang.Pick(ctx, "{{%s.%s}}：%s 没有这一列", "{{%s.%s}}: %s has no such column"), alias, column, alias)
		}
		values, err := local.values(ctx, alias, col.Name)
		if err != nil {
			return nil, err
		}
		items := make([]string, len(values))
		for i, v := range values {
			items[i] = literal(v, col.Kind, quote)
		}
		lists[key] = &list{items}
		if batch > 0 && len(items) > batch {
			if split != "" {
				return nil, errors.New(lang.Pick(ctx,
					fmt.Sprintf("一步里只能有一个值超过 %d 个的列表需要分批（%s 和 %s 都超过了）", batch, split, key),
					fmt.Sprintf("only one list in a step may need batches of %d values (%s and %s both do)", batch, split, key)))
			}
			split = key
		}
	}

	write := func(part []string) string {
		var b strings.Builder
		last := 0
		for _, m := range matches {
			b.WriteString(sql[last:m[0]])
			key := strings.ToLower(sql[m[2]:m[3]]) + "." + sql[m[4]:m[5]]
			items := lists[key].items
			if key == split {
				items = part
			}
			if len(items) == 0 {
				b.WriteString("NULL") // IN (NULL) matches nothing
			} else {
				b.WriteString(strings.Join(items, ", "))
			}
			last = m[1]
		}
		b.WriteString(sql[last:])
		return b.String()
	}

	if split == "" {
		return []string{write(nil)}, nil
	}
	all := lists[split].items
	var out []string
	for i := 0; i < len(all); i += batch {
		out = append(out, write(all[i:min(i+batch, len(all))]))
	}
	return out, nil
}

// findColumn matches a column name exactly, else case-insensitively when
// that is unambiguous.
func findColumn(cols []Column, name string) (Column, bool) {
	var found []Column
	for _, c := range cols {
		if c.Name == name {
			return c, true
		}
		if strings.EqualFold(c.Name, name) {
			found = append(found, c)
		}
	}
	if len(found) == 1 {
		return found[0], true
	}
	return Column{}, false
}
