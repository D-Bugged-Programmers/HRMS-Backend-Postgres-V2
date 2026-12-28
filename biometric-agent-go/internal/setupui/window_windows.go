//go:build windows

// The setup as a native Win32 window (real Windows controls, built with walk). There is no HTML, no JavaScript and no
// local HTTP server, so there is nothing to inspect with browser developer tools: every call to Drect HR and to the
// SQL Server is made in Go, by Core.
//
// walk's DataBinder is not used on purpose: it looks fields up by name through reflection, which garble breaks.
// Widgets are reached only through the explicit references below.
package setupui

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/tailscale/walk"
	. "github.com/tailscale/walk/declarative"
	"github.com/tailscale/win"
)

var (
	colOK    = walk.RGB(22, 128, 61)
	colWarn  = walk.RGB(176, 106, 0)
	colBad   = walk.RGB(196, 32, 32)
	colMuted = walk.RGB(96, 96, 96)
	colText  = walk.RGB(0, 0, 0)
)

type tone int

const (
	toneNone tone = iota
	toneOK
	toneWarn
	toneBad
)

func (t tone) color() walk.Color {
	switch t {
	case toneOK:
		return colOK
	case toneWarn:
		return colWarn
	case toneBad:
		return colBad
	}
	return colText
}

// sampleModel shows the attendance view's sample rows.
type sampleModel struct {
	walk.TableModelBase
	rows [][]string
}

func (m *sampleModel) RowCount() int { return len(m.rows) }

func (m *sampleModel) Value(row, col int) interface{} {
	if row < len(m.rows) && col < len(m.rows[row]) {
		return m.rows[row][col]
	}
	return ""
}

type window struct {
	core   *Core
	ctx    context.Context
	mw     *walk.MainWindow
	closed bool
	busy   map[*walk.PushButton]bool // only touched on the UI thread
	state  StateView

	sub    *walk.TextLabel
	finish *walk.PushButton

	statusBox                                      *walk.GroupBox
	stCompany, stService, stSync, stSynced, stNext *walk.TextLabel
	stErr                                          *walk.TextLabel

	dot1, s1Info, actMsg *walk.TextLabel
	codeRow              *walk.Composite
	code                 *walk.LineEdit
	connect, newCode     *walk.PushButton
	wantNewCode          bool

	dot2, sqlMsg                                     *walk.TextLabel
	server, instance, port, database, user, password *walk.LineEdit
	encrypt, trust                                   *walk.CheckBox
	saveSQL                                          *walk.PushButton
	sqlFilled                                        bool

	dot3, discMsg, discInfo *walk.TextLabel
	discover                *walk.PushButton
	table                   *walk.TableView
	model                   *sampleModel

	dot4, svcLabel, runMsg                           *walk.TextLabel
	install, start, stop, restart, uninstall, runNow *walk.PushButton
}

// RunWindow shows the setup window and returns when it is closed.
func RunWindow(ctx context.Context, core *Core) error {
	DetachOwnConsole()
	app, err := walk.InitApp()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	u := &window{
		core: core, ctx: ctx, busy: map[*walk.PushButton]bool{}, model: &sampleModel{},
		state: StateView{Version: core.d.Version, Machine: core.d.Machine, Service: "…"},
	}
	if err := u.build(); err != nil {
		return err
	}
	u.mw.Closing().Attach(func(*bool, walk.CloseReason) {
		u.closed = true
		cancel()
	})
	u.render()
	u.refresh()
	app.Run()
	return nil
}

// ───────────────────────── Layout ─────────────────────────

