// Package agent is the long-running loop of the service: it keeps the server's settings fresh and decides when to
// sync. It syncs once on start (the PC was just turned on, so catch up), then at every scheduled time; a scheduled
// time missed while the PC slept or was off is run as soon as it is awake. A failed run is tried again after 15 min.
package agent

import (
	"context"
	"time"

	"github.com/robfig/cron/v3"

	"drect-agent/internal/api"
	"drect-agent/internal/syncer"
)

const (
	configEvery    = 10 * time.Minute
	tick           = 30 * time.Second
	retryAfterFail = 15 * time.Minute
)

type ConfigSource interface {
	GetConfig(ctx context.Context, logf func(string, ...any)) (*api.RemoteConfig, error)
}

type Agent struct {
	API    ConfigSource
	Runner *syncer.Runner
	Logf   func(string, ...any)

	rc        *api.RemoteConfig
	sched     cron.Schedule
	schedKey  string
	lastRun   time.Time
	retryAt   time.Time
	gotConfig time.Time
}

// ParseSchedule reads the server's 5-field cron in the company's timezone.
func ParseSchedule(expr, tz string) (cron.Schedule, error) {
	return cron.ParseStandard("CRON_TZ=" + tz + " " + expr)
}

// Due: a scheduled time has passed since the last run (also when it was missed), or a failed run's retry is due.
func Due(sched cron.Schedule, lastRun, retryAt, now time.Time) bool {
	if !retryAt.IsZero() && !now.Before(retryAt) {
		return true
	}
	return sched != nil && !now.Before(sched.Next(lastRun))
}

func (a *Agent) refresh(ctx context.Context) error {
	rc, err := a.API.GetConfig(ctx, a.Logf)
	if err != nil {
		return err
	}
	a.gotConfig = time.Now()
	key := rc.ScheduleCron + "|" + rc.Timezone
	if key != a.schedKey || (a.rc != nil && a.rc.Enabled != rc.Enabled) {
		a.sched, a.schedKey = nil, key
		if s, err := ParseSchedule(rc.ScheduleCron, rc.Timezone); err != nil {
			a.Logf("ERROR schedule %q (%s) cannot be read: %v", rc.ScheduleCron, rc.Timezone, err)
		} else {
			a.sched = s
		}
		if !rc.Enabled {
			a.Logf("INFO sync is turned off in Drect HR")
		} else if a.sched != nil {
			a.Logf("INFO schedule %q (%s); next run %s", rc.ScheduleCron, rc.Timezone, a.sched.Next(time.Now()).Format(time.RFC3339))
		}
	}
	a.rc = rc
	return nil
}

func (a *Agent) run(ctx context.Context, reason string) {
	a.lastRun = time.Now()
	if _, err := a.Runner.Run(ctx, a.rc, reason); err != nil {
		a.retryAt = time.Now().Add(retryAfterFail)
	} else {
		a.retryAt = time.Time{}
	}
	// The server moved the watermark: read it before the next run.
	if err := a.refresh(ctx); err != nil {
		a.Logf("WARN config refresh failed: %v", err)
	}
}

// Serve runs until ctx is cancelled (service stop).
func (a *Agent) Serve(ctx context.Context) {
	for {
		err := a.refresh(ctx)
		if err == nil {
			break
		}
		a.Logf("ERROR cannot load settings from Drect HR: %v; retrying in 60s", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Minute):
		}
	}
	if a.rc.Enabled {
		a.run(ctx, "startup")
	}
	t := time.NewTicker(tick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			if now.Sub(a.gotConfig) >= configEvery {
				if err := a.refresh(ctx); err != nil {
					a.Logf("WARN config refresh failed: %v", err)
				}
			}
			if a.rc.Enabled && Due(a.sched, a.lastRun, a.retryAt, time.Now()) {
				reason := "schedule"
				if !a.retryAt.IsZero() && !time.Now().Before(a.retryAt) {
					reason = "retry"
				}
				a.run(ctx, reason)
			}
		}
	}
}
