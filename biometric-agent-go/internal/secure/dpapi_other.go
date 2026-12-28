//go:build !windows

package secure

// DEVELOPMENT ONLY (macOS/Linux): AES-GCM with a key derived from the built-in entropy and the host name. This is
// obfuscation, not protection; the agent is only supported on Windows, where DPAPI is used.

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"os"
)

func devKey() []byte {
	host, _ := os.Hostname()
	k := sha256.Sum256(append(append([]byte{}, entropy...), host...))
	return k[:]
}

func gcm() (cipher.AEAD, error) {
	b, err := aes.NewCipher(devKey())
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(b)
}

func protect(plain []byte) ([]byte, error) {
	g, err := gcm()
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, g.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return g.Seal(nonce, nonce, plain, nil), nil
}

func unprotect(data []byte) ([]byte, error) {
	g, err := gcm()
	if err != nil {
		return nil, err
	}
	if len(data) < g.NonceSize() {
		return nil, errors.New("too short")
	}
	return g.Open(nil, data[:g.NonceSize()], data[g.NonceSize():], nil)
}

func lockDown(dir string) error { return os.Chmod(dir, 0o700) }