func (u *window) build() error {
	muted := func(text string) Widget {
		return TextLabel{Text: text, TextColor: colMuted, MinSize: Size{Width: 400}}
	}
	msg := func(to **walk.TextLabel) Widget {
		return TextLabel{AssignTo: to, MinSize: Size{Width: 300}}
	}
	dot := func(to **walk.TextLabel) Widget {
		return TextLabel{AssignTo: to, Font: Font{Family: "Segoe UI", PointSize: 9, Bold: true}}
	}
	field := func(label string, to **walk.LineEdit, cue string, password bool) []Widget {
		return []Widget{
			TextLabel{Text: label},
			LineEdit{AssignTo: to, CueBanner: cue, PasswordMode: password},
		}
	}
	statusRow := func(label string, to **walk.TextLabel) []Widget {
		return []Widget{TextLabel{Text: label, TextColor: colMuted}, TextLabel{AssignTo: to, Text: "—"}}
	}

	var statusRows, sqlRows []Widget
	statusRows = append(statusRows, statusRow("Company", &u.stCompany)...)
	statusRows = append(statusRows, statusRow("Service", &u.stService)...)
	statusRows = append(statusRows, statusRow("Sync", &u.stSync)...)
	statusRows = append(statusRows, statusRow("Synced up to", &u.stSynced)...)
	statusRows = append(statusRows, statusRow("Next run", &u.stNext)...)

	sqlRows = append(sqlRows, field("Server (host or IP)", &u.server, "localhost", false)...)
	sqlRows = append(sqlRows, field("Named instance (blank for default)", &u.instance, "SQLEXPRESS", false)...)
	sqlRows = append(sqlRows, field("Port (default instance only)", &u.port, "1433", false)...)
	sqlRows = append(sqlRows, field("Database", &u.database, "COSEC", false)...)
	sqlRows = append(sqlRows, field("User", &u.user, "drect_readonly", false)...)
	sqlRows = append(sqlRows, field("Password", &u.password, "", true)...)
	sqlRows = append(sqlRows,
		CheckBox{AssignTo: &u.encrypt, Text: "Encrypt the connection", ColumnSpan: 2},
		CheckBox{AssignTo: &u.trust, Text: "Trust the server's certificate", Checked: true, ColumnSpan: 2},
	)

	return MainWindow{
		AssignTo: &u.mw,
		Title:    "Drect HR Biometric Agent – Setup",
		Size:     Size{Width: 820, Height: 860},
		MinSize:  Size{Width: 640, Height: 500},
		Font:     Font{Family: "Segoe UI", PointSize: 9},
		Layout:   VBox{},
		Children: []Widget{
			Composite{
				Layout: HBox{MarginsZero: true},
				Children: []Widget{
					Composite{
						Layout: VBox{MarginsZero: true, SpacingZero: true},
						Children: []Widget{
							TextLabel{Text: "Drect HR Biometric Agent", Font: Font{Family: "Segoe UI", PointSize: 14, Bold: true}},
							TextLabel{AssignTo: &u.sub, Text: "Setup", TextColor: colMuted},
						},
					},
					HSpacer{},
					PushButton{AssignTo: &u.finish, Text: "Finish and close", OnClicked: func() { u.mw.Close() }},
				},
			},
			ScrollView{
				HorizontalFixed: true,
				Layout:          VBox{MarginsZero: true},
				Children: []Widget{
					GroupBox{
						AssignTo: &u.statusBox,
						Title:    "Status",
						Visible:  false,
						Layout:   VBox{},
						Children: []Widget{
							Composite{Layout: Grid{Columns: 2, MarginsZero: true}, Children: statusRows},
							msg(&u.stErr),
						},
					},

					GroupBox{
						Title:  "1. Connect to Drect HR",
						Layout: VBox{},
						Children: []Widget{
							dot(&u.dot1),
							TextLabel{AssignTo: &u.s1Info, MinSize: Size{Width: 400}},
							Composite{
								AssignTo: &u.codeRow,
								Layout:   HBox{MarginsZero: true},
								Children: []Widget{
									TextLabel{Text: "Activation code"},
									LineEdit{AssignTo: &u.code, CueBanner: "XXXX-XXXX-XXXX", MaxLength: 20, MinSize: Size{Width: 180}},
									PushButton{AssignTo: &u.connect, Text: "Connect", OnClicked: u.onConnect},
									HSpacer{},
								},
							},
							Composite{
								Layout: HBox{MarginsZero: true},
								Children: []Widget{
									PushButton{AssignTo: &u.newCode, Text: "Use a new code", Visible: false, OnClicked: func() {
										u.wantNewCode = true
										u.render()
									}},
									HSpacer{},
								},
							},
							msg(&u.actMsg),
						},
					},

					GroupBox{
						Title:  "2. SQL Server login",
						Layout: VBox{},
						Children: []Widget{
							dot(&u.dot2),
							muted("The read-only login of the attendance database (COSEC). It is stored encrypted on this PC only."),
							Composite{Layout: Grid{Columns: 2, MarginsZero: true}, Children: sqlRows},
							Composite{
								Layout: HBox{MarginsZero: true},
								Children: []Widget{
									PushButton{AssignTo: &u.saveSQL, Text: "Test and save", OnClicked: u.onSaveSQL},
									HSpacer{},
								},
							},
							msg(&u.sqlMsg),
						},
					},

					GroupBox{
						Title:  "3. Attendance data",
						Layout: VBox{},
						Children: []Widget{
							dot(&u.dot3),
							muted("Reads the attendance view's columns and a few rows and sends them to Drect HR, where the columns are matched in the Control Panel (company → Biometric)."),
							Composite{
								Layout: HBox{MarginsZero: true},
								Children: []Widget{
									PushButton{AssignTo: &u.discover, Text: "Read attendance data", OnClicked: u.onDiscover},
									HSpacer{},
								},
							},
							msg(&u.discMsg),
							TextLabel{AssignTo: &u.discInfo, TextColor: colMuted},
							TableView{
								AssignTo:            &u.table,
								Visible:             false,
								AlternatingRowBG:    true,
								LastColumnStretched: true,
								MinSize:             Size{Height: 150},
								Model:               u.model,
							},
						},
					},

					GroupBox{
						Title:  "4. Install and run",
						Layout: VBox{},
						Children: []Widget{
							dot(&u.dot4),
							muted("Installs a Windows service that starts with the PC, catches up from the last sync date and then follows the schedule set in Drect HR."),
							TextLabel{AssignTo: &u.svcLabel},
							Composite{
								Layout: HBox{MarginsZero: true},
								Children: []Widget{
									PushButton{AssignTo: &u.install, Text: "Install and start service", Visible: false, OnClicked: u.onInstall},
									PushButton{AssignTo: &u.start, Text: "Start", Visible: false, OnClicked: func() { u.onService(u.start, "start") }},
									PushButton{AssignTo: &u.restart, Text: "Restart", Visible: false, OnClicked: func() { u.onService(u.restart, "restart") }},
									PushButton{AssignTo: &u.stop, Text: "Stop", Visible: false, OnClicked: func() { u.onService(u.stop, "stop") }},
									PushButton{AssignTo: &u.uninstall, Text: "Uninstall", Visible: false, OnClicked: func() { u.onService(u.uninstall, "uninstall") }},
									HSpacer{},
								},
							},
							Composite{
								Layout: HBox{MarginsZero: true},
								Children: []Widget{
									PushButton{AssignTo: &u.runNow, Text: "Run a sync now", OnClicked: u.onRunNow},
									HSpacer{},
								},
							},
							msg(&u.runMsg),
						},
					},
					VSpacer{},
				},
			},
		},
	}.Create()
}

