import { AllocationType, LeaveAccrualMode } from '@prisma/client';
import { creditWindow, LeaveYearBounds, monthsBeforeFirstCountedMonth } from './leave-year';

/**
 * Pure balance-math formulas for leave. No DB access: orchestration (persisting rows, looking up prior-year
 * balances) lives in leave-balance.service.ts.
 *
 * Every quota-based leave type is granted upfront: the whole Annual Quota is credited when the balance row is
 * created, and an employee who joined part-way through the year gets the prorated share (the 15th rule below).
 * There is no per-cycle accrual any more.
 */

export interface UpfrontCreditLeaveType {
  allocationType: AllocationType;
  annualQuota: number;
  prorateOnJoining: boolean;
  // rules.prorateHalfMonths: the joining month counts as a full month when they joined on the 1st, half a month when
  // on the 2nd-15th, none after the 15th (joined 15 June, April-March year -> 9.5 months). Off = the 15th rule.
  rules?: unknown;
}

const halfMonths = (leaveType: { rules?: unknown }) =>
  !!(leaveType.rules as { prorateHalfMonths?: boolean } | null)?.prorateHalfMonths;
// Months of the year before the first counted part of the joining month, in halves (see prorateHalfMonths).
function monthsBeforeJoiningHalf(joiningDateStr: string, yearStart: string, yearMonths: number): number {
  const jy = Number(joiningDateStr.slice(0, 4));
  const jm = Number(joiningDateStr.slice(5, 7));
  const jd = Number(joiningDateStr.slice(8, 10));
  const sy = Number(yearStart.slice(0, 4));
  const sm = Number(yearStart.slice(5, 7));
  const part = jd === 1 ? 0 : jd <= 15 ? 0.5 : 1;
  return Math.min(yearMonths, Math.max(0, (jy - sy) * 12 + (jm - sm) + part));
}

/**
 * Whether a leave type's balance for leave year `key` is built up by periodic accrual instead of an upfront credit:
 * the type is PERIODIC and `key` is not before the year it was switched on (earlier years keep what they were granted).
 */
export function isPeriodicForYear(
  leaveType: {
    accrualMode?: LeaveAccrualMode | null;
    periodicFromYear?: number | null;
  },
  key: number,
): boolean {
  return (
    leaveType.accrualMode === LeaveAccrualMode.PERIODIC &&
    (leaveType.periodicFromYear == null || key >= leaveType.periodicFromYear)
  );
}

/**
 * The upfront credit for a leave year of any length (12 months, or the extended 15 months of a transition):
 * `quota x monthsCounted / 12`, where the months counted run from the joining date's first counted month (the 15th rule)
 * for someone who joined inside the year, and from the year's start for everyone else - but never more than the quota, so
 * the longer year of a leave-year change does not credit extra days. A type that does not prorate gets exactly its quota. For a 12-month year
 * this is exactly computeUpfrontCredit.
 */
export function computeUpfrontCreditInYear(
  leaveType: UpfrontCreditLeaveType,
  joiningDateStr: string,
  bounds: LeaveYearBounds,
): number {
  if (
    leaveType.allocationType !== AllocationType.FIXED_ANNUAL &&
    leaveType.allocationType !== AllocationType.PRORATED_ON_JOINING &&
    leaveType.allocationType !== AllocationType.EARNED_MONTHLY
  ) {
    return 0;
  }
  // A type that is not prorated is a fixed number of days per leave year: exactly its quota, even in the longer year of
  // a leave-year change (only prorated types are scaled to the months counted).
  if (!shouldProrateOnJoining(leaveType)) return leaveType.annualQuota;
  // Credited over the 12 months of the leave year that is set (the last 12 of a longer transition year).
  bounds = creditWindow(bounds);
  const joinedInside =
    joiningDateStr >= bounds.start && joiningDateStr <= bounds.end;
  const counted =
    joinedInside
      ? Math.max(
          0,
          bounds.months -
            (halfMonths(leaveType)
              ? monthsBeforeJoiningHalf(joiningDateStr, bounds.start, bounds.months)
              : monthsBeforeFirstCountedMonth(joiningDateStr, bounds)),
        )
      : bounds.months;
  // Never more than the quota: "15 days a year" stays 15 in the longer year of a leave-year change (Jan 2026 - Mar 2027 is
  // 15 months, but not 18.75 days). Someone who joined inside it still gets their prorated share, capped the same way.
  return Math.min(leaveType.annualQuota, Math.round(((leaveType.annualQuota * counted) / 12) * 100) / 100);
}

