package source

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	mssql "github.com/microsoft/go-mssqldb"

	"drect-agent/internal/api"
	"drect-agent/internal/secure"
)

const DefaultCosecView = "dbo.Mx_VEW_UserAttendanceEvents"

// Row is one punch as read, with logDate still in device wall-clock (see FromWallClock).
type Row struct {
	DeviceUserID string
	LogDate      time.Time
	DeviceID     string
	Direction    string
}

type Reader struct{ db *sql.DB }

func DSN(c *secure.SQL) string { return dsn(c, false) }

// dsn builds the connection string. With noTLS (and Encrypt off) no TLS is used at all, not even for the login:
// old servers (SQL Server 2008/2008 R2 without the TLS 1.2 update) only speak TLS 1.0, which Go refuses.
func dsn(c *secure.SQL, noTLS bool) string {
	q := url.Values{}
	q.Set("database", c.Database)
	q.Set("app name", "drect-agent")
	q.Set("dial timeout", "15")
	switch {
	case c.Encrypt:
		q.Set("encrypt", "true")
	case noTLS:
		q.Set("encrypt", "disable")
	default:
		q.Set("encrypt", "false")
	}
	if c.TrustServerCertificate {
		q.Set("TrustServerCertificate", "true")
	}
	host := c.Server
	if c.Instance == "" && c.Port > 0 {
		host = net.JoinHostPort(c.Server, strconv.Itoa(c.Port))
	}
	u := &url.URL{Scheme: "sqlserver", User: url.UserPassword(c.User, c.Password), Host: host, RawQuery: q.Encode()}
	if c.Instance != "" {
		u.Path = c.Instance
	}
	return u.String()
}

func Open(ctx context.Context, c *secure.SQL) (*Reader, error) {
	db, err := ping(ctx, dsn(c, false))
	if err != nil && !c.Encrypt && isTLSError(err) {
		// The server cannot do a TLS handshake Go accepts (typically SQL Server 2008): connect without TLS.
		db, err = ping(ctx, dsn(c, true))
	}
	if err != nil {
		return nil, fmt.Errorf("cannot connect to SQL Server %s/%s: %w", c.Server, c.Database, err)
	}
	return &Reader{db: db}, nil
}

