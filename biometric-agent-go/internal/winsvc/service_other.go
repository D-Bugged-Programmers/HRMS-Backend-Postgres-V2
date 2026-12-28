//go:build !windows

// Package winsvc: the Windows service exists only on Windows. On other systems (development) the agent runs in the
// foreground with `serve`.
package winsvc

import (
	"context"
	"errors"
)

var errWindowsOnly = errors.New("the Windows service is only available on Windows; use `serve` to run in the foreground")

func IsService() bool                     { return false }
func IsAdmin() bool                       { return true }
func Run(func(ctx context.Context)) error { return errWindowsOnly }
func Install() (string, error)            { return "", errWindowsOnly }
func Start() error                        { return errWindowsOnly }
func Stop() error                         { return errWindowsOnly }
func Uninstall() error                    { return errWindowsOnly }
func Status() string                      { return "n/a (not Windows)" }