// The days credited to a balance row when it is created for `balanceYear`:
//   - FIXED_ANNUAL / PRORATED_ON_JOINING (and the legacy EARNED_MONTHLY, treated the same): the annual quota, or its
//     prorated share when the employee joined in that same year and the type prorates (checkbox or
//     PRORATED_ON_JOINING).
//   - UNLIMITED / NONE: nothing.
export function computeUpfrontCredit(
  leaveType: UpfrontCreditLeaveType,
  joiningDate: Date,
  balanceYear: number,
): number {
  if (
    leaveType.allocationType !== AllocationType.FIXED_ANNUAL &&
    leaveType.allocationType !== AllocationType.PRORATED_ON_JOINING &&
    leaveType.allocationType !== AllocationType.EARNED_MONTHLY
  ) {
    return 0;
  }

  const shouldProrate =
    joiningDate.getUTCFullYear() === balanceYear &&
    shouldProrateOnJoining(leaveType);
  if (!shouldProrate) return leaveType.annualQuota;

  // The 15th rule (see firstCountedMonthIndex): the joining month counts when they joined on or before the 15th,
  // otherwise counting starts the month after.
  const remainingMonths = halfMonths(leaveType)
    ? Math.max(0, 12 - monthsBeforeJoiningHalf(joiningDate.toISOString().slice(0, 10), `${balanceYear}-01-01`, 12))
    : Math.max(0, 12 - firstCountedMonthIndex(joiningDate));
  return (
    Math.round(((leaveType.annualQuota * remainingMonths) / 12) * 100) / 100
  );
}

// ---- Joining-date proration (the "15th rule") -----------------------------------------------------------------
// Someone who joins on or before the 15th counts their joining month in full; someone who joins after the 15th starts
// counting from the next month. This is the one rule behind "Prorate on Joining" for every leave type, so the same
// joining date gives the same entitlement whichever way the type is credited.
export const PRORATION_CUTOFF_DAY = 15;

/** Index (0 = January) of the first month that counts toward proration in the joining year; 12 = none left. */
export function firstCountedMonthIndex(joiningDate: Date): number {
  return (
    joiningDate.getUTCMonth() +
    (joiningDate.getUTCDate() > PRORATION_CUTOFF_DAY ? 1 : 0)
  );
}

/** Whether a leave type prorates on joining: the checkbox, or the Prorated on Joining allocation type itself. */
export function shouldProrateOnJoining(leaveType: {
  allocationType: AllocationType;
  prorateOnJoining: boolean;
}): boolean {
  return (
    leaveType.allocationType === AllocationType.PRORATED_ON_JOINING ||
    leaveType.prorateOnJoining
  );
}

export interface BalanceRowLike {
  opening: number;
  credited: number;
  availed: number;
  encashed: number;
  adjusted: number;
}

// Single source-of-truth closing formula — `pending` is deliberately
// excluded (see schema.prisma's comment on LeaveBalance.pending).
// availed / encashed are counters of days used, so they are never below zero: a stray negative (a double release) would
// otherwise ADD days to the balance ('8.5 available of 4.5 credited').
export function recalcClosing(row: BalanceRowLike): number {
  return (
    row.opening +
    row.credited -
    Math.max(0, row.availed) -
    Math.max(0, row.encashed) +
    row.adjusted
  );
}

// Clamps how much of a closing balance rolls into next year's opening —
// never negative, never more than the leave type's carryForward.maxDays.
export function computeCarryOut(closing: number, maxDays: number): number {
  return Math.max(0, Math.min(closing, maxDays || 0));
}

