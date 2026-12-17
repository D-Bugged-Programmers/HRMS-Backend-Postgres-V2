// Purpose: limits shared by the biometric sync endpoints, processing and monitor.

/** Max punches the agent sends per POST (it reads this from GET /biometric-sync/config). */
export const MAX_BATCH_SIZE = 500;

/** Raw punches turned into Punch rows per round of processing. */
export const PROCESS_CHUNK = 200;

/** A raw punch claimed for processing but still PENDING after this long was cut off by a restart: it is released. */
export const CLAIM_STALE_MS = 15 * 60_000;

/** An enabled agent that has not called in for this long is reported as silent. */
export const AGENT_STALE_HOURS = 6;

/** An activation code (typed once on the client PC to fetch the agent key) is valid this long. */
export const ACTIVATION_CODE_TTL_MS = 24 * 60 * 60_000;

/** Attempts per minute per IP at POST /biometric-sync/activate (a code has about 60 bits; this keeps guessing hopeless). */
export const ACTIVATE_THROTTLE_LIMIT = Number(
  process.env.BIOMETRIC_ACTIVATE_THROTTLE_LIMIT ?? 5,
);

/**
 * The furthest back the agent reads. The server refuses punches older than MAX_PUNCH_AGE_MS (45 days), so the agent
 * stops one day short of that; a longer gap is reported as a warning.
 */
export const MAX_BACKFILL_DAYS = 44;

/** A SQL Server name the agent may bracket-quote: same rule as the agent's ident(). */
export const SQL_NAME_PART = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const SQL_OBJECT_NAME =
  /^[A-Za-z_][A-Za-z0-9_]{0,127}(\.[A-Za-z_][A-Za-z0-9_]{0,127})?$/;
