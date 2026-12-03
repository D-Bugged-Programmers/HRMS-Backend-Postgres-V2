import type { AttendanceSummary } from './attendance-summary';
import type { OverlaidSettings, PtSlab } from './statutory-overlay';

// Who the statutory rules are being resolved for — drives state-wise LWF and Professional Tax. `state` is the
// state of the employee's department's work location; `gender` picks a state's women-specific PT ladder.
export interface EmployeeStatutoryProfile {
  state?: string | null;
  gender?: string | null;
  // Employee is outside the Labour Welfare Fund (managerial / supervisory above the wage limit): no LWF either side.
  lwfExempt?: boolean;
}

/**
 * Pure port of the original release's payrollEngine module buildBaseContext +
 * buildPtSlabContext — the flat formula-engine context every salary
 * component formula is evaluated against, before earnings/deductions/
 * employer-contribution lines add their own running values on top.
 */

const DEFAULT_PT_SLABS: PtSlab[] = [
  { upTo: 7500, amount: 0 },
  { upTo: 10000, amount: 175 },
  { upTo: null, amount: 200 },
];

// The number of slabs the pre-PT_SLAB_AMOUNT default formula spelled out by
// hand. Orgs seeded before that formula changed still reference
// PT_SLAB1_UPTO, PT_SLAB2_UPTO and PT_SLAB3_AMOUNT literally.
const LEGACY_PT_SLAB_COUNT = 3;

// An open-ended slab still needs a numeric ceiling for those legacy formulas
// to compare against — "everything above the previous slab" in practice.
const NO_CEILING = Number.MAX_SAFE_INTEGER;

function buildPtSlabContext(ptSlabs: PtSlab[]): Record<string, number> {
  const slabs =
    Array.isArray(ptSlabs) && ptSlabs.length > 0 ? ptSlabs : DEFAULT_PT_SLABS;
  const context: Record<string, number> = {};
  slabs.forEach((slab, idx) => {
    const n = idx + 1;
    context[`PT_SLAB${n}_UPTO`] =
      slab.upTo === null || slab.upTo === undefined ? NO_CEILING : slab.upTo;
    context[`PT_SLAB${n}_AMOUNT`] = slab.amount;
  });

  // Pad up to the legacy slab count by repeating the top slab. An org with
  // fewer slabs than that used to throw 'Unknown reference
  // "PT_SLAB3_AMOUNT"' out of the seeded formula, which dropped every
  // affected employee into the payroll run's failures[]. Repeating the top
  // slab makes the legacy formula fall through to the right answer instead.
  //
  // Padding only ever ADDS keys beyond the configured slabs, so
  // PT_SLAB_AMOUNT() (which stops at the first slab with no ceiling) is
  // unaffected by it.
  const top = slabs[slabs.length - 1];
  for (let n = slabs.length + 1; n <= LEGACY_PT_SLAB_COUNT; n += 1) {
    context[`PT_SLAB${n}_UPTO`] = NO_CEILING;
    context[`PT_SLAB${n}_AMOUNT`] = top.amount;
  }
  return context;
}

// The LWF amounts and deduction months that apply to one employee: their work location's state rate when the
// org has configured one for that state, otherwise the org-wide default. An employee with no known state
// (no department, no work location, or a location with no state set) always gets the default.
export function resolveLwfRate(
  settings: OverlaidSettings,
  month: number,
  lwfState?: string | null,
): { employeeAmount: number; employerAmount: number } {
  const stateRate = lwfState
    ? settings.lwfStateRates.find((r) => r.state === lwfState)
    : undefined;
  const rate = stateRate ?? {
    employeeAmount: settings.lwfEmployeeAmount,
    employerAmount: settings.lwfEmployerAmount,
    months: settings.lwfMonths,
  };
  const isLwfMonth = rate.months.includes(month);
  return {
    employeeAmount: isLwfMonth ? rate.employeeAmount : 0,
    employerAmount: isLwfMonth ? rate.employerAmount : 0,
  };
}

// The Professional Tax ladder for one employee in one month: their state's ladder when the org has one for it
// (the women's ladder for a woman where that state defines one), otherwise the org-wide default (its women's
// ladder for a woman, where one is set); then February's
// own amount is swapped in where a slab defines it.
export function resolvePtSlabs(
  settings: OverlaidSettings,
  month: number,
  profile?: EmployeeStatutoryProfile,
): PtSlab[] {
  const stateRate = profile?.state
    ? settings.ptStateRates.find((r) => r.state === profile.state)
    : undefined;
  const isWoman = profile?.gender === 'FEMALE';
  // A state's own ladders win; without one, the org-wide default (and its women's ladder, if it has one).
  const base = stateRate
    ? isWoman && stateRate.womenSlabs
      ? stateRate.womenSlabs
      : stateRate.slabs
    : isWoman && settings.ptWomenSlabs
      ? settings.ptWomenSlabs
      : settings.ptSlabs;
  return month === 2
    ? base.map((s) =>
        s.februaryAmount === undefined ? s : { ...s, amount: s.februaryAmount },
      )
    : base;
}

