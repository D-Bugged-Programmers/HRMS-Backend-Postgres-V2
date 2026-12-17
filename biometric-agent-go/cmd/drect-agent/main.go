// Drect HR biometric agent. Runs on the client's PC as a Windows service: reads punches from the local SQL Server
// (Matrix COSEC / eSSL) from the last sync date to now, and sends them to Drect HR over HTTPS.
//
// The API address is built in at compile time (build.sh) and cannot be changed on the client PC. The agent key and the
// SQL login are kept in C:\ProgramData\DrectAgent\agent.dat, encrypted with Windows DPAPI for this PC only.
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata" // company timezones work even where Windows has no IANA zone data

	"golang.org/x/term"
	"gopkg.in/natefinch/lumberjack.v2"

	"drect-agent/internal/agent"
	"drect-agent/internal/api"
	"drect-agent/internal/paths"
	"drect-agent/internal/secure"
	"drect-agent/internal/setupui"
	"drect-agent/internal/source"
	"drect-agent/internal/syncer"
	"drect-agent/internal/winsvc"
)

// Set by build.sh with -ldflags -X (and hidden by garble -literals).
var (
	apiBase = ""
	version = "dev"
)

const usage = `Drect HR biometric agent %s

Double-click DrectAgent.exe to open the setup page in the browser (recommended).

Commands (in a Command Prompt opened "as Administrator"), for support and scripting:
  DrectAgent setup             open the setup page
  DrectAgent activate <CODE>   connect this PC to Drect HR with the one-time code from the Admin
  DrectAgent setup-db          enter the local SQL Server login (read-only); it is stored encrypted
  DrectAgent check-db          show the attendance view's columns and test the mapping set in Drect HR
  DrectAgent run-now           sync once now and show the result
  DrectAgent install           install and start the Windows service (runs automatically from then on)
  DrectAgent status            service state and last sync
  DrectAgent start | stop | uninstall
  DrectAgent version
`

var logger *log.Logger

func logf(format string, args ...any) { logger.Printf(format, args...) }

func setupLog(console bool) {
	_ = os.MkdirAll(paths.LogDir(), 0o700)
	var w io.Writer = &lumberjack.Logger{
		Filename:   paths.LogDir() + string(os.PathSeparator) + "agent.log",
		MaxSize:    5, // MB
		MaxBackups: 5,
		MaxAge:     90,
	}
	if console {
		w = io.MultiWriter(w, os.Stdout)
	}
	logger = log.New(w, "", 0)
	logger.SetFlags(0)
	logger.SetOutput(timestamped{w})
}

type timestamped struct{ w io.Writer }

func (t timestamped) Write(p []byte) (int, error) {
	_, err := t.w.Write(append([]byte(time.Now().UTC().Format("2006-01-02T15:04:05Z")+" "), p...))
	return len(p), err
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "ERROR: "+format+"\n", args...)
	os.Exit(1)
}

