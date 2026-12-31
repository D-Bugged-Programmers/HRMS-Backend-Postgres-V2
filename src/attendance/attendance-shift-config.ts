import { resolveAttendanceRules } from './attendance-rules';
/**
 * Pure shift-config resolution for AttendanceService.recalculateAttendanceForDay,
 * ported from the original release's attendanceController module getOrgDefaultShiftConfig
 * + its per-department field usage. No DB access — the service fetches the
 * Department/Organization rows and passes plain data in.
 */

// A weekly-off entry is either a plain weekday number (0=Sun..6=Sat, off
// every week — the original/common shape, and what every existing
// Department.weeklyOffs row already contains) or an object naming which
// occurrence(s) of that weekday in the month are off (e.g.
// { day: 6, occurrences: [2, 4] } = "2nd and 4th Saturday off, worked on
// the 1st/3rd/5th"). Mixing both shapes in one array is deliberate — most
// days stay the simple "always off" form, only the alternating one(s)
// (usually just Saturday) need the richer form.
export type WeeklyOffEntry = number | { day: number; occurrences: number[] };

export interface ShiftConfig {
  // The company's rules for a day with half-day leave; present only when one is set (see halfLeaveDayOutcome).
  halfLeave?: { lateInMinutes: number | null; earlyOutMinutes: number | null; minHours: number | null };
  shiftStartTime: string;
  shiftEndTime: string;
  lateInThresholdMinutes: number;
  earlyOutThresholdMinutes: number;
  minHoursForPresent: number;
  minHoursForHalfDay: number;
  weeklyOffs: WeeklyOffEntry[];
  // Subtracted from punch-in-to-punch-out duration before comparing
  // against minHoursForPresent/minHoursForHalfDay — an unpaid lunch break
  // doesn't count as working time. 0 (the schema default) is a no-op.
  breakMinutes: number;
  // A shift that starts on one calendar day and ends on the next (e.g.
  // 22:00-06:00) — see AttendanceService.recalculateAttendanceForDay and
  // resolveAttendanceDateForPunch for how this changes punch-to-date
  // attribution and the check-in/check-out pairing window.
  crossesMidnight: boolean;
  // Flexible shift: no fixed start or end (shift times are 00:00-23:59 placeholders). Never late or early-out; the hours worked
  // decide Present / Half Day and overtime counts beyond minHoursForPresent.
  flexible?: boolean;
  // IANA timezone the shift times are wall-clock in (the organisation's). Shift start/end, grace thresholds and the
  // shift-day boundary are evaluated in it; absent = the schema default for organisations, Asia/Kolkata.
  timezone?: string;
  // The company's late-arrival cut-off (attendance rules): arriving more than this many minutes after the shift start
  // makes the day lateArrivalOutcome (Half Day / Absent) instead of Present. Absent = no cut-off.
  lateArrivalCutoffMinutes?: number | null;
  lateArrivalOutcome?: 'HALF_DAY' | 'ABSENT';
  // Attendance rules: a late arrival within the cut-off who stays to the shift end is Present (see dayStatusFor).
  lateWithinCutoffPresent?: boolean;
}

// Subset of Department's shift-config columns (all present with schema
// defaults, so a department row always has a full ShiftConfig-shaped set —
// this type exists only to keep the function signature decoupled from the
// Prisma-generated Department type).
export interface DepartmentShiftFields {
  shiftStartTime: string;
  shiftEndTime: string;
  lateInThresholdMinutes: number;
  earlyOutThresholdMinutes: number;
  minHoursForPresent: number;
  minHoursForHalfDay: number;
  weeklyOffs: unknown;
  breakMinutes: number;
  crossesMidnight: boolean;
  isFlexibleShift?: boolean;
  // Set by shiftDepartmentFor for a person with no department whose shift rule or own work schedule applies: the timing (and
  // what the schedule sets: break, weekly offs, flexible hours) comes from there; everything else is the company default.
  ruleOverCompanyDefault?: boolean;
}

