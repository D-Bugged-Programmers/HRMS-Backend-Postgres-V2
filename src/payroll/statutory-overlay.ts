import { PayrollSettings, StatutoryModule } from '@prisma/client';
import { effectiveBonusCeiling } from './statutory-bonus';

/**
 * Overlays the Statutory Compliance Center's effective-for-this-period
 * versions onto the flat PayrollSettings row, module by module — ported
 * verbatim from payrollEngine.js's applyStatutoryOverrides. A module with
 * no version yet keeps its existing PayrollSettings value untouched, so
 * rollout is behaviorally invisible until someone actually adds a version.
 */

export interface PtSlab {
  upTo: number | null;
  amount: number;
  // Optional different amount charged in February only (e.g. Maharashtra/Karnataka ₹300 vs ₹200).
  februaryAmount?: number;
}

// A state's own Professional Tax ladder — replaces the org-wide slabs for employees whose work location is in
// that state; `womenSlabs` (when set) applies to women instead of `slabs`.
export interface PtStateRate {
  state: string;
  slabs: PtSlab[];
  womenSlabs?: PtSlab[];
}

// A state's own Labour Welfare Fund rate — overrides the org-wide default for employees whose work location is
// in that state.
export interface LwfStateRate {
  state: string;
  employeeAmount: number;
  employerAmount: number;
  months: number[];
}

export interface EffectiveModuleConfig {
  config: unknown;
  isEnabled: boolean;
}

export type EffectiveConfigsByModule = Partial<
  Record<StatutoryModule, EffectiveModuleConfig | null>
>;

export interface OverlaidSettings {
  // Overtime rate basis (Payroll Settings > Overtime), read by the formula context.
  overtimeRateComponents?: string[];
  overtimeHoursPerMonth?: number;
  overtimeDaysPerMonth?: number;
  financialYearStartMonth: number;
  processingDay: number;
  paymentDay: number;
  roundingRule: string;
  roundingDecimals: number;

  pfEnabled: boolean;
  esiEnabled: boolean;
  ptEnabled: boolean;
  lwfEnabled: boolean;
  npsEnabled: boolean;
  gratuityEnabled: boolean;
  bonusEnabled: boolean;
  incomeTaxEnabled: boolean;

  pfEmployeeRate: number;
  pfEmployerRate: number;
  pfWageCeiling: number;
  esiEmployeeRate: number;
  esiEmployerRate: number;
  esiWageCeiling: number;
  /** ESI: an average daily wage up to this pays no employee share (the employer still pays). Unset = Rs 176. */
  esiDailyWageExemption?: number;
  /** ESI wage ceiling for a person with a disability. Unset = Rs 25,000. */
  esiDisabledWageCeiling?: number;
  /** Labour Codes: the allowances left out of the ESI wages count only up to 50% of total pay; the rest is added back. */
  esiUseWagesRule?: boolean;
  ptSlabs: PtSlab[];
  // Women's ladder for the org-wide default (undefined = women follow ptSlabs).
  ptWomenSlabs?: PtSlab[];
  ptStateRates: PtStateRate[];

  lwfEmployeeAmount: number;
  lwfEmployerAmount: number;
  // Defaults to [6, 12] (the original release's hardcoded LWF_MONTHS fallback)
  // when no LWF StatutoryConfigVersion exists yet — not a PayrollSettings
  // column, this fallback lives here.
  lwfMonths: number[];
  // Empty unless the org has configured state-wise rates; see resolveLwfRate() in formula-context.ts.
  lwfStateRates: LwfStateRate[];

  npsEmployerRate: number;
  /** NPS: the employee's own contribution, % of the NPS wages. Unset / 0 = none unless the employee has their own rate. */
  npsEmployeeRate?: number;
  gratuityRate: number;

  // Labour Codes "50% wages" rule (in force 21-Nov-2025): where enabled on the module's version, the PF /
  // gratuity wage base is at least 50% of gross earnings. Off by default — opt-in per module.
  pfUseWagesRule: boolean;
  // Arrears of Basic/DA attract PF in the month they are paid: when on, the ARREARS line is added to the PF wage base.
  pfIncludeArrears: boolean;
  // Employee and employer PF (and EDLI / admin charges) on actual PF wages instead of wages capped at the ceiling, as the
  // scheme allows by joint option. The EPS (pension) share stays limited to the ceiling.
  pfOnActualWages: boolean;
  gratuityUseWagesRule: boolean;
  // Employer-only PF costs on top of the 12%: EDLI and administration charges, % of PF wages.
  pfEdliRate: number;
  pfAdminRate: number;
  // EDLI is capped at a fixed monthly amount (₹75 today), independent of the PF wage ceiling.
  pfEdliMax: number;
  // Employer PF split: the EPS (pension) share of the employer's 12%, on wages up to the ceiling.
  pfEpsRate: number;

