// Purpose: the company's own attendance rules (Organization Settings > Attendance rules), all optional and off by default
//   so nothing changes for a company until it switches a rule on. Stored in Organization.attendancePayrollPrefs.attendanceRules.
// Responsibilities: one place that reads the rules with their defaults (resolveAttendanceRules) and checks a save
//   (attendanceRulesProblem). Used by the attendance engine, regularization, payroll (late-mark deduction) and the alerts.
// Important: every value is optional; a missing or malformed value falls back to the default, never to a guess.

export type LateArrivalOutcome = 'HALF_DAY' | 'ABSENT';

export interface AttendanceRules {
  // Company-wide day rules. When set, each applies to everyone on a fixed shift in place of their work schedule's own value
  // (late-in / early-out grace in minutes; hours after the break for Present / Half Day). Null = use the schedule's own.
  lateInMinutes: number | null;
  earlyOutMinutes: number | null;
  minHoursForPresent: number | null;
  minHoursForHalfDay: number | null;
  // A day with an approved half-day leave, judged on the half the person works (fixed shifts). Grace is measured from that
  // half's start / end (middle of the shift); minHours = hours needed for the half to count, below it the day is Absent.
  // Null = the day is judged as any other day.
  halfDayLateInMinutes: number | null;
  halfDayEarlyOutMinutes: number | null;
  halfDayMinHours: number | null;
  // Employees may ask to correct a day's punches (regularization). Off = only HR / Admin record corrections.
  regularizationEnabled: boolean;
  // 1 = one approval (manager or HR). 2 = the manager approves first, then HR / Admin give the final approval.
  regularizationApprovalLevels: 1 | 2;
  // Late-mark deduction: the first `freePerMonth` late marks of a month are free; each one after that deducts
  // `daysPerMark` days of pay (a "Late mark deduction" line on the payslip). Null = no deduction.
  latePenalty: { freePerMonth: number; daysPerMark: number } | null;
  // Arriving more than this many minutes after the person's shift start makes the day `lateArrivalOutcome` instead of
  // Present. Null = no cut-off.
  lateArrivalCutoffMinutes: number | null;
  lateArrivalOutcome: LateArrivalOutcome;
  // With a cut-off: someone who arrives late but within it and stays until the shift end (within the early-out grace) is
  // Present (with a late mark) even though the late minutes leave them short of the hours for Present. Off = judged on
  // hours alone.
  lateWithinCutoffPresent: boolean;
  // HR may add / change punches (manual punch, bulk punch, Excel upload) only for today and this many days back. Admin is
  // not limited, so an older day can still be corrected. Null = no limit.
  manualPunchWindowDays: number | null;
  // Tell HR / Admin and the manager when someone reaches this many late marks in a month. Null = off.
  tardinessAlertLateMarks: number | null;
  // Tell HR / Admin and the manager when someone is absent this many working days in a row with no leave. Null = off.
  absenceAlertConsecutiveDays: number | null;
  // A Half Day (late arrival past the cut-off, or too few hours worked) costs half a day's pay. Off = paid in full.
  halfDayDeduction: boolean;
  // With halfDayDeduction on: half days are covered from these paid leave types, in this
  // order, at payroll: 0.5 day from the first one with enough balance, else the half day stays unpaid. The leave is
  // recorded and the employee told when the payroll run is locked. Empty = off.
  halfDayLeaveCover: string[];
}

export const DEFAULT_ATTENDANCE_RULES: AttendanceRules = {
  lateInMinutes: null,
  earlyOutMinutes: null,
  minHoursForPresent: null,
  minHoursForHalfDay: null,
  halfDayLateInMinutes: null,
  halfDayEarlyOutMinutes: null,
  halfDayMinHours: null,
  regularizationEnabled: true,
  regularizationApprovalLevels: 1,
  latePenalty: null,
  lateArrivalCutoffMinutes: null,
  lateArrivalOutcome: 'HALF_DAY',
  lateWithinCutoffPresent: false,
  manualPunchWindowDays: null,
  tardinessAlertLateMarks: null,
  absenceAlertConsecutiveDays: null,
  halfDayDeduction: false,
  halfDayLeaveCover: [],
};

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function resolveAttendanceRules(prefs: unknown): AttendanceRules {
  const raw = (prefs as { attendanceRules?: Record<string, unknown> } | null | undefined)?.attendanceRules;
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_ATTENDANCE_RULES;
  const lp = r.latePenalty as Record<string, unknown> | null | undefined;
  const free = num(lp?.freePerMonth);
  const perMark = num(lp?.daysPerMark);
  return {
    regularizationEnabled: r.regularizationEnabled !== false,
    regularizationApprovalLevels: r.regularizationApprovalLevels === 2 ? 2 : 1,
    latePenalty: lp && free !== null && perMark !== null && perMark > 0 ? { freePerMonth: free, daysPerMark: perMark } : null,
    lateInMinutes: num(r.lateInMinutes),
    earlyOutMinutes: num(r.earlyOutMinutes),
    minHoursForPresent: num(r.minHoursForPresent),
    minHoursForHalfDay: num(r.minHoursForHalfDay),
    halfDayLateInMinutes: num(r.halfDayLateInMinutes),
    halfDayEarlyOutMinutes: num(r.halfDayEarlyOutMinutes),
    halfDayMinHours: num(r.halfDayMinHours),
    lateArrivalCutoffMinutes: num(r.lateArrivalCutoffMinutes),
    lateArrivalOutcome: r.lateArrivalOutcome === 'ABSENT' ? 'ABSENT' : d.lateArrivalOutcome,
    lateWithinCutoffPresent: r.lateWithinCutoffPresent === true,
    manualPunchWindowDays: num(r.manualPunchWindowDays),
    tardinessAlertLateMarks: num(r.tardinessAlertLateMarks),
    absenceAlertConsecutiveDays: num(r.absenceAlertConsecutiveDays),
    halfDayDeduction: r.halfDayDeduction === true,
    halfDayLeaveCover: Array.isArray(r.halfDayLeaveCover) ? r.halfDayLeaveCover.filter((x): x is string => typeof x === 'string' && x.length > 0) : [],
  };
}

