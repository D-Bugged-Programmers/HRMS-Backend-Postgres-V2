# Drect HR – Biometric agent v2 (Windows exe)

One obfuscated Windows exe that runs as a service on the client's PC. It reads punches from the local SQL Server
(Matrix COSEC view, or eSSL eTimeTrackLite tables) **from the last sync date up to now**, and sends them to Drect HR
over HTTPS. It replaces `../biometric-agent` (TypeScript + plain `config.json`).

```
Client PC                                                Drect HR backend (src/biometric-sync)
┌───────────────────────────────────────────┐            ┌──────────────────────────────────────────┐
│ SQL Server (COSEC)  ←read-only─ DrectAgent │  HTTPS     │ GET  /biometric-sync/config  (schedule,  │
│                                  .exe      │ ─────────▶ │      watermark, column mapping)          │
│ C:\ProgramData\DrectAgent\agent.dat        │ x-agent-key│ POST /biometric-sync/punches             │
│   (key + SQL login, DPAPI-encrypted)       │            │ POST /biometric-sync/report (watermark)  │
└───────────────────────────────────────────┘            └──────────────────────────────────────────┘
```

## What protects what

| Concern | How |
|---|---|
| Our code | Go compiled to native code: no source and no JavaScript inside. By default the build is **not** garble-obfuscated, because antivirus (Windows Defender etc.) flags garble builds as a false positive; the real protection against reverse engineering is code signing, not obfuscation. `OBFUSCATE=full` is available for a signed release. |
| Setup screen | A native Windows window (Win32 controls). No browser, no web page, no local HTTP port: nothing to inspect with F12 / developer tools. `build.sh` refuses a build that contains web-page code. |
| API address | Compiled in; it cannot be changed on the PC. It is readable in the exe (and already visible in network traffic): hiding it is not a security boundary. `OBFUSCATE=full` encrypts it. |
| Agent key | Never typed or seen by anyone: the installer types a one-time **activation code** (24 h, single use) and the exe swaps it for the key. Stored with Windows DPAPI (machine scope): `agent.dat` cannot be decrypted on another PC. The folder is SYSTEM + Administrators only. |
| Our database | Never reachable from the PC. The key can only **add** punches for this one company; it cannot read anything. |
| A stolen key | Set `allowedIps` to the office's public IP: the key is then refused from anywhere else. Rotate it at any time by creating a new activation code. |
| Client's DB | A read-only SQL login. The SQL that runs is built into the exe; Drect HR only sends checked view/column names. |

No program that runs on someone else's PC is impossible to reverse. A determined administrator of that PC could still
dig out the key. These measures make that hard, and make a stolen key close to useless.

## Building (on our side, macOS/Linux)

```bash
go install github.com/tc-hib/go-winres@latest   # once: Windows manifest needed by the setup window
API_BASE=https://api.your-domain.com VERSION=2.0.0 ./build.sh
```
Output: `dist/DrectAgent.exe` (the same exe for every client). Tests run first.

By default the build is plain (`OBFUSCATE=off`): antivirus trusts it. `OBFUSCATE=full ./build.sh` turns on garble
(needs `go install mvdan.cc/garble@latest`) to scramble names and encrypt the API address and DPAPI entropy — but an
unsigned garble build is often quarantined by Windows Defender as a false positive, so use it only together with a
code-signing certificate below.

Optional but strongly recommended:
- **Code signing** (the real fix: an unsigned exe is warned about by SmartScreen and may be flagged by antivirus): buy an Authenticode
  certificate, install `osslsigncode`, and set `SIGN_CERT=cert.pem SIGN_KEY=key.pem`.

## Releasing a build

1. `API_BASE=https://api.your-domain.com VERSION=2.1.0 ./build.sh`
2. Upload `dist/DrectAgent.exe` somewhere downloadable (S3/CDN/your site). It holds no secrets.
3. On the backend set `BIOMETRIC_AGENT_DOWNLOAD_URL=<that URL>` and `BIOMETRIC_AGENT_VERSION=2.1.0`, then restart it.
   The Control Panel's **Download agent** button uses them.

## Setting up a client (no commands)

**In the Control Panel** (Companies → the company → **Biometric** tab):
1. **Download agent** and give `DrectAgent.exe` to whoever is at the client's PC (the one running COSEC).
2. **Generate activation code** (valid 24 h, single use).

