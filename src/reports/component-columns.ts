// Purpose: the company's switched-on salary components as report columns.
// Responsibilities: lists them, adds up one payroll run's amount for a code, and appends them to a report as extra columns.
// Important: extra columns are optional - left out of the file unless picked, so bank and statutory layouts stay as they are.
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import type { ReportColumn } from './report-export';

export interface EnabledComponent {
  code: string;
  type: string;
  isEmployerContribution: boolean;
}

export const enabledComponents = (prisma: ExtendedPrismaClient, organizationId: string): Promise<EnabledComponent[]> =>
  prisma.salaryComponent.findMany({
    where: { organizationId, isActive: true },
    select: { code: true, type: true, isEmployerContribution: true },
    orderBy: [{ type: 'asc' }, { code: 'asc' }],
  });

type RunLines = { earnings?: unknown; deductions?: unknown; employerContributions?: unknown };

// Every line of the run with this code, wherever it sits on the payslip.
export const componentAmount = (run: RunLines, code: string): number =>
  [run.earnings, run.deductions, run.employerContributions]
    .flatMap((lines) => (Array.isArray(lines) ? (lines as { code: string; amount?: number }[]) : []))
    .filter((l) => l.code === code)
    .reduce((sum, l) => sum + (l.amount ?? 0), 0);

// `runs` must be in the same order as the report's rows (one run per row).
export function withComponentColumns<T extends { columns: ReportColumn[]; rows: Record<string, unknown>[] }>(
  report: T,
  runs: RunLines[],
  components: EnabledComponent[],
): T {
  return {
    ...report,
    columns: [...report.columns, ...components.map((c) => ({ header: c.code, key: `c_${c.code}`, width: 16, optional: true }))],
    rows: report.rows.map((row, i) => ({
      ...row,
      ...Object.fromEntries(components.map((c) => [`c_${c.code}`, componentAmount(runs[i], c.code)])),
    })),
  };
}