export interface OrganizationAttendancePrefs {
  defaultShiftStartTime?: string;
  defaultShiftEndTime?: string;
  defaultLateInThresholdMinutes?: number;
  defaultEarlyOutThresholdMinutes?: number;
  defaultMinHoursForPresent?: number;
  defaultMinHoursForHalfDay?: number;
  weekendDays?: number[];
  // Days that are off only on some weeks of the month (2nd/4th Saturday): [{ day: 6, occurrences: [2, 4] }]. Such a day
  // is listed in weekendDays too (the wizard keeps it there); here it becomes the occurrence-limited entry.
  alternateWeeklyOffs?: { day: number; occurrences: number[] }[];
  defaultBreakMinutes?: number;
  // Org-wide default for departments with no explicit override — there's
  // no per-department UI gap here the way there is for weeklyOffs, this
  // just mirrors the same "org default, department can override" shape
  // every other attendance preference already has.
  defaultCrossesMidnight?: boolean;
  // The company's attendance rules - see attendance-rules.ts.
  attendanceRules?: Record<string, unknown>;
}

const HARDCODED_FALLBACK: ShiftConfig = {
  shiftStartTime: '09:30',
  shiftEndTime: '18:30',
  lateInThresholdMinutes: 15,
  earlyOutThresholdMinutes: 15,
  minHoursForPresent: 8,
  minHoursForHalfDay: 4,
  weeklyOffs: [0],
  breakMinutes: 0,
  crossesMidnight: false,
};

function isWeeklyOffEntry(v: unknown): v is WeeklyOffEntry {
  if (typeof v === 'number') return true;
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { day?: unknown }).day === 'number' &&
    Array.isArray((v as { occurrences?: unknown }).occurrences) &&
    (v as { occurrences: unknown[] }).occurrences.every(
      (o) => typeof o === 'number',
    )
  );
}

// A day that is off only on some weeks (2nd/4th Saturday) replaces its "off every week" entry.
function withAlternateOffs(
  offs: WeeklyOffEntry[],
  alternates: unknown,
): WeeklyOffEntry[] {
  if (!Array.isArray(alternates) || alternates.length === 0) return offs;
  const valid = alternates.filter(
    (a): a is { day: number; occurrences: number[] } =>
      !!a &&
      typeof a === 'object' &&
      Number.isInteger((a as { day: unknown }).day) &&
      Array.isArray((a as { occurrences: unknown }).occurrences) &&
      (a as { occurrences: unknown[] }).occurrences.length > 0 &&
      (a as { occurrences: unknown[] }).occurrences.every(
        (o) => Number.isInteger(o) && (o as number) >= 1 && (o as number) <= 5,
      ),
  );
  if (valid.length === 0) return offs;
  const altDays = new Set(valid.map((a) => a.day));
  const plain = offs.filter((o) => typeof o !== 'number' || !altDays.has(o));
  return [...plain, ...valid];
}

function asWeeklyOffArray(
  value: unknown,
  fallback: WeeklyOffEntry[],
): WeeklyOffEntry[] {
  return Array.isArray(value) && value.every(isWeeklyOffEntry)
    ? value
    : fallback;
}

// Department fields win when a department is present (they always carry
// schema defaults so they're never truly "unset"); with no department at
// all, falls back field-by-field to the org's attendancePayrollPrefs, then
// to the hardcoded literal if the org prefs are somehow malformed/missing.
export function resolveShiftConfig(
  department: DepartmentShiftFields | null | undefined,
  orgPrefs: OrganizationAttendancePrefs | null | undefined,
  timezone?: string,
): ShiftConfig {
  const resolved = resolveShiftConfigWithoutZone(department, orgPrefs);
  const rules = resolveAttendanceRules(orgPrefs);
  const withRules =
    rules.lateArrivalCutoffMinutes !== null
      ? { ...resolved, lateArrivalCutoffMinutes: rules.lateArrivalCutoffMinutes, lateArrivalOutcome: rules.lateArrivalOutcome, lateWithinCutoffPresent: rules.lateWithinCutoffPresent }
      : resolved;
  return timezone ? { ...withRules, timezone } : withRules;
}

