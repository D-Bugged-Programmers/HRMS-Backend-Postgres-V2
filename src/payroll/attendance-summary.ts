import {
  AttendanceSource,
  AttendanceStatus,
  OvertimeType,
} from '@prisma/client';
import { noise, round2 } from '../common/round';
import { clampLeaveDaysToMonth, daysInMonth } from './payroll-date-math';

/**
 * Pure port of the original release's payrollEngine module computeAttendanceSummary
 * — derives the attendance summary an employee is paid against for one
 * month. Takes pre-fetched plain rows; all DB access stays in the caller
 * (PayrollService).
 *
 * Deliberate simplification vs. the original release: the old controller had a
 * legacy fallback for pre-migration Leave rows with no LeaveType link
 * (`leave.leaveType === 'LWP'` string check). backend-v2's Leave.leaveTypeId
 * is a required FK — every row always has a LeaveType — so that branch is
 * unreachable here and has been dropped rather than ported as dead code.
 */

export interface AttendanceRowLike {
  status: AttendanceStatus;
  isLate: boolean;
  // YYYY-MM-DD. When every row carries it, payable days are resolved per calendar day so a day can never be
  // paid twice (attendance row + approved leave) — see resolveDayPay. Rows without it fall back to the plain sum.
  date?: string;
  // See DatedAttendanceRowLike.
  source?: AttendanceSource;
  leaveOverriddenStatus?: AttendanceStatus | null;
  // The company deducts half a day's pay for a Half Day (Attendance rules): this half day pays 0.5, not a full day.
  halfDayUnpaid?: boolean;
}

export interface LeaveRowWithType {
  startDate: string;
  endDate: string;
  isHalfDay: boolean;
  leaveType: {
    isPaid: boolean;
    salaryImpactPercent: number;
    // { countsAsPresent: true } for On Duty and the like: its days are worked (Present), not paid leave.
    rules?: unknown;
  };
}

export interface OvertimeRowLike {
  hours: number;
  type: OvertimeType;
  // Fixed per record at log time from its type (see OvertimeService). A row
  // without one counts at 1x.
  rateMultiplier?: number;
  // Set when a weekend/holiday record was compensated in whole days instead of hours (see OvertimeRecord).
  compensationKey?: string | null;
  payDays?: number;
  // The person's overtime rule set pays a fixed amount per hour: this record is paid hours x multiplier x this amount
  // (OT_FIXED_PAY) instead of through the salary-based hourly rate (OT_WEIGHTED_HOURS).
  fixedHourlyAmount?: number | null;
  // The rule set pays that amount per hour as is (no multiplier).
  fixedIsFlat?: boolean;
}

export interface AttendanceSummary {
  totalDaysInMonth: number;
  workingDays: number;
  presentDays: number;
  // Days actually worked: Present days that no approved leave covers (a day with both a punch and a leave is a leave day, not
  // also a worked day), so worked + leave + off days add up to the month. Absent on runs calculated before it was recorded.
  workedDays?: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  halfDays: number;
  overtimeHours: number;
  // Σ hours × rateMultiplier over the approved overtime — the OT_WEIGHTED_HOURS formula variable. rateMultiplier
  // was stored on every OvertimeRecord but never read, so holiday/weekend OT was paid at the regular rate.
  overtimeWeightedHours: number;
  // Σ payDays over approved weekend/holiday records that were compensated in whole days (OT_DAY_PAY_DAYS). Those
  // records are paid by the day, so they are left out of overtimeWeightedHours.
  overtimeDayPayDays: number;
  // Money for overtime paid at a rule set's fixed amount per hour (hours x multiplier x amount) - OT_FIXED_PAY.
  overtimeFixedPay?: number;
  lateMarks: number;
  // Days of pay the late marks cost under the company's late-mark rule (attendance rules): the LATE_PENALTY_DAYS formula
  // variable. Set by payroll after the summary is built; 0 when there is no rule.
  latePenaltyDays?: number;
  holidayWorkDays: number;
  weekendWorkDays: number;
  holidays: number;
  weeklyOffs: number;
  // Weekly offs / holidays left unpaid by the company's sandwich rule for absences (set by the payroll run).
  absenceSandwichDays?: number;
  lopDays: number;
  payableDays: number;
  // Days this month still marked INCOMPLETE (punch-in with no punch-out) —
  // paid as LOP exactly like ABSENT until regularized (same as before this
  // status existed), but called out separately so payroll can warn HR
  // instead of silently paying out a day that's still pending resolution.
  incompleteDays: number;
  // Days of the month before the employee joined, and days that have not happened yet (a month still running). Both
  // are outside LOP and outside the paid days; saved on the run so screens can show why payable + LOP is short of the
  // days in the month. Absent on runs calculated before they were recorded.
  daysBeforeJoining?: number;
  daysNotElapsed?: number;
  // Payroll run before the month ended: the days still to come that were paid as present (counted in presentDays).
  assumedPresentDays?: number;
  // Those dates, so next month's run can deduct any of them that was not worked (option B: charged next month).
  assumedPresentDates?: string[];
  // Half days paid in full from leave (Attendance rules > cover half days from leave); recorded as leave at lock.
  halfDayLeaveCover?: { date: string; leaveTypeId: string; leaveTypeName: string; leaveId?: string }[];
  // Last month's days paid as present in advance that were then not worked, deducted in this run as Loss of Pay.
  priorMonthLopDays?: number;
  // How much of the month's earnings was taken out for each kind of day not paid, so a payslip can show it under Deductions
  // even though the earnings are already shown reduced. Absent on runs calculated before they were recorded.
  lwpPayCut?: number;
  lopPayCut?: number;
}

