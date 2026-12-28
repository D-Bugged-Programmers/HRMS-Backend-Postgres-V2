/**
 * Drect HR – biometric sync agent (Case B).
 * Runs as a Windows Service on the client's server, next to their biometric software (Matrix COSEC).
 *
 *  1. Reads the schedule and timezone from Drect HR   (GET  /biometric-sync/config, every 10 min)
 *  2. At the scheduled time, reads the last N days of punches from the local SQL Server
 *     (COSEC: view dbo.Mx_VEW_UserAttendanceEvents in the COSEC database)
 *  3. Pushes them in batches                            (POST /biometric-sync/punches)
 *  4. Reports success or failure                        (POST /biometric-sync/report)
 *
 * Re-sending the last N days every run is intentional: devices often upload old punches late, and the server
 * ignores the ones it already has.
 *
 * Commands:
 *   node dist/index.js              run as a service (on the schedule)
 *   node dist/index.js --run-now    also sync once right away
 *   node dist/index.js --check-db   only connect to SQL Server, list the view's columns and a few rows, send nothing
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import sql from 'mssql';
import { Cron } from 'croner';
import { DateTime } from 'luxon';

const AGENT_VERSION = '1.1.0';
const CONFIG_REFRESH_MS = 10 * 60_000;

interface CosecSource {
  /** The attendance view, schema-qualified. Default dbo.Mx_VEW_UserAttendanceEvents (as the Matrix guide says). */
  view?: string;
  /** Column names in that view. Confirm them with --check-db: they differ between COSEC versions. */
  columns: {
    userId: string;
    eventDateTime: string;
    deviceId?: string;
    direction?: string;
  };
}

interface LocalConfig {
  apiBaseUrl: string;
  agentKey: string;
  sourceType: 'cosec' | 'essl' | 'custom';
  cosec?: CosecSource;
  /** sourceType "custom": must use @since and return deviceUserId, logDate, [deviceId], [direction]. */
  customQuery?: string;
  sql: sql.config;
}

interface RemoteConfig {
  enabled: boolean;
  scheduleCron: string;
  timezone: string;
  lookbackDays: number;
  batchSize: number;
}

interface Punch {
  deviceUserId: string;
  punchTime: string; // UTC ISO
  deviceId?: string;
  direction?: string;
}

interface SourceRow {
  deviceUserId: unknown;
  logDate: unknown;
  deviceId?: unknown;
  direction?: unknown;
}

// ───────────────────────── setup ─────────────────────────

const configPath = path.resolve(process.env.AGENT_CONFIG ?? path.join(__dirname, '..', 'config.json'));
const local: LocalConfig = JSON.parse(readFileSync(configPath, 'utf8'));
// The SQL password can be kept out of config.json by setting it in the service's environment instead.
if (process.env.DRECT_SQL_PASSWORD) local.sql.password = process.env.DRECT_SQL_PASSWORD;
// Device software stores local wall-clock time with no timezone. useUTC=true makes the driver pass those values through
// untouched; the agent applies the company's real timezone itself.
local.sql.options = { ...local.sql.options, useUTC: true };
const apiBase = local.apiBaseUrl.replace(/\/+$/, '');

const log = (level: 'INFO' | 'WARN' | 'ERROR', msg: string) => console.log(`${new Date().toISOString()} [${level}] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

// ───────────────────────── HTTP ─────────────────────────

async function api<T>(method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${apiBase}${route}`, {
    method,
    headers: { 'x-agent-key': local.agentKey, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new HttpError(`${method} ${route} -> ${res.status} ${text.slice(0, 300)}`, res.status);
  }
  return (await res.json()) as T;
}

/** Retries network errors, 5xx and 429. Other 4xx (bad key, validation) fail at once. */
async function withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let delay = 2_000;
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const status = e instanceof HttpError ? e.status : undefined;
      const permanent = status !== undefined && status >= 400 && status < 500 && status !== 429;
      if (permanent || i >= attempts) throw e;
      log('WARN', `attempt ${i} failed (${errMsg(e)}), retrying in ${delay / 1000}s`);
      await sleep(delay);
      delay *= 2;
    }
  }
}

// ───────────────────────── SQL Server ─────────────────────────

let pool: sql.ConnectionPool | undefined;

async function getPool(): Promise<sql.ConnectionPool> {
  if (pool?.connected) return pool;
  const p = new sql.ConnectionPool(local.sql);
  p.on('error', (e) => {
    log('ERROR', `SQL pool error: ${errMsg(e)}`);
    pool = undefined;
  });
  pool = await p.connect();
  return pool;
}

/** A column or object name from config.json, checked and bracket-quoted so it can go into SQL safely. */
function ident(name: string, what: string): string {
  const parts = name.split('.');
  if (parts.length > 2 || !parts.every((p) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(p))) {
    throw new Error(`config.json: ${what} "${name}" is not a valid SQL Server name`);
  }
  return parts.map((p) => `[${p}]`).join('.');
}

