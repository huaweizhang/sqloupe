package secret

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/zalando/go-keyring"
)

// Mode says where the key is kept.
type Mode string

const (
	// ModeAuto uses the system keychain on macOS and the key file elsewhere.
	// A data directory whose key already lives in the keychain stays there.
	ModeAuto Mode = "auto"
	// ModeKeychain keeps the key in the system keychain (macOS Keychain,
	// Linux Secret Service, Windows Credential Manager).
	ModeKeychain Mode = "keychain"
	// ModeFile keeps the key in secret.key inside the data directory.
	ModeFile Mode = "file"
)

// ParseMode validates a -key-store value.
func ParseMode(s string) (Mode, error) {
	switch m := Mode(s); m {
	case ModeAuto, ModeKeychain, ModeFile:
		return m, nil
	}
	return "", fmt.Errorf("unknown key store %q (want auto, keychain or file)", s)
}

const (
	// KeyFile holds the raw key when it is kept as a file.
	KeyFile = "secret.key"
	// RefFile names the keychain entry that holds the key. Its presence means
	// the key lives in the keychain, so a missing entry is an error rather
	// than a reason to generate a new key and orphan every saved password.
	RefFile = "secret.keychain"

	keychainService = "sqloupe"
)

// Source says where Load found the key.
type Source string

const (
	SourceFile     Source = "file"
	SourceKeychain Source = "keychain"
)

// keychain is the part of the system keyring Load uses; tests swap in a fake.
type keychain interface {
	Get(service, account string) (string, error)
	Set(service, account, value string) error
	Delete(service, account string) error
}

type systemKeychain struct{}

func (systemKeychain) Get(service, account string) (string, error) {
	return keyring.Get(service, account)
}

func (systemKeychain) Set(service, account, value string) error {
	return keyring.Set(service, account, value)
}

func (systemKeychain) Delete(service, account string) error {
	return keyring.Delete(service, account)
}

// Load returns the Box for the data directory dir, keeping its key where mode
// says. A key found in the other place is moved: into the keychain from an
// existing secret.key, or back into secret.key with ModeFile. The old copy is
// deleted only after the new one reads back intact.
func Load(dir string, mode Mode, log *slog.Logger) (*Box, Source, error) {
	return load(dir, mode, systemKeychain{}, runtime.GOOS, log)
}

func load(dir string, mode Mode, kc keychain, goos string, log *slog.Logger) (*Box, Source, error) {
	keyPath := filepath.Join(dir, KeyFile)
	refPath := filepath.Join(dir, RefFile)

	fileKey, err := readKeyFile(keyPath)
	if err != nil {
		return nil, "", err
	}
	ref, err := readRef(refPath)
	if err != nil {
		return nil, "", err
	}
	useKeychain := mode == ModeKeychain || (mode == ModeAuto && (goos == "darwin" || ref != ""))

	switch {
	case fileKey != nil && !useKeychain:
		return boxFrom(fileKey, SourceFile)

	case fileKey != nil:
		// The file is authoritative until the keychain holds the same bytes.
		if err := migrate(kc, refPath, ref, fileKey); err != nil {
			log.Warn("keeping the key in "+KeyFile+": could not move it to the keychain", "err", err)
			return boxFrom(fileKey, SourceFile)
		}
		if err := os.Remove(keyPath); err != nil {
			log.Warn("key moved to the keychain but "+KeyFile+" could not be deleted", "err", err)
		} else {
			log.Info("moved the encryption key from " + KeyFile + " to the keychain")
		}
		return boxFrom(fileKey, SourceKeychain)

	case ref != "":
		key, err := getKey(kc, ref)
		if errors.Is(err, keyring.ErrNotFound) {
			return nil, "", fmt.Errorf("keychain entry %s/%s is missing, so saved passwords cannot be decrypted "+
				"(was the data directory copied from another machine?); restore the entry, or delete %s to start over with a new key",
				keychainService, ref, refPath)
		}
		if err != nil {
			return nil, "", fmt.Errorf("read the key from the keychain: %w (if the login keychain is locked, for example over SSH, "+
				"unlock it with `security unlock-keychain` or start sqloupe from a desktop session)", err)
		}
		if mode == ModeFile {
			if err := moveToFile(kc, keyPath, refPath, ref, key, log); err != nil {
				return nil, "", fmt.Errorf("move the key from the keychain to %s: %w", KeyFile, err)
			}
			return boxFrom(key, SourceFile)
		}
		return boxFrom(key, SourceKeychain)

	case !useKeychain:
		key, err := createKey(keyPath)
		if err != nil {
			return nil, "", fmt.Errorf("create key: %w", err)
		}
		return boxFrom(key, SourceFile)

	default:
		// First run with the keychain: nothing is encrypted yet, so in auto
		// mode an unusable keychain can fall back to a key file safely.
		key := make([]byte, keySize)
		rand.Read(key)
		err := migrate(kc, refPath, "", key)
		if err == nil {
			return boxFrom(key, SourceKeychain)
		}
		// Another instance starting at the same moment may have won the race
		// for RefFile; a key file now would later overwrite its keychain key.
		if r, rerr := readRef(refPath); rerr != nil || r != "" {
			return nil, "", fmt.Errorf("another sqloupe created the key for %s at the same time; start again", dir)
		}
		if mode == ModeKeychain {
			return nil, "", fmt.Errorf("store the key in the keychain: %w (run with -key-store=file to keep it in a file)", err)
		}
		log.Warn("keychain unavailable, keeping the key in "+KeyFile, "err", err)
		if key, err = createKey(keyPath); err != nil {
			return nil, "", fmt.Errorf("create key: %w", err)
		}
		return boxFrom(key, SourceFile)
	}
}

