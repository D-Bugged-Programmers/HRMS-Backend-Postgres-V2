package setupui

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"drect-agent/internal/api"
	"drect-agent/internal/secure"
)

func newCoreTest(t *testing.T) (*Core, *fakeRemote, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "agent.dat")
	rem := &fakeRemote{cfg: &api.RemoteConfig{Enabled: true, Timezone: "Asia/Kolkata", ScheduleCron: "0 10 * * *"}}
	c := NewCore(Deps{
		Version: "test", Machine: "PC1", SecretsPath: path,
		NewRemote: func(string) (Remote, error) { return rem, nil },
		OpenDB: func(_ context.Context, s *secure.SQL) (Database, error) {
			if s.Password != "right" {
				return nil, errors.New("login failed for user")
			}
			return fakeDB{}, nil
		},
		Service: Service{Status: func() string { return "not installed" }},
		Logf:    func(string, ...any) {},
	})
	return c, rem, path
}

func TestCoreFlow(t *testing.T) {
	c, rem, path := newCoreTest(t)
	ctx := context.Background()

	// Steps out of order are refused as input errors.
	if _, err := c.Discover(ctx); KindOf(err) != KindInput {
		t.Fatalf("discover before setup: %v", err)
	}
	if _, _, err := c.Install(); KindOf(err) != KindInput {
		t.Fatalf("install before setup: %v", err)
	}
	if _, err := c.Activate(ctx, "short"); KindOf(err) != KindInput {
		t.Fatalf("short code: %v", err)
	}
	if _, err := c.Activate(ctx, "AAAA-BBBB-CCCC"); KindOf(err) != KindUpstream {
		t.Fatalf("wrong code: %v", err)
	}
	org, err := c.Activate(ctx, " 7KQ2-M9XD-P4HT ")
	if err != nil || org != "Acme Pvt Ltd" {
		t.Fatalf("activate: %q %v", org, err)
	}
	if sec, err := secure.Load(path); err != nil || sec.AgentKey != "pfx.secret" {
		t.Fatalf("key not saved: %+v %v", sec, err)
	}

	in := SQLInput{Server: "localhost", Database: "COSEC", User: "ro", Password: "wrong"}
	if err := c.SaveSQL(ctx, in); KindOf(err) != KindUpstream || !strings.Contains(err.Error(), "nothing was saved") {
		t.Fatalf("bad sql: %v", err)
	}
	if sec, _ := secure.Load(path); sec.SQL != nil {
		t.Fatal("SQL saved despite failed login")
	}
	if err := c.SaveSQL(ctx, SQLInput{Server: "localhost", Database: "COSEC", User: "ro", Port: 70000, Password: "right"}); KindOf(err) != KindInput {
		t.Fatalf("bad port: %v", err)
	}
	in.Password = "right"
	if err := c.SaveSQL(ctx, in); err != nil {
		t.Fatalf("sql: %v", err)
	}
	in.Password = "" // blank keeps the saved password
	if err := c.SaveSQL(ctx, in); err != nil {
		t.Fatalf("sql keep password: %v", err)
	}

	st := c.State(ctx)
	if !st.Activated || st.OrganizationName != "Acme Pvt Ltd" || st.SQL == nil || !st.SQL.HasPassword || st.SQL.Port != 1433 || st.Config == nil {
		t.Fatalf("state: %+v", st)
	}

	res, err := c.Discover(ctx)
	if err != nil || res.MappingSet || rem.discovered == nil || len(res.Discovery.Columns) != 1 {
		t.Fatalf("discover: %+v %v", res, err)
	}
	rem.cfg.SourceConfig = &api.SourceConfig{Type: "cosec"}
	if res, err = c.Discover(ctx); err != nil || !res.MappingSet || res.TestCount != 1 {
		t.Fatalf("mapping test: %+v %v", res, err)
	}

	if _, err := c.ServiceAction("explode"); KindOf(err) != KindInput {
		t.Fatalf("unknown action: %v", err)
	}
	rem.cfg.Enabled = false
	if _, err := c.RunNow(ctx); KindOf(err) != KindInput {
		t.Fatalf("run while disabled: %v", err)
	}
}
