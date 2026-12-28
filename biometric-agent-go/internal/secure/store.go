// Package secure keeps the agent key and the SQL login on disk, encrypted. On Windows it uses DPAPI with the
// machine scope: agent.dat can only be decrypted on the PC that wrote it, by an administrator or SYSTEM (the
// service). The folder's ACL also allows only SYSTEM and Administrators.
package secure

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// SQL is the client's own SQL Server login (read-only).
type SQL struct {
	Server                 string `json:"server"`
	Instance               string `json:"instance,omitempty"`
	Port                   int    `json:"port,omitempty"`
	Database               string `json:"database"`
	User                   string `json:"user"`
	Password               string `json:"password"`
	Encrypt                bool   `json:"encrypt"`
	TrustServerCertificate bool   `json:"trustServerCertificate"`
}

type Secrets struct {
	AgentKey string `json:"agentKey,omitempty"`
	// The company this PC was activated for (display only).
	OrgName string `json:"orgName,omitempty"`
	SQL     *SQL   `json:"sql,omitempty"`
}

// Mixed into the encryption so another program using DPAPI on the same PC cannot open agent.dat by accident.
// garble -literals hides it in the built exe.
var entropy = []byte("drect-hr/biometric-agent/v2:7c1f0e3a9b5d")

// ErrNotSetUp means agent.dat does not exist yet.
var ErrNotSetUp = errors.New("not set up yet")

func Load(path string) (*Secrets, error) {
	blob, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return &Secrets{}, ErrNotSetUp
	}
	if err != nil {
		return nil, fmt.Errorf("cannot read %s (run as Administrator): %w", path, err)
	}
	plain, err := unprotect(blob)
	if err != nil {
		return nil, fmt.Errorf("cannot decrypt %s: it was made on another PC or is damaged; run activate and setup-db again: %w", path, err)
	}
	defer wipe(plain)
	var s Secrets
	if err := json.Unmarshal(plain, &s); err != nil {
		return nil, fmt.Errorf("%s is damaged: %w", path, err)
	}
	return &s, nil
}

func Save(path string, s *Secrets) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := lockDown(dir); err != nil {
		return fmt.Errorf("cannot restrict %s to Administrators: %w", dir, err)
	}
	plain, err := json.Marshal(s)
	if err != nil {
		return err
	}
	defer wipe(plain)
	blob, err := protect(plain)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, blob, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func wipe(b []byte) {
	for i := range b {
		b[i] = 0
	}
}