// ───────────────────────── Helpers ─────────────────────────

func say(l *walk.TextLabel, text string, t tone) {
	l.SetTextColor(t.color())
	l.SetText(text)
}

func setDot(l *walk.TextLabel, t tone) {
	text := map[tone]string{toneNone: "○ To do", toneOK: "● Done", toneWarn: "● Needs attention", toneBad: "● Problem"}[t]
	if t == toneNone {
		l.SetTextColor(colMuted)
	} else {
		l.SetTextColor(t.color())
	}
	l.SetText(text)
}

func fmtTime(t *time.Time) string {
	if t == nil || t.IsZero() {
		return "—"
	}
	return t.Local().Format("02 Jan 2006 15:04")
}

func orDash(s string) string {
	if s == "" {
		return "—"
	}
	return s
}

// enable sets a button's state unless it is busy (busy buttons stay disabled until their call returns).
func (u *window) enable(b *walk.PushButton, on bool) {
	if !u.busy[b] {
		b.SetEnabled(on)
	}
}

// async runs work off the UI thread with btn disabled ("Please wait…"). work returns what to do on the UI thread
// afterwards; the window is then re-rendered.
func (u *window) async(btn *walk.PushButton, work func() func()) {
	if u.busy[btn] {
		return
	}
	label := btn.Text()
	u.busy[btn] = true
	btn.SetEnabled(false)
	btn.SetText("Please wait…")
	go func() {
		done := work()
		u.mw.Synchronize(func() {
			if u.closed {
				return
			}
			delete(u.busy, btn)
			btn.SetText(label)
			btn.SetEnabled(true)
			if done != nil {
				done()
			}
			u.render()
		})
	}()
}

// refresh reads the state again (it calls Drect HR, so off the UI thread) and re-renders.
func (u *window) refresh() {
	go func() {
		st := u.core.State(u.ctx)
		u.mw.Synchronize(func() {
			if u.closed {
				return
			}
			u.state = st
			u.render()
		})
	}()
}

// ───────────────────────── Render ─────────────────────────