export function computeAttendanceSummary(
  attendanceRows: AttendanceRowLike[],
  leaveRows: LeaveRowWithType[],
  overtimeRows: OvertimeRowLike[],
  month: number,
  year: number,
  // Days of the month outside the employee's employment so far - before they joined, or not happened yet in a month
  // still running: not unpaid leave, so they are kept out of LOP (the salary is prorated to the days actually
  // payable either way).
  daysBeforeJoining = 0,
): AttendanceSummary {
  const totalDaysInMonth = daysInMonth(month, year);

  const counts: Record<AttendanceStatus, number> = {
    [AttendanceStatus.PRESENT]: 0,
    [AttendanceStatus.HALF_DAY]: 0,
    [AttendanceStatus.ON_LEAVE]: 0,
    [AttendanceStatus.HOLIDAY]: 0,
    [AttendanceStatus.WEEKLY_OFF]: 0,
    [AttendanceStatus.ABSENT]: 0,
    [AttendanceStatus.INCOMPLETE]: 0,
  };
  let lateMarks = 0;
  for (const row of attendanceRows) {
    counts[row.status] += 1;
    if (row.isLate) lateMarks += 1;
  }

  let paidLeaveDays = 0;
  let unpaidLeaveDays = 0;
  for (const leave of leaveRows) {
    // On duty is a worked day (its attendance is Present), not leave: it is not counted as paid leave.
    if ((leave.leaveType.rules as { countsAsPresent?: unknown } | null | undefined)?.countsAsPresent === true) continue;
    const days = clampLeaveDaysToMonth(leave, month, year);
    if (!leave.leaveType.isPaid) {
      unpaidLeaveDays += days;
      continue;
    }
    const pct = (leave.leaveType.salaryImpactPercent ?? 100) / 100;
    paidLeaveDays += days * pct;
    unpaidLeaveDays += days * (1 - pct);
  }

  const overtimeHours = overtimeRows.reduce((s, o) => s + o.hours, 0);
  const overtimeWeightedHours = overtimeRows.reduce(
    (s, o) => (o.compensationKey || o.fixedHourlyAmount ? s : s + o.hours * (o.rateMultiplier ?? 1)),
    0,
  );
  const overtimeFixedPay = overtimeRows.reduce(
    (s, o) => (!o.compensationKey && o.fixedHourlyAmount ? s + o.hours * (o.fixedIsFlat ? 1 : (o.rateMultiplier ?? 1)) * o.fixedHourlyAmount : s),
    0,
  );
  const overtimeDayPayDays = overtimeRows.reduce(
    (s, o) => s + (o.compensationKey ? (o.payDays ?? 0) : 0),
    0,
  );
  const holidayWorkDays = overtimeRows.filter(
    (o) => o.type === OvertimeType.HOLIDAY,
  ).length;
  const weekendWorkDays = overtimeRows.filter(
    (o) => o.type === OvertimeType.WEEKEND,
  ).length;

  const presentDays = counts[AttendanceStatus.PRESENT];
  // Present rows minus the part of each day an approved leave (other than on-duty) already covers.
  const leaveCover = new Map<string, number>();
  for (const leave of leaveRows) {
    if ((leave.leaveType.rules as { countsAsPresent?: unknown } | null | undefined)?.countsAsPresent === true) continue;
    const perDay = leave.isHalfDay ? 0.5 : 1;
    for (const d of datesBetween(leave.startDate, leave.endDate)) {
      leaveCover.set(d, Math.min(1, (leaveCover.get(d) ?? 0) + perDay));
    }
  }
  let workedDays = 0;
  for (const row of attendanceRows) {
    if (row.status !== AttendanceStatus.PRESENT) continue;
    workedDays += 1 - (row.date ? (leaveCover.get(row.date) ?? 0) : 0);
  }
  const halfDays = counts[AttendanceStatus.HALF_DAY];
  const holidays = counts[AttendanceStatus.HOLIDAY];
  const weeklyOffs = counts[AttendanceStatus.WEEKLY_OFF];
  let incompleteDays = counts[AttendanceStatus.INCOMPLETE];
  const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
  const dated =
    attendanceRows.length > 0 && attendanceRows.every((r) => r.date);
  let payableDays: number;
  if (dated || attendanceRows.length === 0) {
    // Per-day resolution: an attendance row and an approved leave on the same date are ONE day, and the
    // total can never exceed the calendar days of the month.
    payableDays = Math.min(
      totalDaysInMonth,
      sumDayPay(
        attendanceRows as DatedAttendanceRowLike[],
        leaveRows,
        `${monthPrefix}-01`,
        `${monthPrefix}-${String(totalDaysInMonth).padStart(2, '0')}`,
      ),
    );
  } else {
    payableDays = Math.min(
      totalDaysInMonth,
      presentDays + halfDays + holidays + weeklyOffs + paidLeaveDays,
    );
  }
  // An Incomplete day that an approved paid leave already covers is paid, so it is not one of the days "paid as LOP":
  // only count the Incomplete days that really went unpaid, or the payslip warns about a day that was paid.
  if (dated && incompleteDays > 0) {
    const dayPay = resolveDayPay(
      attendanceRows as DatedAttendanceRowLike[],
      leaveRows,
      `${monthPrefix}-01`,
      `${monthPrefix}-${String(totalDaysInMonth).padStart(2, '0')}`,
    );
    incompleteDays = attendanceRows.filter(
      (r) => r.status === AttendanceStatus.INCOMPLETE && (dayPay.get(r.date as string) ?? 0) < 1,
    ).length;
  }
  const lopDays = Math.max(
    0,
    totalDaysInMonth - payableDays - unpaidLeaveDays - daysBeforeJoining,
  );
  const workingDays = totalDaysInMonth - holidays - weeklyOffs;

  return {
    totalDaysInMonth,
    workingDays,
    presentDays,
    workedDays: noise(workedDays),
    paidLeaveDays: noise(paidLeaveDays),
    unpaidLeaveDays: noise(unpaidLeaveDays),
    halfDays,
    overtimeHours: round2(overtimeHours),
    overtimeWeightedHours: noise(overtimeWeightedHours),
    overtimeDayPayDays: noise(overtimeDayPayDays),
    overtimeFixedPay: Math.round(overtimeFixedPay * 100) / 100,
    lateMarks,
    holidayWorkDays,
    weekendWorkDays,
    holidays,
    weeklyOffs,
    lopDays,
    payableDays,
    incompleteDays,
  };
}

