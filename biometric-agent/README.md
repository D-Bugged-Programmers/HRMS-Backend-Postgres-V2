# Drect HR – Biometric sync agent (Case B, Matrix COSEC)

```
Client office                                         Drect HR backend
┌────────────────────────────────────┐               ┌──────────────────────────────────────────┐
│ Biometric device                   │               │ src/biometric-sync                        │
│   ↓                                │               │                                          │
│ Matrix COSEC                       │   HTTPS       │ GET  /biometric-sync/config              │
│   ↓                                │  x-agent-key  │ POST /biometric-sync/punches ──┐          │
│ SQL Server (COSEC database)        │ ────────────▶ │ POST /biometric-sync/report    │          │
│   dbo.Mx_VEW_UserAttendanceEvents  │               │                                ▼          │
│        ↑ read-only                 │               │ biometric_raw_punches                    │
│ This agent (Windows service)       │               │   → device user → employee               │
└────────────────────────────────────┘               │   → punches (source BIOMETRIC)           │
                                                     │   → attendance recalculated for the day  │
                                                     └──────────────────────────────────────────┘
```

The client's database is never opened to the internet: the agent only makes outgoing HTTPS calls.

## 1. Backend (once per company)

Apply the migration `prisma/migrations/20270306090000_biometric_sync` (`npx prisma migrate deploy`).

Then, signed in as the company's Admin (JWT):

| Call | What it does |
|---|---|
| `POST /biometric-sync/admin/agent-key` | Creates the agent and returns its key **once** (rotating it stops the old key at once). |
| `PATCH /biometric-sync/admin/settings` | `{ "enabled": true, "scheduleCron": "0 10,14,19 * * *", "lookbackDays": 3 }`. The schedule runs in the company's timezone. The agent picks changes up within 10 minutes. |
| `GET /biometric-sync/admin/status` | The agent's last contact, last run, punch counts by status, and the last 20 runs. |
| `GET /biometric-sync/admin/unmapped` | Device user ids that sent punches but match no employee. |
| `POST /biometric-sync/admin/mappings` | `{ "deviceUserId": "1012", "employeeId": "<user uuid>" }`: matches a device user to an employee. Waiting punches go through at once. |
| `GET` / `DELETE /biometric-sync/admin/mappings[/:id]` | Lists or removes mappings. |
| `GET /biometric-sync/admin/rejected` | Punches refused by the attendance checks (inactive employee, before joining, payroll locked ...), with the reason. |
| `POST /biometric-sync/admin/reprocess?includeRejected=true` | Runs unmatched (and refused) punches again. |

**Matching:** a device user id that equals an employee's code (`employeeId`, e.g. `EMP0012`) is matched with no mapping.
A mapping is only needed when COSEC uses a different id.

## 2. Client's server

1. **Read-only SQL login** (client IT, in SSMS):
   ```sql
   CREATE LOGIN drect_readonly WITH PASSWORD = 'Use-A-Strong-Password-1!';
   USE COSEC;
   CREATE USER drect_readonly FOR LOGIN drect_readonly;
   ALTER ROLE db_datareader ADD MEMBER drect_readonly;   -- covers views too
   ```
2. Install **Node.js 22 LTS**. Copy this folder to e.g. `C:\DrectAgent`, then run `npm ci` and `npm run build`.
3. Copy `config.example.json` to `config.json` and fill in:
   - `apiBaseUrl`: the Drect HR API address
   - `agentKey`: the key from `POST /biometric-sync/admin/agent-key`
   - `sql.server`, `sql.port`, `sql.user`, `sql.password`: the SQL Server host or IP and the read-only login.
     For a named instance (e.g. `SQLEXPRESS`), remove `port` and add `"instanceName": "SQLEXPRESS"` under `options`.
     The password can instead be set as the `DRECT_SQL_PASSWORD` environment variable of the service.

   Restrict `config.json` to Administrators/SYSTEM: it holds the key and the DB password.
4. **Confirm the column names.** The names in `cosec.columns` (`UserID`, `EventDateTime`, `DeviceID`,
   `EntryExitType`) are **placeholders**: COSEC's columns differ between versions. Run:
   ```
   npm run check-db
   ```
   It connects, lists the columns of `Mx_VEW_UserAttendanceEvents` with a few rows, and says whether the configured
   names work. Nothing is sent to Drect HR. Put the real names in `config.json` and run it again until it reports
   "the configured column names work". You need:
   - `userId`: the COSEC user id (what is matched to the employee)
   - `eventDateTime`: when the punch happened (not when it was saved)
   - `deviceId` (optional): device or controller id
   - `direction` (optional): entry/exit; stored for reference only, first-in/last-out does not depend on it
5. **Test once:** `npm run sync-now`, then check `GET /biometric-sync/admin/status`.
6. **Install as a service** with NSSM (https://nssm.cc):
   ```
   nssm install DrectBiometricAgent "C:\Program Files\nodejs\node.exe" "C:\DrectAgent\dist\index.js"
   nssm set DrectBiometricAgent AppDirectory C:\DrectAgent
   nssm set DrectBiometricAgent AppStdout C:\DrectAgent\logs\agent.log
   nssm set DrectBiometricAgent AppStderr C:\DrectAgent\logs\agent.log
   nssm set DrectBiometricAgent AppRotateFiles 1
   nssm set DrectBiometricAgent AppRotateBytes 5000000
   nssm start DrectBiometricAgent
   ```

## How it behaves

- Every run re-sends the last `lookbackDays` days, so punches the device uploads late are caught. Repeats are dropped
  by a unique key on the server, so re-running is always safe.
- COSEC stores local wall-clock time. The agent converts it to UTC using the company's timezone from Drect HR.
- A punch whose device user matches no employee is kept as `UNMAPPED`, not lost, and goes through once a mapping is added.
- A biometric punch within 10 seconds of a punch the employee already has (e.g. from the app) is not stored twice.
- Every 30 minutes the backend logs a warning for an agent silent for 6 hours or more, and finishes any punches
  left unprocessed.
