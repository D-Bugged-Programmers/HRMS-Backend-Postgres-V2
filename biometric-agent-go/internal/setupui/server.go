// Package setupui is the agent's setup page: double-clicking DrectAgent.exe opens it in the browser. It replaces the
// activate / setup-db / check-db / install commands for whoever installs the agent at the client.
//
// Safety: it listens on 127.0.0.1 only, on a random port. The first URL carries a random token that becomes an
// HttpOnly SameSite=Strict cookie, required on every request; the Host header must be 127.0.0.1:<port> (no DNS
// rebinding); changes are JSON POSTs (no cross-site form posts). The page never sees the agent key or the API
// address: every call to Drect HR is made here, in Go.
package setupui

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"drect-agent/internal/api"
	"drect-agent/internal/secure"
	"drect-agent/internal/source"
	"drect-agent/internal/syncer"
)

//go:embed page
var pageFS embed.FS

const cookieName = "drect_setup"

// Remote is the part of the Drect HR API the page uses (*api.Client).
type Remote interface {
	Activate(ctx context.Context, code, machine string) (string, string, error)
	GetConfig(ctx context.Context, logf func(string, ...any)) (*api.RemoteConfig, error)
	Discover(ctx context.Context, d any) error
	PostPunches(ctx context.Context, logf func(string, ...any), p []api.Punch) (*api.IngestResult, error)
	Report(ctx context.Context, logf func(string, ...any), r api.Report) error
}

// Database is the client's SQL Server (*source.Reader).
type Database interface {
	Discover(ctx context.Context, view string) (*source.Discovery, error)
	TestMapping(ctx context.Context, src *api.SourceConfig) ([]source.Row, error)
	Read(ctx context.Context, src *api.SourceConfig, from, to time.Time) ([]source.Row, int, error)
	Close() error
}

// Service controls the Windows service (internal/winsvc).
type Service struct {
	Status    func() string
	Install   func() (string, error)
	Start     func() error
	Stop      func() error
	Uninstall func() error
}

type Deps struct {
	Version     string
	Machine     string
	SecretsPath string
	NewRemote   func(key string) (Remote, error)
	OpenDB      func(ctx context.Context, c *secure.SQL) (Database, error)
	Service     Service
	Logf        func(string, ...any)
}

type Server struct {
	d       Deps
	token   string
	host    string
	mu      sync.Mutex // one change at a time (secrets file, service)
	lastHit time.Time
	hitMu   sync.Mutex
	done    chan struct{}
	once    sync.Once
}

func randomToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// New prepares a server for host (127.0.0.1:<port>).
func New(d Deps, host string) *Server {
	return &Server{d: d, token: randomToken(), host: host, lastHit: time.Now(), done: make(chan struct{})}
}

// StartURL is the first address to open: it carries the token.
func (s *Server) StartURL() string { return "http://" + s.host + "/?t=" + s.token }

// Done is closed after Finish or when the page has been idle for idle.
func (s *Server) Done() <-chan struct{} { return s.done }

func (s *Server) finish() { s.once.Do(func() { close(s.done) }) }

// Listen binds 127.0.0.1 on a random free port.
func Listen() (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") }

// Serve runs until Finish, idle timeout or ctx is cancelled.
func (s *Server) Serve(ctx context.Context, ln net.Listener, idle time.Duration) error {
	srv := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				s.finish()
				return
			case <-s.done:
				return
			case <-t.C:
				s.hitMu.Lock()
				quiet := time.Since(s.lastHit)
				s.hitMu.Unlock()
				if quiet > idle {
					s.d.Logf("INFO setup page idle for %s: closing", idle)
					s.finish()
					return
				}
			}
		}
	}()
	go func() {
		<-s.done
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// ───────────────────────── HTTP plumbing ─────────────────────────

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	sub, _ := fs.Sub(pageFS, "page")
	static := http.FileServer(http.FS(sub))
	mux.Handle("GET /", static)
	mux.HandleFunc("GET /api/state", s.handleState)
	mux.HandleFunc("POST /api/activate", s.handleActivate)
	mux.HandleFunc("POST /api/sql", s.handleSQL)
	mux.HandleFunc("POST /api/discover", s.handleDiscover)
	mux.HandleFunc("POST /api/install", s.handleInstall)
	mux.HandleFunc("POST /api/service", s.handleService)
	mux.HandleFunc("POST /api/run-now", s.handleRunNow)
	mux.HandleFunc("POST /api/finish", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		go func() { time.Sleep(300 * time.Millisecond); s.finish() }()
	})
	return s.guard(mux)
}