// Wage bases that depend on this month's earnings, so they can only be computed once GROSS_EARNINGS is known.
// PF_WAGES / GRATUITY_WAGES are Basic + DA, lifted to 50% of gross where the org has switched the Labour Codes
// "50% wages" rule on for that module. ESI_WAGES (set by the caller) is gross minus non-monthly pay (bonus/variable), which ESIC excludes. ESI_APPLICABLE keeps an employee covered for the rest of an ESI
// contribution period (Apr-Sep / Oct-Mar) once they were covered, even if wages cross the ceiling mid-period.
/**
 * An earning the ESI wages leave out: one switched on as "Excluded from ESI wages" (Conveyance by default), and any bonus
 * (the statutory Bonus component or anything marked as the bonus), which is a periodic payment, not regular monthly wages.
 */
export function isEsiExcludedEarning(c: {
  code: string;
  statutoryKey?: unknown;
  excludedFromEsiWages?: boolean | null;
}): boolean {
  // Basic and DA always count towards the ESI wages.
  if (c.code === 'BASIC' || c.code === 'DA') return false;
  return c.excludedFromEsiWages === true || c.code === 'BONUS' || c.statutoryKey === 'BONUS';
}

/**
 * The wages ESI is charged on: the monthly pay less the earnings left out of it. With the Labour Codes 50% rule on, the
 * left-out part counts only up to 50% of the pay, so the wages never fall below half of it.
 */
export function esiWagesOf(base: number, excluded: number, useRule: boolean | undefined): number {
  const wages = Math.max(0, base - excluded);
  return Math.round(useRule ? Math.max(wages, base * 0.5) : wages);
}

/** ESI wage ceiling for a person with a disability (the general ceiling is a setting). */
export const ESI_DISABLED_WAGE_CEILING = 25000;

/** NPS enrolment from the profile (personalData.npsEnrolled = 'No' leaves the employee out; anything else follows the company). */
export function npsProfileOf(personalData: unknown): { enrolled: boolean; employeeRate: number | null } {
  const pd = (personalData as Record<string, unknown> | null | undefined) ?? {};
  const enrolled = !(typeof pd.npsEnrolled === 'string' && pd.npsEnrolled.trim().toLowerCase() === 'no');
  const raw = pd.npsEmployeeRate;
  const rate = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return { enrolled, employeeRate: Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate : null };
}

/** True when the employee's profile says they are a person with a disability (personalData.hasDisability = 'Yes'). */
export function hasDisability(personalData: unknown): boolean {
  const v = (personalData as Record<string, unknown> | null | undefined)?.hasDisability;
  return typeof v === 'string' && v.trim().toLowerCase() === 'yes';
}

