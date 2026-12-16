package engine

import (
	"context"
	"testing"
)

// editFixture creates edit_t: a bigint key around 2^53, where a comparison
// as doubles cannot tell keys apart, and columns for NULL, text and JSON.
func editFixture(t *testing.T, r *runner) (schema string, base Edit) {
	t.Helper()
	schema, text, json := "public", "text", "jsonb"
	if r.target.Driver == "mysql" {
		schema, json = r.target.Database, "json"
	}
	r.ok("DROP TABLE IF EXISTS edit_t",
		"CREATE TABLE edit_t (id bigint PRIMARY KEY, name varchar(50), note "+text+", n int NOT NULL DEFAULT 7, doc "+json+")",
		"INSERT INTO edit_t (id, name, note, n) VALUES (9007199254740992, 'a', NULL, 1), (9007199254740993, 'b', 'x', 2)")
	t.Cleanup(func() { r.run("DROP TABLE IF EXISTS edit_t") })
	return schema, Edit{
		Schema:  schema,
		Table:   "edit_t",
		Key:     []string{"id"},
		Columns: []string{"id", "name", "note", "n"},
		Numbers: []string{"id", "n"},
	}
}

func (r *runner) edit(e Edit) EditResult {
	r.t.Helper()
	res, err := r.session.Edit(context.Background(), Request{
		ConnectionID: 1,
		Target:       func(context.Context) (Target, error) { return r.target, nil },
	}, e)
	if err != nil {
		r.t.Fatal(err)
	}
	return res
}

func (r *runner) editOK(e Edit) EditResult {
	r.t.Helper()
	res := r.edit(e)
	if res.Error != nil {
		r.t.Fatalf("edit failed at %d: %+v\n%v", res.Failed, res.Error, res.Statements)
	}
	return res
}

// rowOf reads edit_t's row with the id, as text.
func (r *runner) rowOf(id string) []*string {
	r.t.Helper()
	rows := r.ok("SELECT id, name, note, n FROM edit_t WHERE id = " + id).Results[0].Rows
	if len(rows) == 0 {
		return nil
	}
	return rows[0]
}

func update(key string, set ...Assign) Change {
	return Change{Op: "update", Key: strs(key), Set: set}
}

func set(column string, value *string) Assign { return Assign{Column: column, Value: value} }

func ptr(s string) *string { return &s }

func TestEditUpdates(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		_, e := editFixture(t, r)

		// NULL and the empty string swap places; the neighbouring key is untouched.
		e.Changes = []Change{update("9007199254740993", set("name", ptr("")), set("note", nil))}
		res := r.editOK(e)
		want := strs("9007199254740993", "", "", "2")
		want[2] = nil
		if !sameRow(res.Rows[0], want) {
			t.Errorf("returned row = %v", showRow(res.Rows[0]))
		}
		if got := r.rowOf("9007199254740992"); *got[1] != "a" || got[2] != nil {
			t.Errorf("the neighbour changed: %v", showRow(got))
		}
		if res.Transaction != TxNone {
			t.Errorf("transaction = %q after the edit", res.Transaction)
		}

		// Quotes, backslashes, newlines and JSON arrive as typed.
		tricky := "it's a \\path\\ and\nanother line; -- not a comment"
		e.Changes = []Change{update("9007199254740992", set("note", ptr(tricky)), set("doc", ptr(`{"a": [1, 2]}`)))}
		r.editOK(e)
		if got := r.rowOf("9007199254740992"); got[2] == nil || *got[2] != tricky {
			t.Errorf("note = %v", show(got[2]))
		}

		// Writing the values a row already has (MySQL counts 0 changed rows).
		e.Changes = []Change{update("9007199254740992", set("n", ptr("1")))}
		if res := r.editOK(e); res.Rows[0] == nil || *res.Rows[0][3] != "1" {
			t.Errorf("unchanged update returned %v", res.Rows)
		}

		// The key itself changes; the row is read back under the new one.
		e.Changes = []Change{update("9007199254740993", set("id", ptr("5")))}
		if res := r.editOK(e); res.Rows[0] == nil || *res.Rows[0][0] != "5" {
			t.Errorf("key change returned %v", res.Rows)
		}
		if r.rowOf("9007199254740993") != nil || r.rowOf("5") == nil {
			t.Error("the key did not change")
		}
	})
}

