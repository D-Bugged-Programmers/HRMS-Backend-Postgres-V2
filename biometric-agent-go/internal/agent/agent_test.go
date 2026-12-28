package agent

import (
	"testing"
	"time"
)

func TestDue(t *testing.T) {
	ist, _ := time.LoadLocation("Asia/Kolkata")
	s, err := ParseSchedule("0 10,14,19 * * *", "Asia/Kolkata")
	if err != nil {
		t.Fatal(err)
	}
	at := func(h, m int) time.Time { return time.Date(2026, 12, 16, h, m, 0, 0, ist) }

	if Due(s, at(10, 0), time.Time{}, at(13, 59)) {
		t.Error("due before 14:00")
	}
	if !Due(s, at(10, 0), time.Time{}, at(14, 0)) {
		t.Error("not due at 14:00")
	}
	// PC asleep from 11:00 to 20:30: both 14:00 and 19:00 were missed, so one catch-up run is due on wake.
	if !Due(s, at(10, 0), time.Time{}, at(20, 30)) {
		t.Error("missed run not caught up")
	}
	// A failed run is retried after its retry time even between scheduled times.
	if !Due(s, at(10, 0), at(10, 15), at(10, 16)) {
		t.Error("retry not due")
	}
	if _, err := ParseSchedule("0 25 * * *", "Asia/Kolkata"); err == nil {
		t.Error("bad cron accepted")
	}
}