// migrate stores key in the keychain under ref (a new one when ref is empty),
// reads it back, and records ref in refPath.
func migrate(kc keychain, refPath, ref string, key []byte) error {
	if ref == "" {
		id := make([]byte, 8)
		rand.Read(id)
		ref = "data-key-" + hex.EncodeToString(id)
	}
	if err := kc.Set(keychainService, ref, base64.StdEncoding.EncodeToString(key)); err != nil {
		return err
	}
	got, err := getKey(kc, ref)
	if err != nil {
		return fmt.Errorf("read back: %w", err)
	}
	if !bytes.Equal(got, key) {
		return errors.New("read back a different key")
	}
	if existing, err := readRef(refPath); err != nil || existing == ref {
		return err
	}
	return writeExclusive(refPath, []byte(ref+"\n"))
}

// moveToFile writes key to keyPath, reads it back, then drops the keychain
// reference and entry.
func moveToFile(kc keychain, keyPath, refPath, ref string, key []byte, log *slog.Logger) error {
	if err := writeExclusive(keyPath, key); err != nil {
		return err
	}
	got, err := readKeyFile(keyPath)
	if err != nil {
		return err
	}
	if !bytes.Equal(got, key) {
		os.Remove(keyPath)
		return errors.New("read back a different key")
	}
	if err := os.Remove(refPath); err != nil {
		log.Warn("key copied to "+KeyFile+" but "+RefFile+" could not be deleted", "err", err)
		return nil
	}
	if err := kc.Delete(keychainService, ref); err != nil && !errors.Is(err, keyring.ErrNotFound) {
		log.Warn("key moved to "+KeyFile+"; delete the old keychain entry by hand",
			"service", keychainService, "account", ref, "err", err)
		return nil
	}
	log.Info("moved the encryption key from the keychain to " + KeyFile)
	return nil
}

func getKey(kc keychain, ref string) ([]byte, error) {
	s, err := kc.Get(keychainService, ref)
	if err != nil {
		return nil, err
	}
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s))
	if err != nil {
		return nil, fmt.Errorf("keychain entry %s/%s: %w", keychainService, ref, err)
	}
	if len(key) != keySize {
		return nil, fmt.Errorf("keychain entry %s/%s: want %d bytes, got %d", keychainService, ref, keySize, len(key))
	}
	return key, nil
}

// readKeyFile returns nil, nil when the file does not exist.
func readKeyFile(path string) ([]byte, error) {
	key, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("load key: %w", err)
	}
	if len(key) != keySize {
		return nil, fmt.Errorf("key file %s: want %d bytes, got %d", path, keySize, len(key))
	}
	return key, nil
}

// readRef returns "" when the file does not exist.
func readRef(path string) (string, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("read %s: %w", path, err)
	}
	ref := strings.TrimSpace(string(b))
	if ref == "" {
		return "", fmt.Errorf("%s is empty", path)
	}
	return ref, nil
}

func boxFrom(key []byte, src Source) (*Box, Source, error) {
	box, err := New(key)
	if err != nil {
		return nil, "", err
	}
	return box, src, nil
}
