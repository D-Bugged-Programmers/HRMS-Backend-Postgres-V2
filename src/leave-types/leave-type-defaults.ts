import { AccrualFrequency, AllocationType, Gender } from '@prisma/client';

// Default LeaveType rows every organization starts with — covers the
// statutory/common Indian leave types, ported verbatim from the old
// system's seedLeaveTypes.js DEFAULTS. Deliberately excludes a few things
// that aren't actually leave-balance items in this data model: Optional/
// Restricted Holiday belong to the Holiday Calendar (Holidays module,
// type: 'optional'), not a leave an employee applies for and consumes;
// Work From Home / On Duty are attendance statuses, not leave.
export interface LeaveTypeDefault {
  code: string;
  name: string;
  description: string;
  color: string;
  isPaid: boolean;
  displayOrder: number;
  allocationType: AllocationType;
  annualQuota?: number;
  accrualFrequency?: AccrualFrequency;
  prorateOnJoining?: boolean;
  applicableGenders?: Gender[];
  applicableEmployeeTypes?: string[];
  minServiceMonths?: number;
  documentsRequired?: boolean;
  countInTotalBalance?: boolean;
  // Created switched off when false (the company turns it on); omitted = on.
  isActive?: boolean;
  documentRequiredAfterDays?: number;
  eventGrant?: {
    unit: 'CALENDAR_DAYS' | 'WORKING_DAYS';
    repeatPolicy: 'ONCE_PER_EVENT' | 'MIN_INTERVAL';
    minIntervalMonths?: number;
    effectiveFrom?: string | null;
  };
  rules: Record<string, unknown>;
  carryForward?: {
    allowed: boolean;
    maxDays: number;
    expiryMonths: number | null;
  };
  encashment?: {
    allowed: boolean;
    maxDaysPerYear: number;
    minBalanceToRetain: number;
  };
}

// Mirrors the LeaveType.rules column's own Prisma-level @default exactly.
// Each entry below only lists what it deliberately overrides — the DB
// write is not a JSON merge, so every field not explicitly present here
// (allowFutureDated in particular, since applying for leave in the future
// is the normal case) has to come from an explicit spread of this base,
// or it's silently lost rather than falling back to the column default.
export const DEFAULT_RULES = {
  minDurationDays: 0.5,
  maxDurationDays: null,
  noticePeriodDays: 0,
  allowBackdated: false,
  maxBackdateDays: 0,
  allowFutureDated: true,
  maxAdvanceDays: null,
  allowHalfDay: true,
  sandwichLeaveApplies: false,
  sandwichWeeklyOffs: false,
  sandwichHolidays: false,
  restrictPrefixSuffixHoliday: false,
  maxConsecutiveDays: null,
  minGapBetweenRequestsDays: 0,
};

