package setupui

import (
	"context"
	"errors"
	"time"

	"drect-agent/internal/api"
	"drect-agent/internal/source"
)

type fakeRemote struct {
	activated  string
	discovered any
	cfg        *api.RemoteConfig
}

func (f *fakeRemote) Activate(_ context.Context, code, _ string) (string, string, error) {
	if code != "7KQ2-M9XD-P4HT" {
		return "", "", errors.New("POST /biometric-sync/activate -> 401 wrong code")
	}
	f.activated = code
	return "pfx.secret", "Acme Pvt Ltd", nil
}
func (f *fakeRemote) GetConfig(context.Context, func(string, ...any)) (*api.RemoteConfig, error) {
	return f.cfg, nil
}
func (f *fakeRemote) Discover(_ context.Context, d any) error { f.discovered = d; return nil }
func (f *fakeRemote) PostPunches(_ context.Context, _ func(string, ...any), p []api.Punch) (*api.IngestResult, error) {
	return &api.IngestResult{Received: len(p), Inserted: len(p)}, nil
}
func (f *fakeRemote) Report(context.Context, func(string, ...any), api.Report) error { return nil }

type fakeDB struct{}

func (fakeDB) Discover(_ context.Context, view string) (*source.Discovery, error) {
	return &source.Discovery{View: view, Columns: []source.ColumnDef{{Name: "UserID", Type: "nvarchar"}}, Sample: [][]string{{"EMP0001"}}}, nil
}
func (fakeDB) TestMapping(context.Context, *api.SourceConfig) ([]source.Row, error) {
	return []source.Row{{DeviceUserID: "EMP0001"}}, nil
}
func (fakeDB) Read(context.Context, *api.SourceConfig, time.Time, time.Time) ([]source.Row, int, error) {
	return nil, 0, nil
}
func (fakeDB) Close() error { return nil }