const DEFAULT_COSEC_VIEW = 'dbo.Mx_VEW_UserAttendanceEvents';

function cosecQuery(src: CosecSource): string {
  const view = ident(src.view ?? DEFAULT_COSEC_VIEW, 'cosec.view');
  const c = src.columns;
  const userId = ident(c.userId, 'cosec.columns.userId');
  const at = ident(c.eventDateTime, 'cosec.columns.eventDateTime');
  // User ids are read as text so leading zeros survive (COSEC ids are often like 0012 or EMP0012).
  const deviceId = c.deviceId ? `CAST(${ident(c.deviceId, 'cosec.columns.deviceId')} AS nvarchar(64))` : 'NULL';
  const direction = c.direction ? `CAST(${ident(c.direction, 'cosec.columns.direction')} AS nvarchar(16))` : 'NULL';
  return `SELECT CAST(${userId} AS nvarchar(64)) AS deviceUserId,
                 ${at}                        AS logDate,
                 ${deviceId}                  AS deviceId,
                 ${direction}                 AS direction
            FROM ${view}
           WHERE ${at} >= @since`;
}

/** Local wall-clock -> Date whose UTC fields equal that wall-clock (what useUTC=true expects). */
const toSqlWallClock = (dt: DateTime) => new Date(`${dt.toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS")}Z`);

/** Date read with useUTC=true (UTC fields = device wall-clock) -> real UTC ISO string. */
const fromSqlWallClock = (d: Date, tz: string) =>
  DateTime.fromISO(d.toISOString().slice(0, 23), { zone: tz }).toUTC().toISO()!;

async function readRows(rc: RemoteConfig): Promise<SourceRow[]> {
  const db = await getPool();
  const nowLocal = DateTime.now().setZone(rc.timezone);
  const sinceLocal = nowLocal.minus({ days: rc.lookbackDays }).startOf('day');
  const since = toSqlWallClock(sinceLocal);

  if (local.sourceType === 'cosec') {
    if (!local.cosec?.columns) throw new Error('sourceType is "cosec" but cosec.columns is missing in config.json');
    const r = await db.request().input('since', sql.DateTime, since).query<SourceRow>(cosecQuery(local.cosec));
    return r.recordset;
  }

  if (local.sourceType === 'custom') {
    if (!local.customQuery) throw new Error('sourceType is "custom" but customQuery is empty');
    const r = await db.request().input('since', sql.DateTime, since).query<SourceRow>(local.customQuery);
    return r.recordset;
  }

  // eSSL eTimeTrackLite: one table per month, e.g. DeviceLogs_12_2026. Column names can differ between versions.
  const rows: SourceRow[] = [];
  for (let m = sinceLocal.startOf('month'); m <= nowLocal; m = m.plus({ months: 1 })) {
    const table = `DeviceLogs_${m.month}_${m.year}`; // digits only -> safe to interpolate
    const exists = await db
      .request()
      .input('t', sql.NVarChar, `dbo.${table}`)
      .query<{ id: number | null }>("SELECT OBJECT_ID(@t, 'U') AS id");
    if (exists.recordset[0]?.id == null) continue;

    const r = await db
      .request()
      .input('since', sql.DateTime, since)
      .query<SourceRow>(
        `SELECT CAST(UserId AS nvarchar(64))    AS deviceUserId,
                LogDate                         AS logDate,
                CAST(DeviceId AS nvarchar(64))  AS deviceId,
                CAST(Direction AS nvarchar(16)) AS direction
           FROM dbo.[${table}]
          WHERE LogDate >= @since`,
      );
    rows.push(...r.recordset);
  }
  return rows;
}

async function fetchPunches(rc: RemoteConfig): Promise<Punch[]> {
  const rows = await readRows(rc);
  const punches: Punch[] = [];
  let skipped = 0;
  for (const r of rows) {
    const userId = r.deviceUserId == null ? '' : String(r.deviceUserId).trim();
    if (!userId || !(r.logDate instanceof Date)) {
      skipped++;
      continue;
    }
    punches.push({
      deviceUserId: userId,
      punchTime: fromSqlWallClock(r.logDate, rc.timezone),
      deviceId: r.deviceId == null ? undefined : String(r.deviceId).trim() || undefined,
      direction: r.direction == null ? undefined : String(r.direction).trim() || undefined,
    });
  }
  if (skipped) log('WARN', `${skipped} row(s) had no user id or no date-time and were skipped`);
  return punches;
}

// ───────────────────────── --check-db ─────────────────────────

