import {
  CalcType,
  PayFrequency,
  SalaryComponentType,
  StatutoryKey,
} from '@prisma/client';

// Default SalaryComponent rows every organization starts with — covers
// Earnings, Deductions, Statutory Deductions, and Employer Contributions, so
// the Salary Components page and every payslip are never blank on day one.
// Ported verbatim from the original release's seedSalaryComponents module
// DEFAULT_COMPONENTS.
export interface SalaryComponentDefault {
  name: string;
  code: string;
  type: SalaryComponentType;
  calcType: CalcType;
  displayOrder: number;
  percentageOf?: string;
  percentageValue?: number;
  formula?: string;
  payFrequency?: PayFrequency;
  isActive?: boolean;
  isStatutory?: boolean;
  statutoryKey?: StatutoryKey;
  isEmployerContribution?: boolean;
  includeInGross?: boolean;
  includeInNet?: boolean;
  showOnPayslip?: boolean;
  excludedFromEsiWages?: boolean;
  includeInCTC?: boolean;
}

export const SALARY_COMPONENT_DEFAULTS: SalaryComponentDefault[] = [
  // Earnings — opt-in per employee
  {
    name: 'Basic Salary',
    code: 'BASIC',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FIXED,
    displayOrder: 1,
  },
  {
    name: 'House Rent Allowance',
    code: 'HRA',
    // Left out of the ESI wages (only Basic, DA and a retaining allowance always count); switch it off on the component to count it.
    excludedFromEsiWages: true,
    type: SalaryComponentType.EARNING,
    calcType: CalcType.PERCENTAGE,
    percentageOf: 'BASIC',
    percentageValue: 40,
    displayOrder: 2,
  },
  {
    name: 'Dearness Allowance',
    code: 'DA',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FIXED,
    displayOrder: 3,
    isActive: false,
  },
  {
    name: 'Fixed Allowance',
    code: 'SPECIAL_ALLOWANCE',
    // Left out of the ESI wages (only Basic, DA and a retaining allowance always count); switch it off on the component to count it.
    excludedFromEsiWages: true,
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FIXED,
    displayOrder: 4,
  },
  {
    name: 'Conveyance Allowance',
    code: 'CONVEYANCE',
    // Left out of the ESI wages (only Basic, DA and a retaining allowance always count); switch it off on the component to count it.
    excludedFromEsiWages: true,
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FIXED,
    displayOrder: 5,
  },
  {
    name: 'Medical Allowance',
    code: 'MEDICAL_ALLOWANCE',
    // Left out of the ESI wages (only Basic, DA and a retaining allowance always count); switch it off on the component to count it.
    excludedFromEsiWages: true,
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FIXED,
    displayOrder: 6,
  },
  {
    name: 'Incentive',
    code: 'INCENTIVE',
    // Left out of the ESI wages (only Basic, DA and a retaining allowance always count); switch it off on the component to count it.
    excludedFromEsiWages: true,
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FIXED,
    displayOrder: 7,
  },
  {
    name: 'Commission',
    code: 'COMMISSION',
    // Left out of the ESI wages (only Basic, DA and a retaining allowance always count); switch it off on the component to count it.
    excludedFromEsiWages: true,
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FIXED,
    displayOrder: 8,
  },
  {
    name: 'Overtime Pay',
    code: 'OVERTIME_PAY',
    // Off for ESI wages like every earning except Basic, DA and the Miscellaneous Allowance; switch it on per company.
    excludedFromEsiWages: true,
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FORMULA,
    // OT_WEIGHTED_HOURS = Σ approved hours × the record's rateMultiplier (1.5x regular, 2x holiday/weekend,
    // 1.75x night). Hourly rate = full-month Basic (BASIC_RATE, not the part-month figure) / (26 days x 8 hours = 208), the Minimum Wages convention. The old default used the raw OT_HOURS, so every OT hour was paid at 1x. Existing orgs still
    // on the old default text are migrated by 20260924030000_payroll_correctness_fixes.
    // + OT_DAY_PAY_DAYS x (full-month Basic / 30): weekend/holiday work compensated in whole days of pay.
    // The rate basis is the company's (Payroll Settings > Overtime): OT_RATE_BASE is the full-month total of the earning
    // components it picked (Basic by default), per OT_HOURS_PER_MONTH hours (208) and OT_DAYS_PER_MONTH days (30). Migration 20270214090000 moved
    // the old fixed-208 default onto this one.
    formula:
      // + OT_FIXED_PAY: overtime of people whose rule set pays a fixed amount per hour (migration 20270217090000).
      'ROUND(OT_WEIGHTED_HOURS * (OT_RATE_BASE / OT_HOURS_PER_MONTH) + OT_DAY_PAY_DAYS * (OT_RATE_BASE / OT_DAYS_PER_MONTH) + OT_FIXED_PAY, 0)',
    displayOrder: 9,
  },
  {
    name: 'Arrears',
    code: 'ARREARS',
    // Off for ESI wages like every earning except Basic, DA and the Miscellaneous Allowance; switch it on per company.
    excludedFromEsiWages: true,
    type: SalaryComponentType.EARNING,
    calcType: CalcType.MANUAL,
    displayOrder: 10,
  },
  {
    name: 'Bonus',
    code: 'BONUS',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.MANUAL,
    isStatutory: true,
    statutoryKey: StatutoryKey.BONUS,
    displayOrder: 11,
  },
  // Manual (per-employee amount, like Bonus/Arrears) rather than a fixed
  // percentage — a variable-pay payout is agreed per employee, not derived
  // from Basic. payFrequency defaults to yearly; HR can change it to
  // quarterly/half_yearly on the Salary Components page.
  {
    name: 'Variable Pay',
    code: 'VARIABLE_PAY',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.MANUAL,
    payFrequency: PayFrequency.YEARLY,
    displayOrder: 12,
  },

  // Deductions — opt-in per employee
  {
    name: 'Loan Recovery',
    code: 'LOAN_RECOVERY',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.MANUAL,
    displayOrder: 20,
  },
  {
    name: 'Advance Recovery',
    code: 'ADVANCE_RECOVERY',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.MANUAL,
    displayOrder: 21,
  },
  {
    name: 'Penalty',
    code: 'PENALTY',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.MANUAL,
    displayOrder: 22,
  },
  {
    // The company's late-mark rule (Organization Settings > Attendance rules): late marks beyond the free ones in a month
    // x days per mark x a day's pay (full-month monthly earnings / days in the month). 0 when the company has no rule.
    name: 'Late Mark Deduction',
    code: 'LATE_DEDUCTION',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.FORMULA,
    formula: 'ROUND(LATE_PENALTY_DAYS * (FULL_MONTH_GROSS / TOTAL_DAYS_IN_MONTH), 0)',
    displayOrder: 22,
  },
  {
    name: 'Leave Deduction',
    code: 'LEAVE_DEDUCTION',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.MANUAL,
    displayOrder: 23,
  },

  // Statutory deductions — auto-apply once enabled in Payroll Settings /
  // Statutory Compliance Center
  {
    name: 'Provident Fund',
    code: 'PF',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.FORMULA,
    // PF_WAGES = Basic + DA (lifted to 50% of gross where the PF version opts into the Labour Codes wages rule).
    formula:
      'ROUND(MIN(PF_WAGES, PF_WAGE_CEILING) * PF_EMPLOYEE_RATE / 100, 0)',
    isStatutory: true,
    statutoryKey: StatutoryKey.PF,
    displayOrder: 30,
  },
  {
    name: 'ESI',
    code: 'ESI',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.FORMULA,
    formula:
      // ESI_APPLICABLE: within the ceiling, or still covered from earlier in the ESI contribution period.
      'IF(ESI_APPLICABLE == 1, CEIL(ESI_WAGES * ESI_EMPLOYEE_RATE / 100), 0)',
    isStatutory: true,
    statutoryKey: StatutoryKey.ESI,
    displayOrder: 31,
  },
  {
    name: 'Professional Tax',
    code: 'PT',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.FORMULA,
    // Resolves against however many PT slabs the org has configured. The
    // previous formula spelled out three slabs by hand, which threw for a
    // two-slab org and silently capped a four-slab one at slab 3.
    formula: 'PT_SLAB_AMOUNT(GROSS_EARNINGS)',
    isStatutory: true,
    statutoryKey: StatutoryKey.PT,
    displayOrder: 32,
  },
  {
    name: 'Labour Welfare Fund',
    code: 'LWF',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.FORMULA,
    formula: 'LWF_EMPLOYEE_AMOUNT',
    isStatutory: true,
    statutoryKey: StatutoryKey.LWF,
    displayOrder: 33,
  },
  {
    name: 'Income Tax (TDS)',
    code: 'INCOME_TAX',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.MANUAL,
    isStatutory: true,
    statutoryKey: StatutoryKey.INCOME_TAX,
    displayOrder: 34,
  },

  // Employer contributions — never deducted from the employee, added to CTC
  {
    name: 'Employer PF Contribution',
    code: 'PF_EMPLOYER',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FORMULA,
    formula:
      'ROUND(MIN(PF_WAGES, PF_WAGE_CEILING) * PF_EMPLOYER_RATE / 100, 0)',
    isStatutory: true,
    statutoryKey: StatutoryKey.PF,
    isEmployerContribution: true,
    includeInGross: false,
    includeInNet: false,
    showOnPayslip: true,
    displayOrder: 40,
  },
  {
    name: 'Employer ESI Contribution',
    code: 'ESI_EMPLOYER',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FORMULA,
    formula:
      'IF(ESI_APPLICABLE == 1, CEIL(ESI_WAGES * ESI_EMPLOYER_RATE / 100), 0)',
    isStatutory: true,
    statutoryKey: StatutoryKey.ESI,
    isEmployerContribution: true,
    includeInGross: false,
    includeInNet: false,
    displayOrder: 41,
  },
  {
    name: 'Employer LWF Contribution',
    code: 'LWF_EMPLOYER',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FORMULA,
    formula: 'LWF_EMPLOYER_AMOUNT',
    isStatutory: true,
    statutoryKey: StatutoryKey.LWF,
    isEmployerContribution: true,
    includeInGross: false,
    includeInNet: false,
    displayOrder: 42,
  },
  {
    // The employee's own (voluntary) NPS contribution, deducted from pay. Nil unless the company or the employee sets a rate.
    name: 'NPS (Employee)',
    code: 'NPS_EMPLOYEE',
    type: SalaryComponentType.DEDUCTION,
    calcType: CalcType.FORMULA,
    formula: 'IF(NPS_ENROLLED == 1, ROUND(NPS_WAGES * NPS_EMPLOYEE_RATE / 100, 0), 0)',
    isStatutory: true,
    statutoryKey: StatutoryKey.NPS,
    displayOrder: 32,
  },
  {
    name: 'Employer NPS Contribution',
    code: 'NPS_EMPLOYER',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FORMULA,
    // Only for employees enrolled in NPS (the profile can leave a person out).
    formula: 'IF(NPS_ENROLLED == 1, PERCENT(NPS_WAGES, NPS_EMPLOYER_RATE), 0)',
    isStatutory: true,
    statutoryKey: StatutoryKey.NPS,
    isEmployerContribution: true,
    includeInGross: false,
    includeInNet: false,
    displayOrder: 43,
  },
  {
    name: 'Gratuity (Accrual)',
    code: 'GRATUITY_ACCRUAL',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FORMULA,
    formula: 'PERCENT(GRATUITY_WAGES, GRATUITY_RATE)',
    isStatutory: true,
    statutoryKey: StatutoryKey.GRATUITY,
    isEmployerContribution: true,
    includeInGross: false,
    includeInNet: false,
    displayOrder: 44,
  },
  {
    // Employer-only PF costs on top of the 12%: EDLI insurance and the EPFO administration charge, both a % of
    // PF wages (capped at the ceiling). Accrued, never deducted from the employee.
    name: 'Employer EDLI Contribution',
    code: 'EDLI_EMPLOYER',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FORMULA,
    // Capped at the statutory monthly maximum (PF_EDLI_MAX: 0.5% of the wage ceiling — ₹125 at ₹25,000, ₹75 at
    // the old ₹15,000) — not simply the % of the PF ceiling.
    formula:
      'MIN(PF_EDLI_MAX, ROUND(MIN(PF_WAGES, PF_WAGE_CEILING) * PF_EDLI_RATE / 100, 0))',
    isStatutory: true,
    statutoryKey: StatutoryKey.PF,
    isEmployerContribution: true,
    // Not shown on the structure or payslip and not part of the CTC (the company still pays it; it is in the PF returns).
    includeInCTC: false,
    includeInGross: false,
    includeInNet: false,
    displayOrder: 45,
  },
  {
    name: 'EPF Administration Charges',
    code: 'EPF_ADMIN_EMPLOYER',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FORMULA,
    formula: 'ROUND(MIN(PF_WAGES, PF_WAGE_CEILING) * PF_ADMIN_RATE / 100, 0)',
    isStatutory: true,
    statutoryKey: StatutoryKey.PF,
    isEmployerContribution: true,
    // Not shown on the structure or payslip and not part of the CTC (the company still pays it; it is in the PF returns).
    includeInCTC: false,
    includeInGross: false,
    includeInNet: false,
    displayOrder: 46,
  },
  {
    // Payment of Bonus Act (Chapter VIII, Code on Wages) monthly accrual: only for employees whose monthly Basic + DA
    // rate (BASIC_DA_RATE - full month, not LOP/joining prorated) is within the eligibility ceiling, on the wage base capped at the calculation ceiling. Paid out annually, so
    // like gratuity it is an employer accrual, not an earning.
    name: 'Statutory Bonus (Accrual)',
    code: 'BONUS_ACCRUAL',
    type: SalaryComponentType.EARNING,
    calcType: CalcType.FORMULA,
    formula:
      'IF(BASIC_DA_RATE <= BONUS_ELIGIBILITY_CEILING, ROUND(MIN(BASIC_DA, BONUS_CALC_CEILING) * BONUS_RATE / 100, 0), 0)',
    isStatutory: true,
    statutoryKey: StatutoryKey.BONUS,
    isEmployerContribution: true,
    includeInGross: false,
    includeInNet: false,
    displayOrder: 47,
  },
];