func (u *window) render() {
	s := u.state
	u.sub.SetText(fmt.Sprintf("Setup · PC %s · v%s", s.Machine, s.Version))

	// Status
	u.statusBox.SetVisible(s.SecretsError != "" || s.Activated)
	c := s.Config
	u.stCompany.SetText(orDash(s.OrganizationName))
	svcTone := toneBad
	switch {
	case s.Service == "running":
		svcTone = toneOK
	case s.Service == "not installed":
		svcTone = toneWarn
	}
	say(u.stService, orDash(s.Service), svcTone)
	switch {
	case c == nil:
		u.stSync.SetText("—")
	case c.Enabled:
		u.stSync.SetText("On")
	default:
		u.stSync.SetText("Turned off in Drect HR")
	}
	if c != nil && c.SyncedThrough != nil {
		u.stSynced.SetText(fmtTime(c.SyncedThrough))
	} else {
		u.stSynced.SetText("Not yet")
	}
	if c != nil {
		u.stNext.SetText(fmtTime(c.NextRun))
	} else {
		u.stNext.SetText("—")
	}
	switch {
	case s.SecretsError != "":
		say(u.stErr, s.SecretsError, toneBad)
	case s.ConfigError != "":
		say(u.stErr, "Cannot reach Drect HR: "+s.ConfigError, toneBad)
	default:
		say(u.stErr, "", toneNone)
	}

	// Step 1
	if s.Activated {
		setDot(u.dot1, toneOK)
		u.s1Info.SetText("Connected to " + orDash(s.OrganizationName) + ".")
		u.codeRow.SetVisible(u.wantNewCode)
		u.newCode.SetVisible(!u.wantNewCode)
	} else {
		setDot(u.dot1, toneNone)
		u.s1Info.SetText("Paste the activation code from the Control Panel (company → Biometric → Generate activation code). It works once, for 24 hours.")
		u.codeRow.SetVisible(true)
		u.newCode.SetVisible(false)
	}

	// Step 2
	sql := s.SQL
	if sql != nil {
		setDot(u.dot2, toneOK)
		if !u.sqlFilled {
			u.server.SetText(sql.Server)
			u.instance.SetText(sql.Instance)
			if sql.Port > 0 {
				u.port.SetText(strconv.Itoa(sql.Port))
			} else {
				u.port.SetText("")
			}
			u.database.SetText(sql.Database)
			u.user.SetText(sql.User)
			u.encrypt.SetChecked(sql.Encrypt)
			u.trust.SetChecked(sql.Trust)
			if sql.HasPassword {
				u.password.SetCueBanner("Saved (leave blank to keep)")
			}
			u.sqlFilled = true
		}
	} else {
		setDot(u.dot2, toneNone)
	}
	ready := s.Activated && sql != nil
	u.enable(u.discover, ready)
	u.enable(u.runNow, ready)

	// Step 3 (Read attendance data may set a more precise state until the next render)
	switch {
	case c == nil:
		if u.dot3.Text() == "" {
			setDot(u.dot3, toneNone)
		}
	case c.SourceSet:
		setDot(u.dot3, toneOK)
	default:
		setDot(u.dot3, toneWarn)
	}

	// Step 4
	svc := s.Service
	for _, b := range []*walk.PushButton{u.install, u.start, u.restart, u.stop, u.uninstall} {
		b.SetVisible(false)
	}
	switch {
	case svc == "…":
		u.svcLabel.SetText("Service: checking…")
	case svc == "not installed":
		setDot(u.dot4, toneNone)
		u.svcLabel.SetText("Service: not installed")
		u.install.SetVisible(true)
		u.enable(u.install, ready)
	case strings.HasPrefix(svc, "n/a"):
		u.svcLabel.SetText("The Windows service is only available on Windows.")
	default:
		running := svc == "running"
		if running {
			setDot(u.dot4, toneOK)
		} else {
			setDot(u.dot4, toneBad)
		}
		u.svcLabel.SetText("Service: " + svc)
		u.start.SetVisible(!running)
		u.restart.SetVisible(running)
		u.stop.SetVisible(running)
		u.uninstall.SetVisible(true)
	}
}

// ───────────────────────── Actions ─────────────────────────

func (u *window) onConnect() {
	code := u.code.Text()
	say(u.actMsg, "", toneNone)
	u.async(u.connect, func() func() {
		org, err := u.core.Activate(u.ctx, code)
		return func() {
			if err != nil {
				say(u.actMsg, err.Error(), toneBad)
				return
			}
			u.code.SetText("")
			u.wantNewCode = false
			say(u.actMsg, "Connected to "+orDash(org)+".", toneOK)
			u.refresh()
		}
	})
}

