// Purpose: turning one row of a past month's salary sheet into payslip lines. Pure, so it can be tested on its own.
// Important: the sheet's amounts are kept exactly; only the employer's PF and ESI shares (which the sheet does not have)
//   are worked out, from the company's rates.
import type { PayrollHistoryRowDto } from './dto/payroll-history.dto';
import { SALARY_COMPONENT_CODES as CODES } from '../common/reserved-codes';
import { EPS_PENSION_AGE } from './formula-context';

type Line = { code: string; name: string; amount: number };

const EARNINGS: [keyof PayrollHistoryRowDto, string, string][] = [
  ['basic', CODES.BASIC, 'Basic Salary'],
  ['hra', CODES.HRA, 'House Rent Allowance'],
  ['otherAllowance', 'OTHER_ALLOWANCE', 'Other Allowance'],
  ['basicArrear', 'BASIC_ARREAR', 'Basic Pay Arrears'],
  ['hraArrear', 'HRA_ARREAR', 'House Rent Allowance Arrears'],
  ['otherArrear', 'OTHER_ALLOWANCE_ARREAR', 'Other Allowance Arrears'],
  ['overtime', 'OVERTIME_PAY', 'Overtime Pay'],
  ['arrears', 'ARREARS', 'Arrears'],
];

const DEDUCTIONS: [keyof PayrollHistoryRowDto, string, string][] = [
  ['loan', 'LOAN_EMI', 'Loan Deduction'],
  ['pf', CODES.PF, 'Provident Fund'],
  ['pt', CODES.PT, 'Professional Tax'],
  ['esic', CODES.ESI, 'ESI'],
  ['lwf', CODES.LWF, 'Labour Welfare Fund'],
  ['tds', CODES.INCOME_TAX, 'Income Tax (TDS)'],
];

const EPS_RATE = 0.0833;
const EPS_WAGE_CEILING = 15000;
// Rounding of a sheet's own totals may differ by a rupee.
const TOLERANCE = 1;

export interface HistoryRates {
  pfEmployeeRate: number;
  pfEmployerRate: number;
  esiEmployeeRate: number;
  esiEmployerRate: number;
}

const money = (n: number) => Math.round(n * 100) / 100;
const total = (lines: { amount: number }[]) => money(lines.reduce((s, l) => s + l.amount, 0));

/** Why the row cannot be taken, or null. */
export function historyRowProblem(row: PayrollHistoryRowDto, daysInMonth: number): string | null {
  if (row.workingDays > daysInMonth) return `Working days cannot be more than ${daysInMonth}.`;
  const gross = total(EARNINGS.map(([key]) => ({ amount: Number(row[key]) })));
  if (Math.abs(gross - row.totalGross) > TOLERANCE) return `Earnings add up to ${gross}, but Total Gross is ${row.totalGross}.`;
  const deductions = total(DEDUCTIONS.map(([key]) => ({ amount: Number(row[key]) })));
  if (Math.abs(deductions - row.totalDeduction) > TOLERANCE) return `Deductions add up to ${deductions}, but Total Deduction is ${row.totalDeduction}.`;
  if (Math.abs(row.totalGross - row.totalDeduction - row.netPay) > TOLERANCE) return 'Net Pay is not Total Gross minus Total Deduction.';
  if (row.totalGross <= 0) return 'Total Gross is zero.';
  if (row.netPay < 0) return 'Net Pay is negative.';
  return null;
}

/** The payslip's lines. `names` renames a line to what the company calls that component; `age` is on the month's end. */
export function historyLines(row: PayrollHistoryRowDto, rates: HistoryRates, age: number | null, names: Map<string, string> = new Map()) {
  const pick = (defs: [keyof PayrollHistoryRowDto, string, string][]): Line[] =>
    defs.filter(([key]) => Number(row[key]) !== 0).map(([key, code, name]) => ({ code, name: names.get(code) ?? name, amount: Number(row[key]) }));
  const earnings = pick(EARNINGS).map((l) => ({ ...l, taxable: true }));
  const deductions = pick(DEDUCTIONS);

  const employer: (Line & { wages: number; breakup?: { eps: number; epf: number } })[] = [];
  if (row.pf > 0 && rates.pfEmployeeRate > 0) {
    const wages = Math.round(row.pf / (rates.pfEmployeeRate / 100));
    const amount = Math.round((wages * rates.pfEmployerRate) / 100);
    const eps = age !== null && age >= EPS_PENSION_AGE ? 0 : Math.min(amount, Math.round(Math.min(wages, EPS_WAGE_CEILING) * EPS_RATE));
    employer.push({ code: CODES.PF_EMPLOYER, name: 'Employer PF', amount, wages, breakup: { eps, epf: amount - eps } });
  }
  if (row.esic > 0 && rates.esiEmployeeRate > 0) {
    // ESI is rounded up, so the wages are the gross when the gross explains the deduction.
    const onGross = Math.abs(Math.ceil((row.totalGross * rates.esiEmployeeRate) / 100) - row.esic) <= TOLERANCE;
    const wages = onGross ? row.totalGross : Math.round(row.esic / (rates.esiEmployeeRate / 100));
    employer.push({ code: CODES.ESI_EMPLOYER, name: 'Employer ESI', amount: Math.ceil((wages * rates.esiEmployerRate) / 100 - 1e-9), wages });
  }

  return {
    earnings,
    deductions,
    employerContributions: employer,
    grossSalary: money(row.totalGross),
    totalDeductions: money(row.totalDeduction),
    totalEmployerContributions: total(employer),
    netPay: money(row.netPay),
  };
}

/** The sheet's own amounts, by field (what the upload would save). */
export function historyValues(row: PayrollHistoryRowDto): Record<string, number> {
  const out: Record<string, number> = {
    workingDays: row.workingDays,
    lopDays: row.lopDays,
    arrearDays: row.arrearDays,
    totalGross: row.totalGross,
    totalDeduction: row.totalDeduction,
    netPay: row.netPay,
  };
  for (const [key] of [...EARNINGS, ...DEDUCTIONS]) out[key] = Number(row[key]) || 0;
  return out;
}

/** The same fields as they stand on the payroll an upload would replace, so the preview can show what changes. */
export function previousHistoryValues(run: {
  earnings: unknown;
  deductions: unknown;
  attendanceSummary: unknown;
  grossSalary: unknown;
  totalDeductions: unknown;
  netPay: unknown;
}): Record<string, number> {
  const amountOf = (lines: unknown, code: string) =>
    Number(((lines ?? []) as { code: string; amount: number }[]).find((l) => l.code === code)?.amount) || 0;
  const att = (run.attendanceSummary ?? {}) as Record<string, unknown>;
  const out: Record<string, number> = {
    workingDays: Number(att.payableDays) || 0,
    lopDays: Number(att.lopDays) || 0,
    arrearDays: Number(att.arrearDays) || 0,
    totalGross: Number(run.grossSalary) || 0,
    totalDeduction: Number(run.totalDeductions) || 0,
    netPay: Number(run.netPay) || 0,
  };
  for (const [key, code] of EARNINGS.map(([k, c]) => [k, c] as const)) out[key] = amountOf(run.earnings, code);
  for (const [key, code] of DEDUCTIONS.map(([k, c]) => [k, c] as const)) out[key] = amountOf(run.deductions, code);
  return out;
}
