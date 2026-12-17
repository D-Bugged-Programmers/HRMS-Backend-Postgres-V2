package setupui

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"drect-agent/internal/api"
	"drect-agent/internal/secure"
	"drect-agent/internal/source"
)

type fakeRemote struct {
	activated  string
	discovered any
	cfg        *api.RemoteConfig
}

func (f *fakeRemote) Activate(_ context.Context, code, _ string) (string, string, error) {
	if code != "7KQ2-M9XD-P4HT" {
		return "", "", errors.New("POST /biometric-sync/activate -> 401 wrong code")
	}
	f.activated = code
	return "pfx.secret", "Acme Pvt Ltd", nil
}
func (f *fakeRemote) GetConfig(context.Context, func(string, ...any)) (*api.RemoteConfig, error) {
	return f.cfg, nil
}
func (f *fakeRemote) Discover(_ context.Context, d any) error { f.discovered = d; return nil }
func (f *fakeRemote) PostPunches(_ context.Context, _ func(string, ...any), p []api.Punch) (*api.IngestResult, error) {
	return &api.IngestResult{Received: len(p), Inserted: len(p)}, nil
}
func (f *fakeRemote) Report(context.Context, func(string, ...any), api.Report) error { return nil }

type fakeDB struct{}

func (fakeDB) Discover(_ context.Context, view string) (*source.Discovery, error) {
	return &source.Discovery{View: view, Columns: []source.ColumnDef{{Name: "UserID", Type: "nvarchar"}}, Sample: [][]string{{"EMP0001"}}}, nil
}
func (fakeDB) TestMapping(context.Context, *api.SourceConfig) ([]source.Row, error) {
	return []source.Row{{DeviceUserID: "EMP0001"}}, nil
}
func (fakeDB) Read(context.Context, *api.SourceConfig, time.Time, time.Time) ([]source.Row, int, error) {
	return nil, 0, nil
}
func (fakeDB) Close() error { return nil }

const host = "127.0.0.1:5555"

func newTest(t *testing.T) (*Server, *fakeRemote, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "agent.dat")
	rem := &fakeRemote{cfg: &api.RemoteConfig{Enabled: true, Timezone: "Asia/Kolkata", ScheduleCron: "0 10 * * *"}}
	s := New(Deps{
		Version: "test", Machine: "PC1", SecretsPath: path,
		NewRemote: func(string) (Remote, error) { return rem, nil },
		OpenDB: func(_ context.Context, c *secure.SQL) (Database, error) {
			if c.Password != "right" {
				return nil, errors.New("login failed for user")
			}
			return fakeDB{}, nil
		},
		Service: Service{Status: func() string { return "not installed" }},
		Logf:    func(string, ...any) {},
	}, host)
	return s, rem, path
}

func do(t *testing.T, h http.Handler, method, path, body string, withCookie bool, s *Server) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, "http://"+host+path, strings.NewReader(body))
	req.Host = host
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if withCookie {
		req.AddCookie(&http.Cookie{Name: cookieName, Value: s.token})
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestGuard(t *testing.T) {
	s, _, _ := newTest(t)
	h := s.Handler()

	if rec := do(t, h, "GET", "/api/state", "", false, s); rec.Code != http.StatusForbidden {
		t.Errorf("no cookie: %d", rec.Code)
	}
	if rec := do(t, h, "GET", "/?t=wrong", "", false, s); rec.Code != http.StatusForbidden {
		t.Errorf("wrong token: %d", rec.Code)
	}
	rec := do(t, h, "GET", "/?t="+s.token, "", false, s)
	if rec.Code != http.StatusSeeOther || !strings.Contains(rec.Header().Get("Set-Cookie"), "HttpOnly") || !strings.Contains(rec.Header().Get("Set-Cookie"), "SameSite=Strict") {
		t.Errorf("token exchange: %d %q", rec.Code, rec.Header().Get("Set-Cookie"))
	}
	// DNS rebinding: a foreign Host is refused even with the cookie.
	req := httptest.NewRequest("GET", "http://evil.example/api/state", nil)
	req.AddCookie(&http.Cookie{Name: cookieName, Value: s.token})
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusForbidden {
		t.Errorf("foreign host: %d", rr.Code)
	}
	// A cross-site form post (not JSON) is refused.
	req = httptest.NewRequest("POST", "http://"+host+"/api/activate", strings.NewReader("code=x"))
	req.Host = host
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.AddCookie(&http.Cookie{Name: cookieName, Value: s.token})
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusUnsupportedMediaType {
		t.Errorf("form post: %d", rr.Code)
	}
	if rec := do(t, h, "GET", "/", "", true, s); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Drect HR Biometric Agent") {
		t.Errorf("page: %d", rec.Code)
	}
}