func main() {
	if winsvc.IsService() {
		setupLog(false)
		if err := winsvc.Run(serve); err != nil {
			logf("ERROR service: %v", err)
			os.Exit(1)
		}
		return
	}
	// Double-clicked (no arguments): the setup page.
	cmd := "setup"
	if len(os.Args) >= 2 {
		cmd = strings.ToLower(os.Args[1])
	}
	if cmd == "version" || cmd == "help" || cmd == "-h" || cmd == "--help" {
		fmt.Printf(usage, version)
		return
	}
	if !winsvc.IsAdmin() {
		if cmd == "setup" {
			// Ask Windows for administrator rights ("Run as administrator" prompt) and start again.
			if err := setupui.Elevate("setup"); err != nil {
				fail("administrator rights are needed: right-click DrectAgent.exe and choose \"Run as administrator\" (%v)", err)
			}
			return
		}
		fail("run this from a Command Prompt opened \"as Administrator\"")
	}
	setupLog(true)
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	switch cmd {
	case "setup":
		runSetup(ctx)
	case "activate":
		if len(os.Args) < 3 {
			fail("usage: DrectAgent activate <CODE>")
		}
		activate(ctx, strings.Join(os.Args[2:], ""))
	case "setup-db":
		setupDB(ctx)
	case "check-db":
		checkDB(ctx)
	case "run-now":
		runNow(ctx)
	case "serve": // foreground, for testing
		serve(ctx)
	case "install":
		mustSetUp()
		target, err := winsvc.Install()
		if err != nil {
			fail("%v", err)
		}
		fmt.Printf("Installed as %s and started (%s).\nIt syncs now, then on the schedule set in Drect HR. Log: %s\n", paths.ServiceName, target, paths.LogDir())
	case "uninstall":
		if err := winsvc.Uninstall(); err != nil {
			fail("%v", err)
		}
		fmt.Println("Service removed. The encrypted settings in", paths.DataDir(), "are kept; delete that folder to remove them.")
	case "start":
		if err := winsvc.Start(); err != nil {
			fail("%v", err)
		}
		fmt.Println("Started.")
	case "stop":
		if err := winsvc.Stop(); err != nil {
			fail("%v", err)
		}
		fmt.Println("Stopped.")
	case "status":
		status(ctx)
	default:
		fmt.Printf(usage, version)
		os.Exit(2)
	}
}

func loadSecrets() *secure.Secrets {
	s, err := secure.Load(paths.SecretsFile())
	if err != nil && !errors.Is(err, secure.ErrNotSetUp) {
		fail("%v", err)
	}
	return s
}

func mustSetUp() *secure.Secrets {
	s := loadSecrets()
	if s.AgentKey == "" {
		fail("not activated: run `DrectAgent activate <CODE>` first")
	}
	if s.SQL == nil {
		fail("no SQL Server login: run `DrectAgent setup-db` first")
	}
	return s
}

func client(key string) *api.Client {
	c, err := api.New(apiBase, key, version)
	if err != nil {
		fail("%v", err)
	}
	return c
}

func machineName() string {
	h, _ := os.Hostname()
	return h
}

func restartIfRunning() {
	if winsvc.Status() == "running" {
		_ = winsvc.Stop()
		if err := winsvc.Start(); err != nil {
			fmt.Println("Restart the service to use the new settings: DrectAgent start")
			return
		}
		fmt.Println("The service was restarted with the new settings.")
	}
}

func activate(ctx context.Context, code string) {
	s := loadSecrets()
	key, org, err := client("").Activate(ctx, code, machineName())
	if err != nil {
		fail("activation failed: %v", err)
	}
	s.AgentKey, s.OrgName = key, org
	if err := secure.Save(paths.SecretsFile(), s); err != nil {
		fail("%v", err)
	}
	fmt.Printf("Activated for %s: this PC is connected to Drect HR. The key is stored encrypted for this PC only.\n", org)
	restartIfRunning()
}

func prompt(r *bufio.Reader, label, def string) string {
	if def != "" {
		fmt.Printf("%s [%s]: ", label, def)
	} else {
		fmt.Printf("%s: ", label)
	}
	line, _ := r.ReadString('\n')
	line = strings.TrimSpace(line)
	if line == "" {
		return def
	}
	return line
}

