// Purpose: One rule for every write that changes the inputs of a payroll month (leave, overtime, attendance).
// A run that is LOCKED or PAID has already charged loans/encashments and been paid on - changing its inputs would
// leave the payslip silently disagreeing with the records, so an Admin must unlock it first. A VERIFIED or
// APPROVED run has been signed off on figures that the change would invalidate, and calculate()/adjust() won't
// touch an APPROVED run, so it is sent back to CALCULATED where it must be recalculated and re-approved.
import { BadRequestException } from '@nestjs/common';
import { PayrollRunStatus, type Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, 'payrollRun'>;
export interface PayrollMonth {
  month: number;
  year: number;
}

// Every distinct (month, year) between two YYYY-MM-DD dates, inclusive.
export function monthsBetween(
  startDate: string,
  endDate: string,
): PayrollMonth[] {
  const months: PayrollMonth[] = [];
  let year = Number(startDate.slice(0, 4));
  let month = Number(startDate.slice(5, 7));
  const endYear = Number(endDate.slice(0, 4));
  const endMonth = Number(endDate.slice(5, 7));
  while (year < endYear || (year === endYear && month <= endMonth)) {
    months.push({ month, year });
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}

// The days a payroll run paid as present because they had not happened yet: a month locked / paid before it ended.
// They stay open for attendance and leave after the lock - anything then missed or taken unpaid is deducted as LOP in
// the next month's payroll (PayrollService.priorMonthAssumedLop).
export function paidAheadDates(run: { attendanceSummary?: unknown } | null | undefined): Set<string> {
  const dates = (run?.attendanceSummary as { assumedPresentDates?: unknown } | null | undefined)?.assumedPresentDates;
  return new Set(Array.isArray(dates) ? (dates as string[]) : []);
}

function datesBetween(startDate: string, endDate: string): string[] {
  const out: string[] = [];
  const d = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  while (d <= end && out.length < 400) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// `range`: the exact days being changed. A locked / paid month then refuses only when one of them was already paid for
// as it happened; days the run paid ahead of time (see paidAheadDates) stay open. Without it the whole month is closed.
export async function assertPayrollMonthsUnlocked(
  db: Db,
  organizationId: string,
  employeeId: string,
  months: PayrollMonth[],
  what: string,
  range?: { startDate: string; endDate: string },
): Promise<void> {
  if (months.length === 0) return;
  const lockedRuns = await db.payrollRun.findMany({
    where: {
      organizationId,
      employeeId,
      isFinalSettlement: false,
      runSequence: 0,
      status: { in: [PayrollRunStatus.LOCKED, PayrollRunStatus.PAID] },
      OR: months,
    },
    select: { month: true, year: true, status: true, attendanceSummary: true },
  });
  const days = range ? datesBetween(range.startDate, range.endDate) : null;
  const locked = lockedRuns.find((run) => {
    if (!days) return true;
    const ahead = paidAheadDates(run);
    const prefix = `${run.year}-${String(run.month).padStart(2, '0')}-`;
    return days.some((d) => d.startsWith(prefix) && !ahead.has(d));
  });
  if (locked) {
    throw new BadRequestException(
      `This ${what} falls within the ${locked.month}/${locked.year} payroll period, which is already ${locked.status.toLowerCase()}. Ask an Admin to unlock that payroll run first.`,
    );
  }
}

// A write changed the inputs (attendance, leave, overtime) of these months. A run that has been calculated no longer
// matches the records, so it is marked as outdated (inputsChangedAt) and can only be verified, approved or locked after
// it is recalculated; a VERIFIED or APPROVED run is also sent back to CALCULATED, because calculate()/adjust() won't
// touch an APPROVED run. Locked/paid runs are refused earlier by assertPayrollMonthsUnlocked and never reach here.
export async function markPayrollInputsChanged(
  db: Db,
  organizationId: string,
  employeeId: string,
  months: PayrollMonth[],
): Promise<number> {
  if (months.length === 0) return 0;
  const { count } = await db.payrollRun.updateMany({
    where: {
      organizationId,
      employeeId,
      isFinalSettlement: false,
      runSequence: 0,
      // Figures uploaded from a sheet do not depend on records, so a change to them never makes the run outdated.
      importedAt: null,
      status: {
        in: [
          PayrollRunStatus.CALCULATED,
          PayrollRunStatus.VERIFIED,
          PayrollRunStatus.APPROVED,
        ],
      },
      OR: months,
    },
    data: {
      status: PayrollRunStatus.CALCULATED,
      inputsChangedAt: new Date(),
    },
  });
  return count;
}

// A performance input that scales variable pay (an employee's rating payout %, or the company / department achievement %)
// changed for this financial year: every run already calculated (not yet locked) for it was worked out with the old
// figure, so it is marked out of date and has to be recalculated before it can be signed off. Locked / paid runs are
// untouched (their variable pay was settled with the figure then in force).
export async function markPayrollStaleForFinancialYear(
  db: Db,
  organizationId: string,
  financialYear: string,
  scope: { employeeId?: string; departmentId?: string | null } = {},
): Promise<number> {
  const { count } = await db.payrollRun.updateMany({
    where: {
      organizationId,
      financialYear,
      isFinalSettlement: false,
      runSequence: 0,
      // Figures uploaded from a sheet do not depend on records, so a change to them never makes the run outdated.
      importedAt: null,
      status: {
        in: [
          PayrollRunStatus.CALCULATED,
          PayrollRunStatus.VERIFIED,
          PayrollRunStatus.APPROVED,
        ],
      },
      ...(scope.employeeId ? { employeeId: scope.employeeId } : {}),
      ...(scope.departmentId ? { employee: { departmentId: scope.departmentId } } : {}),
    },
    data: { status: PayrollRunStatus.CALCULATED, inputsChangedAt: new Date() },
  });
  return count;
}

// Something that feeds pay changed outside attendance (salary structure, a loan, a reimbursement, an encashment, the
// employee's statutory details, tax declaration, or the company's statutory / rounding settings): every regular run
// already calculated but not locked is marked out of date (inputsChangedAt) and sent back to CALCULATED, so it has to be
// recalculated before it can be verified, approved or locked. Locked / paid runs are never touched. Scope: one person,
// or everyone; months from `from` on (default: every open month).
export async function markOpenPayrollStale(
  db: Db,
  organizationId: string,
  scope: { employeeId?: string } = {},
  from?: PayrollMonth,
): Promise<number> {
  const { count } = await db.payrollRun.updateMany({
    where: {
      organizationId,
      ...(scope.employeeId ? { employeeId: scope.employeeId } : {}),
      isFinalSettlement: false,
      runSequence: 0,
      // Figures uploaded from a sheet do not depend on records, so a change to them never makes the run outdated.
      importedAt: null,
      status: { in: [PayrollRunStatus.CALCULATED, PayrollRunStatus.VERIFIED, PayrollRunStatus.APPROVED] },
      ...(from ? { OR: [{ year: { gt: from.year } }, { year: from.year, month: { gte: from.month } }] } : {}),
    },
    data: { status: PayrollRunStatus.CALCULATED, inputsChangedAt: new Date() },
  });
  return count;
}

// "YYYY-MM-DD" (or a Date) -> its payroll month.
export const payrollMonthOf = (date: string | Date): PayrollMonth => {
  const d = typeof date === 'string' ? date.slice(0, 10) : date.toISOString().slice(0, 10);
  return { year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)) };
};
