//go:build !windows

package main

import (
	"context"
	"fmt"
	"time"

	"drect-agent/internal/setupui"
)

// runSetup (development off Windows) serves the setup page on 127.0.0.1 and opens the browser. It ends on Finish,
// after 30 idle minutes, or on Ctrl+C. The Windows exe uses the native window instead (setup_windows.go).
func runSetup(ctx context.Context) {
	deps := setupDeps()
	ln, err := setupui.Listen()
	if err != nil {
		fail("cannot start the setup page: %v", err)
	}
	srv := setupui.New(deps, ln.Addr().String())
	url := srv.StartURL()
	fmt.Println("Development setup page:", url)
	if err := setupui.OpenBrowser(url); err != nil {
		logf("WARN could not open the browser: %v", err)
	}
	if err := srv.Serve(ctx, ln, 30*time.Minute); err != nil {
		fail("%v", err)
	}
	fmt.Println("Setup closed.")
}
