// Purpose: how long a sign-in may last, as chosen by the company (Organization Settings > Policies > Sessions).
// Responsibilities: reads the two limits from the stored policies, with the defaults used when a company never chose.
// Important: 0 means "no limit". Inactivity is clamped to 15 minutes or more so a typo cannot lock everyone out.
export const DEFAULT_SESSION_IDLE_MINUTES = 60;
export const DEFAULT_SESSION_MAX_HOURS = 24;
export const MIN_SESSION_IDLE_MINUTES = 15;

const whole = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);

export function readSessionPolicy(policies: unknown): { idleMinutes: number; maxHours: number } {
  const p = (policies ?? {}) as { sessionIdleMinutes?: unknown; sessionMaxHours?: unknown };
  const idle = whole(p.sessionIdleMinutes);
  const max = whole(p.sessionMaxHours);
  return {
    idleMinutes: idle === null ? DEFAULT_SESSION_IDLE_MINUTES : idle === 0 ? 0 : Math.max(MIN_SESSION_IDLE_MINUTES, idle),
    maxHours: max === null ? DEFAULT_SESSION_MAX_HOURS : max,
  };
}