export interface DatedAttendanceRowLike {
  date: string;
  status: AttendanceStatus;
  // Set on rows read from the database. A HALF_DAY row written by an approved half-day leave (source SYSTEM) is only
  // that leave's stamp, not half a day of work: what the employee actually did that day is the status it replaced.
  source?: AttendanceSource;
  leaveOverriddenStatus?: AttendanceStatus | null;
  // See AttendanceRowLike.halfDayUnpaid.
  halfDayUnpaid?: boolean;
}

// A half-day attendance row (a short day) is paid as a full day, unless the company deducts half a day for it (halfDayUnpaid): pay is cut only for Leave Without Pay and for Absent,
// unmarked or incomplete days. A half day of unpaid leave still costs its half, through the leave's own unpaid share.
const rowPay = (status: AttendanceStatus): number =>
  status === AttendanceStatus.PRESENT ||
  status === AttendanceStatus.HALF_DAY ||
  status === AttendanceStatus.HOLIDAY ||
  status === AttendanceStatus.WEEKLY_OFF
    ? 1
    : 0;

function* datesBetween(from: string, to: string): Generator<string> {
  const end = new Date(`${to}T00:00:00.000Z`).getTime();
  for (
    let t = new Date(`${from}T00:00:00.000Z`).getTime();
    t <= end;
    t += 86400000
  ) {
    yield new Date(t).toISOString().slice(0, 10);
  }
}

