// Package setupui is the agent's setup: double-clicking DrectAgent.exe opens it. It replaces the activate / setup-db /
// check-db / install commands for whoever installs the agent at the client.
//
// Core holds the setup logic. On Windows a native Win32 window drives it (window_windows.go): no HTML, no JavaScript,
// no local HTTP port, so there are no requests to inspect. Off Windows a small local web page drives it, for
// development only (server.go). Neither ever shows the agent key or the API address: every call to Drect HR is made
// in Go.
package setupui

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"drect-agent/internal/api"
	"drect-agent/internal/secure"
	"drect-agent/internal/source"
	"drect-agent/internal/syncer"
)

// Remote is the part of the Drect HR API the setup uses (*api.Client).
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

// NextRun is set by main (it knows the cron parser); nil leaves the next run out.
var NextRun func(cron, tz string) *time.Time

// ───────────────────────── Errors ─────────────────────────

// ErrKind says whose fault a failure is (the web page maps it to an HTTP status).
type ErrKind int

const (
	KindInput    ErrKind = iota + 1 // wrong or missing input, or a step done out of order
	KindUpstream                    // Drect HR or the SQL Server refused or could not be reached
	KindInternal                    // this PC (secrets file, service)
)

// Error is a failure the setup shows to the person at the PC.
type Error struct {
	Kind ErrKind
	Err  error
}

func (e *Error) Error() string { return e.Err.Error() }
func (e *Error) Unwrap() error { return e.Err }

func inputErr(err error) error    { return &Error{KindInput, err} }
func upstreamErr(err error) error { return &Error{KindUpstream, err} }
func internalErr(err error) error { return &Error{KindInternal, err} }

// KindOf returns the kind of err (KindInternal when it is not an *Error).
func KindOf(err error) ErrKind {
	var e *Error
	if errors.As(err, &e) {
		return e.Kind
	}
	return KindInternal
}

// ───────────────────────── Core ─────────────────────────

// Core is the setup logic, shared by the window and the development web page.
type Core struct {
	d  Deps
	mu sync.Mutex // one change at a time (secrets file, service)
}

func NewCore(d Deps) *Core { return &Core{d: d} }

func (c *Core) secrets() (*secure.Secrets, error) {
	sec, err := secure.Load(c.d.SecretsPath)
	if errors.Is(err, secure.ErrNotSetUp) {
		return &secure.Secrets{}, nil
	}
	return sec, err
}

func (c *Core) remote(sec *secure.Secrets) (Remote, error) {
	if sec.AgentKey == "" {
		return nil, inputErr(errors.New("connect this PC to Drect HR first (step 1)"))
	}
	r, err := c.d.NewRemote(sec.AgentKey)
	if err != nil {
		return nil, internalErr(err)
	}
	return r, nil
}

func (c *Core) restartIfRunning() {
	if c.d.Service.Status() == "running" {
		_ = c.d.Service.Stop()
		if err := c.d.Service.Start(); err != nil {
			c.d.Logf("WARN could not restart the service: %v", err)
		}
	}
}

// ───────────────────────── State ─────────────────────────

type SQLView struct {
	Server      string `json:"server"`
	Instance    string `json:"instance"`
	Port        int    `json:"port"`
	Database    string `json:"database"`
	User        string `json:"user"`
	Encrypt     bool   `json:"encrypt"`
	Trust       bool   `json:"trust"`
	HasPassword bool   `json:"hasPassword"`
}

type ConfigView struct {
	Enabled       bool       `json:"enabled"`
	Schedule      string     `json:"schedule"`
	Timezone      string     `json:"timezone"`
	SyncedThrough *time.Time `json:"syncedThrough"`
	SourceSet     bool       `json:"sourceSet"`
	NextRun       *time.Time `json:"nextRun,omitempty"`
}

// StateView is what the setup shows at the top. It never holds the agent key or the SQL password.
type StateView struct {
	Version          string      `json:"version"`
	Machine          string      `json:"machine"`
	Service          string      `json:"service"`
	SecretsError     string      `json:"secretsError,omitempty"`
	Activated        bool        `json:"activated"`
	OrganizationName string      `json:"organizationName"`
	SQL              *SQLView    `json:"sql,omitempty"`
	Config           *ConfigView `json:"config,omitempty"`
	ConfigError      string      `json:"configError,omitempty"`
}

