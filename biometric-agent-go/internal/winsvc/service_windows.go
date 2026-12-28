//go:build windows

// Package winsvc installs and runs the agent as a Windows service (LocalSystem, automatic delayed start, restarted
// by Windows if it stops unexpectedly).
package winsvc

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"drect-agent/internal/paths"
)

func IsService() bool {
	ok, err := svc.IsWindowsService()
	return err == nil && ok
}

func IsAdmin() bool {
	return windows.GetCurrentProcessToken().IsElevated()
}

type handler struct{ serve func(ctx context.Context) }

func (h handler) Execute(_ []string, req <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { h.serve(ctx); close(done) }()
	status <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case c := <-req:
			switch c.Cmd {
			case svc.Interrogate:
				status <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				cancel()
				select {
				case <-done:
				case <-time.After(20 * time.Second):
				}
				return false, 0
			}
		case <-done:
			// serve returned on its own: exit with an error code so Windows restarts the service.
			cancel()
			return false, 1
		}
	}
}

func Run(serve func(ctx context.Context)) error {
	return svc.Run(paths.ServiceName, handler{serve: serve})
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// Install copies this exe to C:\Program Files\DrectAgent and registers and starts the service.
func Install() (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(paths.InstallDir(), 0o755); err != nil {
		return "", err
	}
	target := filepath.Join(paths.InstallDir(), "DrectAgent.exe")
	m, err := mgr.Connect()
	if err != nil {
		return "", err
	}
	defer m.Disconnect()
	if s, err := m.OpenService(paths.ServiceName); err == nil {
		s.Close()
		return "", errors.New("the service is already installed (run uninstall first to reinstall or upgrade)")
	}
	if !samePath(self, target) {
		if err := copyFile(self, target); err != nil {
			return "", fmt.Errorf("copying the exe to %s: %w", target, err)
		}
	}
	s, err := m.CreateService(paths.ServiceName, target, mgr.Config{
		DisplayName:      "Drect HR Biometric Agent",
		Description:      "Reads biometric attendance from the local SQL Server and sends it to Drect HR.",
		StartType:        mgr.StartAutomatic,
		DelayedAutoStart: true,
	})
	if err != nil {
		return "", err
	}
	defer s.Close()
	_ = s.SetRecoveryActions([]mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: time.Minute},
		{Type: mgr.ServiceRestart, Delay: time.Minute},
		{Type: mgr.ServiceRestart, Delay: 5 * time.Minute},
	}, 24*60*60)
	if err := s.Start(); err != nil {
		return target, fmt.Errorf("installed, but could not start: %w", err)
	}
	return target, nil
}

func samePath(a, b string) bool {
	x, _ := filepath.Abs(a)
	y, _ := filepath.Abs(b)
	return filepath.Clean(x) == filepath.Clean(y)
}

func open() (*mgr.Mgr, *mgr.Service, error) {
	m, err := mgr.Connect()
	if err != nil {
		return nil, nil, err
	}
	s, err := m.OpenService(paths.ServiceName)
	if err != nil {
		m.Disconnect()
		return nil, nil, errors.New("the service is not installed")
	}
	return m, s, nil
}

func waitFor(s *mgr.Service, want svc.State) error {
	for i := 0; i < 60; i++ {
		st, err := s.Query()
		if err != nil {
			return err
		}
		if st.State == want {
			return nil
		}
		time.Sleep(500 * time.Millisecond)
	}
	return errors.New("timed out")
}

func Start() error {
	m, s, err := open()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	defer s.Close()
	if err := s.Start(); err != nil {
		return err
	}
	return waitFor(s, svc.Running)
}

func Stop() error {
	m, s, err := open()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	defer s.Close()
	if _, err := s.Control(svc.Stop); err != nil {
		return err
	}
	return waitFor(s, svc.Stopped)
}

func Uninstall() error {
	m, s, err := open()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	defer s.Close()
	if st, err := s.Query(); err == nil && st.State != svc.Stopped {
		_, _ = s.Control(svc.Stop)
		_ = waitFor(s, svc.Stopped)
	}
	return s.Delete()
}

func Status() string {
	m, s, err := open()
	if err != nil {
		return "not installed"
	}
	defer m.Disconnect()
	defer s.Close()
	st, err := s.Query()
	if err != nil {
		return "unknown: " + err.Error()
	}
	switch st.State {
	case svc.Running:
		return "running"
	case svc.Stopped:
		return "stopped"
	case svc.StartPending:
		return "starting"
	case svc.StopPending:
		return "stopping"
	default:
		return fmt.Sprintf("state %d", st.State)
	}
}
