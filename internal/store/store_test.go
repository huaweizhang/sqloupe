package store

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"sqloupe/internal/secret"
)

var ctx = context.Background()

func TestPasswordIsEncryptedAtRest(t *testing.T) {
	s, path := openTestStore(t)
	const password = "very-distinctive-password-42"

	c, err := s.CreateConnection(ctx, pgInput(ptr(password)))
	if err != nil {
		t.Fatal(err)
	}
	if !c.HasPassword {
		t.Fatal("HasPassword = false after setting a password")
	}

	got, err := s.ConnectionPassword(ctx, c.ID)
	if err != nil || got != password {
		t.Fatalf("ConnectionPassword = %q, %v", got, err)
	}

	s.Close()
	for _, file := range []string{path, path + "-wal"} {
		raw, err := os.ReadFile(file)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(raw, []byte(password)) {
			t.Fatalf("%s contains the plaintext password", filepath.Base(file))
		}
	}
}

func TestUpdateKeepsPasswordWhenNil(t *testing.T) {
	s, _ := openTestStore(t)
	c, _ := s.CreateConnection(ctx, pgInput(ptr("secret")))

	in := pgInput(nil)
	in.Name = "renamed"
	updated, err := s.UpdateConnection(ctx, c.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if updated.Name != "renamed" || !updated.HasPassword {
		t.Fatalf("unexpected connection after update: %+v", updated)
	}
	if got, _ := s.ConnectionPassword(ctx, c.ID); got != "secret" {
		t.Fatalf("password changed to %q", got)
	}

	if _, err := s.UpdateConnection(ctx, c.ID, pgInput(ptr(""))); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.ConnectionPassword(ctx, c.ID); got != "" {
		t.Fatalf("password not cleared: %q", got)
	}
}

func TestCreateConnectionValidates(t *testing.T) {
	s, _ := openTestStore(t)
	in := pgInput(nil)
	in.Port = 0
	_, err := s.CreateConnection(ctx, in)
	var verr *ValidationError
	if !errors.As(err, &verr) {
		t.Fatalf("err = %v, want ValidationError", err)
	}
}

func TestDeletingConnectionDeletesItsTabs(t *testing.T) {
	s, _ := openTestStore(t)
	c, _ := s.CreateConnection(ctx, pgInput(nil))
	other, _ := s.CreateConnection(ctx, pgInput(nil))
	tab, err := s.CreateTab(ctx, NewTab{Title: "Query 1", ConnectionID: c.ID})
	if err != nil {
		t.Fatal(err)
	}
	kept, _ := s.CreateTab(ctx, NewTab{Title: "Query 1", ConnectionID: other.ID})

	if ids, _ := s.ConnectionTabIDs(ctx, c.ID); len(ids) != 1 || ids[0] != tab.ID {
		t.Fatalf("ConnectionTabIDs = %v", ids)
	}
	if err := s.DeleteConnection(ctx, c.ID); err != nil {
		t.Fatal(err)
	}
	tabs, _ := s.ListTabs(ctx)
	if len(tabs) != 1 || tabs[0].ID != kept.ID {
		t.Fatalf("tabs after delete = %+v", tabs)
	}
}

func TestTabNeedsAConnection(t *testing.T) {
	s, _ := openTestStore(t)
	var verr *ValidationError
	if _, err := s.CreateTab(ctx, NewTab{Title: "Query 1", ConnectionID: 42}); !errors.As(err, &verr) {
		t.Fatalf("err = %v, want ValidationError", err)
	}
}

func TestTabIDsAreNotReused(t *testing.T) {
	s, _ := openTestStore(t)
	c, _ := s.CreateConnection(ctx, pgInput(nil))
	first, _ := s.CreateTab(ctx, NewTab{Title: "Query 1", ConnectionID: c.ID})
	if err := s.DeleteTab(ctx, first.ID); err != nil {
		t.Fatal(err)
	}
	second, _ := s.CreateTab(ctx, NewTab{Title: "Query 2", ConnectionID: c.ID})
	if second.ID == first.ID {
		t.Fatalf("tab id %d was reused", first.ID)
	}
}

func TestTabPatch(t *testing.T) {
	s, _ := openTestStore(t)
	c, _ := s.CreateConnection(ctx, pgInput(nil))
	tab, _ := s.CreateTab(ctx, NewTab{Title: "Query 1", Content: "select 0", ConnectionID: c.ID})
	if tab.Content != "select 0" || tab.ConnectionID != c.ID || tab.Database != "" {
		t.Fatalf("created tab = %+v", tab)
	}

	got, err := s.UpdateTab(ctx, tab.ID, TabPatch{Content: ptr("select 1"), Database: ptr("shop")})
	if err != nil {
		t.Fatal(err)
	}
	if got.Content != "select 1" || got.Database != "shop" || got.Title != "Query 1" {
		t.Fatalf("patched tab = %+v", got)
	}
	if _, err := s.UpdateTab(ctx, 999, TabPatch{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
}

// Version 1 let tabs exist without a connection and kept them when their
// connection was deleted; version 2 ties each tab to one connection.
func TestMigrateTabsToConnections(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data.db")
	v1, err := migrations.ReadFile("migrations/001_init.sql")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []string{
		string(v1),
		`PRAGMA user_version = 1`,
		`INSERT INTO connections (id, name, driver, host, port, created_at, updated_at)
		 VALUES (7, 'pg', 'postgres', 'h', 5432, '', ''), (9, 'my', 'mysql', 'h', 3306, '', '')`,
		`INSERT INTO tabs (id, title, content, connection_id, position, updated_at) VALUES
		 (1, 'loose', 'select 1', NULL, 1, ''),
		 (2, 'mine', 'select 2', 9, 2, ''),
		 (5, 'closed', '', 9, 3, '')`,
		`DELETE FROM tabs WHERE id = 5`, // the id counter stays at 5
	} {
		if _, err := raw.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	raw.Close()

	box, _ := secret.New(bytes.Repeat([]byte{1}, 32))
	s, err := Open(path, box)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	tabs, _ := s.ListTabs(ctx)
	if len(tabs) != 2 || tabs[0].ConnectionID != 7 || tabs[0].Content != "select 1" ||
		tabs[1].ConnectionID != 9 || tabs[1].Title != "mine" {
		t.Fatalf("migrated tabs = %+v", tabs)
	}
	if tab, _ := s.CreateTab(ctx, NewTab{Title: "new", ConnectionID: 7}); tab.ID <= 5 {
		t.Fatalf("new tab id %d reuses a closed tab's id", tab.ID)
	}
	if err := s.DeleteConnection(ctx, 9); err != nil {
		t.Fatal(err)
	}
	if ids, _ := s.ConnectionTabIDs(ctx, 9); len(ids) != 0 {
		t.Fatalf("tabs of a deleted connection = %v", ids)
	}
}

func TestMigrateDropsTabsWithoutAnyConnection(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data.db")
	v1, _ := migrations.ReadFile("migrations/001_init.sql")
	raw, _ := sql.Open("sqlite", path)
	for _, stmt := range []string{
		string(v1),
		`PRAGMA user_version = 1`,
		`INSERT INTO tabs (title, content, position, updated_at) VALUES ('loose', '', 1, '')`,
	} {
		if _, err := raw.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	raw.Close()

	box, _ := secret.New(bytes.Repeat([]byte{1}, 32))
	s, err := Open(path, box)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if tabs, _ := s.ListTabs(ctx); len(tabs) != 0 {
		t.Fatalf("tabs = %+v", tabs)
	}
}

func TestHistoryFilterAndPaging(t *testing.T) {
	s, _ := openTestStore(t)
	for _, q := range []string{"select 1", "SELECT name FROM users", "update users set x = 1"} {
		if err := s.AddHistory(ctx, HistoryEntry{ConnectionName: "pg", SQL: q, Status: "ok", StartedAt: time.Now()}); err != nil {
			t.Fatal(err)
		}
	}

	matched, _ := s.ListHistory(ctx, HistoryFilter{Search: "users"})
	if len(matched) != 2 || matched[0].SQL != "update users set x = 1" {
		t.Fatalf("search result = %+v", matched)
	}

	page, _ := s.ListHistory(ctx, HistoryFilter{BeforeID: matched[0].ID, Limit: 1})
	if len(page) != 1 || page[0].SQL != "SELECT name FROM users" {
		t.Fatalf("page = %+v", page)
	}
}

func TestDeleteHistoryEntry(t *testing.T) {
	s, _ := openTestStore(t)
	for _, q := range []string{"select 1", "select 2"} {
		s.AddHistory(ctx, HistoryEntry{ConnectionName: "pg", SQL: q, Status: "ok", StartedAt: time.Now()})
	}
	list, _ := s.ListHistory(ctx, HistoryFilter{})
	if err := s.DeleteHistory(ctx, list[0].ID); err != nil {
		t.Fatal(err)
	}
	left, _ := s.ListHistory(ctx, HistoryFilter{})
	if len(left) != 1 || left[0].SQL != "select 1" {
		t.Fatalf("history after delete = %+v", left)
	}
	if err := s.DeleteHistory(ctx, list[0].ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleting twice: err = %v, want ErrNotFound", err)
	}
}

func TestClearHistoryOfOneConnection(t *testing.T) {
	s, _ := openTestStore(t)
	a, _ := s.CreateConnection(ctx, pgInput(nil))
	b, _ := s.CreateConnection(ctx, pgInput(nil))
	for _, id := range []int64{a.ID, b.ID, a.ID} {
		s.AddHistory(ctx, HistoryEntry{ConnectionID: &id, ConnectionName: "pg", SQL: "select 1", Status: "ok", StartedAt: time.Now()})
	}
	if list, _ := s.ListHistory(ctx, HistoryFilter{}); list[0].RowCountAtLeast {
		t.Fatal("rowCountAtLeast set without being asked")
	}
	s.AddHistory(ctx, HistoryEntry{ConnectionID: &a.ID, ConnectionName: "pg", SQL: "select big", Status: "ok", RowCount: 1001, RowCountAtLeast: true, StartedAt: time.Now()})
	if list, _ := s.ListHistory(ctx, HistoryFilter{Limit: 1}); !list[0].RowCountAtLeast || list[0].RowCount != 1001 {
		t.Fatalf("rowCountAtLeast not kept: %+v", list[0])
	}
	if err := s.ClearHistory(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	left, _ := s.ListHistory(ctx, HistoryFilter{})
	if len(left) != 1 || *left[0].ConnectionID != b.ID {
		t.Fatalf("history after clearing one connection = %+v", left)
	}
	if err := s.ClearHistory(ctx, 0); err != nil {
		t.Fatal(err)
	}
	if left, _ := s.ListHistory(ctx, HistoryFilter{}); len(left) != 0 {
		t.Fatalf("history after clearing all = %+v", left)
	}
}

func TestSettingsDefaultsAndRoundTrip(t *testing.T) {
	s, _ := openTestStore(t)
	st, err := s.GetSettings(ctx)
	if err != nil || st != DefaultSettings() {
		t.Fatalf("GetSettings = %+v, %v", st, err)
	}
	st.RowLimit = 5000
	st.Theme = "dark"
	if err := s.PutSettings(ctx, st); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.GetSettings(ctx); got != st {
		t.Fatalf("settings = %+v, want %+v", got, st)
	}
	if err := s.PutSettings(ctx, Settings{RowLimit: 0, Theme: "dark"}); err == nil {
		t.Fatal("expected validation error")
	}
}

func openTestStore(t *testing.T) (*Store, string) {
	t.Helper()
	box, err := secret.New(bytes.Repeat([]byte{1}, 32))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "data.db")
	s, err := Open(path, box)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s, path
}

func pgInput(password *string) ConnectionInput {
	return ConnectionInput{
		ConnectionSettings: ConnectionSettings{
			Name: "local pg", Driver: "postgres", Host: "127.0.0.1", Port: 5432,
			Username: "postgres", TLS: "disable",
		},
		Password: password,
	}
}

func ptr[T any](v T) *T { return &v }

// The default data directory on macOS is ~/Library/Application Support/sqloupe.
func TestPathWithSpacesAndSpecialCharacters(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Application Support", "db web #1?x=y")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	box, _ := secret.New(bytes.Repeat([]byte{1}, 32))
	path := filepath.Join(dir, "data.db")

	s, err := Open(path, box)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := s.CreateConnection(ctx, pgInput(nil))
	if _, err := s.CreateTab(ctx, NewTab{Title: "persisted", ConnectionID: c.ID}); err != nil {
		t.Fatal(err)
	}
	s.Close()

	s, err = Open(path, box)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if tabs, _ := s.ListTabs(ctx); len(tabs) != 1 || tabs[0].Title != "persisted" {
		t.Fatalf("tabs after reopen = %+v", tabs)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("database not created at the expected path: %v", err)
	}
}