**On the client's PC** (client IT first creates a read-only SQL login, see below):
1. Double-click `DrectAgent.exe` and accept the Windows "allow changes" prompt. The setup window opens (a native
   Windows window; no browser is used).
2. **Connect**: paste the activation code. The page shows the company name.
3. **SQL Server login**: server/IP, instance (e.g. `SQLEXPRESS`) or port, database, user and password, then
   **Test and save**. Nothing is saved unless the connection works.
4. **Attendance data**: **Read attendance data** shows the view's columns and a few rows, and sends them to Drect HR.
5. **Back in the Control Panel**: the "Attendance data on the client PC" card now offers those columns in dropdowns
   (pre-guessed). Check them and **Save column mapping**.
6. **On the PC**: press **Read attendance data** again until it says "OK: the column mapping works".
7. **Install and start service**, then **Run a sync now** to see the first punches go through. **Finish and close**.

**Back in the Control Panel** (same tab): the badge turns **Online**. Set the schedule and, recommended, the office's
public IP under **Allowed office IPs**. Map any **Unmatched** device users to employees.

Read-only SQL login (client IT, in SSMS):
```sql
CREATE LOGIN drect_readonly WITH PASSWORD = 'Use-A-Strong-Password-1!';
USE COSEC;
CREATE USER drect_readonly FOR LOGIN drect_readonly;
ALTER ROLE db_datareader ADD MEMBER drect_readonly;
```

The PC only needs outgoing HTTPS (port 443) to the API. No inbound port, no VPN.

### Commands (support and scripting)
Still available in an Administrator Command Prompt: `setup`, `activate <CODE>`, `setup-db`, `check-db` (also sends
the columns to Drect HR), `run-now`, `install`, `status`, `start`, `stop`, `uninstall`, `version`.

### Control Panel API (Super Admin, `organizations:read` / `organizations:write`)
`/api/v1/organizations/:id/biometric` (status), `.../activation-code`, `.../settings`, `.../employees?q=`,
`.../mappings[/:mappingId]`, `.../unmapped`, `.../rejected`, `.../reprocess`, and `/api/v1/biometric/agent-download`.

## How it runs

- **On start** (PC switched on, or service restarted): syncs at once, from the last sync date.
- **On the schedule** from Drect HR (company timezone). A time missed while the PC was off or asleep runs as soon as it is awake.
- **A failed run** is tried again after 15 minutes.
- **Settings** (schedule, on/off, column mapping) are re-read every 10 minutes: no visit to the PC needed.
- **Window per run:** from `syncedThrough − lookbackDays` (start of that day) to now. The first run reads `initialBackfillDays`.
  At most 44 days back, because Drect HR refuses punches older than 45 days; a longer gap is logged as a warning.
- **Watermark:** moved only after every batch is accepted, and kept on the server, so it survives a reinstall or a new PC.
  Re-sending is always safe: the server drops repeats.
- **Log:** `C:\ProgramData\DrectAgent\logs\agent.log` (5 MB × 5 files).

## Day-to-day

| Task | How |
|---|---|
| State | Control Panel → Biometric tab; on the PC, double-click the exe (status at the top of the setup window) |
| Upgrade | Double-click the new exe → **Uninstall**, then **Install and start service**. Settings in `agent.dat` are kept. |
| New key (rotate / PC replaced) | New activation code in the Control Panel → on the PC, setup window → **Use a new code** |
| SQL password changed | Setup window → step 2 → **Test and save** |
| Remove completely | Setup window → **Uninstall**; delete `C:\ProgramData\DrectAgent` and `C:\Program Files\DrectAgent` |
| Pause syncing | Control Panel → Biometric → Sync settings switch |
| Read past days again | Control Panel → Biometric → **Read again from a date** |

## Development

`go test ./...` runs on any OS. `DrectAgent serve` runs the loop in the foreground. Off Windows, secrets go to
`~/.drect-agent` with development-only encryption, and `DrectAgent setup` opens a development-only web version of the
setup in the browser (`internal/setupui/server.go` and `page/`, built only off Windows). The setup logic is shared in
`internal/setupui/core.go`; the Windows window is `internal/setupui/window_windows.go`. Build against a local API with `API_BASE=http://localhost:4000 ./build.sh`.