function resolveShiftConfigWithoutZone(
  department: DepartmentShiftFields | null | undefined,
  orgPrefs: OrganizationAttendancePrefs | null | undefined,
): ShiftConfig {
  if (department?.ruleOverCompanyDefault) {
    const base = resolveShiftConfigWithoutZone(null, orgPrefs);
    const d = department as Partial<DepartmentShiftFields>;
    return {
      ...base,
      shiftStartTime: department.shiftStartTime,
      shiftEndTime: department.shiftEndTime,
      breakMinutes: department.breakMinutes ?? base.breakMinutes,
      crossesMidnight: department.crossesMidnight,
      // A person's own work schedule (no department) also brings its weekly offs and flexible hours.
      ...(d.weeklyOffs !== undefined ? { weeklyOffs: asWeeklyOffArray(d.weeklyOffs, base.weeklyOffs) } : {}),
      ...(d.minHoursForPresent !== undefined ? { minHoursForPresent: d.minHoursForPresent } : {}),
      ...(d.minHoursForHalfDay !== undefined ? { minHoursForHalfDay: d.minHoursForHalfDay } : {}),
      ...(d.isFlexibleShift ? { flexible: true } : {}),
    };
  }
  if (department) {
    return {
      shiftStartTime: department.shiftStartTime,
      shiftEndTime: department.shiftEndTime,
      lateInThresholdMinutes: department.lateInThresholdMinutes,
      earlyOutThresholdMinutes: department.earlyOutThresholdMinutes,
      minHoursForPresent: department.minHoursForPresent,
      minHoursForHalfDay: department.minHoursForHalfDay,
      weeklyOffs: asWeeklyOffArray(
        department.weeklyOffs,
        HARDCODED_FALLBACK.weeklyOffs,
      ),
      breakMinutes: department.breakMinutes,
      crossesMidnight: department.crossesMidnight,
      flexible: department.isFlexibleShift === true,
    };
  }

  return {
    shiftStartTime:
      orgPrefs?.defaultShiftStartTime ?? HARDCODED_FALLBACK.shiftStartTime,
    shiftEndTime:
      orgPrefs?.defaultShiftEndTime ?? HARDCODED_FALLBACK.shiftEndTime,
    lateInThresholdMinutes:
      orgPrefs?.defaultLateInThresholdMinutes ??
      HARDCODED_FALLBACK.lateInThresholdMinutes,
    earlyOutThresholdMinutes:
      orgPrefs?.defaultEarlyOutThresholdMinutes ??
      HARDCODED_FALLBACK.earlyOutThresholdMinutes,
    minHoursForPresent:
      orgPrefs?.defaultMinHoursForPresent ??
      HARDCODED_FALLBACK.minHoursForPresent,
    minHoursForHalfDay:
      orgPrefs?.defaultMinHoursForHalfDay ??
      HARDCODED_FALLBACK.minHoursForHalfDay,
    // Org-level default weekend stays the simple day-list shape — alternate
    // Saturday-style patterns are only configurable per-department (via
    // Work Schedules), not as an org-wide default.
    weeklyOffs: withAlternateOffs(
      asWeeklyOffArray(orgPrefs?.weekendDays, HARDCODED_FALLBACK.weeklyOffs),
      orgPrefs?.alternateWeeklyOffs,
    ),
    breakMinutes:
      orgPrefs?.defaultBreakMinutes ?? HARDCODED_FALLBACK.breakMinutes,
    crossesMidnight:
      orgPrefs?.defaultCrossesMidnight ?? HARDCODED_FALLBACK.crossesMidnight,
  };
}

// A person's own weekly offs, when HR set them on the employee: they replace their department's (or the company default). Anything
// that is not a valid list of weekday entries is ignored, so a bad value can never blank out someone's week.
export function personalWeeklyOffs(person: { weeklyOffsOverride?: unknown } | null | undefined): WeeklyOffEntry[] | null {
  const v = person?.weeklyOffsOverride;
  return Array.isArray(v) && v.length > 0 && v.every(isWeeklyOffEntry) ? (v) : null;
}

// The company's day rules (Attendance rules): late-in / early-out grace and the minimum hours for Present / Half Day. Each one
// that is set replaces the work schedule's own value for everyone on a fixed shift (a flexible shift is judged on its own
// hours); one that is blank leaves the schedule's value. Applied here, per person, and NOT in resolveShiftConfig, because that
// one also supplies the company defaults that are copied into departments. A Half Day minimum that would not be below the
// Present minimum is ignored, so a rule can never make Half Day harder than Present.
export function applyDayRules(config: ShiftConfig, orgPrefs: OrganizationAttendancePrefs | null | undefined): ShiftConfig {
  if (config.flexible) return config;
  const rules = resolveAttendanceRules(orgPrefs);
  const next: ShiftConfig = {
    ...config,
    ...(rules.lateInMinutes !== null ? { lateInThresholdMinutes: rules.lateInMinutes } : {}),
    ...(rules.earlyOutMinutes !== null ? { earlyOutThresholdMinutes: rules.earlyOutMinutes } : {}),
    ...(rules.minHoursForPresent !== null ? { minHoursForPresent: rules.minHoursForPresent } : {}),
    ...(rules.minHoursForHalfDay !== null ? { minHoursForHalfDay: rules.minHoursForHalfDay } : {}),
  };
  const day = next.minHoursForHalfDay < next.minHoursForPresent ? next : { ...next, minHoursForHalfDay: config.minHoursForHalfDay, minHoursForPresent: config.minHoursForPresent };
  const halfLeave = { lateInMinutes: rules.halfDayLateInMinutes, earlyOutMinutes: rules.halfDayEarlyOutMinutes, minHours: rules.halfDayMinHours };
  return Object.values(halfLeave).some((v) => v !== null) ? { ...day, halfLeave } : day;
}