func setupDB(ctx context.Context) {
	s := loadSecrets()
	old := s.SQL
	if old == nil {
		old = &secure.SQL{Server: "localhost", Database: "COSEC", User: "drect_readonly", TrustServerCertificate: true}
	}
	r := bufio.NewReader(os.Stdin)
	fmt.Println("SQL Server login for the agent (use a read-only login). Press Enter to keep the value in [brackets].")
	c := &secure.SQL{}
	c.Server = prompt(r, "SQL Server host or IP", old.Server)
	c.Instance = prompt(r, "Named instance (e.g. SQLEXPRESS; empty for the default instance)", old.Instance)
	if c.Instance == "" {
		def := "1433"
		if old.Port > 0 {
			def = strconv.Itoa(old.Port)
		}
		p, err := strconv.Atoi(prompt(r, "Port", def))
		if err != nil || p <= 0 || p > 65535 {
			fail("invalid port")
		}
		c.Port = p
	}
	c.Database = prompt(r, "Database", old.Database)
	c.User = prompt(r, "User", old.User)
	fmt.Print("Password (not shown; Enter keeps the saved one): ")
	pw, err := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Println()
	if err != nil {
		fail("cannot read the password: %v", err)
	}
	c.Password = string(pw)
	if c.Password == "" {
		c.Password = old.Password
	}
	c.Encrypt = strings.HasPrefix(strings.ToLower(prompt(r, "Encrypt the connection? (y/n)", yn(old.Encrypt))), "y")
	c.TrustServerCertificate = strings.HasPrefix(strings.ToLower(prompt(r, "Trust the server's certificate? (y/n)", yn(old.TrustServerCertificate))), "y")

	fmt.Println("Testing the connection...")
	rd, err := source.Open(ctx, c)
	if err != nil {
		fail("%v\nNothing was saved.", err)
	}
	rd.Close()
	s.SQL = c
	if err := secure.Save(paths.SecretsFile(), s); err != nil {
		fail("%v", err)
	}
	fmt.Println("Connected. The SQL login is stored encrypted for this PC only.")
	restartIfRunning()
}

func yn(b bool) string {
	if b {
		return "y"
	}
	return "n"
}

func checkDB(ctx context.Context) {
	s := loadSecrets()
	if s.SQL == nil {
		fail("no SQL Server login: run `DrectAgent setup-db` first")
	}
	var src *api.SourceConfig
	var c *api.Client
	if s.AgentKey != "" {
		c = client(s.AgentKey)
		if rc, err := c.GetConfig(ctx, nil); err == nil {
			src = rc.SourceConfig
		} else {
			fmt.Println("(Could not read the column mapping from Drect HR:", err, ")")
		}
	}
	rd, err := source.Open(ctx, s.SQL)
	if err != nil {
		fail("%v", err)
	}
	defer rd.Close()
	d, err := rd.CheckDB(ctx, src, os.Stdout)
	// Send what was found, so the Control Panel can offer the columns.
	if d != nil && c != nil {
		if uerr := c.Discover(ctx, d); uerr != nil {
			fmt.Println("(Could not send the columns to Drect HR:", uerr, ")")
		}
	}
	if err != nil {
		fail("%v", err)
	}
}

func newRunner(s *secure.Secrets, c *api.Client) *syncer.Runner {
	return &syncer.Runner{
		Server:  c,
		Machine: machineName(),
		Logf:    logf,
		Open: func(ctx context.Context) (syncer.Source, func(), error) {
			rd, err := source.Open(ctx, s.SQL)
			if err != nil {
				return nil, nil, err
			}
			return rd, func() { rd.Close() }, nil
		},
	}
}

func runNow(ctx context.Context) {
	s := mustSetUp()
	c := client(s.AgentKey)
	rc, err := c.GetConfig(ctx, logf)
	if err != nil {
		fail("cannot load settings from Drect HR: %v", err)
	}
	if !rc.Enabled {
		fail("sync is turned off in Drect HR")
	}
	if _, err := newRunner(s, c).Run(ctx, rc, "manual"); err != nil {
		os.Exit(1)
	}
}

// serve is the service body: it loads the secrets once and runs the scheduler until stopped.
func serve(ctx context.Context) {
	logf("INFO Drect biometric agent %s starting", version)
	var s *secure.Secrets
	for {
		loaded, err := secure.Load(paths.SecretsFile())
		if err == nil && loaded.AgentKey != "" && loaded.SQL != nil {
			s = loaded
			break
		}
		logf("ERROR not set up (run activate and setup-db as Administrator): %v; checking again in 5 min", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Minute):
		}
	}
	c := client(s.AgentKey)
	a := &agent.Agent{API: c, Runner: newRunner(s, c), Logf: logf}
	a.Serve(ctx)
	logf("INFO stopped")
}

