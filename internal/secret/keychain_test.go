package secret

import (
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zalando/go-keyring"
)

// fakeKeychain is an in-memory keychain; setErr/getErr make it fail.
type fakeKeychain struct {
	items  map[string]string
	setErr error
	getErr error
}

func newFake() *fakeKeychain { return &fakeKeychain{items: map[string]string{}} }

func (f *fakeKeychain) Get(service, account string) (string, error) {
	if f.getErr != nil {
		return "", f.getErr
	}
	v, ok := f.items[service+"/"+account]
	if !ok {
		return "", keyring.ErrNotFound
	}
	return v, nil
}

func (f *fakeKeychain) Set(service, account, value string) error {
	if f.setErr != nil {
		return f.setErr
	}
	f.items[service+"/"+account] = value
	return nil
}

func (f *fakeKeychain) Delete(service, account string) error {
	if _, ok := f.items[service+"/"+account]; !ok {
		return keyring.ErrNotFound
	}
	delete(f.items, service+"/"+account)
	return nil
}

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func mustLoad(t *testing.T, dir string, mode Mode, kc keychain, goos string) (*Box, Source) {
	t.Helper()
	box, src, err := load(dir, mode, kc, goos, quiet)
	if err != nil {
		t.Fatal(err)
	}
	return box, src
}

// sameKey reports whether b opens what a sealed.
func sameKey(a, b *Box) bool {
	got, err := b.Open(a.Seal([]byte("v"), nil), nil)
	return err == nil && string(got) == "v"
}

func exists(t *testing.T, path string) bool {
	t.Helper()
	_, err := os.Stat(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	return err == nil
}

func TestFirstRunOnMacUsesKeychain(t *testing.T) {
	dir, kc := t.TempDir(), newFake()
	first, src := mustLoad(t, dir, ModeAuto, kc, "darwin")
	if src != SourceKeychain {
		t.Fatalf("source = %s, want keychain", src)
	}
	if exists(t, filepath.Join(dir, KeyFile)) {
		t.Fatal("key file written although the key is in the keychain")
	}
	if len(kc.items) != 1 {
		t.Fatalf("keychain has %d items, want 1", len(kc.items))
	}
	for _, v := range kc.items {
		if strings.ContainsAny(v, "\x00\n") {
			t.Fatalf("keychain value is not text-encoded: %q", v)
		}
	}

	second, src := mustLoad(t, dir, ModeAuto, kc, "darwin")
	if src != SourceKeychain || !sameKey(first, second) {
		t.Fatal("reload did not return the same key from the keychain")
	}
}

func TestAutoElsewhereUsesFile(t *testing.T) {
	dir, kc := t.TempDir(), newFake()
	_, src := mustLoad(t, dir, ModeAuto, kc, "linux")
	if src != SourceFile || !exists(t, filepath.Join(dir, KeyFile)) || len(kc.items) != 0 {
		t.Fatalf("source = %s, keychain items = %d; want file only", src, len(kc.items))
	}
}

func TestMigratesExistingKeyFile(t *testing.T) {
	dir, kc := t.TempDir(), newFake()
	old, err := LoadOrCreate(filepath.Join(dir, KeyFile))
	if err != nil {
		t.Fatal(err)
	}

	moved, src := mustLoad(t, dir, ModeAuto, kc, "darwin")
	if src != SourceKeychain || !sameKey(old, moved) {
		t.Fatal("migration changed the key")
	}
	if exists(t, filepath.Join(dir, KeyFile)) {
		t.Fatal("key file still present after migration")
	}
	if !exists(t, filepath.Join(dir, RefFile)) {
		t.Fatal("keychain reference not written")
	}

	again, src := mustLoad(t, dir, ModeAuto, kc, "darwin")
	if src != SourceKeychain || !sameKey(old, again) {
		t.Fatal("key from keychain differs from the migrated file")
	}
}

func TestMigrationFailureKeepsFile(t *testing.T) {
	dir, kc := t.TempDir(), newFake()
	old, err := LoadOrCreate(filepath.Join(dir, KeyFile))
	if err != nil {
		t.Fatal(err)
	}
	kc.setErr = errors.New("User interaction is not allowed.")

	box, src := mustLoad(t, dir, ModeKeychain, kc, "darwin")
	if src != SourceFile || !sameKey(old, box) {
		t.Fatal("failed migration did not fall back to the existing file")
	}
	if !exists(t, filepath.Join(dir, KeyFile)) || exists(t, filepath.Join(dir, RefFile)) {
		t.Fatal("failed migration touched the key file or wrote a reference")
	}
}

func TestMigrationRejectsCorruptReadBack(t *testing.T) {
	dir := t.TempDir()
	if _, err := LoadOrCreate(filepath.Join(dir, KeyFile)); err != nil {
		t.Fatal(err)
	}
	kc := &corruptingKeychain{newFake()}
	_, src := mustLoad(t, dir, ModeAuto, kc, "darwin")
	if src != SourceFile || !exists(t, filepath.Join(dir, KeyFile)) {
		t.Fatal("key file deleted although the keychain returned a different key")
	}
}

type corruptingKeychain struct{ *fakeKeychain }

// Set stores a key that differs from the one given in its first byte.
func (k *corruptingKeychain) Set(service, account, value string) error {
	key, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		return err
	}
	key[0] ^= 0xff
	return k.fakeKeychain.Set(service, account, base64.StdEncoding.EncodeToString(key))
}