export function deriveStatutoryContext(
  context: Record<string, number>,
  settings: OverlaidSettings,
  hadEsiThisPeriod: boolean,
  /** Earnings counted in the PF wages besides Basic and DA (the component's "Counts towards PF wages" switch). */
  extraPfWageCodes: string[] = [],
  /** A person with a disability is covered by ESI up to ESI_DISABLED_WAGE_CEILING. */
  disabledPerson = false,
  /** NPS: whether the employee is enrolled, their own rate if different from the company's, and the earnings counted in the NPS wages. */
  nps: { enrolled?: boolean; employeeRate?: number | null; extraWageCodes?: string[] } = {},
  /** Earnings counted in the gratuity wages besides Basic and DA (the component's "Gratuity wages" switch). */
  extraGratuityWageCodes: string[] = [],
): Record<string, number> {
  const esiCeiling = disabledPerson
    ? Math.max(settings.esiWageCeiling, settings.esiDisabledWageCeiling ?? ESI_DISABLED_WAGE_CEILING)
    : settings.esiWageCeiling;
  const basicDa = (context.BASIC ?? 0) + (context.DA ?? 0);
  const extraPf = extraPfWageCodes
    .filter((c) => c !== 'BASIC' && c !== 'DA')
    .reduce((s, c) => s + (context[c] ?? 0), 0);
  const pfBase =
    basicDa + extraPf + (settings.pfIncludeArrears ? (context.ARREARS ?? 0) : 0);
  const floor = (context.GROSS_EARNINGS ?? 0) * 0.5;
  const wages = (useRule: boolean, base: number) =>
    useRule ? Math.max(base, floor) : base;
  // LWF is a flat per-period amount, not a % of wages. With no wages for the period (a month of full LOP) there is
  // nothing to deduct from the employee, and charging it produced a negative net pay. The employer's own share is not
  // taken from the employee's pay and is still due for the period, so it is kept.
  const noWages = (context.GROSS_EARNINGS ?? 0) <= 0;
  return {
    ...(noWages ? { LWF_EMPLOYEE_AMOUNT: 0 } : {}),
    BASIC_DA: basicDa,
    PF_WAGES: wages(settings.pfUseWagesRule, pfBase),
    GRATUITY_WAGES: wages(
      settings.gratuityUseWagesRule,
      basicDa +
        extraGratuityWageCodes
          .filter((c) => c !== 'BASIC' && c !== 'DA')
          .reduce((s, c) => s + (context[c] ?? 0), 0),
    ),
    NPS_WAGES:
      basicDa +
      (nps.extraWageCodes ?? [])
        .filter((c) => c !== 'BASIC' && c !== 'DA')
        .reduce((s, c) => s + (context[c] ?? 0), 0),
    NPS_ENROLLED: nps.enrolled === false ? 0 : 1,
    NPS_EMPLOYEE_RATE: nps.employeeRate ?? settings.npsEmployeeRate ?? 0,
    // Coverage and bonus eligibility are decided on the monthly wage RATE (what the structure pays for a full
    // month), not on what a part month happened to earn: a joiner or a month of LOP must not drop an employee out
    // of (or into) ESI / the bonus. The caller supplies the full-month figures; absent, the actual wages are used.
    // Overtime is left out of the eligibility check (it is still deducted on when paid, as part of ESI_WAGES).
    ESI_APPLICABLE:
      (context.FULL_MONTH_ESI_WAGES ??
        Math.max(0, (context.ESI_WAGES ?? context.GROSS_EARNINGS ?? 0) - (context.OVERTIME_PAY ?? 0))) <=
        esiCeiling || hadEsiThisPeriod
        ? 1
        : 0,
    BASIC_DA_RATE: context.FULL_MONTH_BASIC_DA ?? basicDa,
    // ESI: an employee whose average daily wage is Rs 176 or less pays no employee share (the employer's share is
    // still due). Average daily wage = the period's ESI wages / days in the period.
    ...((context.TOTAL_DAYS_IN_MONTH ?? 0) > 0 &&
    (context.ESI_WAGES ?? context.GROSS_EARNINGS ?? 0) > 0 &&
    (context.ESI_WAGES ?? context.GROSS_EARNINGS ?? 0) /
      (context.TOTAL_DAYS_IN_MONTH as number) <=
      (settings.esiDailyWageExemption ?? ESI_DAILY_WAGE_EXEMPTION)
      ? { ESI_EMPLOYEE_RATE: 0 }
      : {}),
  };
}

// ESIC: employees whose average daily wage is at or below this are exempt from the employee contribution.
export const ESI_DAILY_WAGE_EXEMPTION = 176;

// The EPS (pension) / EPF split of the employer's PF for the ECR: EPS is its rate on PF wages up to the ceiling,
// EPF is the remainder of whatever the employer PF line came to, so the two always add back to the line. A member
// who is no longer eligible for the pension scheme (pension age reached - 58) gets no EPS: the whole employer
// share goes to EPF.
export function splitEmployerPf(
  employerPfAmount: number,
  context: Record<string, number>,
  settings: OverlaidSettings,
  // epsWages: the wages the EPS share is charged on when that is not simply the PF wages up to the ceiling - a member
  // outside EPS for part of the month (see epsWagesForMonth). Returned so the ECR reports the same figure.
  opts: { epsEligible?: boolean; epsWages?: number } = {},
): { eps: number; epf: number; epsWages?: number } {
  if (opts.epsEligible === false) return { eps: 0, epf: employerPfAmount };
  const wages =
    opts.epsWages ?? Math.min(context.PF_WAGES ?? 0, settings.pfWageCeiling);
  const eps = Math.min(
    employerPfAmount,
    Math.round((wages * settings.pfEpsRate) / 100),
  );
  return {
    eps,
    epf: employerPfAmount - eps,
    ...(opts.epsWages !== undefined ? { epsWages: opts.epsWages } : {}),
  };
}

// Age in whole years on `dateStr` (YYYY-MM-DD) for a YYYY-MM-DD date of birth; null when the DOB is unknown.
export function ageOnDate(dob: unknown, dateStr: string): number | null {
  if (typeof dob !== 'string') return null;
  const born = new Date(dob);
  const on = new Date(`${dateStr}T00:00:00.000Z`);
  if (Number.isNaN(born.getTime()) || Number.isNaN(on.getTime())) return null;
  let age = on.getUTCFullYear() - born.getUTCFullYear();
  const beforeBirthday =
    on.getUTCMonth() < born.getUTCMonth() ||
    (on.getUTCMonth() === born.getUTCMonth() &&
      on.getUTCDate() < born.getUTCDate());
  if (beforeBirthday) age -= 1;
  return age;
}

