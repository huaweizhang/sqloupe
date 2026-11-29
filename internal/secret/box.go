// Package secret encrypts small values (connection passwords, API keys) with
// AES-256-GCM. The key lives in the system keychain or in a separate 0600 file
// next to the database; see Load.
package secret

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"os"
)

const keySize = 32

// Box seals and opens values. Each value is bound to an associated-data label
// (for example the connection id) so ciphertexts cannot be swapped between rows.
type Box struct {
	aead cipher.AEAD
}

// LoadOrCreate reads the key at path, generating a new random key on first use.
func LoadOrCreate(path string) (*Box, error) {
	key, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		key, err = createKey(path)
	}
	if err != nil {
		return nil, fmt.Errorf("load key: %w", err)
	}
	if len(key) != keySize {
		return nil, fmt.Errorf("key file %s: want %d bytes, got %d", path, keySize, len(key))
	}
	return New(key)
}

// New builds a Box from a raw 32-byte key.
func New(key []byte) (*Box, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Box{aead: aead}, nil
}

// Seal returns nonce || ciphertext.
func (b *Box) Seal(plaintext, label []byte) []byte {
	nonce := make([]byte, b.aead.NonceSize(), b.aead.NonceSize()+len(plaintext)+b.aead.Overhead())
	rand.Read(nonce)
	return b.aead.Seal(nonce, nonce, plaintext, label)
}

// Open reverses Seal.
func (b *Box) Open(sealed, label []byte) ([]byte, error) {
	n := b.aead.NonceSize()
	if len(sealed) < n {
		return nil, errors.New("secret: ciphertext too short")
	}
	return b.aead.Open(nil, sealed[:n], sealed[n:], label)
}

func createKey(path string) ([]byte, error) {
	key := make([]byte, keySize)
	rand.Read(key)
	if err := writeExclusive(path, key); err != nil {
		return nil, err
	}
	return key, nil
}

// writeExclusive creates path with mode 0600. O_EXCL: never overwrite a file
// that appeared concurrently.
func writeExclusive(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}