export const LEAVE_TYPE_DEFAULTS: LeaveTypeDefault[] = [
  {
    code: 'EL',
    name: 'Earned Leave',
    description: 'Annual earned leave.',
    color: '#3b82f6',
    isPaid: true,
    displayOrder: 1,
    allocationType: AllocationType.FIXED_ANNUAL,
    annualQuota: 0,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: true,
    rules: {
      minDurationDays: 0.5,
      allowHalfDay: true,
      noticePeriodDays: 2,
      allowFutureDated: true,
    },
    carryForward: { allowed: true, maxDays: 10, expiryMonths: 12 },
    encashment: { allowed: true, maxDaysPerYear: 10, minBalanceToRetain: 5 },
  },
  // On Duty (Out-door Duty): work away from the office - a client visit, field work, a training. Requested ahead with
  // a notice period and approved like leave, but the day counts as Present and paid, with no balance. Created switched
  // off; a company that uses it turns it on (and can make its own "counts as present" types the same way).
  {
    code: 'OD',
    name: 'On Duty',
    description: 'Out-door duty: work away from the office (client visit, field work, training). Counts as present.',
    color: '#14b8a6',
    isPaid: true,
    displayOrder: 16,
    allocationType: AllocationType.UNLIMITED,
    countInTotalBalance: false,
    isActive: false,
    rules: {
      countsAsPresent: true,
      minDurationDays: 1,
      allowHalfDay: false,
      noticePeriodDays: 1,
      allowBackdated: false,
      allowFutureDated: true,
    },
  },
  // Built in alongside Earned Leave: many companies call their annual paid leave Privilege Leave, some keep both. The
  // quota starts at 0 like Earned Leave's; each company sets its own rules, or switches off the one it does not use.
  {
    code: 'PL',
    name: 'Privilege Leave',
    description: 'Annual privilege leave.',
    color: '#0ea5e9',
    isPaid: true,
    displayOrder: 2,
    allocationType: AllocationType.FIXED_ANNUAL,
    annualQuota: 0,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: true,
    rules: {
      minDurationDays: 0.5,
      allowHalfDay: true,
      noticePeriodDays: 2,
      allowFutureDated: true,
    },
    carryForward: { allowed: true, maxDays: 10, expiryMonths: 12 },
    encashment: { allowed: true, maxDaysPerYear: 10, minBalanceToRetain: 5 },
  },
  {
    code: 'LWP',
    name: 'Leave Without Pay',
    description: 'Unpaid leave, unlimited allocation.',
    color: '#ef4444',
    isPaid: false,
    displayOrder: 2,
    allocationType: AllocationType.UNLIMITED,
    rules: {
      minDurationDays: 0.5,
      allowHalfDay: true,
      allowBackdated: true,
      maxBackdateDays: 30,
    },
  },
  {
    code: 'COMPOFF',
    name: 'Comp-Off',
    description: 'Compensatory off for working a weekend/holiday.',
    color: '#8b5cf6',
    isPaid: true,
    displayOrder: 3,
    allocationType: AllocationType.NONE,
    rules: { minDurationDays: 0.5, allowHalfDay: true },
  },
  {
    code: 'SL',
    name: 'Sick Leave',
    description: 'Medical/sick leave.',
    color: '#f59e0b',
    isPaid: true,
    displayOrder: 4,
    allocationType: AllocationType.FIXED_ANNUAL,
    annualQuota: 0,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: true,
    rules: {
      minDurationDays: 0.5,
      allowHalfDay: true,
      allowBackdated: true,
      maxBackdateDays: 3,
    },
    documentsRequired: true,
    documentRequiredAfterDays: 2,
  },
  {
    code: 'CL',
    name: 'Casual Leave',
    description: 'Short-notice casual leave.',
    color: '#10b981',
    isPaid: true,
    displayOrder: 5,
    allocationType: AllocationType.FIXED_ANNUAL,
    annualQuota: 0,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: true,
    rules: {
      minDurationDays: 0.5,
      maxConsecutiveDays: 3,
      allowHalfDay: true,
      noticePeriodDays: 1,
    },
  },
  {
    code: 'ML',
    countInTotalBalance: false,
    name: 'Maternity Leave',
    description:
      'Maternity leave granted per eligible event (up to 182 calendar days; subject to the Maternity Benefit Act and company policy).',
    color: '#ec4899',
    isPaid: true,
    displayOrder: 6,
    allocationType: AllocationType.EVENT_BASED,
    annualQuota: 182,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: false,
    eventGrant: { unit: 'CALENDAR_DAYS', repeatPolicy: 'ONCE_PER_EVENT' },
    applicableGenders: [Gender.FEMALE],
    rules: { minDurationDays: 1, allowHalfDay: false, noticePeriodDays: 30 },
    documentsRequired: true,
  },
  {
    code: 'PTL',
    countInTotalBalance: false,
    name: 'Paternity Leave',
    description:
      'Paternity leave granted per approved event (company policy; not a statutory entitlement).',
    color: '#0ea5e9',
    isPaid: true,
    displayOrder: 7,
    allocationType: AllocationType.EVENT_BASED,
    annualQuota: 15,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: false,
    eventGrant: { unit: 'CALENDAR_DAYS', repeatPolicy: 'ONCE_PER_EVENT' },
    applicableGenders: [Gender.MALE],
    rules: { minDurationDays: 1, allowHalfDay: false, noticePeriodDays: 7 },
  },
  {
    code: 'ADL',
    countInTotalBalance: false,
    name: 'Adoption Leave',
    description:
      'Leave granted per eligible adoption event; the days are set by company policy and applicable law.',
    color: '#a855f7',
    isPaid: true,
    displayOrder: 8,
    allocationType: AllocationType.EVENT_BASED,
    annualQuota: 90,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: false,
    eventGrant: { unit: 'CALENDAR_DAYS', repeatPolicy: 'ONCE_PER_EVENT' },
    rules: { minDurationDays: 1, allowHalfDay: false, noticePeriodDays: 15 },
    documentsRequired: true,
  },
  {
    code: 'BL',
    countInTotalBalance: false,
    name: 'Bereavement Leave',
    description: 'Leave following the death of an immediate family member.',
    color: '#64748b',
    isPaid: true,
    displayOrder: 9,
    allocationType: AllocationType.FIXED_ANNUAL,
    annualQuota: 0,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: false,
    rules: {
      minDurationDays: 0.5,
      allowHalfDay: true,
      allowBackdated: true,
      maxBackdateDays: 7,
    },
  },
  {
    code: 'MRL',
    countInTotalBalance: false,
    name: 'Marriage Leave',
    description: "Leave for the employee's own wedding.",
    color: '#f43f5e',
    isPaid: true,
    displayOrder: 10,
    allocationType: AllocationType.FIXED_ANNUAL,
    annualQuota: 0,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: false,
    rules: { minDurationDays: 1, allowHalfDay: false, noticePeriodDays: 15 },
  },
  {
    code: 'STL',
    countInTotalBalance: false,
    name: 'Study Leave',
    description: 'Leave for academic/professional courses or exams.',
    color: '#14b8a6',
    isPaid: false,
    displayOrder: 11,
    allocationType: AllocationType.FIXED_ANNUAL,
    annualQuota: 0,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: false,
    minServiceMonths: 12,
    rules: { minDurationDays: 0.5, allowHalfDay: true, noticePeriodDays: 15 },
    documentsRequired: true,
  },
  {
    code: 'SBL',
    name: 'Sabbatical Leave',
    description: 'Extended unpaid leave for long-tenured employees.',
    color: '#78716c',
    isPaid: false,
    displayOrder: 12,
    allocationType: AllocationType.UNLIMITED,
    minServiceMonths: 36,
    rules: { minDurationDays: 30, allowHalfDay: false, noticePeriodDays: 60 },
  },
  {
    code: 'SPL',
    name: 'Special Leave',
    description:
      'HR-granted leave for situations not covered by another leave type.',
    color: '#eab308',
    isPaid: true,
    displayOrder: 13,
    allocationType: AllocationType.NONE,
    rules: { minDurationDays: 0.5, allowHalfDay: true },
  },
  {
    // "Probation Leave" needs no dedicated model — it's a normal LeaveType
    // restricted to probation-tenure employees via applicableEmployeeTypes,
    // same mechanism every other leave type already uses for eligibility.
    code: 'PRL',
    name: 'Probation Leave',
    description: 'Leave available to employees while on probation.',
    color: '#22c55e',
    isPaid: true,
    displayOrder: 14,
    allocationType: AllocationType.FIXED_ANNUAL,
    annualQuota: 0,
    accrualFrequency: AccrualFrequency.YEARLY,
    prorateOnJoining: false,
    applicableEmployeeTypes: ['probation'],
    rules: { minDurationDays: 0.5, allowHalfDay: true, noticePeriodDays: 1 },
    carryForward: { allowed: false, maxDays: 0, expiryMonths: null },
    encashment: { allowed: false, maxDaysPerYear: 0, minBalanceToRetain: 0 },
  },
];
