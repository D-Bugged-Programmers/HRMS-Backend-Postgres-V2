// Purpose: EPFO's monthly minimum for the administration charge (A/c 02): it is charged per establishment, not per member.
// Responsibilities: works out how much to add to the per-employee charges so the month's total reaches the minimum.
// Important: Rs 500 where anyone contributed, Rs 75 where PF is on but nobody did. A 0% administration rate means no minimum.
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { SALARY_COMPONENT_CODES } from '../common/reserved-codes';

export const EPF_ADMIN_MINIMUM = 500;
export const EPF_ADMIN_MINIMUM_NO_CONTRIBUTOR = 75;

type Run = { deductions: unknown; employerContributions: unknown };
const linesOf = (v: unknown) => (v ?? []) as { code: string; amount: number }[];

export function epfAdminTopUp(runs: Run[], pf: { enabled: boolean; adminRate: number }): number {
  if (runs.length === 0 || pf.adminRate === 0) return 0;
  const pfLines = runs.flatMap((r) => [
    ...linesOf(r.deductions).filter((l) => l.code === SALARY_COMPONENT_CODES.PF),
    ...linesOf(r.employerContributions).filter((l) => l.code === SALARY_COMPONENT_CODES.PF_EMPLOYER),
  ]);
  if (pfLines.length === 0 && !pf.enabled) return 0;
  const charged = runs.reduce(
    (s, r) => s + linesOf(r.employerContributions).filter((l) => l.code === 'EPF_ADMIN_EMPLOYER').reduce((t, l) => t + l.amount, 0),
    0,
  );
  const minimum = pfLines.some((l) => l.amount > 0) ? EPF_ADMIN_MINIMUM : EPF_ADMIN_MINIMUM_NO_CONTRIBUTOR;
  return Math.max(0, minimum - charged);
}

// The PF rule in force at the end of the month: the statutory version, else the Payroll Settings.
export async function pfAdminRule(
  db: Pick<ExtendedPrismaClient, 'statutoryConfigVersion' | 'payrollSettings'>,
  organizationId: string,
  month: number,
  year: number,
): Promise<{ enabled: boolean; adminRate: number }> {
  const asOf = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const [version, settings] = await Promise.all([
    db.statutoryConfigVersion.findFirst({
      where: { organizationId, module: 'PF', effectiveFrom: { lte: asOf } },
      orderBy: { effectiveFrom: 'desc' },
    }),
    db.payrollSettings.findFirst({ where: { organizationId } }),
  ]);
  const rate = (version?.config as { adminChargeRate?: number } | null | undefined)?.adminChargeRate;
  return {
    enabled: version?.isEnabled ?? settings?.pfEnabled ?? false,
    adminRate: rate ?? 0.5,
  };
}