func TestSetupFlow(t *testing.T) {
	s, rem, path := newTest(t)
	h := s.Handler()

	if rec := do(t, h, "POST", "/api/activate", `{"code":"AAAA-BBBB-CCCC"}`, true, s); rec.Code != http.StatusBadGateway {
		t.Fatalf("wrong code: %d %s", rec.Code, rec.Body)
	}
	rec := do(t, h, "POST", "/api/activate", `{"code":"7KQ2-M9XD-P4HT"}`, true, s)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Acme Pvt Ltd") {
		t.Fatalf("activate: %d %s", rec.Code, rec.Body)
	}
	sec, err := secure.Load(path)
	if err != nil || sec.AgentKey != "pfx.secret" || sec.OrgName != "Acme Pvt Ltd" {
		t.Fatalf("key not saved: %+v %v", sec, err)
	}

	// A wrong password is reported and nothing is saved.
	rec = do(t, h, "POST", "/api/sql", `{"server":"localhost","database":"COSEC","user":"ro","password":"wrong"}`, true, s)
	if rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), "nothing was saved") {
		t.Fatalf("bad sql: %d %s", rec.Code, rec.Body)
	}
	if sec, _ := secure.Load(path); sec.SQL != nil {
		t.Fatal("SQL saved despite failed login")
	}
	rec = do(t, h, "POST", "/api/sql", `{"server":"localhost","database":"COSEC","user":"ro","password":"right"}`, true, s)
	if rec.Code != http.StatusOK {
		t.Fatalf("sql: %d %s", rec.Code, rec.Body)
	}
	// Blank password keeps the saved one.
	rec = do(t, h, "POST", "/api/sql", `{"server":"localhost","database":"COSEC","user":"ro","password":""}`, true, s)
	if rec.Code != http.StatusOK {
		t.Fatalf("sql keep password: %d %s", rec.Code, rec.Body)
	}
	if sec, _ := secure.Load(path); sec.SQL == nil || sec.SQL.Port != 1433 || sec.SQL.Password != "right" {
		t.Fatalf("sql not saved: %+v", sec.SQL)
	}

	// State never shows the key or the password.
	rec = do(t, h, "GET", "/api/state", "", true, s)
	if body := rec.Body.String(); strings.Contains(body, "secret") || strings.Contains(body, "right") || !strings.Contains(body, `"hasPassword":true`) {
		t.Fatalf("state leaks or lacks fields: %s", body)
	}

	// Discovery is sent to Drect HR; with no mapping yet, the page is told so.
	rec = do(t, h, "POST", "/api/discover", `{}`, true, s)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"mappingSet":false`) || rem.discovered == nil {
		t.Fatalf("discover: %d %s", rec.Code, rec.Body)
	}
	rem.cfg.SourceConfig = &api.SourceConfig{Type: "cosec"}
	rec = do(t, h, "POST", "/api/discover", `{}`, true, s)
	if !strings.Contains(rec.Body.String(), `"testCount":1`) {
		t.Fatalf("mapping test: %s", rec.Body)
	}
}