func (s *Server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cache-Control", "no-store")
		h.Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'")

		if r.Host != s.host {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		// First visit: trade the token in the URL for a cookie, then drop it from the address bar.
		if t := r.URL.Query().Get("t"); t != "" && r.URL.Path == "/" {
			if subtle.ConstantTimeCompare([]byte(t), []byte(s.token)) != 1 {
				http.Error(w, "This link is not valid. Open the setup again from DrectAgent.exe.", http.StatusForbidden)
				return
			}
			http.SetCookie(w, &http.Cookie{Name: cookieName, Value: s.token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		c, err := r.Cookie(cookieName)
		if err != nil || subtle.ConstantTimeCompare([]byte(c.Value), []byte(s.token)) != 1 {
			http.Error(w, "Open the setup from DrectAgent.exe.", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodPost {
			mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if mt != "application/json" {
				http.Error(w, "unsupported", http.StatusUnsupportedMediaType)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
		}
		s.hitMu.Lock()
		s.lastHit = time.Now()
		s.hitMu.Unlock()
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func readJSON(r *http.Request, v any) error {
	if err := json.NewDecoder(r.Body).Decode(v); err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("bad request: %w", err)
	}
	return nil
}

func (s *Server) secrets() (*secure.Secrets, error) {
	sec, err := secure.Load(s.d.SecretsPath)
	if errors.Is(err, secure.ErrNotSetUp) {
		return &secure.Secrets{}, nil
	}
	return sec, err
}

func (s *Server) remote(sec *secure.Secrets) (Remote, error) {
	if sec.AgentKey == "" {
		return nil, errors.New("connect this PC to Drect HR first (step 1)")
	}
	return s.d.NewRemote(sec.AgentKey)
}

func ctxFor(r *http.Request, d time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(r.Context(), d)
}

// ───────────────────────── State ─────────────────────────

type sqlView struct {
	Server      string `json:"server"`
	Instance    string `json:"instance"`
	Port        int    `json:"port"`
	Database    string `json:"database"`
	User        string `json:"user"`
	Encrypt     bool   `json:"encrypt"`
	Trust       bool   `json:"trust"`
	HasPassword bool   `json:"hasPassword"`
}

type configView struct {
	Enabled       bool       `json:"enabled"`
	Schedule      string     `json:"schedule"`
	Timezone      string     `json:"timezone"`
	SyncedThrough *time.Time `json:"syncedThrough"`
	SourceSet     bool       `json:"sourceSet"`
	NextRun       *time.Time `json:"nextRun,omitempty"`
}

// NextRun is set by main (it knows the cron parser); nil leaves the field out.
var NextRun func(cron, tz string) *time.Time

func (s *Server) handleState(w http.ResponseWriter, r *http.Request) {
	sec, err := s.secrets()
	out := map[string]any{"version": s.d.Version, "machine": s.d.Machine, "service": s.d.Service.Status()}
	if err != nil {
		out["secretsError"] = err.Error()
		writeJSON(w, http.StatusOK, out)
		return
	}
	out["activated"] = sec.AgentKey != ""
	out["organizationName"] = sec.OrgName
	if sec.SQL != nil {
		out["sql"] = sqlView{sec.SQL.Server, sec.SQL.Instance, sec.SQL.Port, sec.SQL.Database, sec.SQL.User, sec.SQL.Encrypt, sec.SQL.TrustServerCertificate, sec.SQL.Password != ""}
	}
	if sec.AgentKey != "" {
		rem, err := s.d.NewRemote(sec.AgentKey)
		if err == nil {
			ctx, cancel := ctxFor(r, 20*time.Second)
			defer cancel()
			var rc *api.RemoteConfig
			if rc, err = rem.GetConfig(ctx, nil); err == nil {
				cv := configView{Enabled: rc.Enabled, Schedule: rc.ScheduleCron, Timezone: rc.Timezone, SyncedThrough: rc.SyncedThrough, SourceSet: rc.SourceConfig != nil}
				if NextRun != nil {
					cv.NextRun = NextRun(rc.ScheduleCron, rc.Timezone)
				}
				out["config"] = cv
			}
		}
		if err != nil {
			out["configError"] = err.Error()
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// ───────────────────────── Step 1: activate ─────────────────────────

func (s *Server) handleActivate(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Code string `json:"code"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	code := strings.TrimSpace(in.Code)
	if len(code) < 12 {
		fail(w, http.StatusBadRequest, errors.New("enter the 12-character activation code from the Control Panel"))
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sec, err := s.secrets()
	if err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	rem, err := s.d.NewRemote("")
	if err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	ctx, cancel := ctxFor(r, 30*time.Second)
	defer cancel()
	key, org, err := rem.Activate(ctx, code, s.d.Machine)
	if err != nil {
		fail(w, http.StatusBadGateway, fmt.Errorf("activation failed: %w", err))
		return
	}
	sec.AgentKey, sec.OrgName = key, org
	if err := secure.Save(s.d.SecretsPath, sec); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	s.d.Logf("INFO activated for %q", org)
	s.restartIfRunning()
	writeJSON(w, http.StatusOK, map[string]string{"organizationName": org})
}

// ───────────────────────── Step 2: SQL Server ─────────────────────────

func (s *Server) handleSQL(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Server   string `json:"server"`
		Instance string `json:"instance"`
		Port     int    `json:"port"`
		Database string `json:"database"`
		User     string `json:"user"`
		Password string `json:"password"`
		Encrypt  bool   `json:"encrypt"`
		Trust    bool   `json:"trust"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	c := &secure.SQL{
		Server: strings.TrimSpace(in.Server), Instance: strings.TrimSpace(in.Instance), Database: strings.TrimSpace(in.Database),
		User: strings.TrimSpace(in.User), Password: in.Password, Encrypt: in.Encrypt, TrustServerCertificate: in.Trust,
	}
	if c.Instance == "" {
		c.Port = in.Port
		if c.Port == 0 {
			c.Port = 1433
		}
		if c.Port < 1 || c.Port > 65535 {
			fail(w, http.StatusBadRequest, errors.New("the port must be between 1 and 65535"))
			return
		}
	}
	if c.Server == "" || c.Database == "" || c.User == "" {
		fail(w, http.StatusBadRequest, errors.New("server, database and user are required"))
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sec, err := s.secrets()
	if err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	if c.Password == "" && sec.SQL != nil {
		c.Password = sec.SQL.Password // empty keeps the saved password
	}
	ctx, cancel := ctxFor(r, 30*time.Second)
	defer cancel()
	db, err := s.d.OpenDB(ctx, c)
	if err != nil {
		fail(w, http.StatusBadGateway, fmt.Errorf("%w (nothing was saved)", err))
		return
	}
	db.Close()
	sec.SQL = c
	if err := secure.Save(s.d.SecretsPath, sec); err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	s.d.Logf("INFO SQL login saved (%s/%s, user %s)", c.Server, c.Database, c.User)
	s.restartIfRunning()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ───────────────────────── Step 3: attendance data ─────────────────────────

func (s *Server) handleDiscover(w http.ResponseWriter, r *http.Request) {
	sec, err := s.secrets()
	if err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	if sec.SQL == nil {
		fail(w, http.StatusBadRequest, errors.New("save the SQL Server login first (step 2)"))
		return
	}
	rem, err := s.remote(sec)
	if err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	ctx, cancel := ctxFor(r, 60*time.Second)
	defer cancel()
	rc, err := rem.GetConfig(ctx, nil)
	if err != nil {
		fail(w, http.StatusBadGateway, fmt.Errorf("cannot reach Drect HR: %w", err))
		return
	}
	db, err := s.d.OpenDB(ctx, sec.SQL)
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	defer db.Close()
	disc, err := db.Discover(ctx, source.ViewFor(rc.SourceConfig, time.Now()))
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	out := map[string]any{"discovery": disc, "mappingSet": rc.SourceConfig != nil}
	if err := rem.Discover(ctx, disc); err != nil {
		out["uploadError"] = err.Error()
	}
	if rc.SourceConfig != nil && disc.Error == "" {
		rows, err := db.TestMapping(ctx, rc.SourceConfig)
		if err != nil {
			out["testError"] = err.Error()
		} else {
			out["testCount"] = len(rows)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// ───────────────────────── Step 4: service + sync ─────────────────────────

func (s *Server) restartIfRunning() {
	if s.d.Service.Status() == "running" {
		_ = s.d.Service.Stop()
		if err := s.d.Service.Start(); err != nil {
			s.d.Logf("WARN could not restart the service: %v", err)
		}
	}
}

func (s *Server) handleInstall(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sec, err := s.secrets()
	if err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	if sec.AgentKey == "" || sec.SQL == nil {
		fail(w, http.StatusBadRequest, errors.New("finish steps 1 and 2 first"))
		return
	}
	target, err := s.d.Service.Install()
	if err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"installedAt": target, "service": s.d.Service.Status()})
}

func (s *Server) handleService(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Action string `json:"action"`
	}
	if err := readJSON(r, &in); err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var err error
	switch in.Action {
	case "start":
		err = s.d.Service.Start()
	case "stop":
		err = s.d.Service.Stop()
	case "restart":
		_ = s.d.Service.Stop()
		err = s.d.Service.Start()
	case "uninstall":
		err = s.d.Service.Uninstall()
	default:
		err = errors.New("unknown action")
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"service": s.d.Service.Status()})
}

func (s *Server) handleRunNow(w http.ResponseWriter, r *http.Request) {
	sec, err := s.secrets()
	if err != nil {
		fail(w, http.StatusInternalServerError, err)
		return
	}
	rem, err := s.remote(sec)
	if err != nil {
		fail(w, http.StatusBadRequest, err)
		return
	}
	if sec.SQL == nil {
		fail(w, http.StatusBadRequest, errors.New("save the SQL Server login first (step 2)"))
		return
	}
	ctx, cancel := ctxFor(r, 10*time.Minute)
	defer cancel()
	rc, err := rem.GetConfig(ctx, s.d.Logf)
	if err != nil {
		fail(w, http.StatusBadGateway, fmt.Errorf("cannot reach Drect HR: %w", err))
		return
	}
	if !rc.Enabled {
		fail(w, http.StatusBadRequest, errors.New("sync is turned off in the Control Panel"))
		return
	}
	runner := &syncer.Runner{
		Server:  rem,
		Machine: s.d.Machine,
		Logf:    s.d.Logf,
		Open: func(ctx context.Context) (syncer.Source, func(), error) {
			db, err := s.d.OpenDB(ctx, sec.SQL)
			if err != nil {
				return nil, nil, err
			}
			return db, func() { db.Close() }, nil
		},
	}
	res, err := runner.Run(ctx, rc, "setup page")
	if err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"read": res.Read, "inserted": res.Inserted, "from": res.Window.From, "to": res.Window.To})
}