func ping(ctx context.Context, connStr string) (*sql.DB, error) {
	db, err := sql.Open("sqlserver", connStr)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(2)
	db.SetConnMaxIdleTime(5 * time.Minute)
	pctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := db.PingContext(pctx); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func isTLSError(err error) bool {
	m := strings.ToLower(err.Error())
	return strings.Contains(m, "tls") || strings.Contains(m, "handshake") || strings.Contains(m, "protocol version")
}

func (r *Reader) Close() error { return r.db.Close() }

// CosecQuery builds the SELECT for a COSEC-style view. Names come from Drect HR and are checked by Ident.
func CosecQuery(src *api.SourceConfig) (string, error) {
	if src.Columns == nil || src.Columns.UserID == "" || src.Columns.EventDateTime == "" {
		return "", fmt.Errorf("the COSEC column names are not set in Drect HR yet (run check-db, then set them in the biometric sync settings)")
	}
	viewName := src.View
	if viewName == "" {
		viewName = DefaultCosecView
	}
	view, err := Ident(viewName, "view")
	if err != nil {
		return "", err
	}
	userID, err := Ident(src.Columns.UserID, "column userId")
	if err != nil {
		return "", err
	}
	at, err := Ident(src.Columns.EventDateTime, "column eventDateTime")
	if err != nil {
		return "", err
	}
	deviceID, direction := "NULL", "NULL"
	if src.Columns.DeviceID != "" {
		c, err := Ident(src.Columns.DeviceID, "column deviceId")
		if err != nil {
			return "", err
		}
		deviceID = "CAST(" + c + " AS nvarchar(64))"
	}
	if src.Columns.Direction != "" {
		c, err := Ident(src.Columns.Direction, "column direction")
		if err != nil {
			return "", err
		}
		direction = "CAST(" + c + " AS nvarchar(16))"
	}
	// User ids are read as text so leading zeros survive (COSEC ids are often like 0012).
	return `SELECT CAST(` + userID + ` AS nvarchar(64)) AS deviceUserId, ` + at + ` AS logDate, ` +
		deviceID + ` AS deviceId, ` + direction + ` AS direction FROM ` + view +
		` WHERE ` + at + ` >= @from AND ` + at + ` < @to ORDER BY ` + at, nil
}

// esslColumns resolves the four eSSL column names, each from src.Columns or the eTimeTrackLite default, and returns
// them quoted and injection-safe (Ident).
func esslColumns(src *api.SourceConfig) (uid, at, dev, dir string, err error) {
	pick := func(override, def, what string) (string, error) {
		name := def
		if strings.TrimSpace(override) != "" {
			name = strings.TrimSpace(override)
		}
		return Ident(name, what)
	}
	var cols *api.Columns
	if src != nil {
		cols = src.Columns
	}
	get := func(f func(*api.Columns) string) string {
		if cols == nil {
			return ""
		}
		return f(cols)
	}
	if uid, err = pick(get(func(c *api.Columns) string { return c.UserID }), "UserId", "column userId"); err != nil {
		return
	}
	if at, err = pick(get(func(c *api.Columns) string { return c.EventDateTime }), "LogDate", "column eventDateTime"); err != nil {
		return
	}
	if dev, err = pick(get(func(c *api.Columns) string { return c.DeviceID }), "DeviceId", "column deviceId"); err != nil {
		return
	}
	dir, err = pick(get(func(c *api.Columns) string { return c.Direction }), "Direction", "column direction")
	return
}

func scanRows(rows *sql.Rows, out []Row) ([]Row, int, error) {
	defer rows.Close()
	skipped := 0
	for rows.Next() {
		var uid, dev, dir sql.NullString
		var at sql.NullTime
		if err := rows.Scan(&uid, &at, &dev, &dir); err != nil {
			return out, skipped, err
		}
		id := strings.TrimSpace(uid.String)
		if !uid.Valid || id == "" || !at.Valid {
			skipped++
			continue
		}
		out = append(out, Row{DeviceUserID: id, LogDate: at.Time, DeviceID: strings.TrimSpace(dev.String), Direction: strings.TrimSpace(dir.String)})
	}
	return out, skipped, rows.Err()
}

// Read returns the punches with from <= logDate < to. from and to are wall-clock (ToWallClock).
func (r *Reader) Read(ctx context.Context, src *api.SourceConfig, from, to time.Time) ([]Row, int, error) {
	if src == nil {
		return nil, 0, fmt.Errorf("the punch source is not set in Drect HR yet (biometric sync settings: sourceConfig)")
	}
	args := []any{sql.Named("from", mssql.DateTime1(from)), sql.Named("to", mssql.DateTime1(to))}
	switch src.Type {
	case "cosec":
		q, err := CosecQuery(src)
		if err != nil {
			return nil, 0, err
		}
		rows, err := r.db.QueryContext(ctx, q, args...)
		if err != nil {
			return nil, 0, err
		}
		return scanRows(rows, nil)
	case "essl":
		// eSSL eTimeTrackLite: one table per month, e.g. DeviceLogs_12_2026. Column names default to the standard
		// eTimeTrackLite ones, but Drect HR may override any of them (checked by Ident).
		uid, at, dev, dir, err := esslColumns(src)
		if err != nil {
			return nil, 0, err
		}
		var out []Row
		skipped := 0
		for m := time.Date(from.Year(), from.Month(), 1, 0, 0, 0, 0, time.UTC); m.Before(to); m = m.AddDate(0, 1, 0) {
			table := fmt.Sprintf("DeviceLogs_%d_%d", int(m.Month()), m.Year()) // digits only: safe
			var id sql.NullInt64
			if err := r.db.QueryRowContext(ctx, "SELECT OBJECT_ID(@t, 'U')", sql.Named("t", "dbo."+table)).Scan(&id); err != nil {
				return nil, 0, err
			}
			if !id.Valid {
				continue
			}
			q := `SELECT CAST(` + uid + ` AS nvarchar(64)), ` + at + `, CAST(` + dev + ` AS nvarchar(64)), ` +
				`CAST(` + dir + ` AS nvarchar(16)) FROM dbo.[` + table + `] WHERE ` + at + ` >= @from AND ` + at + ` < @to ORDER BY ` + at
			rows, err := r.db.QueryContext(ctx, q, args...)
			if err != nil {
				return nil, 0, err
			}
			var s int
			out, s, err = scanRows(rows, out)
			skipped += s
			if err != nil {
				return nil, 0, err
			}
		}
		return out, skipped, nil
	default:
		return nil, 0, fmt.Errorf("unknown source type %q", src.Type)
	}
}

// Discovery is what the agent found on the PC: the view's columns and up to 5 rows, cells as text.
type Discovery struct {
	View    string      `json:"view"`
	Columns []ColumnDef `json:"columns"`
	Sample  [][]string  `json:"sample"`
	Error   string      `json:"error,omitempty"`
}

type ColumnDef struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// ViewFor is the object to inspect: the configured view, the current eSSL month table, or the COSEC default.
func ViewFor(src *api.SourceConfig, now time.Time) string {
	if src != nil && src.Type == "essl" {
		return fmt.Sprintf("dbo.DeviceLogs_%d_%d", int(now.Month()), now.Year())
	}
	if src != nil && src.View != "" {
		return src.View
	}
	return DefaultCosecView
}

func cell(v any) string {
	var s string
	switch x := v.(type) {
	case nil:
		s = "NULL"
	case []byte:
		s = string(x)
	case time.Time:
		s = x.Format("2006-01-02 15:04:05")
	default:
		s = fmt.Sprint(x)
	}
	if len(s) > 100 {
		s = s[:100]
	}
	return s
}

// Discover lists the view's columns and reads 5 rows. A missing view is reported in Discovery.Error, not as an error.
func (r *Reader) Discover(ctx context.Context, viewName string) (*Discovery, error) {
	quoted, err := Ident(viewName, "view")
	if err != nil {
		return nil, err
	}
	d := &Discovery{View: viewName, Columns: []ColumnDef{}, Sample: [][]string{}}
	schema, name := "dbo", viewName
	if i := strings.IndexByte(viewName, '.'); i >= 0 {
		schema, name = viewName[:i], viewName[i+1:]
	}
	rows, err := r.db.QueryContext(ctx, `SELECT TOP 200 COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
		WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @n ORDER BY ORDINAL_POSITION`, sql.Named("s", schema), sql.Named("n", name))
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var c ColumnDef
		if err := rows.Scan(&c.Name, &c.Type); err != nil {
			rows.Close()
			return nil, err
		}
		d.Columns = append(d.Columns, c)
	}
	rows.Close()
	if len(d.Columns) == 0 {
		d.Error = viewName + " was not found, or this SQL login cannot read it"
		return d, nil
	}
	sample, err := r.db.QueryContext(ctx, "SELECT TOP 5 * FROM "+quoted)
	if err != nil {
		d.Error = err.Error()
		return d, nil
	}
	defer sample.Close()
	n := len(d.Columns)
	if cols, err := sample.Columns(); err == nil {
		n = len(cols)
	}
	vals := make([]any, n)
	ptrs := make([]any, n)
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	for sample.Next() {
		if err := sample.Scan(ptrs...); err != nil {
			d.Error = err.Error()
			break
		}
		row := make([]string, n)
		for i, v := range vals {
			row[i] = cell(v)
		}
		d.Sample = append(d.Sample, row)
	}
	return d, nil
}