func (u *window) onSaveSQL() {
	in := SQLInput{
		Server: u.server.Text(), Instance: u.instance.Text(), Database: u.database.Text(), User: u.user.Text(),
		Password: u.password.Text(), Encrypt: u.encrypt.Checked(), Trust: u.trust.Checked(),
	}
	if p := strings.TrimSpace(u.port.Text()); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil {
			say(u.sqlMsg, "The port must be a number between 1 and 65535.", toneBad)
			return
		}
		in.Port = n
	}
	say(u.sqlMsg, "Connecting…", toneNone)
	u.async(u.saveSQL, func() func() {
		err := u.core.SaveSQL(u.ctx, in)
		return func() {
			if err != nil {
				say(u.sqlMsg, err.Error(), toneBad)
				return
			}
			u.password.SetText("")
			u.sqlFilled = false
			say(u.sqlMsg, "Connected and saved.", toneOK)
			u.refresh()
		}
	})
}

func (u *window) setTable(cols []string, rows [][]string) {
	_ = u.table.SetModel(nil)
	list := u.table.Columns()
	_ = list.Clear()
	for _, name := range cols {
		col := walk.NewTableViewColumn()
		_ = col.SetTitle(name)
		_ = col.SetWidth(140)
		_ = list.Add(col)
	}
	u.model.rows = rows
	_ = u.table.SetModel(u.model)
	u.table.SetVisible(len(cols) > 0)
}

func (u *window) onDiscover() {
	u.setTable(nil, nil)
	u.discInfo.SetText("")
	say(u.discMsg, "Reading…", toneNone)
	u.async(u.discover, func() func() {
		r, err := u.core.Discover(u.ctx)
		return func() {
			if err != nil {
				say(u.discMsg, err.Error(), toneBad)
				setDot(u.dot3, toneBad)
				return
			}
			d := r.Discovery
			if d.Error != "" {
				say(u.discMsg, d.Error, toneBad)
				setDot(u.dot3, toneBad)
				return
			}
			names := make([]string, len(d.Columns))
			for i, c := range d.Columns {
				names[i] = c.Name
			}
			u.discInfo.SetText(fmt.Sprintf("%s: %d columns.", d.View, len(d.Columns)))
			u.setTable(names, d.Sample)
			switch {
			case r.UploadError != "":
				say(u.discMsg, "Read, but could not send to Drect HR: "+r.UploadError, toneBad)
			case !r.MappingSet:
				say(u.discMsg, "Sent to Drect HR. Now match the columns in the Control Panel (company → Biometric), then press this button again.", toneWarn)
				setDot(u.dot3, toneWarn)
			case r.TestError != "":
				say(u.discMsg, "The column mapping set in Drect HR does not work yet: "+r.TestError, toneBad)
				setDot(u.dot3, toneBad)
			default:
				say(u.discMsg, fmt.Sprintf("OK: the column mapping works (%d punch(es) since yesterday).", r.TestCount), toneOK)
				setDot(u.dot3, toneOK)
			}
		}
	})
}

func (u *window) onInstall() {
	say(u.runMsg, "", toneNone)
	u.async(u.install, func() func() {
		_, _, err := u.core.Install()
		return func() {
			if err != nil {
				say(u.runMsg, err.Error(), toneBad)
				return
			}
			say(u.runMsg, "Installed: the service is syncing now and will follow the schedule.", toneOK)
			u.refresh()
		}
	})
}

func (u *window) onService(btn *walk.PushButton, action string) {
	if action == "uninstall" &&
		walk.MsgBox(u.mw, "Remove the service?", "Syncing stops until the service is installed again.", walk.MsgBoxYesNo|walk.MsgBoxIconWarning) != win.IDYES {
		return
	}
	say(u.runMsg, "", toneNone)
	u.async(btn, func() func() {
		_, err := u.core.ServiceAction(action)
		return func() {
			if err != nil {
				say(u.runMsg, err.Error(), toneBad)
			}
			u.refresh()
		}
	})
}

func (u *window) onRunNow() {
	say(u.runMsg, "Syncing…", toneNone)
	u.async(u.runNow, func() func() {
		r, err := u.core.RunNow(u.ctx)
		return func() {
			if err != nil {
				say(u.runMsg, err.Error(), toneBad)
				return
			}
			say(u.runMsg, fmt.Sprintf("Done: read %d punch(es) from %s to %s, %d new.", r.Read, fmtTime(&r.From), fmtTime(&r.To), r.Inserted), toneOK)
			u.refresh()
		}
	})
}
