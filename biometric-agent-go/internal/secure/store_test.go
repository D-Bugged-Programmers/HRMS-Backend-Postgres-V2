package secure

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestSaveLoadRoundTrip(t *testing.T) {
	p := filepath.Join(t.TempDir(), "d", "agent.dat")
	if _, err := Load(p); !errors.Is(err, ErrNotSetUp) {
		t.Fatalf("want ErrNotSetUp, got %v", err)
	}
	in := &Secrets{AgentKey: "abc.def", SQL: &SQL{Server: "srv", Database: "COSEC", User: "u", Password: "p@ss"}}
	if err := Save(p, in); err != nil {
		t.Fatal(err)
	}
	out, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	if out.AgentKey != "abc.def" || out.SQL.Password != "p@ss" {
		t.Fatalf("round trip lost data: %+v", out)
	}
}
