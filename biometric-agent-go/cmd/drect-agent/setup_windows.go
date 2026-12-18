//go:build windows

package main

import (
	"context"

	"drect-agent/internal/setupui"
)

// runSetup opens the native setup window and returns when it is closed.
func runSetup(ctx context.Context) {
	logf("INFO setup window opened")
	if err := setupui.RunWindow(ctx, setupui.NewCore(setupDeps())); err != nil {
		fail("cannot open the setup window: %v", err)
	}
	logf("INFO setup window closed")
}
