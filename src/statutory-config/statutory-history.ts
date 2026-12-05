// Purpose: the dated revisions of the national / Maharashtra statutory rules, with the dates they really took effect.
// Responsibilities: new organizations are seeded with these; older organizations can add the ones from before their first
//   saved version (StatutoryConfigService.addHistory). The last entry of each module is the current default.
// Important: only dates that could be confirmed are listed. LWF, the payroll calendar and rounding have none.
import { StatutoryModule } from '@prisma/client';
import { SEED_DEFAULTS } from './statutory-config-validation';

export interface StatutoryRevision {
  effectiveFrom: string;
  config: Record<string, unknown>;
  notes: string;
}

const now = (module: StatutoryModule) => SEED_DEFAULTS[module].config as Record<string, unknown>;
const revision = (module: StatutoryModule, effectiveFrom: string, notes: string, changed: object = {}): StatutoryRevision => ({
  effectiveFrom,
  notes,
  config: { ...now(module), ...changed },
});

// Which Payroll Settings switch payroll falls back to for a date that has no version.
export const SETTINGS_SWITCH = {
  PF: 'pfEnabled',
  ESI: 'esiEnabled',
  PT: 'ptEnabled',
  GRATUITY: 'gratuityEnabled',
  BONUS: 'bonusEnabled',
  NPS: 'npsEnabled',
} as const;

// Oldest first.
export const STATUTORY_HISTORY: Partial<Record<StatutoryModule, StatutoryRevision[]>> = {
  PF: [
    revision('PF', '2014-09-01', 'Wage ceiling 15,000. Admin charge shown is the current rate.', { wageCeiling: 15000, edliMaxAmount: 75, applyFiftyPercentRule: false }),
    revision('PF', '2025-11-21', 'Labour Codes: 50% wages rule.', { wageCeiling: 15000, edliMaxAmount: 75 }),
    revision('PF', '2026-09-17', 'Wage ceiling raised to 25,000.'),
  ],
  ESI: [
    revision('ESI', '2017-01-01', 'Wage ceiling 21,000. Check the daily and disability limits for this period.', { employeeRate: 1.75, employerRate: 4.75, applyFiftyPercentRule: false }),
    revision('ESI', '2019-07-01', 'Contribution rates reduced to 0.75% and 3.25%.', { applyFiftyPercentRule: false }),
    revision('ESI', '2025-11-21', 'Labour Codes: 50% wages rule.'),
  ],
  PT: [revision('PT', '2023-04-01', "Maharashtra: women's exemption up to 25,000 a month.")],
  GRATUITY: [
    revision('GRATUITY', '2018-03-29', 'Gratuity limit raised to 20 lakh.', { applyFiftyPercentRule: false }),
    revision('GRATUITY', '2025-11-21', 'Labour Codes: 50% wages rule.'),
  ],
  BONUS: [revision('BONUS', '2014-04-01', 'Eligibility 21,000, calculation ceiling 7,000.')],
  NPS: [revision('NPS', '2025-04-01', "Employer's deductible share is 14%.")],
};
