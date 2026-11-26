package secret

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestSealOpenRoundTrip(t *testing.T) {
	box := mustBox(t)
	sealed := box.Seal([]byte("hunter2"), []byte("conn:1"))

	if bytes.Contains(sealed, []byte("hunter2")) {
		t.Fatal("ciphertext contains plaintext")
	}
	got, err := box.Open(sealed, []byte("conn:1"))
	if err != nil || string(got) != "hunter2" {
		t.Fatalf("Open = %q, %v", got, err)
	}
}

func TestOpenRejectsWrongLabel(t *testing.T) {
	box := mustBox(t)
	sealed := box.Seal([]byte("hunter2"), []byte("conn:1"))
	if _, err := box.Open(sealed, []byte("conn:2")); err == nil {
		t.Fatal("expected error for mismatched label")
	}
}

func TestSealUsesFreshNonce(t *testing.T) {
	box := mustBox(t)
	a := box.Seal([]byte("x"), nil)
	b := box.Seal([]byte("x"), nil)
	if bytes.Equal(a, b) {
		t.Fatal("two seals of the same value are identical")
	}
}

func TestLoadOrCreatePersistsKey(t *testing.T) {
	path := filepath.Join(t.TempDir(), "secret.key")
	first, err := LoadOrCreate(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("key file mode = %o, want 600", perm)
	}

	second, err := LoadOrCreate(path)
	if err != nil {
		t.Fatal(err)
	}
	got, err := second.Open(first.Seal([]byte("v"), nil), nil)
	if err != nil || string(got) != "v" {
		t.Fatalf("reloaded key cannot open: %q, %v", got, err)
	}
}

func mustBox(t *testing.T) *Box {
	t.Helper()
	box, err := New(bytes.Repeat([]byte{7}, keySize))
	if err != nil {
		t.Fatal(err)
	}
	return box
}
