package source

import (
	"strings"
	"testing"
	"time"

	"drect-agent/internal/api"
	"drect-agent/internal/secure"
)

func TestIdent(t *testing.T) {
	ok := map[string]string{"UserID": "[UserID]", "dbo.Mx_VEW_UserAttendanceEvents": "[dbo].[Mx_VEW_UserAttendanceEvents]"}
	for in, want := range ok {
		got, err := Ident(in, "x")
		if err != nil || got != want {
			t.Errorf("Ident(%q) = %q, %v", in, got, err)
		}
	}
	for _, bad := range []string{"", "a.b.c", "User ID", "x]; DROP TABLE t--", "1abc"} {
		if _, err := Ident(bad, "x"); err == nil {
			t.Errorf("Ident(%q) accepted", bad)
		}
	}
}

func TestWallClockRoundTrip(t *testing.T) {
	ist, _ := time.LoadLocation("Asia/Kolkata")
	local := time.Date(2026, 12, 16, 9, 30, 0, 0, ist)
	wc := ToWallClock(local)
	if wc.Location() != time.UTC || wc.Hour() != 9 || wc.Minute() != 30 {
		t.Fatalf("wall clock = %v", wc)
	}
	if got := FromWallClock(wc, ist); !got.Equal(local) || got.Hour() != 4 {
		t.Fatalf("back to UTC = %v, want 04:00Z", got)
	}
}

func TestCosecQuery(t *testing.T) {
	q, err := CosecQuery(&api.SourceConfig{Type: "cosec", Columns: &api.Columns{UserID: "UserID", EventDateTime: "EventDateTime", DeviceID: "DeviceID"}})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"FROM [dbo].[Mx_VEW_UserAttendanceEvents]", "[EventDateTime] >= @from AND [EventDateTime] < @to", "CAST([DeviceID] AS nvarchar(64))", "NULL AS direction"} {
		if !strings.Contains(q, want) {
			t.Errorf("query lacks %q:\n%s", want, q)
		}
	}
	if _, err := CosecQuery(&api.SourceConfig{Type: "cosec"}); err == nil {
		t.Error("missing columns accepted")
	}
	if _, err := CosecQuery(&api.SourceConfig{Type: "cosec", Columns: &api.Columns{UserID: "a;b", EventDateTime: "x"}}); err == nil {
		t.Error("bad column name accepted")
	}
}

func TestDSN(t *testing.T) {
	d := DSN(&secure.SQL{Server: "10.0.0.5", Instance: "SQLEXPRESS", Database: "COSEC", User: "ro", Password: "p@ss/w:rd", TrustServerCertificate: true})
	if !strings.HasPrefix(d, "sqlserver://ro:p%40ss%2Fw%3Ard@10.0.0.5/SQLEXPRESS?") || !strings.Contains(d, "database=COSEC") {
		t.Fatalf("dsn = %s", d)
	}
	d = DSN(&secure.SQL{Server: "srv", Port: 1433, Database: "COSEC", User: "ro", Password: "x"})
	if !strings.Contains(d, "@srv:1433?") {
		t.Fatalf("dsn = %s", d)
	}
}