// TestEditAllOrNothing: a change that finds no row undoes the ones before it.
func TestEditAllOrNothing(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		_, e := editFixture(t, r)
		e.Changes = []Change{
			update("9007199254740992", set("name", ptr("changed"))),
			{Op: "delete", Key: strs("12345")},
		}
		res := r.edit(e)
		if res.Error == nil || res.Failed != 1 {
			t.Fatalf("failed = %d, error %+v", res.Failed, res.Error)
		}
		if got := r.rowOf("9007199254740992"); *got[1] != "a" {
			t.Errorf("the first change stayed: %v", showRow(got))
		}
		if r.session.TxState() != TxNone {
			t.Errorf("transaction = %q", r.session.TxState())
		}

		// A database error (NOT NULL) fails the same way.
		e.Changes = []Change{{Op: "delete", Key: strs("9007199254740992")}, update("9007199254740993", set("n", nil))}
		if res := r.edit(e); res.Error == nil || res.Failed != 1 {
			t.Fatalf("NOT NULL: failed = %d, error %+v", res.Failed, res.Error)
		}
		if r.rowOf("9007199254740992") == nil {
			t.Error("the delete stayed")
		}
	})
}

func TestEditInsertsAndDeletes(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		_, e := editFixture(t, r)
		e.Changes = []Change{
			{Op: "delete", Key: strs("9007199254740992")},
			{Op: "insert", Set: []Assign{set("id", ptr("10")), set("name", ptr("new"))}},
		}
		res := r.editOK(e)
		if res.Rows[0] != nil {
			t.Errorf("delete returned %v", showRow(res.Rows[0]))
		}
		// The default comes back with the row.
		if !sameRow(res.Rows[1], []*string{ptr("10"), ptr("new"), nil, ptr("7")}) {
			t.Errorf("insert returned %v", showRow(res.Rows[1]))
		}
		if r.rowOf("9007199254740992") != nil {
			t.Error("the row was not deleted")
		}

		// A generated key is read back too.
		auto := "id serial PRIMARY KEY"
		if r.target.Driver == "mysql" {
			auto = "id int AUTO_INCREMENT PRIMARY KEY"
		}
		r.ok("DROP TABLE IF EXISTS edit_auto", "CREATE TABLE edit_auto ("+auto+", v varchar(10) DEFAULT 'dflt')")
		t.Cleanup(func() { r.run("DROP TABLE IF EXISTS edit_auto") })
		a := Edit{Schema: e.Schema, Table: "edit_auto", Key: []string{"id"}, Columns: []string{"id", "v"}, Numbers: []string{"id"},
			Changes: []Change{{Op: "insert", Set: []Assign{set("v", ptr("x"))}}, {Op: "insert"}}}
		res = r.editOK(a)
		if !sameRow(res.Rows[0], strs("1", "x")) || !sameRow(res.Rows[1], strs("2", "dflt")) {
			t.Errorf("generated keys: %v, %v", showRow(res.Rows[0]), showRow(res.Rows[1]))
		}
	})
}