func TestMissingKeychainEntryIsAnError(t *testing.T) {
	dir, kc := t.TempDir(), newFake()
	mustLoad(t, dir, ModeAuto, kc, "darwin")
	kc.items = map[string]string{} // e.g. data directory copied to another Mac

	for _, mode := range []Mode{ModeAuto, ModeKeychain} {
		if _, _, err := load(dir, mode, kc, "darwin", quiet); err == nil || !strings.Contains(err.Error(), "missing") {
			t.Fatalf("%s: err = %v, want missing-entry error", mode, err)
		}
	}
	if exists(t, filepath.Join(dir, KeyFile)) {
		t.Fatal("a new key file was generated over a keychain-backed data directory")
	}
}

func TestKeychainErrorDoesNotCreateNewKey(t *testing.T) {
	dir, kc := t.TempDir(), newFake()
	mustLoad(t, dir, ModeAuto, kc, "darwin")
	kc.getErr = errors.New("keychain locked")

	if _, _, err := load(dir, ModeAuto, kc, "darwin", quiet); err == nil {
		t.Fatal("expected error when the keychain cannot be read")
	}
	if exists(t, filepath.Join(dir, KeyFile)) {
		t.Fatal("a new key file was generated while the keychain was unreadable")
	}
}

func TestReferenceIsHonouredOnAnyPlatform(t *testing.T) {
	dir, kc := t.TempDir(), newFake()
	first, _ := mustLoad(t, dir, ModeKeychain, kc, "linux")
	second, src := mustLoad(t, dir, ModeAuto, kc, "linux")
	if src != SourceKeychain || !sameKey(first, second) {
		t.Fatal("auto mode ignored an existing keychain reference")
	}
}

func TestFileModeMovesKeyOutOfKeychain(t *testing.T) {
	dir, kc := t.TempDir(), newFake()
	first, _ := mustLoad(t, dir, ModeAuto, kc, "darwin")

	back, src := mustLoad(t, dir, ModeFile, kc, "darwin")
	if src != SourceFile || !sameKey(first, back) {
		t.Fatal("moving back to a file changed the key")
	}
	if !exists(t, filepath.Join(dir, KeyFile)) || exists(t, filepath.Join(dir, RefFile)) || len(kc.items) != 0 {
		t.Fatal("key not moved cleanly from the keychain to the file")
	}
	again, src := mustLoad(t, dir, ModeFile, kc, "darwin")
	if src != SourceFile || !sameKey(first, again) {
		t.Fatal("reload after moving back lost the key")
	}
}

func TestFileModeWithMissingEntryIsAnError(t *testing.T) {
	dir, kc := t.TempDir(), newFake()
	mustLoad(t, dir, ModeAuto, kc, "darwin")
	kc.items = map[string]string{}
	if _, _, err := load(dir, ModeFile, kc, "darwin", quiet); err == nil {
		t.Fatal("file mode generated a new key although the keychain entry is missing")
	}
	if exists(t, filepath.Join(dir, KeyFile)) {
		t.Fatal("a new key file was generated")
	}
}

// racingKeychain simulates another instance writing RefFile first.
type racingKeychain struct {
	*fakeKeychain
	refPath string
}

func (k *racingKeychain) Set(service, account, value string) error {
	os.WriteFile(k.refPath, []byte("data-key-other\n"), 0o600)
	return k.fakeKeychain.Set(service, account, value)
}

func TestConcurrentFirstRunDoesNotCreateKeyFile(t *testing.T) {
	dir := t.TempDir()
	kc := &racingKeychain{newFake(), filepath.Join(dir, RefFile)}
	if _, _, err := load(dir, ModeAuto, kc, "darwin", quiet); err == nil {
		t.Fatal("expected an error when another instance wrote the reference first")
	}
	if exists(t, filepath.Join(dir, KeyFile)) {
		t.Fatal("a key file was created next to another instance's keychain reference")
	}
}

func TestFirstRunFallsBackWhenKeychainUnavailable(t *testing.T) {
	kc := newFake()
	kc.setErr = errors.New("no keychain")

	dir := t.TempDir()
	_, src := mustLoad(t, dir, ModeAuto, kc, "darwin")
	if src != SourceFile || !exists(t, filepath.Join(dir, KeyFile)) {
		t.Fatal("auto mode did not fall back to a key file")
	}

	if _, _, err := load(t.TempDir(), ModeKeychain, kc, "darwin", quiet); err == nil {
		t.Fatal("explicit keychain mode fell back to a file")
	}
}

func TestDirectoriesGetSeparateKeys(t *testing.T) {
	kc := newFake()
	a, _ := mustLoad(t, t.TempDir(), ModeAuto, kc, "darwin")
	b, _ := mustLoad(t, t.TempDir(), ModeAuto, kc, "darwin")
	if sameKey(a, b) || len(kc.items) != 2 {
		t.Fatal("two data directories share a keychain entry")
	}
}

func TestParseMode(t *testing.T) {
	for _, s := range []string{"auto", "keychain", "file"} {
		if _, err := ParseMode(s); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := ParseMode("vault"); err == nil {
		t.Fatal("expected error for unknown mode")
	}
}