// Days of pay a month's late marks cost under the rule (0 when there is no rule or the marks are within the free ones).
export function latePenaltyDays(lateMarks: number, rules: Pick<AttendanceRules, 'latePenalty'>): number {
  if (!rules.latePenalty || lateMarks <= rules.latePenalty.freePerMonth) return 0;
  return Math.round((lateMarks - rules.latePenalty.freePerMonth) * rules.latePenalty.daysPerMark * 100) / 100;
}

// What is wrong with a submitted attendanceRules object, or null when it can be saved.
export function attendanceRulesProblem(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return 'attendanceRules must be an object.';
  const r = v as Record<string, unknown>;
  const intIn = (k: string, min: number, max: number) => {
    const x = r[k];
    if (x === undefined || x === null) return null;
    return typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max ? null : `${k} must be a whole number from ${min} to ${max}.`;
  };
  if (r.regularizationEnabled !== undefined && typeof r.regularizationEnabled !== 'boolean') return 'regularizationEnabled must be true or false.';
  if (r.regularizationApprovalLevels !== undefined && r.regularizationApprovalLevels !== 1 && r.regularizationApprovalLevels !== 2)
    return 'regularizationApprovalLevels must be 1 or 2.';
  if (r.latePenalty !== undefined && r.latePenalty !== null) {
    const lp = r.latePenalty as Record<string, unknown>;
    if (typeof lp !== 'object' || Array.isArray(lp)) return 'latePenalty must be an object or null.';
    if (lp.freePerMonth === null || lp.freePerMonth === undefined || lp.daysPerMark === null || lp.daysPerMark === undefined)
      return 'Late-mark deduction is on: enter the free late marks per month and the deduction for each late mark after that.';
    if (!(typeof lp.freePerMonth === 'number' && Number.isInteger(lp.freePerMonth) && lp.freePerMonth >= 0 && lp.freePerMonth <= 31))
      return 'Free late marks per month must be a whole number from 0 to 31.';
    if (!(typeof lp.daysPerMark === 'number' && lp.daysPerMark > 0 && lp.daysPerMark <= 1 && Math.round(lp.daysPerMark * 4) === lp.daysPerMark * 4))
      return 'Days deducted per late mark must be 0.25, 0.5, 0.75 or 1.';
  }
  const hoursIn = (k: string) => {
    const x = r[k];
    if (x === undefined || x === null) return null;
    const name = k === 'minHoursForPresent' ? 'Minimum hours for Present' : k === 'halfDayMinHours' ? 'Minimum hours on a half-day leave day' : 'Minimum hours for Half Day';
    return typeof x === 'number' && Number.isFinite(x) && x >= 0.5 && x <= 24 ? null : `${name} must be from 0.5 to 24.`;
  };
  const problem =
    intIn('lateInMinutes', 0, 240) ??
    intIn('earlyOutMinutes', 0, 240) ??
    hoursIn('minHoursForPresent') ??
    hoursIn('minHoursForHalfDay') ??
    intIn('halfDayLateInMinutes', 0, 240) ??
    intIn('halfDayEarlyOutMinutes', 0, 240) ??
    hoursIn('halfDayMinHours') ??
    intIn('lateArrivalCutoffMinutes', 1, 720) ??
    intIn('manualPunchWindowDays', 0, 365) ??
    intIn('tardinessAlertLateMarks', 1, 31) ??
    intIn('absenceAlertConsecutiveDays', 1, 31);
  if (problem) return problem;
  if (r.lateArrivalOutcome !== undefined && r.lateArrivalOutcome !== 'HALF_DAY' && r.lateArrivalOutcome !== 'ABSENT')
    return 'lateArrivalOutcome must be HALF_DAY or ABSENT.';
  if (typeof r.minHoursForPresent === 'number' && typeof r.minHoursForHalfDay === 'number' && r.minHoursForHalfDay >= r.minHoursForPresent)
    return 'Minimum hours for Half Day must be less than the minimum hours for Present.';
  if (r.lateWithinCutoffPresent !== undefined && typeof r.lateWithinCutoffPresent !== 'boolean') return 'lateWithinCutoffPresent must be true or false.';
  if (r.halfDayDeduction !== undefined && typeof r.halfDayDeduction !== 'boolean') return 'halfDayDeduction must be true or false.';
  if (r.halfDayLeaveCover !== undefined && r.halfDayLeaveCover !== null) {
    const list = r.halfDayLeaveCover;
    if (!Array.isArray(list) || list.length > 20 || list.some((x) => typeof x !== 'string' || !/^[0-9a-f-]{36}$/i.test(x)) || new Set(list).size !== list.length)
      return 'Choose each leave type used to cover half days once (up to 20).';
  }
  return null;
}