// TestMapping reads punches since yesterday with the mapping set in Drect HR.
func (r *Reader) TestMapping(ctx context.Context, src *api.SourceConfig) ([]Row, error) {
	to := ToWallClock(time.Now())
	from := time.Date(to.Year(), to.Month(), to.Day()-1, 0, 0, 0, 0, time.UTC)
	rows, _, err := r.Read(ctx, src, from, to)
	return rows, err
}

// CheckDB prints the discovery and tries the configured column names. Nothing is uploaded.
func (r *Reader) CheckDB(ctx context.Context, src *api.SourceConfig, w io.Writer) (*Discovery, error) {
	d, err := r.Discover(ctx, ViewFor(src, time.Now()))
	if err != nil {
		return nil, err
	}
	if d.Error != "" {
		return d, errors.New(d.Error)
	}
	tw := tabwriter.NewWriter(w, 0, 2, 2, ' ', 0)
	fmt.Fprintf(w, "\nColumns of %s:\n", d.View)
	for _, c := range d.Columns {
		fmt.Fprintf(tw, "  %s\t%s\n", c.Name, c.Type)
	}
	tw.Flush()
	fmt.Fprintf(w, "\nFirst rows of %s:\n", d.View)
	names := make([]string, len(d.Columns))
	for i, c := range d.Columns {
		names[i] = c.Name
	}
	fmt.Fprintln(tw, "  "+strings.Join(names, "\t"))
	for _, row := range d.Sample {
		fmt.Fprintln(tw, "  "+strings.Join(row, "\t"))
	}
	tw.Flush()
	if src == nil {
		fmt.Fprintln(w, "\nNo column mapping is set in Drect HR yet: set it in the Control Panel (company > Biometric).")
		return d, nil
	}
	got, err := r.TestMapping(ctx, src)
	if err != nil {
		return d, fmt.Errorf("the column names set in Drect HR do not work yet: %w", err)
	}
	fmt.Fprintf(w, "\nOK: the column names set in Drect HR work: %d punch(es) since yesterday.\n", len(got))
	return d, nil
}