// A carried-in balance expires ON `expiresOn` (computeCarriedInExpiry returns Jan 1 + N months, i.e. the first day
// the days are gone): "3 months" from Jan 1 means usable through 31 Mar, expired on 1 Apr. `asOf` is YYYY-MM-DD.
export function isCarriedInExpired(
  expiresOn: string | null | undefined,
  asOf: string,
): boolean {
  return !!expiresOn && asOf >= expiresOn;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const dayNumber = (d: string) =>
  Math.round(Date.parse(`${d}T00:00:00Z`) / DAY_MS);

/**
 * Days of approved leave taken before a carried-in balance expired. The oldest days are used first (carried-in
 * before this year's credit), so these are the days that came out of the carried-in pool. A leave that straddles the
 * expiry date counts for the share of its calendar days that fall before it.
 */
export function availedBeforeExpiry(
  leaves: { startDate: string; endDate: string; totalDays: number }[],
  expiresOn: string,
): number {
  let total = 0;
  for (const l of leaves) {
    if (l.startDate >= expiresOn) continue;
    if (l.endDate < expiresOn) {
      total += l.totalDays;
      continue;
    }
    const span = dayNumber(l.endDate) - dayNumber(l.startDate) + 1;
    const before = dayNumber(expiresOn) - dayNumber(l.startDate);
    total += l.totalDays * (before / span);
  }
  return Math.round(total * 100) / 100;
}

/**
 * Carried-in days that went unused and lapsed with the expiry date: the carried-in opening minus what leave already
 * took from it. Zero before expiry, and zero when leave had used all of it — those days were spent, not lost, so they
 * must not be charged a second time against this year's credit.
 */
export function forfeitedCarryIn(
  opening: number,
  availedBeforeExpiryDays: number,
  expired: boolean,
): number {
  if (!expired || opening <= 0) return 0;
  const used = Math.min(opening, Math.max(0, availedBeforeExpiryDays));
  return Math.round((opening - used) * 100) / 100;
}

// The first day of a leave year plus `expiryMonths`, as YYYY-MM-DD - null when the carried-in balance never expires.
// (computeCarriedInExpiry below is this for a calendar year.)
export function computeCarriedInExpiryFrom(
  yearStart: string,
  expiryMonths: number | null | undefined,
): string | null {
  if (expiryMonths === null || expiryMonths === undefined) return null;
  const d = new Date(`${yearStart}T00:00:00.000Z`);
  const whole = Math.floor(expiryMonths);
  d.setUTCMonth(d.getUTCMonth() + whole);
  // A half month is 15 days: April + 2.5 expires on 16 June, so the balance can be used up to 15 June.
  const extraDays = Math.round((expiryMonths - whole) * 30);
  if (extraDays > 0) d.setUTCDate(d.getUTCDate() + extraDays);
  return d.toISOString().slice(0, 10);
}

// Jan 1 of `rolloverYear` plus `expiryMonths`, as YYYY-MM-DD — null if the
// leave type doesn't set an expiry (carried-in balance never expires).
export function computeCarriedInExpiry(
  rolloverYear: number,
  expiryMonths: number | null | undefined,
): string | null {
  if (expiryMonths === null || expiryMonths === undefined) return null;
  const expiry = new Date(Date.UTC(rolloverYear, 0, 1));
  expiry.setUTCMonth(expiry.getUTCMonth() + expiryMonths);
  return expiry.toISOString().slice(0, 10);
}

/**
 * Whether the year-end carry-forward run applies to a leave type. Event-based leave never resets - its unused days
 * already stay available in the next year - so a carry-forward cap or expiry must not touch it.
 */
export function usesYearEndCarryForward(leaveType: {
  allocationType: AllocationType;
  carryForward: unknown;
}): boolean {
  if (leaveType.allocationType === AllocationType.EVENT_BASED) return false;
  return !!(leaveType.carryForward as { allowed?: boolean } | null)?.allowed;
}