// resolveShiftConfig for a particular person: the department's (or company) shift, with this person's own weekly offs on top
// when they have them. Use this wherever a person's working days matter (attendance, leave days, payroll, the tracker).
export function resolveShiftConfigFor(
  department: DepartmentShiftFields | null | undefined,
  person: { weeklyOffsOverride?: unknown } | null | undefined,
  orgPrefs: OrganizationAttendancePrefs | null | undefined,
  timezone?: string,
): ShiftConfig {
  const base = applyDayRules(resolveShiftConfig(department, orgPrefs, timezone), orgPrefs);
  const own = personalWeeklyOffs(person);
  return own ? { ...base, weeklyOffs: own } : base;
}

// Which occurrence of its weekday this date is within its month — the 1st,
// 2nd, 3rd, 4th, or (rarely) 5th Saturday, Sunday, etc. Every date-of-month
// 1-7 is the 1st occurrence, 8-14 the 2nd, and so on.
function nthWeekdayOccurrence(date: Date): number {
  return Math.ceil(date.getUTCDate() / 7);
}

// dateStr: YYYY-MM-DD, interpreted as a UTC calendar date (same convention
// as every other plain-string date in this codebase) — weeklyOffs uses
// 0=Sunday..6=Saturday, matching JS's getUTCDay(). A plain number entry
// means that weekday is off every week; an { day, occurrences } entry means
// it's off only on the given occurrence(s) of the month (e.g.
// { day: 6, occurrences: [2, 4] } = 2nd/4th Saturday off, 1st/3rd/5th
// worked).
export function isWeeklyOff(
  dateStr: string,
  weeklyOffs: WeeklyOffEntry[],
): boolean {
  const date = new Date(`${dateStr}T00:00:00.000Z`);
  const day = date.getUTCDay();
  return weeklyOffs.some((entry) => {
    if (typeof entry === 'number') return entry === day;
    return (
      entry.day === day &&
      entry.occurrences.includes(nthWeekdayOccurrence(date))
    );
  });
}

// Inclusive YYYY-MM-DD range iteration, UTC-based — matches the punch
// recalculation engine's "UTC day boundaries" convention and every other
// plain-string date field in this codebase.
export function enumerateDateStrings(
  startDate: string,
  endDate: string,
): string[] {
  const dates: string[] = [];
  let current = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  while (current.getTime() <= end.getTime()) {
    dates.push(current.toISOString().slice(0, 10));
    current = new Date(current.getTime() + 24 * 60 * 60 * 1000);
  }
  return dates;
}

/**
 * Present / Half-Day / Absent for a day worked `minutes` from first punch-in to last punch-out.
 *   - Present needs the full hours AFTER the unpaid break (a 9-hour span with a 1-hour break is 8 working hours).
 *   - Half-Day needs the minimum hours on the clock, with the break NOT taken off: a short day (say 4 hours 15
 *     minutes) is not one where a full lunch hour was taken, and taking it off used to turn exactly the hours the
 *     employee was shown as having worked into "Absent".
 * Both comparisons are whole minutes, so 4:00 against a 4-hour minimum counts.
 */
export function statusForWorkedMinutes(
  minutes: number,
  config: Pick<
    ShiftConfig,
    'breakMinutes' | 'minHoursForPresent' | 'minHoursForHalfDay'
  >,
): 'PRESENT' | 'HALF_DAY' | 'ABSENT' {
  const afterBreak = Math.max(0, minutes - config.breakMinutes);
  if (afterBreak >= Math.round(config.minHoursForPresent * 60))
    return 'PRESENT';
  if (minutes >= Math.round(config.minHoursForHalfDay * 60)) return 'HALF_DAY';
  return 'ABSENT';
}