/**
 * Pay fraction (0..1) of every calendar day in [from, to] (one YYYY-MM-DD window): the attendance row's pay plus
 * the paid share of any approved leave on that date, capped at one day, and reduced by the unpaid share of leave on
 * it. A day is one day however many rows/leaves touch it — the old plain sum paid a day twice when a punch (or an
 * import) re-marked an approved-leave day as PRESENT, and could pay more days than the month has.
 */
export function resolveDayPay(
  attendanceRows: DatedAttendanceRowLike[],
  leaveRows: LeaveRowWithType[],
  from: string,
  to: string,
): Map<string, number> {
  const halfLeaveDates = new Set<string>();
  for (const leave of leaveRows) {
    if (!leave.isHalfDay) continue;
    for (const d of datesBetween(leave.startDate, leave.endDate)) {
      halfLeaveDates.add(d);
    }
  }
  const rowByDate = new Map<string, number>();
  for (const r of attendanceRows) {
    if (r.date < from || r.date > to) continue;
    // The half-day leave's own stamp is paid for what the employee did on the other half (nothing when no row was
    // there before), not as a worked half day: the leave itself pays its half below. Counting both paid a full day
    // for a half-day leave with no punch at all.
    const isLeaveStamp =
      r.status === AttendanceStatus.HALF_DAY &&
      r.source === AttendanceSource.SYSTEM &&
      r.leaveOverriddenStatus !== undefined &&
      halfLeaveDates.has(r.date);
    const pay = isLeaveStamp
      ? r.leaveOverriddenStatus
        ? rowPay(r.leaveOverriddenStatus)
        : 0
      : r.halfDayUnpaid
        ? 0.5
        : rowPay(r.status);
    // Duplicate rows for one date must not add up.
    rowByDate.set(r.date, Math.max(rowByDate.get(r.date) ?? 0, pay));
  }
  const paid = new Map<string, number>();
  const unpaid = new Map<string, number>();
  for (const leave of leaveRows) {
    const lo = leave.startDate > from ? leave.startDate : from;
    const hi = leave.endDate < to ? leave.endDate : to;
    if (lo > hi) continue;
    const perDay = leave.isHalfDay ? 0.5 : 1;
    const pct = leave.leaveType.isPaid
      ? (leave.leaveType.salaryImpactPercent ?? 100) / 100
      : 0;
    for (const d of datesBetween(lo, hi)) {
      paid.set(d, Math.min(1, (paid.get(d) ?? 0) + perDay * pct));
      unpaid.set(d, Math.min(1, (unpaid.get(d) ?? 0) + perDay * (1 - pct)));
    }
  }
  const out = new Map<string, number>();
  for (const d of new Set([...rowByDate.keys(), ...paid.keys()])) {
    const u = Math.min(1, unpaid.get(d) ?? 0);
    const pay = Math.min(1 - u, (rowByDate.get(d) ?? 0) + (paid.get(d) ?? 0));
    out.set(d, Math.max(0, pay));
  }
  return out;
}

function sumDayPay(
  attendanceRows: DatedAttendanceRowLike[],
  leaveRows: LeaveRowWithType[],
  from: string,
  to: string,
): number {
  let total = 0;
  for (const v of resolveDayPay(attendanceRows, leaveRows, from, to).values())
    total += v;
  return total;
}

/**
 * Payable days within [from, to] — one YYYY-MM-DD range inside a single payroll month, using the same per-day
 * resolution as the month summary. Used to prorate each segment of a month split at a mid-month salary revision;
 * summed over a partition of the month it equals the month's payableDays.
 */
export function payableDaysInRange(
  attendanceRows: DatedAttendanceRowLike[],
  leaveRows: LeaveRowWithType[],
  from: string,
  to: string,
): number {
  return sumDayPay(attendanceRows, leaveRows, from, to);
}