func (c *Core) State(ctx context.Context) StateView {
	out := StateView{Version: c.d.Version, Machine: c.d.Machine, Service: c.d.Service.Status()}
	sec, err := c.secrets()
	if err != nil {
		out.SecretsError = err.Error()
		return out
	}
	out.Activated = sec.AgentKey != ""
	out.OrganizationName = sec.OrgName
	if s := sec.SQL; s != nil {
		out.SQL = &SQLView{s.Server, s.Instance, s.Port, s.Database, s.User, s.Encrypt, s.TrustServerCertificate, s.Password != ""}
	}
	if sec.AgentKey == "" {
		return out
	}
	rem, err := c.d.NewRemote(sec.AgentKey)
	if err == nil {
		ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		var rc *api.RemoteConfig
		if rc, err = rem.GetConfig(ctx, nil); err == nil {
			cv := &ConfigView{Enabled: rc.Enabled, Schedule: rc.ScheduleCron, Timezone: rc.Timezone, SyncedThrough: rc.SyncedThrough, SourceSet: rc.SourceConfig != nil}
			if NextRun != nil {
				cv.NextRun = NextRun(rc.ScheduleCron, rc.Timezone)
			}
			out.Config = cv
		}
	}
	if err != nil {
		out.ConfigError = err.Error()
	}
	return out
}

// ───────────────────────── Step 1: activate ─────────────────────────

