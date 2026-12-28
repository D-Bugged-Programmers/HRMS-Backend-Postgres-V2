package syncer

import (
	"context"
	"errors"
	"testing"
	"time"

	"drect-agent/internal/api"
	"drect-agent/internal/source"
)

var ist, _ = time.LoadLocation("Asia/Kolkata")

func d(s string) time.Time { t, _ := time.ParseInLocation("2006-01-02 15:04", s, ist); return t }

func TestComputeWindow(t *testing.T) {
	now := d("2026-12-16 14:05")

	w := ComputeWindow(now, ist, nil, 3, 7, 44)
	if !w.From.Equal(d("2026-12-09 00:00")) || !w.To.Equal(now) || w.Clamped {
		t.Errorf("first run: %+v", w)
	}

	// PC was off from the 10th: everything since the 10th (less the 1-day overlap) is read.
	last := d("2026-12-10 19:00")
	w = ComputeWindow(now, ist, &last, 1, 7, 44)
	if !w.From.Equal(d("2026-12-09 00:00")) || w.Clamped {
		t.Errorf("catch-up: %+v", w)
	}

	old := d("2026-09-01 10:00")
	w = ComputeWindow(now, ist, &old, 3, 7, 44)
	if !w.From.Equal(d("2026-11-02 00:00")) || !w.Clamped {
		t.Errorf("clamped: %+v", w)
	}
}

type fakeSource struct{ rows []source.Row }

func (f fakeSource) Read(_ context.Context, _ *api.SourceConfig, from, to time.Time) ([]source.Row, int, error) {
	var out []source.Row
	for _, r := range f.rows {
		if !r.LogDate.Before(from) && r.LogDate.Before(to) {
			out = append(out, r)
		}
	}
	return out, 0, nil
}

type fakeServer struct {
	batches [][]api.Punch
	failAt  int
	reports []api.Report
}

func (f *fakeServer) PostPunches(_ context.Context, _ func(string, ...any), p []api.Punch) (*api.IngestResult, error) {
	if f.failAt > 0 && len(f.batches)+1 == f.failAt {
		return nil, errors.New("boom")
	}
	f.batches = append(f.batches, p)
	return &api.IngestResult{Received: len(p), Inserted: len(p)}, nil
}

func (f *fakeServer) Report(_ context.Context, _ func(string, ...any), r api.Report) error {
	f.reports = append(f.reports, r)
	return nil
}

func runner(srv *fakeServer, rows []source.Row, now time.Time) *Runner {
	return &Runner{
		Server: srv,
		Open: func(context.Context) (Source, func(), error) {
			return fakeSource{rows}, func() {}, nil
		},
		Logf: func(string, ...any) {},
		Now:  func() time.Time { return now },
	}
}

func rowsFor(days int, perDay int, from time.Time) []source.Row {
	var rows []source.Row
	for i := 0; i < days; i++ {
		for j := 0; j < perDay; j++ {
			rows = append(rows, source.Row{DeviceUserID: "EMP1", LogDate: source.ToWallClock(from.AddDate(0, 0, i).Add(time.Duration(9*60+j) * time.Minute))})
		}
	}
	return rows
}

func TestRunCatchesUpAndMovesWatermark(t *testing.T) {
	now := d("2026-12-16 14:05")
	last := d("2026-12-12 19:00")
	srv := &fakeServer{}
	rows := rowsFor(8, 100, d("2026-12-09 00:00")) // 9th..16th, 100 punches a day
	rc := &api.RemoteConfig{Enabled: true, Timezone: "Asia/Kolkata", LookbackDays: 1, BatchSize: 500, SyncedThrough: &last, MaxBackfillDays: 44, SourceConfig: &api.SourceConfig{Type: "cosec"}}

	res, err := runner(srv, rows, now).Run(context.Background(), rc, "test")
	if err != nil {
		t.Fatal(err)
	}
	// From the 11th (12th less 1 day) to now: 11..16 = 6 days.
	if res.Read != 600 || len(srv.batches) != 2 {
		t.Fatalf("read=%d batches=%d", res.Read, len(srv.batches))
	}
	if srv.batches[0][0].PunchTime != "2026-12-11T03:30:00.000Z" {
		t.Errorf("first punch %s (09:00 IST should be 03:30Z)", srv.batches[0][0].PunchTime)
	}
	rep := srv.reports[len(srv.reports)-1]
	if rep.Status != "SUCCESS" || rep.SyncedThrough != now.UTC().Format("2006-01-02T15:04:05.000Z") {
		t.Errorf("report %+v", rep)
	}
}

func TestRunFailurePartWayKeepsWatermark(t *testing.T) {
	now := d("2026-12-16 14:05")
	srv := &fakeServer{failAt: 2}
	rows := rowsFor(8, 100, d("2026-12-09 00:00"))
	rc := &api.RemoteConfig{Enabled: true, Timezone: "Asia/Kolkata", LookbackDays: 1, InitialBackfillDays: 7, BatchSize: 500, SourceConfig: &api.SourceConfig{Type: "cosec"}}

	if _, err := runner(srv, rows, now).Run(context.Background(), rc, "test"); err == nil {
		t.Fatal("want error")
	}
	if len(srv.reports) != 1 || srv.reports[0].Status != "FAILED" || srv.reports[0].SyncedThrough != "" {
		t.Fatalf("reports %+v", srv.reports)
	}
}
