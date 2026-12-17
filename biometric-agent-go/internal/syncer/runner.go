package syncer

import (
	"context"
	"fmt"
	"time"

	"drect-agent/internal/api"
	"drect-agent/internal/source"
)

// Source reads punches (wall-clock bounds); *source.Reader implements it.
type Source interface {
	Read(ctx context.Context, src *api.SourceConfig, from, to time.Time) ([]source.Row, int, error)
}

// Server is the part of *api.Client a run needs.
type Server interface {
	PostPunches(ctx context.Context, logf func(string, ...any), p []api.Punch) (*api.IngestResult, error)
	Report(ctx context.Context, logf func(string, ...any), r api.Report) error
}

type Result struct {
	Window   Window
	Read     int
	Inserted int
}

type Runner struct {
	Server  Server
	Open    func(ctx context.Context) (Source, func(), error)
	Machine string
	Logf    func(string, ...any)
	Now     func() time.Time
}

// Run does one sync and reports it. The watermark (syncedThrough) is sent only after every batch succeeded; a
// failure part-way leaves it where it was, and the next run sends the same punches again (the server drops repeats).
func (r *Runner) Run(ctx context.Context, rc *api.RemoteConfig, reason string) (*Result, error) {
	started := time.Now()
	res, err := r.run(ctx, rc)
	ms := time.Since(started).Milliseconds()
	if err != nil {
		r.Logf("ERROR sync (%s) FAILED: %v", reason, err)
		_ = r.Server.Report(ctx, nil, api.Report{Status: "FAILED", Error: err.Error(), DurationMs: ms, MachineName: r.Machine})
		return res, err
	}
	r.Logf("INFO sync (%s) OK: %s -> %s read=%d new=%d in %dms", reason,
		res.Window.From.Format("2006-01-02 15:04"), res.Window.To.Format("2006-01-02 15:04"), res.Read, res.Inserted, ms)
	rep := api.Report{
		Status: "SUCCESS", Fetched: res.Read, Inserted: res.Inserted, DurationMs: ms, MachineName: r.Machine,
		SyncedThrough: res.Window.To.UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	if err := r.Server.Report(ctx, r.Logf, rep); err != nil {
		// The punches are stored; only the watermark did not move, so the next run re-reads a little more.
		r.Logf("WARN could not send report: %v", err)
	}
	return res, nil
}

func (r *Runner) run(ctx context.Context, rc *api.RemoteConfig) (*Result, error) {
	loc, err := time.LoadLocation(rc.Timezone)
	if err != nil {
		return nil, fmt.Errorf("unknown company timezone %q: %w", rc.Timezone, err)
	}
	now := time.Now()
	if r.Now != nil {
		now = r.Now()
	}
	w := ComputeWindow(now, loc, rc.SyncedThrough, rc.LookbackDays, rc.InitialBackfillDays, rc.MaxBackfillDays)
	res := &Result{Window: w}
	if w.Clamped {
		r.Logf("WARN last sync was %s; Drect HR only accepts punches from the last %d days, so reading from %s",
			rc.SyncedThrough.In(loc).Format("2006-01-02"), rc.MaxBackfillDays, w.From.Format("2006-01-02"))
	}

	src, closeSrc, err := r.Open(ctx)
	if err != nil {
		return res, err
	}
	defer closeSrc()
	rows, skipped, err := src.Read(ctx, rc.SourceConfig, source.ToWallClock(w.From), source.ToWallClock(w.To))
	if err != nil {
		return res, fmt.Errorf("reading SQL Server: %w", err)
	}
	if skipped > 0 {
		r.Logf("WARN %d row(s) had no user id or no date-time and were skipped", skipped)
	}
	punches := make([]api.Punch, 0, len(rows))
	for _, row := range rows {
		punches = append(punches, api.Punch{
			DeviceUserID: row.DeviceUserID,
			PunchTime:    source.FromWallClock(row.LogDate, loc).Format("2006-01-02T15:04:05.000Z"),
			DeviceID:     row.DeviceID,
			Direction:    row.Direction,
		})
	}
	res.Read = len(punches)

	batch := rc.BatchSize
	if batch <= 0 || batch > 500 {
		batch = 500
	}
	for i := 0; i < len(punches); i += batch {
		end := min(i+batch, len(punches))
		out, err := r.Server.PostPunches(ctx, r.Logf, punches[i:end])
		if err != nil {
			return res, fmt.Errorf("uploading punches %d-%d of %d: %w", i+1, end, len(punches), err)
		}
		res.Inserted += out.Inserted
	}
	return res, nil
}