func status(ctx context.Context) {
	fmt.Println("Service:     ", winsvc.Status())
	s := loadSecrets()
	fmt.Println("Activated:   ", s.AgentKey != "")
	if s.SQL != nil {
		fmt.Printf("SQL Server:   %s %s / %s (user %s)\n", s.SQL.Server, s.SQL.Instance, s.SQL.Database, s.SQL.User)
	} else {
		fmt.Println("SQL Server:   not set (run setup-db)")
	}
	fmt.Println("Log folder:  ", paths.LogDir())
	if s.AgentKey == "" {
		return
	}
	rc, err := client(s.AgentKey).GetConfig(ctx, nil)
	if err != nil {
		fmt.Println("Drect HR:     cannot reach:", err)
		return
	}
	fmt.Println("Sync enabled:", rc.Enabled)
	fmt.Printf("Schedule:     %s (%s)\n", rc.ScheduleCron, rc.Timezone)
	if rc.SyncedThrough != nil {
		loc, _ := time.LoadLocation(rc.Timezone)
		if loc == nil {
			loc = time.UTC
		}
		fmt.Println("Synced up to:", rc.SyncedThrough.In(loc).Format("2006-01-02 15:04"))
	} else {
		fmt.Println("Synced up to: never (the first run reads the last", rc.InitialBackfillDays, "days)")
	}
	if sched, err := agent.ParseSchedule(rc.ScheduleCron, rc.Timezone); err == nil {
		fmt.Println("Next run:    ", sched.Next(time.Now()).Format("2006-01-02 15:04 MST"))
	}
	if rc.SourceConfig == nil {
		fmt.Println("Source:       NOT SET in Drect HR (run check-db, then set the column mapping)")
	}
}

// runSetup serves the setup page on 127.0.0.1 and opens the browser. It ends on Finish, after 30 idle minutes, or
// when this window is closed.
func runSetup(ctx context.Context) {
	if _, err := api.New(apiBase, "", version); err != nil {
		fail("%v", err)
	}
	ln, err := setupui.Listen()
	if err != nil {
		fail("cannot start the setup page: %v", err)
	}
	setupui.NextRun = func(cron, tz string) *time.Time {
		sched, err := agent.ParseSchedule(cron, tz)
		if err != nil {
			return nil
		}
		t := sched.Next(time.Now())
		return &t
	}
	srv := setupui.New(setupui.Deps{
		Version:     version,
		Machine:     machineName(),
		SecretsPath: paths.SecretsFile(),
		NewRemote: func(key string) (setupui.Remote, error) {
			return api.New(apiBase, key, version)
		},
		OpenDB: func(ctx context.Context, c *secure.SQL) (setupui.Database, error) {
			return source.Open(ctx, c)
		},
		Service: setupui.Service{
			Status: winsvc.Status, Install: winsvc.Install, Start: winsvc.Start, Stop: winsvc.Stop, Uninstall: winsvc.Uninstall,
		},
		Logf: logf,
	}, ln.Addr().String())
	url := srv.StartURL()
	fmt.Println("Drect HR Biometric Agent setup is open in your browser.")
	fmt.Println("If it did not open, paste this address into the browser on this PC:")
	fmt.Println("  " + url)
	fmt.Println("Close this window when you are done.")
	if err := setupui.OpenBrowser(url); err != nil {
		logf("WARN could not open the browser: %v", err)
	}
	if err := srv.Serve(ctx, ln, 30*time.Minute); err != nil {
		fail("%v", err)
	}
	fmt.Println("Setup closed.")
}
