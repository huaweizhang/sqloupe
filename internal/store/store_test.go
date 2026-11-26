package store

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"db-web/internal/secret"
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

func TestDeletingConnectionDetachesTabs(t *testing.T) {
	s, _ := openTestStore(t)
	c, _ := s.CreateConnection(ctx, pgInput(nil))
	tab, err := s.CreateTab(ctx, "Query 1", &c.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteConnection(ctx, c.ID); err != nil {
		t.Fatal(err)
	}
	tabs, _ := s.ListTabs(ctx)
	if len(tabs) != 1 || tabs[0].ID != tab.ID || tabs[0].ConnectionID != nil {
		t.Fatalf("tabs after delete = %+v", tabs)
	}
}

func TestTabIDsAreNotReused(t *testing.T) {
	s, _ := openTestStore(t)
	first, _ := s.CreateTab(ctx, "Query 1", nil)
	if err := s.DeleteTab(ctx, first.ID); err != nil {
		t.Fatal(err)
	}
	second, _ := s.CreateTab(ctx, "Query 2", nil)
	if second.ID == first.ID {
		t.Fatalf("tab id %d was reused", first.ID)
	}
}

func TestTabPatch(t *testing.T) {
	s, _ := openTestStore(t)
	tab, _ := s.CreateTab(ctx, "Query 1", nil)

	got, err := s.UpdateTab(ctx, tab.ID, TabPatch{Content: ptr("select 1")})
	if err != nil {
		t.Fatal(err)
	}
	if got.Content != "select 1" || got.Title != "Query 1" {
		t.Fatalf("patched tab = %+v", got)
	}
	if _, err := s.UpdateTab(ctx, 999, TabPatch{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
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

// The default data directory on macOS is ~/Library/Application Support/db-web.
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
	if _, err := s.CreateTab(ctx, "persisted", nil); err != nil {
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