/** Connects, lists the view's columns and shows a few rows, so the column names in config.json can be confirmed. */
async function checkDb() {
  const db = await getPool();
  log('INFO', `connected to ${local.sql.server}/${local.sql.database}`);
  const view = local.cosec?.view ?? DEFAULT_COSEC_VIEW;
  const [schema, name] = view.includes('.') ? view.split('.') : ['dbo', view];
  const cols = await db
    .request()
    .input('schema', sql.NVarChar, schema)
    .input('name', sql.NVarChar, name)
    .query<{ COLUMN_NAME: string; DATA_TYPE: string }>(
      `SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @name ORDER BY ORDINAL_POSITION`,
    );
  if (cols.recordset.length === 0) {
    log('ERROR', `view ${view} not found (or this login cannot read it)`);
  } else {
    console.log(`\nColumns of ${view}:`);
    console.table(cols.recordset);
    const sample = await db.request().query(`SELECT TOP 5 * FROM ${ident(view, 'cosec.view')}`);
    console.log(`\nFirst 5 rows of ${view}:`);
    console.table(sample.recordset);
  }

  if (local.sourceType === 'cosec' && local.cosec?.columns) {
    const since = toSqlWallClock(DateTime.now().minus({ days: 1 }).startOf('day'));
    try {
      const r = await db.request().input('since', sql.DateTime, since).query<SourceRow>(cosecQuery(local.cosec));
      log('INFO', `the configured column names work: ${r.recordset.length} punch(es) since yesterday`);
      console.table(r.recordset.slice(0, 5));
    } catch (e) {
      log('ERROR', `the configured column names do not work yet: ${errMsg(e)}`);
    }
  }
}

// ───────────────────────── sync + schedule ─────────────────────────

let remote: RemoteConfig | undefined;
let job: Cron | undefined;
let running = false;

async function runSync(reason: string) {
  const rc = remote;
  if (!rc?.enabled) {
    log('INFO', `sync (${reason}) skipped: sync is turned off on the server`);
    return;
  }
  if (running) {
    log('WARN', 'previous sync still running, skipping this one');
    return;
  }
  running = true;
  const started = Date.now();
  try {
    const punches = await fetchPunches(rc);
    let inserted = 0;
    for (let i = 0; i < punches.length; i += rc.batchSize) {
      const batch = punches.slice(i, i + rc.batchSize);
      const res = await withRetry(() =>
        api<{ inserted: number }>('POST', '/biometric-sync/punches', { punches: batch, agentVersion: AGENT_VERSION }),
      );
      inserted += res.inserted;
    }
    log('INFO', `sync (${reason}) OK: read=${punches.length} new=${inserted} in ${Date.now() - started}ms`);
    await withRetry(() =>
      api('POST', '/biometric-sync/report', {
        status: 'SUCCESS',
        fetched: punches.length,
        inserted,
        durationMs: Date.now() - started,
      }),
    ).catch((e) => log('WARN', `could not send report: ${errMsg(e)}`));
  } catch (e) {
    log('ERROR', `sync (${reason}) FAILED: ${errMsg(e)}`);
    await api('POST', '/biometric-sync/report', {
      status: 'FAILED',
      error: errMsg(e).slice(0, 2000),
      durationMs: Date.now() - started,
    }).catch(() => undefined);
  } finally {
    running = false;
  }
}

async function refreshConfig() {
  const next = await withRetry(() => api<RemoteConfig>('GET', '/biometric-sync/config'));
  const changed =
    !remote ||
    next.enabled !== remote.enabled ||
    next.scheduleCron !== remote.scheduleCron ||
    next.timezone !== remote.timezone;
  remote = next;
  if (!changed) return;

  job?.stop();
  job = undefined;
  if (!next.enabled) {
    log('INFO', 'sync is turned off on the server');
    return;
  }
  job = new Cron(next.scheduleCron, { timezone: next.timezone, protect: true }, () => {
    void runSync('schedule');
  });
  log('INFO', `schedule "${next.scheduleCron}" (${next.timezone}); next run ${job.nextRun()?.toISOString()}`);
}

async function main() {
  log('INFO', `Drect biometric agent v${AGENT_VERSION} starting (config: ${configPath})`);

  if (process.argv.includes('--check-db')) {
    try {
      await checkDb();
    } catch (e) {
      log('ERROR', `cannot read SQL Server: ${errMsg(e)}`);
      process.exitCode = 1;
    }
    await pool?.close().catch(() => undefined);
    return;
  }

  for (;;) {
    try {
      await refreshConfig();
      break;
    } catch (e) {
      log('ERROR', `cannot load config from server: ${errMsg(e)}; retrying in 60s`);
      await sleep(60_000);
    }
  }
  setInterval(() => {
    refreshConfig().catch((e) => log('WARN', `config refresh failed: ${errMsg(e)}`));
  }, CONFIG_REFRESH_MS);

  if (process.argv.includes('--run-now')) await runSync('manual');
}

async function shutdown() {
  log('INFO', 'shutting down');
  job?.stop();
  await pool?.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

void main();