  // Payment of Bonus Act: rate %, eligibility ceiling (Basic + DA) and calculation ceiling.
  bonusRate: number;
  bonusEligibilityCeiling: number;
  bonusCalcCeiling: number;

  // Not a PayrollSettings column — only ever set when a payroll_calendar
  // version exists, carried through for parity with the original release.
  payrollFrequency?: string;
}

const DEFAULT_LWF_MONTHS = [6, 12];

export function applyStatutoryOverrides(
  settings: PayrollSettings,
  effectiveConfigs: EffectiveConfigsByModule,
): OverlaidSettings {
  const resolved: OverlaidSettings = {
    overtimeRateComponents: settings.overtimeRateComponents?.length ? settings.overtimeRateComponents : ['BASIC'],
    overtimeHoursPerMonth: settings.overtimeHoursPerMonth ?? 208,
    overtimeDaysPerMonth: settings.overtimeDaysPerMonth ?? 30,
    financialYearStartMonth: settings.financialYearStartMonth,
    processingDay: settings.processingDay,
    paymentDay: settings.paymentDay,
    roundingRule: settings.roundingRule,
    roundingDecimals: settings.roundingDecimals,
    pfEnabled: settings.pfEnabled,
    esiEnabled: settings.esiEnabled,
    ptEnabled: settings.ptEnabled,
    lwfEnabled: settings.lwfEnabled,
    npsEnabled: settings.npsEnabled,
    gratuityEnabled: settings.gratuityEnabled,
    bonusEnabled: settings.bonusEnabled,
    incomeTaxEnabled: settings.incomeTaxEnabled,
    pfEmployeeRate: settings.pfEmployeeRate,
    pfEmployerRate: settings.pfEmployerRate,
    pfWageCeiling: settings.pfWageCeiling,
    esiEmployeeRate: settings.esiEmployeeRate,
    esiEmployerRate: settings.esiEmployerRate,
    esiWageCeiling: settings.esiWageCeiling,
    ptSlabs: settings.ptSlabs as unknown as PtSlab[],
    ptStateRates: [],
    lwfEmployeeAmount: settings.lwfEmployeeAmount,
    lwfEmployerAmount: settings.lwfEmployerAmount,
    lwfMonths: DEFAULT_LWF_MONTHS,
    lwfStateRates: [],
    npsEmployerRate: settings.npsEmployerRate,
    gratuityRate: settings.gratuityRate,
    pfUseWagesRule: false,
    pfIncludeArrears: false,
    pfOnActualWages: false,
    gratuityUseWagesRule: false,
    pfEdliRate: 0.5,
    pfAdminRate: 0.5,
    pfEdliMax: 75,
    pfEpsRate: 8.33,
    bonusRate: 8.33,
    bonusEligibilityCeiling: 21000,
    bonusCalcCeiling: 7000,
  };

  const pf = effectiveConfigs.PF;
  if (pf) {
    const c = pf.config as {
      employeeRate: number;
      employerRate: number;
      wageCeiling: number;
      applyFiftyPercentRule?: boolean;
      includeArrearsInWages?: boolean;
      contributeOnActualWages?: boolean;
      edliRate?: number;
      adminChargeRate?: number;
      epsRate?: number;
      edliMaxAmount?: number;
    };
    resolved.pfUseWagesRule = c.applyFiftyPercentRule === true;
    resolved.pfIncludeArrears = c.includeArrearsInWages === true;
    resolved.pfOnActualWages = c.contributeOnActualWages === true;
    resolved.pfEdliRate = c.edliRate ?? resolved.pfEdliRate;
    resolved.pfAdminRate = c.adminChargeRate ?? resolved.pfAdminRate;
    resolved.pfEpsRate = c.epsRate ?? resolved.pfEpsRate;
    resolved.pfEmployeeRate = c.employeeRate;
    resolved.pfEmployerRate = c.employerRate;
    resolved.pfWageCeiling = c.wageCeiling;
    // The EDLI cap is the EDLI rate on the wage ceiling, so a version that raised the ceiling without storing a cap
    // (₹25,000 from 17-Sep-2026) is capped at ₹125, not the old ₹75.
    resolved.pfEdliMax =
      c.edliMaxAmount ??
      Math.round((resolved.pfEdliRate * resolved.pfWageCeiling) / 100);
    resolved.pfEnabled = pf.isEnabled;
  }

  const esi = effectiveConfigs.ESI;
  if (esi) {
    const c = esi.config as {
      employeeRate: number;
      employerRate: number;
      wageCeiling: number;
      dailyWageExemption?: number;
      disabledWageCeiling?: number;
      applyFiftyPercentRule?: boolean;
    };
    resolved.esiDisabledWageCeiling =
      typeof c.disabledWageCeiling === 'number' ? c.disabledWageCeiling : undefined;
    resolved.esiUseWagesRule = c.applyFiftyPercentRule === true;
    resolved.esiDailyWageExemption =
      typeof c.dailyWageExemption === 'number' ? c.dailyWageExemption : undefined;
    resolved.esiEmployeeRate = c.employeeRate;
    resolved.esiEmployerRate = c.employerRate;
    resolved.esiWageCeiling = c.wageCeiling;
    resolved.esiEnabled = esi.isEnabled;
  }

  const pt = effectiveConfigs.PT;
  if (pt) {
    const c = pt.config as {
      slabs: PtSlab[];
      womenSlabs?: PtSlab[];
      stateRates?: PtStateRate[];
    };
    resolved.ptSlabs = c.slabs;
    resolved.ptWomenSlabs = c.womenSlabs;
    resolved.ptStateRates = c.stateRates ?? [];
    resolved.ptEnabled = pt.isEnabled;
  }

  const lwf = effectiveConfigs.LWF;
  if (lwf) {
    const c = lwf.config as {
      employeeAmount: number;
      employerAmount: number;
      months: number[];
      stateRates?: LwfStateRate[];
    };
    resolved.lwfStateRates = c.stateRates ?? [];
    resolved.lwfEmployeeAmount = c.employeeAmount;
    resolved.lwfEmployerAmount = c.employerAmount;
    resolved.lwfMonths = c.months;
    resolved.lwfEnabled = lwf.isEnabled;
  }

  const gratuity = effectiveConfigs.GRATUITY;
  if (gratuity) {
    const c = gratuity.config as {
      rate: number;
      applyFiftyPercentRule?: boolean;
    };
    resolved.gratuityRate = c.rate;
    resolved.gratuityUseWagesRule = c.applyFiftyPercentRule === true;
    resolved.gratuityEnabled = gratuity.isEnabled;
  }

  const bonus = effectiveConfigs.BONUS;
  if (bonus) {
    const c = bonus.config as {
      rate?: number;
      eligibilityCeiling?: number;
      calculationCeiling?: number;
      minimumWage?: number;
    };
    resolved.bonusRate = c.rate ?? resolved.bonusRate;
    resolved.bonusEligibilityCeiling =
      c.eligibilityCeiling ?? resolved.bonusEligibilityCeiling;
    // The base is the higher of ₹7,000 and the applicable minimum wage, never the configured ceiling alone.
    resolved.bonusCalcCeiling = effectiveBonusCeiling(
      c.calculationCeiling ?? resolved.bonusCalcCeiling,
      c.minimumWage,
    );
    resolved.bonusEnabled = bonus.isEnabled;
  }

  const nps = effectiveConfigs.NPS;
  if (nps) {
    const c = nps.config as { employerRate: number; employeeRate?: number };
    resolved.npsEmployerRate = c.employerRate;
    resolved.npsEmployeeRate = typeof c.employeeRate === 'number' ? c.employeeRate : undefined;
    resolved.npsEnabled = nps.isEnabled;
  }

  const rounding = effectiveConfigs.ROUNDING;
  if (rounding) {
    const c = rounding.config as { rule: string; decimals: number };
    resolved.roundingRule = c.rule;
    resolved.roundingDecimals = c.decimals;
  }

  const payrollCalendar = effectiveConfigs.PAYROLL_CALENDAR;
  if (payrollCalendar) {
    const c = payrollCalendar.config as {
      frequency: string;
      processingDay: number;
      paymentDay: number;
    };
    resolved.payrollFrequency = c.frequency;
    resolved.processingDay = c.processingDay;
    resolved.paymentDay = c.paymentDay;
  }

  return resolved;
}
