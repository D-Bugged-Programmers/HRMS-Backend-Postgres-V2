// Package syncer runs one sync: work out the window from the last sync date, read the client's SQL Server, upload
// in batches, and move the server's watermark only when every batch was accepted.
package syncer

import "time"

// Window is what one run reads, in the company's timezone: From <= punch time < To.
type Window struct {
	From, To time.Time
	// Clamped: the last sync is older than the server accepts, so days before From are skipped (logged as a warning).
	Clamped bool
}

func startOfDay(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location())
}

// ComputeWindow: from the last sync date less lookbackDays (to catch punches the device uploads late), or
// initialBackfillDays back on the very first run; never further back than maxBackfillDays; up to now.
func ComputeWindow(now time.Time, loc *time.Location, syncedThrough *time.Time, lookbackDays, initialBackfillDays, maxBackfillDays int) Window {
	now = now.In(loc)
	if maxBackfillDays <= 0 {
		maxBackfillDays = 44
	}
	floor := startOfDay(now.AddDate(0, 0, -maxBackfillDays))
	var from time.Time
	if syncedThrough != nil {
		from = startOfDay(syncedThrough.In(loc).AddDate(0, 0, -lookbackDays))
	} else {
		if initialBackfillDays <= 0 {
			initialBackfillDays = 7
		}
		from = startOfDay(now.AddDate(0, 0, -initialBackfillDays))
	}
	w := Window{From: from, To: now}
	if from.Before(floor) {
		w.From = floor
		w.Clamped = syncedThrough != nil && syncedThrough.Before(floor)
	}
	return w
}
