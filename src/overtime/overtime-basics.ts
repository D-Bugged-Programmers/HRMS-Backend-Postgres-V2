// Purpose: each person's estimated monthly Basic, for overtime pay estimates (report, table and pay summary).
// Source: the salary structure (fixed, or a percentage of CTC or of another fixed component), else the largest Basic on
//   their last three payroll runs. An estimate only - payroll is the source of truth. People with no figure are left out.
import { PayrollRunStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { estimateMonthlyBasic } from './basic-estimate';
import { resolveCurrentRows } from '../employee-salary-components/salary-structure-math';

// The company's overtime rate basis (Payroll Settings): the full-month total of the earning components it picked
// (Basic by default), divided by the hours per month for an hour and by the days per month for a day of pay.
export interface OvertimeRateSettings { components: string[]; hoursPerMonth: number; daysPerMonth: number }
export const DEFAULT_OVERTIME_RATE: OvertimeRateSettings = { components: ['BASIC'], hoursPerMonth: 208, daysPerMonth: 30 };

export async function loadOvertimeRateSettings(
  db: Pick<Prisma.TransactionClient, 'payrollSettings'>,
  organizationId: string,
): Promise<OvertimeRateSettings> {
  const s = await db.payrollSettings.findFirst({
    where: { organizationId },
    select: { overtimeRateComponents: true, overtimeHoursPerMonth: true, overtimeDaysPerMonth: true },
  });
  return {
    components: s?.overtimeRateComponents?.length ? s.overtimeRateComponents : ['BASIC'],
    hoursPerMonth: s?.overtimeHoursPerMonth && s.overtimeHoursPerMonth > 0 ? s.overtimeHoursPerMonth : 208,
    daysPerMonth: s?.overtimeDaysPerMonth && s.overtimeDaysPerMonth > 0 ? s.overtimeDaysPerMonth : 30,
  };
}

// Each person's monthly overtime rate base: the full-month total of the components the company counts (Basic by default).
export async function loadMonthlyBasics(
  db: Pick<Prisma.TransactionClient, 'employeeSalaryComponent' | 'payrollRun'>,
  employeeIds: string[],
  asOfDate: string,
  organizationId: string,
  rateComponents: string[] = ['BASIC'],
): Promise<Map<string, number>> {
  const basics = new Map<string, number>();
  const approvedIds = employeeIds;
  const to = asOfDate;
  if (approvedIds.length) {
    const [structureRows, runs] = await Promise.all([
      db.employeeSalaryComponent.findMany({
        where: {
          organizationId,
          employeeId: { in: approvedIds },
          isEnabled: true,
        },
      }),
      db.payrollRun.findMany({
        where: {
          organizationId,
          employeeId: { in: approvedIds },
          isFinalSettlement: false,
          runSequence: 0,
          status: { not: PayrollRunStatus.DRAFT },
        },
        orderBy: [{ year: 'desc' }, { month: 'desc' }],
        select: { employeeId: true, earnings: true, ctcMonthly: true },
        take: approvedIds.length * 3,
      }),
    ]);
    const rowsBy = new Map<string, typeof structureRows>();
    for (const r of structureRows) {
      rowsBy.set(r.employeeId, [...(rowsBy.get(r.employeeId) ?? []), r]);
    }
    // The latest run's monthly CTC, for a Basic set as a percentage of CTC.
    const ctcBy = new Map<string, number>();
    for (const run of runs) {
      if (!ctcBy.has(run.employeeId) && run.ctcMonthly > 0) {
        ctcBy.set(run.employeeId, run.ctcMonthly);
      }
    }
    const lastRunAmounts = (code: string) => {
      const out = new Map<string, number[]>();
      for (const run of runs) {
        const list = out.get(run.employeeId) ?? [];
        if (list.length >= 3) continue;
        const entry = (
          (run.earnings ?? []) as unknown as { code: string; amount: number }[]
        ).find((e) => e.code === code);
        list.push(Number(entry?.amount) || 0);
        out.set(run.employeeId, list);
      }
      return out;
    };
    const codes = rateComponents.length ? rateComponents : ['BASIC'];
    const runAmounts = new Map(codes.map((code) => [code, lastRunAmounts(code)]));
    for (const id of approvedIds) {
      const rows = resolveCurrentRows(rowsBy.get(id) ?? [], to);
      let total = 0;
      let found = false;
      for (const code of codes) {
        const amount = estimateMonthlyBasic({
          rows,
          ctcMonthly: ctcBy.get(id) ?? null,
          lastRunBasics: runAmounts.get(code)?.get(id) ?? [],
          code,
        });
        if (amount !== null) { total += amount; found = true; }
      }
      if (found) basics.set(id, total);
    }
  }
  return basics;
}

// Pay for one overtime record, with the same maths as the standard Overtime Pay formula: hours x multiplier x (base /
// hours per month), plus pay days x (base / days per month), base being Basic or Basic + DA (loadMonthlyBasics). Work
// compensated with comp-off is not paid by the hour.
export function estimateOvertimeAmount(
  r: {
    hours: number;
    rateMultiplier: number;
    compensationKey?: string | null;
    payDays?: number | null;
    // The person's rule set pays this much per hour: hours x multiplier x this, instead of the salary-based rate.
    fixedHourlyAmount?: number | null;
    // Paid exactly as is, without the multiplier (a rule set paying a flat amount per hour).
    fixedIsFlat?: boolean;
  },
  basic: number,
  rate: OvertimeRateSettings = DEFAULT_OVERTIME_RATE,
): number {
  const paidHours = r.compensationKey ? 0 : r.hours * (r.fixedHourlyAmount && r.fixedIsFlat ? 1 : r.rateMultiplier);
  const hourly = r.fixedHourlyAmount ? r.fixedHourlyAmount : basic / rate.hoursPerMonth;
  return (
    Math.round(
      (paidHours * hourly + (r.payDays ?? 0) * (basic / rate.daysPerMonth)) * 100,
    ) / 100
  );
}
