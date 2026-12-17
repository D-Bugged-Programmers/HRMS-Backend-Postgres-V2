// Package api talks to the Drect HR backend's biometric-sync endpoints. HTTPS only (plain HTTP is accepted for
// localhost, for development); the agent key travels in the x-agent-key header.
package api

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// HTTPError is a non-2xx answer from the server.
type HTTPError struct {
	Status int
	Msg    string
}

func (e *HTTPError) Error() string { return e.Msg }

// Permanent says whether retrying cannot help: a 4xx other than 429 (bad key, refused IP, validation).
func Permanent(err error) bool {
	var he *HTTPError
	return errors.As(err, &he) && he.Status >= 400 && he.Status < 500 && he.Status != 429
}

type Columns struct {
	UserID        string `json:"userId"`
	EventDateTime string `json:"eventDateTime"`
	DeviceID      string `json:"deviceId,omitempty"`
	Direction     string `json:"direction,omitempty"`
}

// SourceConfig says where punches are read on the client's SQL Server. It is set in Drect HR, not on the PC.
type SourceConfig struct {
	Type    string   `json:"type"` // "cosec" | "essl"
	View    string   `json:"view,omitempty"`
	Columns *Columns `json:"columns,omitempty"`
}

// RemoteConfig is GET /biometric-sync/config.
type RemoteConfig struct {
	Enabled             bool          `json:"enabled"`
	ScheduleCron        string        `json:"scheduleCron"`
	Timezone            string        `json:"timezone"`
	LookbackDays        int           `json:"lookbackDays"`
	BatchSize           int           `json:"batchSize"`
	SyncedThrough       *time.Time    `json:"syncedThrough"`
	InitialBackfillDays int           `json:"initialBackfillDays"`
	MaxBackfillDays     int           `json:"maxBackfillDays"`
	SourceConfig        *SourceConfig `json:"sourceConfig"`
}

type Punch struct {
	DeviceUserID string `json:"deviceUserId"`
	PunchTime    string `json:"punchTime"` // UTC ISO-8601
	DeviceID     string `json:"deviceId,omitempty"`
	Direction    string `json:"direction,omitempty"`
}

type IngestResult struct {
	Received   int `json:"received"`
	Inserted   int `json:"inserted"`
	Duplicates int `json:"duplicates"`
	Rejected   int `json:"rejected"`
}

type Report struct {
	Status        string `json:"status"` // SUCCESS | FAILED
	Fetched       int    `json:"fetched"`
	Inserted      int    `json:"inserted"`
	DurationMs    int64  `json:"durationMs"`
	Error         string `json:"error,omitempty"`
	SyncedThrough string `json:"syncedThrough,omitempty"`
	MachineName   string `json:"machineName,omitempty"`
}

type Client struct {
	base    string
	key     string
	version string
	http    *http.Client
	// Sleep is replaced in tests.
	Sleep func(time.Duration)
}

// New checks the base URL: https, or http only for localhost.
func New(base, key, version string) (*Client, error) {
	u, err := url.Parse(strings.TrimRight(base, "/"))
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("the API address built into this agent is invalid")
	}
	host := u.Hostname()
	local := host == "localhost" || net.ParseIP(host).IsLoopback()
	if u.Scheme != "https" && !(u.Scheme == "http" && local) {
		return nil, fmt.Errorf("the API address must use https")
	}
	return &Client{
		base:    u.String(),
		key:     key,
		version: version,
		http: &http.Client{
			Timeout: 30 * time.Second,
			Transport: &http.Transport{
				Proxy:               http.ProxyFromEnvironment,
				TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
				TLSHandshakeTimeout: 15 * time.Second,
				IdleConnTimeout:     60 * time.Second,
			},
		},
		Sleep: time.Sleep,
	}, nil
}

func (c *Client) do(ctx context.Context, method, route string, body, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+route, rd)
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("user-agent", "drect-agent/"+c.version)
	if c.key != "" {
		req.Header.Set("x-agent-key", c.key)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode < 200 || res.StatusCode > 299 {
		msg := string(data)
		var parsed struct {
			Message any `json:"message"`
		}
		if json.Unmarshal(data, &parsed) == nil && parsed.Message != nil {
			msg = fmt.Sprint(parsed.Message)
		}
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return &HTTPError{Status: res.StatusCode, Msg: fmt.Sprintf("%s %s -> %d %s", method, route, res.StatusCode, msg)}
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

// withRetry retries network errors, 5xx and 429 (2s, 4s, 8s); other 4xx fail at once.
func (c *Client) withRetry(ctx context.Context, logf func(string, ...any), fn func() error) error {
	delay := 2 * time.Second
	for i := 1; ; i++ {
		err := fn()
		if err == nil || Permanent(err) || i >= 4 || ctx.Err() != nil {
			return err
		}
		if logf != nil {
			logf("WARN attempt %d failed (%v), retrying in %s", i, err, delay)
		}
		c.Sleep(delay)
		delay *= 2
	}
}

func (c *Client) GetConfig(ctx context.Context, logf func(string, ...any)) (*RemoteConfig, error) {
	var rc RemoteConfig
	err := c.withRetry(ctx, logf, func() error { return c.do(ctx, http.MethodGet, "/biometric-sync/config", nil, &rc) })
	if err != nil {
		return nil, err
	}
	return &rc, nil
}

func (c *Client) PostPunches(ctx context.Context, logf func(string, ...any), punches []Punch) (*IngestResult, error) {
	var res IngestResult
	body := map[string]any{"punches": punches, "agentVersion": c.version}
	err := c.withRetry(ctx, logf, func() error { return c.do(ctx, http.MethodPost, "/biometric-sync/punches", body, &res) })
	if err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) Report(ctx context.Context, logf func(string, ...any), r Report) error {
	if len(r.Error) > 2000 {
		r.Error = r.Error[:2000]
	}
	return c.withRetry(ctx, logf, func() error { return c.do(ctx, http.MethodPost, "/biometric-sync/report", r, nil) })
}

// Activate trades a one-time activation code for the agent key, and returns the company's name. No key is sent.
func (c *Client) Activate(ctx context.Context, code, machine string) (key, orgName string, err error) {
	var out struct {
		AgentKey         string `json:"agentKey"`
		OrganizationName string `json:"organizationName"`
	}
	body := map[string]string{"code": code, "machineName": machine}
	if err := c.do(ctx, http.MethodPost, "/biometric-sync/activate", body, &out); err != nil {
		return "", "", err
	}
	if out.AgentKey == "" {
		return "", "", errors.New("the server did not return a key")
	}
	return out.AgentKey, out.OrganizationName, nil
}

// Discover sends what the agent found on the PC (columns + a few rows) so the Control Panel can offer them.
func (c *Client) Discover(ctx context.Context, d any) error {
	return c.withRetry(ctx, nil, func() error { return c.do(ctx, http.MethodPost, "/biometric-sync/discovery", d, nil) })
}