/**
 * Present / Half Day / Absent for a day with both punches: the hours worked (statusForWorkedMinutes), then the company's
 * grace and late-arrival rules for a fixed shift:
 *   - grace: arriving within the late-in grace and leaving within the early-out grace does not cost the day - those
 *     minutes are counted as worked (the hours shown stay the actual ones).
 *   - lateWithinCutoffPresent: arriving late but within the cut-off and staying until the shift end (within the early-out
 *     grace) does not cost the day - the late minutes are counted as worked, so a full day is Present (with its late mark).
 *   - the cut-off: arriving after it makes a Present day Half Day or Absent, however long the person then stayed.
 */
export function dayStatusFor(
  p: { inTime: Date; outTime: Date; workDurationMinutes: number; shiftStart: Date; shiftEnd: Date },
  config: ShiftConfig,
): 'PRESENT' | 'HALF_DAY' | 'ABSENT' {
  let status = statusForWorkedMinutes(p.workDurationMinutes, config);
  if (config.flexible) return status;
  const lateMinutes = Math.round((p.inTime.getTime() - p.shiftStart.getTime()) / 60000);
  const earlyMinutes = Math.round((p.shiftEnd.getTime() - p.outTime.getTime()) / 60000);
  const cutoff = config.lateArrivalCutoffMinutes ?? null;
  if (
    status !== 'PRESENT' &&
    lateMinutes <= config.lateInThresholdMinutes &&
    earlyMinutes <= config.earlyOutThresholdMinutes &&
    statusForWorkedMinutes(p.workDurationMinutes + Math.max(0, lateMinutes) + Math.max(0, earlyMinutes), config) === 'PRESENT'
  ) {
    status = 'PRESENT';
  }
  if (
    status !== 'PRESENT' &&
    config.lateWithinCutoffPresent &&
    cutoff !== null &&
    lateMinutes > 0 &&
    lateMinutes <= cutoff &&
    earlyMinutes <= config.earlyOutThresholdMinutes &&
    // Counted as if they had worked from the shift start to the shift end (leaving within the early-out grace is the end).
    statusForWorkedMinutes(p.workDurationMinutes + lateMinutes + Math.max(0, earlyMinutes), config) === 'PRESENT'
  ) {
    status = 'PRESENT';
  }
  if (cutoff !== null && status === 'PRESENT' && lateMinutes > cutoff) {
    status = config.lateArrivalOutcome === 'ABSENT' ? 'ABSENT' : 'HALF_DAY';
  }
  return status;
}

/**
 * A day with an approved half-day leave and punches: the person is expected for the other half only, taken from the middle
 * of the shift (leave in the first half = start at the middle; in the second half = end at the middle). Each of the
 * company's half-day values replaces the ordinary result; a blank one leaves it as it was.
 *   - late-in / early-out grace: measured from that half's start / end (needs to know which half the leave is).
 *   - minimum hours: a day short of full Present is Half Day from this many hours on the clock, else Absent.
 */
export function halfLeaveDayOutcome<T extends { status: string; isLate: boolean; isEarlyOut: boolean }>(
  p: { inTime: Date; outTime: Date | null; workDurationMinutes: number; shiftStart: Date; shiftEnd: Date },
  config: ShiftConfig,
  session: 'FIRST_HALF' | 'SECOND_HALF' | null | undefined,
  base: T,
): T | (T & { status: 'HALF_DAY' | 'ABSENT' }) {
  const rules = config.halfLeave;
  if (!rules || config.flexible) return base;
  const out = { ...base };
  const middle = (p.shiftStart.getTime() + p.shiftEnd.getTime()) / 2;
  const from = session === 'FIRST_HALF' ? middle : p.shiftStart.getTime();
  const to = session === 'SECOND_HALF' ? middle : p.shiftEnd.getTime();
  if (session && rules.lateInMinutes !== null) out.isLate = p.inTime.getTime() - from > rules.lateInMinutes * 60000;
  // No punch-out yet: only the arrival can be judged.
  if (!p.outTime) return out;
  if (session && rules.earlyOutMinutes !== null) out.isEarlyOut = to - p.outTime.getTime() > rules.earlyOutMinutes * 60000;
  if (rules.minHours !== null && out.status !== 'PRESENT') {
    out.status = p.workDurationMinutes >= Math.round(rules.minHours * 60) ? 'HALF_DAY' : 'ABSENT';
  }
  return out;
}
