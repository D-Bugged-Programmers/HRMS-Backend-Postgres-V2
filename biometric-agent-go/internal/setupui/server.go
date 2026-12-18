//go:build !windows

// Development only: off Windows the setup is a local web page that drives Core. None of this (no HTTP server, no
// HTML or JavaScript) is compiled into the Windows exe, which uses the native window in window_windows.go.
//
// Safety: it listens on 127.0.0.1 only, on a random port. The first URL carries a random token that becomes an
// HttpOnly SameSite=Strict cookie, required on every request; the Host header must be 127.0.0.1:<port> (no DNS
// rebinding); changes are JSON POSTs (no cross-site form posts).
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
	"sync"
	"time"
)

//go:embed page
var pageFS embed.FS

const cookieName = "drect_setup"

type Server struct {
	core    *Core
	logf    func(string, ...any)
	token   string
	host    string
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
	return &Server{core: NewCore(d), logf: d.Logf, token: randomToken(), host: host, lastHit: time.Now(), done: make(chan struct{})}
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
					s.logf("INFO setup page idle for %s: closing", idle)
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
	mux.Handle("GET /", http.FileServer(http.FS(sub)))
	mux.HandleFunc("GET /api/state", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, s.core.State(r.Context()))
	})
	mux.HandleFunc("POST /api/activate", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Code string `json:"code"`
		}
		if !readJSON(w, r, &in) {
			return
		}
		org, err := s.core.Activate(r.Context(), in.Code)
		reply(w, map[string]string{"organizationName": org}, err)
	})
	mux.HandleFunc("POST /api/sql", func(w http.ResponseWriter, r *http.Request) {
		var in SQLInput
		if !readJSON(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"ok": true}, s.core.SaveSQL(r.Context(), in))
	})
	mux.HandleFunc("POST /api/discover", func(w http.ResponseWriter, r *http.Request) {
		res, err := s.core.Discover(r.Context())
		reply(w, res, err)
	})
	mux.HandleFunc("POST /api/install", func(w http.ResponseWriter, _ *http.Request) {
		target, svc, err := s.core.Install()
		reply(w, map[string]string{"installedAt": target, "service": svc}, err)
	})
	mux.HandleFunc("POST /api/service", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Action string `json:"action"`
		}
		if !readJSON(w, r, &in) {
			return
		}
		svc, err := s.core.ServiceAction(in.Action)
		reply(w, map[string]string{"service": svc}, err)
	})
	mux.HandleFunc("POST /api/run-now", func(w http.ResponseWriter, r *http.Request) {
		res, err := s.core.RunNow(r.Context())
		reply(w, res, err)
	})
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
				http.Error(w, "This link is not valid. Open the setup again from DrectAgent.", http.StatusForbidden)
				return
			}
			http.SetCookie(w, &http.Cookie{Name: cookieName, Value: s.token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		c, err := r.Cookie(cookieName)
		if err != nil || subtle.ConstantTimeCompare([]byte(c.Value), []byte(s.token)) != 1 {
			http.Error(w, "Open the setup from DrectAgent.", http.StatusForbidden)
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

// reply writes v, or err with a status that matches its kind.
func reply(w http.ResponseWriter, v any, err error) {
	if err == nil {
		writeJSON(w, http.StatusOK, v)
		return
	}
	status := http.StatusInternalServerError
	switch KindOf(err) {
	case KindInput:
		status = http.StatusBadRequest
	case KindUpstream:
		status = http.StatusBadGateway
	}
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	if err := json.NewDecoder(r.Body).Decode(v); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("bad request: %v", err)})
		return false
	}
	return true
}