// TestEditInsideATransaction: the user's transaction stays open, with the
// changes in it, and a failed edit undoes only its own changes.
func TestEditInsideATransaction(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		_, e := editFixture(t, r)
		r.ok("BEGIN", "UPDATE edit_t SET name = 'mine' WHERE id = 9007199254740992")

		e.Changes = []Change{update("9007199254740993", set("name", ptr("edited")))}
		if res := r.editOK(e); res.Transaction != TxActive {
			t.Fatalf("transaction = %q after the edit", res.Transaction)
		}
		e.Changes = []Change{update("9007199254740993", set("name", ptr("again"))), {Op: "delete", Key: strs("1")}}
		if res := r.edit(e); res.Error == nil || res.Transaction != TxActive {
			t.Fatalf("failing edit: %+v, transaction %q", res.Error, res.Transaction)
		}
		if got := r.rowOf("9007199254740993"); *got[1] != "edited" {
			t.Errorf("after the failed edit: %v", showRow(got))
		}
		if got := r.rowOf("9007199254740992"); *got[1] != "mine" {
			t.Errorf("the user's own change is gone: %v", showRow(got))
		}

		r.ok("ROLLBACK")
		if got := r.rowOf("9007199254740993"); *got[1] != "b" {
			t.Errorf("after ROLLBACK: %v", showRow(got))
		}
	})
}

// TestColumnSources: plain columns name their table column, aliased ones
// too; expressions have none.
func TestColumnSources(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		schema, _ := editFixture(t, r)
		cols := r.ok("SELECT id AS x, name, upper(name) AS u FROM edit_t").Results[0].Columns
		if cols[2].Source != nil {
			t.Errorf("expression source = %+v", cols[2].Source)
		}
		if r.target.Driver == "mysql" {
			want := Source{Schema: schema, Table: "edit_t", Column: "id"}
			if cols[0].Source == nil || *cols[0].Source != want {
				t.Errorf("source = %+v", cols[0].Source)
			}
			return
		}
		cat, err := LoadCatalog(context.Background(), r.target)
		if err != nil {
			t.Fatal(err)
		}
		var table *Table
		for _, s := range cat.Schemas {
			for i := range s.Tables {
				if s.Name == schema && s.Tables[i].Name == "edit_t" {
					table = &s.Tables[i]
				}
			}
		}
		if table == nil || cols[0].Source == nil || cols[0].Source.OID != table.OID || table.OID == 0 {
			t.Fatalf("source %+v, table %+v", cols[0].Source, table)
		}
		if a := cols[1].Source.Attnum; a != table.Columns[1].Attnum || a != 2 {
			t.Errorf("attnum = %d, catalog %d", a, table.Columns[1].Attnum)
		}
	})
}

func sameRow(got, want []*string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if !sameValue(got[i], want[i]) {
			return false
		}
	}
	return true
}

func showRow(row []*string) []string {
	out := make([]string, len(row))
	for i, v := range row {
		out[i] = show(v)
	}
	return out
}

// TestEditWithAutocommitOff: MySQL with autocommit off leaves the changes
// in the transaction their first statement opened, for the user to commit;
// a failed edit leaves nothing behind.
func TestEditWithAutocommitOff(t *testing.T) {
	forEachDriver(t, func(t *testing.T, d dialect, r *runner) {
		if r.target.Driver != "mysql" {
			t.Skip("PostgreSQL has no autocommit setting")
		}
		_, e := editFixture(t, r)
		r.ok("SET autocommit = 0")
		t.Cleanup(func() { r.run("ROLLBACK", "SET autocommit = 1") })

		e.Changes = []Change{update("9007199254740993", set("name", ptr("edited"))), {Op: "delete", Key: strs("1")}}
		if res := r.edit(e); res.Error == nil || res.Transaction != TxNone {
			t.Fatalf("failing edit: %+v, transaction %q", res.Error, res.Transaction)
		}
		if got := r.rowOf("9007199254740993"); *got[1] != "b" {
			t.Errorf("after the failed edit: %v", showRow(got))
		}
		r.ok("ROLLBACK") // the read above opened a transaction

		e.Changes = []Change{update("9007199254740993", set("name", ptr("edited")))}
		if res := r.editOK(e); res.Transaction != TxActive {
			t.Fatalf("transaction = %q after the edit, want it left open", res.Transaction)
		}
		r.ok("ROLLBACK")
		if got := r.rowOf("9007199254740993"); *got[1] != "b" {
			t.Errorf("the edit was committed: %v", showRow(got))
		}
	})
}
