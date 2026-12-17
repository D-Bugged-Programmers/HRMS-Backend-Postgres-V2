// Package source reads punches from the client's SQL Server (Matrix COSEC view, or eSSL eTimeTrackLite tables).
package source

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

var namePart = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

// Ident checks a table/view/column name and bracket-quotes it, so it can go into SQL safely. "schema.name" is allowed.
func Ident(name, what string) (string, error) {
	parts := strings.Split(name, ".")
	if len(parts) > 2 {
		return "", fmt.Errorf("%s %q is not a valid SQL Server name", what, name)
	}
	for i, p := range parts {
		if !namePart.MatchString(p) {
			return "", fmt.Errorf("%s %q is not a valid SQL Server name", what, name)
		}
		parts[i] = "[" + p + "]"
	}
	return strings.Join(parts, "."), nil
}

// Device software stores local wall-clock time with no timezone. The driver reads such values as UTC with the same
// fields, and is given wall-clock bounds the same way; the agent applies the company's real timezone itself.

// ToWallClock: a time in the company's zone -> the same clock reading labelled UTC (what the driver sends).
func ToWallClock(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), t.Hour(), t.Minute(), t.Second(), t.Nanosecond(), time.UTC)
}

// FromWallClock: a value read from SQL (fields = device clock) -> the real instant, using the company's zone.
func FromWallClock(t time.Time, loc *time.Location) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), t.Hour(), t.Minute(), t.Second(), t.Nanosecond(), loc).UTC()
}