// EPS membership ends at 58 (the pension age).
export const EPS_PENSION_AGE = 58;

// A context key marking an earning component as part of the overtime rate (OT_RATE_BASE): OT_RATE_FROM__BASIC = 1.
export const OT_RATE_FLAG = 'OT_RATE_FROM__';

export function buildBaseContext(
  attendance: AttendanceSummary,
  settings: OverlaidSettings,
  month: number,
  profile?: EmployeeStatutoryProfile,
): Record<string, number> {
  const lwf = profile?.lwfExempt
    ? { employeeAmount: 0, employerAmount: 0 }
    : resolveLwfRate(settings, month, profile?.state);
  return {
    // Dearness Allowance is optional (seeded inactive) — 0 unless the org's DA component is applicable, in
    // which case the earnings pass overwrites this with the real amount.
    DA: 0,
    PF_EDLI_RATE: settings.pfEdliRate,
    PF_ADMIN_RATE: settings.pfAdminRate,
    PF_EDLI_MAX: settings.pfEdliMax,
    BONUS_RATE: settings.bonusRate,
    BONUS_ELIGIBILITY_CEILING: settings.bonusEligibilityCeiling,
    BONUS_CALC_CEILING: settings.bonusCalcCeiling,
    WORKING_DAYS: attendance.workingDays,
    TOTAL_DAYS_IN_MONTH: attendance.totalDaysInMonth,
    PRESENT_DAYS: attendance.presentDays,
    PAID_LEAVE_DAYS: attendance.paidLeaveDays,
    UNPAID_LEAVE_DAYS: attendance.unpaidLeaveDays,
    HALF_DAYS: attendance.halfDays,
    OT_HOURS: attendance.overtimeHours,
    OT_WEIGHTED_HOURS: attendance.overtimeWeightedHours,
    OT_DAY_PAY_DAYS: attendance.overtimeDayPayDays,
    // Overtime paid at a rule set's fixed amount per hour (already in money).
    OT_FIXED_PAY: attendance.overtimeFixedPay ?? 0,
    // The company's overtime rate basis (Payroll Settings > Overtime). Which components make up OT_RATE_BASE is passed
    // as OT_RATE_FROM__<code> = 1 flags; resolveGroup adds up their full-month amounts.
    ...Object.fromEntries(
      (settings.overtimeRateComponents?.length ? settings.overtimeRateComponents : ['BASIC']).map((c) => [`${OT_RATE_FLAG}${c}`, 1]),
    ),
    OT_HOURS_PER_MONTH: settings.overtimeHoursPerMonth || 208,
    OT_DAYS_PER_MONTH: settings.overtimeDaysPerMonth || 30,
    LATE_MARKS: attendance.lateMarks,
    // Days of pay the company's late-mark rule takes for this month (attendance rules); 0 when there is no rule.
    LATE_PENALTY_DAYS: attendance.latePenaltyDays ?? 0,
    // Set once the month's earnings are known (payroll.service); 0 until then so a formula using it never fails.
    FULL_MONTH_GROSS: 0,
    HOLIDAY_WORK_DAYS: attendance.holidayWorkDays,
    WEEKEND_WORK_DAYS: attendance.weekendWorkDays,
    // Days with no pay for any reason: absent/unmarked days (LOP_DAYS) plus unpaid-leave days. LOP_DAYS alone leaves
    // out unpaid leave, so a custom loss-of-pay formula should use this one.
    LOP_DAYS: attendance.lopDays,
    TOTAL_UNPAID_DAYS: attendance.lopDays + attendance.unpaidLeaveDays,
    PAYABLE_DAYS: attendance.payableDays,
    HOLIDAYS: attendance.holidays,
    WEEKLY_OFFS: attendance.weeklyOffs,
    PF_EMPLOYEE_RATE: settings.pfEmployeeRate,
    PF_EMPLOYER_RATE: settings.pfEmployerRate,
    PF_WAGE_CEILING: settings.pfWageCeiling,
    ESI_EMPLOYEE_RATE: settings.esiEmployeeRate,
    ESI_EMPLOYER_RATE: settings.esiEmployerRate,
    ESI_WAGE_CEILING: settings.esiWageCeiling,
    LWF_EMPLOYEE_AMOUNT: lwf.employeeAmount,
    LWF_EMPLOYER_AMOUNT: lwf.employerAmount,
    NPS_EMPLOYER_RATE: settings.npsEmployerRate,
    GRATUITY_RATE: settings.gratuityRate,
    ...buildPtSlabContext(resolvePtSlabs(settings, month, profile)),
  };
}
