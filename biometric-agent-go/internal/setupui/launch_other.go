//go:build !windows

package setupui

import (
	"errors"
	"os/exec"
	"runtime"
)

// Elevate is only needed on Windows.
func Elevate(string) error { return errors.New("not supported on this system") }

// OpenBrowser opens url in the default browser (development on macOS/Linux).
func OpenBrowser(url string) error {
	if runtime.GOOS == "darwin" {
		return exec.Command("open", url).Start()
	}
	return exec.Command("xdg-open", url).Start()
}
