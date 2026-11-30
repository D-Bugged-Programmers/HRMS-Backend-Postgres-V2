// Purpose: which statutory items are switched on today, as payroll applies them: the Payroll Settings switches with the
//   statutory version in force today laid over them (a version switched off in Statutory Compliance wins).
// Responsibilities: one answer for every place that needs it - the "enabled" endpoint, and whether a profile must have a
//   UAN (PF), PRAN (NPS) or Aadhaar (PF / ESI).
// Important: read-only; days are the organization's own (its timezone).
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { applyStatutoryOverrides, type EffectiveConfigsByModule } from '../payroll/statutory-overlay';
import { todayInOrgTz } from '../common/org-date';

export interface StatutorySwitches {
  pfEnabled: boolean;
  esiEnabled: boolean;
  ptEnabled: boolean;
  lwfEnabled: boolean;
  npsEnabled: boolean;
  gratuityEnabled: boolean;
  bonusEnabled: boolean;
}

const ALL_OFF: StatutorySwitches = { pfEnabled: false, esiEnabled: false, ptEnabled: false, lwfEnabled: false, npsEnabled: false, gratuityEnabled: false, bonusEnabled: false };

export async function statutorySwitchesToday(
  db: Pick<ExtendedPrismaClient, 'payrollSettings' | 'statutoryConfigVersion' | 'organization'>,
  organizationId: string,
): Promise<StatutorySwitches> {
  const org = await db.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } });
  const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
  const [settings, versions] = await Promise.all([
    db.payrollSettings.findFirst({ where: { organizationId } }),
    db.statutoryConfigVersion.findMany({
      where: { organizationId, effectiveFrom: { lte: today }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }] },
      orderBy: { effectiveFrom: 'desc' },
      select: { module: true, config: true, isEnabled: true },
    }),
  ]);
  if (!settings) return ALL_OFF;
  const configs: EffectiveConfigsByModule = {};
  for (const v of versions) if (!configs[v.module]) configs[v.module] = { config: v.config, isEnabled: v.isEnabled };
  const r = applyStatutoryOverrides(settings, configs);
  return {
    pfEnabled: r.pfEnabled,
    esiEnabled: r.esiEnabled,
    ptEnabled: r.ptEnabled,
    lwfEnabled: r.lwfEnabled,
    npsEnabled: r.npsEnabled,
    gratuityEnabled: r.gratuityEnabled,
    bonusEnabled: r.bonusEnabled,
  };
}