// Activate swaps the one-time code for the agent key, saves it and returns the company name.
func (c *Core) Activate(ctx context.Context, code string) (string, error) {
	code = strings.TrimSpace(code)
	if len(code) < 12 {
		return "", inputErr(errors.New("enter the 12-character activation code from the Control Panel"))
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	sec, err := c.secrets()
	if err != nil {
		return "", internalErr(err)
	}
	rem, err := c.d.NewRemote("")
	if err != nil {
		return "", internalErr(err)
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	key, org, err := rem.Activate(ctx, code, c.d.Machine)
	if err != nil {
		return "", upstreamErr(fmt.Errorf("activation failed: %w", err))
	}
	sec.AgentKey, sec.OrgName = key, org
	if err := secure.Save(c.d.SecretsPath, sec); err != nil {
		return "", internalErr(err)
	}
	c.d.Logf("INFO activated for %q", org)
	c.restartIfRunning()
	return org, nil
}

// ───────────────────────── Step 2: SQL Server ─────────────────────────

type SQLInput struct {
	Server   string `json:"server"`
	Instance string `json:"instance"`
	Port     int    `json:"port"`
	Database string `json:"database"`
	User     string `json:"user"`
	Password string `json:"password"` // empty keeps the saved password
	Encrypt  bool   `json:"encrypt"`
	Trust    bool   `json:"trust"`
}

// SaveSQL tests the login and saves it only if the connection works.
func (c *Core) SaveSQL(ctx context.Context, in SQLInput) error {
	s := &secure.SQL{
		Server: strings.TrimSpace(in.Server), Instance: strings.TrimSpace(in.Instance), Database: strings.TrimSpace(in.Database),
		User: strings.TrimSpace(in.User), Password: in.Password, Encrypt: in.Encrypt, TrustServerCertificate: in.Trust,
	}
	if s.Instance == "" {
		s.Port = in.Port
		if s.Port == 0 {
			s.Port = 1433
		}
		if s.Port < 1 || s.Port > 65535 {
			return inputErr(errors.New("the port must be between 1 and 65535"))
		}
	}
	if s.Server == "" || s.Database == "" || s.User == "" {
		return inputErr(errors.New("server, database and user are required"))
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	sec, err := c.secrets()
	if err != nil {
		return internalErr(err)
	}
	if s.Password == "" && sec.SQL != nil {
		s.Password = sec.SQL.Password
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	db, err := c.d.OpenDB(ctx, s)
	if err != nil {
		return upstreamErr(fmt.Errorf("%w (nothing was saved)", err))
	}
	db.Close()
	sec.SQL = s
	if err := secure.Save(c.d.SecretsPath, sec); err != nil {
		return internalErr(err)
	}
	c.d.Logf("INFO SQL login saved (%s/%s, user %s)", s.Server, s.Database, s.User)
	c.restartIfRunning()
	return nil
}

// ───────────────────────── Step 3: attendance data ─────────────────────────

type DiscoverResult struct {
	Discovery   *source.Discovery `json:"discovery"`
	MappingSet  bool              `json:"mappingSet"`
	UploadError string            `json:"uploadError,omitempty"`
	TestError   string            `json:"testError,omitempty"`
	TestCount   int               `json:"testCount"`
}

// Discover reads the attendance view's columns and a few rows, sends them to Drect HR and, once the column mapping
// is set there, tests it.
func (c *Core) Discover(ctx context.Context) (*DiscoverResult, error) {
	sec, err := c.secrets()
	if err != nil {
		return nil, internalErr(err)
	}
	if sec.SQL == nil {
		return nil, inputErr(errors.New("save the SQL Server login first (step 2)"))
	}
	rem, err := c.remote(sec)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	rc, err := rem.GetConfig(ctx, nil)
	if err != nil {
		return nil, upstreamErr(fmt.Errorf("cannot reach Drect HR: %w", err))
	}
	db, err := c.d.OpenDB(ctx, sec.SQL)
	if err != nil {
		return nil, upstreamErr(err)
	}
	defer db.Close()
	disc, err := db.Discover(ctx, source.ViewFor(rc.SourceConfig, time.Now()))
	if err != nil {
		return nil, upstreamErr(err)
	}
	out := &DiscoverResult{Discovery: disc, MappingSet: rc.SourceConfig != nil}
	if err := rem.Discover(ctx, disc); err != nil {
		out.UploadError = err.Error()
	}
	if rc.SourceConfig != nil && disc.Error == "" {
		rows, err := db.TestMapping(ctx, rc.SourceConfig)
		if err != nil {
			out.TestError = err.Error()
		} else {
			out.TestCount = len(rows)
		}
	}
	return out, nil
}

// ───────────────────────── Step 4: service + sync ─────────────────────────

// Install installs and starts the Windows service; it returns where the exe was installed and the service state.
func (c *Core) Install() (string, string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	sec, err := c.secrets()
	if err != nil {
		return "", "", internalErr(err)
	}
	if sec.AgentKey == "" || sec.SQL == nil {
		return "", "", inputErr(errors.New("finish steps 1 and 2 first"))
	}
	target, err := c.d.Service.Install()
	if err != nil {
		return "", "", internalErr(err)
	}
	return target, c.d.Service.Status(), nil
}

// ServiceAction is start, stop, restart or uninstall; it returns the service state afterwards.
func (c *Core) ServiceAction(action string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var err error
	switch action {
	case "start":
		err = c.d.Service.Start()
	case "stop":
		err = c.d.Service.Stop()
	case "restart":
		_ = c.d.Service.Stop()
		err = c.d.Service.Start()
	case "uninstall":
		err = c.d.Service.Uninstall()
	default:
		return "", inputErr(errors.New("unknown action"))
	}
	if err != nil {
		return "", internalErr(err)
	}
	return c.d.Service.Status(), nil
}

type RunResult struct {
	Read     int       `json:"read"`
	Inserted int       `json:"inserted"`
	From     time.Time `json:"from"`
	To       time.Time `json:"to"`
}

// RunNow syncs once, from the last sync date to now.
func (c *Core) RunNow(ctx context.Context) (*RunResult, error) {
	sec, err := c.secrets()
	if err != nil {
		return nil, internalErr(err)
	}
	rem, err := c.remote(sec)
	if err != nil {
		return nil, err
	}
	if sec.SQL == nil {
		return nil, inputErr(errors.New("save the SQL Server login first (step 2)"))
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	rc, err := rem.GetConfig(ctx, c.d.Logf)
	if err != nil {
		return nil, upstreamErr(fmt.Errorf("cannot reach Drect HR: %w", err))
	}
	if !rc.Enabled {
		return nil, inputErr(errors.New("sync is turned off in the Control Panel"))
	}
	runner := &syncer.Runner{
		Server:  rem,
		Machine: c.d.Machine,
		Logf:    c.d.Logf,
		Open: func(ctx context.Context) (syncer.Source, func(), error) {
			db, err := c.d.OpenDB(ctx, sec.SQL)
			if err != nil {
				return nil, nil, err
			}
			return db, func() { db.Close() }, nil
		},
	}
	res, err := runner.Run(ctx, rc, "setup")
	if err != nil {
		return nil, upstreamErr(err)
	}
	return &RunResult{Read: res.Read, Inserted: res.Inserted, From: res.Window.From, To: res.Window.To}, nil
}
