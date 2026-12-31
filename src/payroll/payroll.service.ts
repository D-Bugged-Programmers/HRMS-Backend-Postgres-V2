// Purpose: The payroll engine — computes a full monthly payroll snapshot per employee and drives the
// PayrollRun status workflow (Draft -> Calculated -> Verified -> Approved -> Locked -> Paid).
// Responsibilities: Owns calculatePayroll() (pure computation, ported verbatim from the original release's
// payrollEngine.js — resolves component dependency order, proration, tax, variable-pay scaling, and pending
// leave-encashment folding) and the TRANSITIONS-table-driven status machine shared by single and bulk
// endpoints; delegates statutory config resolution to StatutoryConfigService and payslip PDF/email delivery
// to PayslipPdfService/PayslipEmailQueueService.
// Important: calculatePayroll() never persists — draft()/calculate() decide when to write a PayrollRun row.
// afterLock() marks approved-unprocessed leave encashments PROCESSED so a future run can't double-count
// them. afterPay()'s notification/email failures are swallowed deliberately — the payment transition has
// already committed by that point and must not be rolled back by a PDF/email failure.
import { trackProgress } from '../common/bulk-progress';
import {
  fixedOvertimeRateOf,
  pickRuleSet,
} from '../overtime/overtime-rule-sets';
import {
  latePenaltyDays,
  resolveAttendanceRules,
} from '../attendance/attendance-rules';
import { notEligibleOvertimeIds } from '../overtime/overtime.service';
import { isOvertimePayEnabled } from '../overtime/overtime-pay';
import { sandwichKindsOf, type LeaveRules } from '../leaves/leave-rules';
import { leaveFreezeDayOf } from '../leaves/leave-freeze';
import { employeeDob, missingPastMonths } from './fy-employment';
import {
  ARREAR_CODES,
  ArrearEntry,
  MonthFigures,
  arrearLines,
  monthArrear,
  recurringGross,
} from './arrears-lines';
import {
  ArrearLinePreviewDto,
  SaveArrearLinesDto,
} from './dto/arrear-lines.dto';
import { ageOnFYEnd } from '../common/tax-year';
import { appliedIn, suggestionMonths } from './opening-balance-suggestion';
import { holidayInEffect } from '../holidays/holiday-in-effect';
import {
  EMPLOYEE_ORDER_BY,
  EMPLOYEE_RELATION_ORDER_BY,
} from '../common/employee-order';
import { escapeHtml } from '../email-templates/email-layout';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AttendanceSource,
  AttendanceStatus,
  CalcType,
  EmployeeSalaryComponent,
  HalfDaySession,
  LeaveEncashmentStatus,
  LeaveStatus,
  Loan,
  LoanStatus,
  LoanType,
  NotificationCategory,
  OvertimeStatus,
  PayFrequency,
  PayrollRun,
  Prisma,
  PayrollRunStatus,
  Role,
  SalaryComponent,
  SalaryComponentType,
  SettlementStatus,
  StatutoryKey,
  StatutoryModule,
  TaxDeclarationStatus,
  TaxRegime,
  User,
} from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { PayrollSettingsService } from '../payroll-settings/payroll-settings.service';
import { StatutoryConfigService } from '../statutory-config/statutory-config.service';
import { getFinancialYear } from '../payroll-settings/financial-year';
import {
  OCCURRENCES_PER_YEAR,
  resolveCurrentRows,
  splitPeriodAtRevisions,
  type PeriodSegment,
} from '../employee-salary-components/salary-structure-math';
import {
  employeeCityClass,
  withCityHra,
} from '../employee-salary-components/city-hra';
import { buildBankAdvice } from './bank-advice';
import { redactHoldForEmployee } from './payroll-hold';
import { buildReadiness, readinessVerdict } from './payroll-readiness';
import { withOpeningBalance } from './opening-balances';
import { HoldPayrollDto } from './dto/hold-payroll.dto';
import {
  computeStructurePreview,
  employerLinesForStructure,
  dropFixedPfEsiOverrides,
  employeeContributionLinesForStructure,
  monthlyFiguresForStructure,
  statutoryCodesOn,
  type SavedStructureRow,
} from './structure-preview';
import { StructurePreviewDto } from './dto/structure-preview.dto';
import type { CityClassName } from '../common/hra-cities';
import {
  isComponentApplicable,
  resolveGroup,
  type ResolvedLine,
} from './resolve-group';
import { extractDependencies } from '../employee-salary-components/component-value-resolution';
import {
  daysInMonth,
  daysInRange,
  clampLeaveDaysToRange,
  lastDayOfMonth,
  round,
} from './payroll-date-math';
import {
  applyStatutoryOverrides,
  type EffectiveConfigsByModule,
  type OverlaidSettings,
} from './statutory-overlay';
import {
  blendedPfCeiling,
  epsWagesForMonth,
  pfCeilingSegments,
} from './pf-ceiling-split';
import {
  cycleKeyOf,
  describeVariablePay,
  parseCycleKey,
  pendingHolds,
  pickCompanyPercent,
  releasedKeys,
  type HeldVariablePay,
} from './variable-pay';
import { todayInOrgTz } from '../common/org-date';
import {
  computeAttendanceSummary,
  payableDaysInRange,
  type AttendanceSummary,
  type DatedAttendanceRowLike,
  type LeaveRowWithType,
} from './attendance-summary';
import {
  dropLeaveRowsOnOffDays,
  employmentWindow,
  hasNoAttendedDay,
  lastCountedDay,
  missingOffDayRows,
  missingAlwaysPresentRows,
  offDayCalendar,
  splitLeavesAroundOffDays,
  absenceSandwichedDates,
  resolveAbsenceSandwich,
  type LeaveRowWithSandwich,
} from './off-days';
import {
  enumerateDateStrings,
  resolveShiftConfigFor,
  type OrganizationAttendancePrefs,
} from '../attendance/attendance-shift-config';
import {
  buildBaseContext,
  deriveStatutoryContext,
  hasDisability,
  npsProfileOf,
  isEsiExcludedEarning,
  esiWagesOf,
  splitEmployerPf,
  ageOnDate,
  EPS_PENSION_AGE,
} from './formula-context';
import {
  calculateTax,
  monthsRemainingInFY,
  type TaxDetails,
  type TaxSlab,
} from './tax-engine';
import { amountInWords } from './number-to-words';
import { DraftPayrollDto } from './dto/draft-payroll.dto';
import { CalculatePayrollDto } from './dto/calculate-payroll.dto';
import { CreateSupplementaryPayrollDto } from './dto/create-supplementary-payroll.dto';
import { ArrearsPreviewDto, CreateArrearsDto } from './dto/arrears.dto';
import {
  BulkChangePaidDateDto,
  ChangePaidDateDto,
  ImportPaymentsDto,
  RecordPaymentDto,
} from './dto/payment.dto';
import { QueryPayrollDto } from './dto/query-payroll.dto';
import { AdjustPayrollDto, PayrollLineDto } from './dto/adjust-payroll.dto';
import {
  BulkTransitionPayrollDto,
  type PayrollTransitionAction,
} from './dto/bulk-transition-payroll.dto';
import { BulkUnlockPayrollDto } from './dto/bulk-unlock-payroll.dto';
import { UnlockPayrollDto } from './dto/unlock-payroll.dto';
import { PublishPayrollDto } from './dto/publish-payroll.dto';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import { PayslipPdfService } from './payslip-pdf.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { paginate, skip } from '../common/pagination';
import { mapWithConcurrency } from '../common/concurrency';
import { issueDocumentNumber } from '../organizations/document-numbering';
import { PayslipEmailQueueService } from './payslip-email-queue.service';
import { SALARY_COMPONENT_CODES } from '../common/reserved-codes';
import { effectiveWorkLocation } from '../common/effective-work-location';
import { LoansService } from '../loans/loans.service';
import { payoffAmount, splitRepayment } from '../loans/loan-math';
import { LeaveBalanceService } from '../leave-balances/leave-balance.service';
import {
  planHalfDayCover,
  halfDayCoverRemark,
  halfDayAllowed,
  type HalfDayCover,
} from './half-day-leave-cover';
import { getLeaveYearConfig } from '../leave-balances/leave-year-config';
import { currentLeaveYear } from '../leave-balances/leave-year';
import { isEligible } from '../leave-balances/leave-eligibility';
import { dmyText } from './format-date';

type Actor = Omit<User, 'password'>;

interface TransitionConfig {
  fromStatuses: PayrollRunStatus[];
  toStatus: PayrollRunStatus;
  atField: 'verifiedAt' | 'approvedAt' | 'lockedAt' | 'paidAt';
  actorField: 'verifiedById' | 'approvedById' | 'lockedById' | 'paidById';
}

// Workflow: Draft -> Calculated -> Verified -> Approved -> Locked -> Paid.
// A single config table (not 4 near-duplicate handlers) drives both the
// single-run and bulk transition endpoints — ported from the old
// backend's TRANSITIONS table.
const PAYROLL_HISTORY_ACTIONS = [
  'PAYROLL_DRAFT_CREATED',
  'PAYROLL_CALCULATED',
  'PAYROLL_ADJUSTED',
  'PAYROLL_VERIFIED',
  'PAYROLL_APPROVED',
  'PAYROLL_LOCKED',
  'PAYROLL_PAID',
  'PAYROLL_MARKED_UNPAID',
  'PAYROLL_UNLOCKED',
  'PAYROLL_RUN_DELETED',
  'PAYROLL_MONTH_DELETED',
];

// Separation of duties: a non-Admin (HR) can never change or sign off their OWN payslip. An Admin is exempt, the
// same carve-out assertNotSelfApproval makes for leave and loans.
function assertNotOwnPayroll(
  actor: { id: string; role: Role },
  employeeId: string,
  action: string,
): void {
  if (actor.role !== Role.ADMIN && actor.id === employeeId) {
    throw new ForbiddenException(
      `You cannot ${action} your own payslip. Another HR user or an Admin must do it.`,
    );
  }
}

// Statuses in which a run's figures may still be rewritten (by calculate or a manual adjustment).
const EDITABLE_RUN_STATUSES: PayrollRunStatus[] = [
  PayrollRunStatus.DRAFT,
  PayrollRunStatus.CALCULATED,
  PayrollRunStatus.VERIFIED,
];

// A final-settlement run is created, approved and paid by the Settlements workflow together with the Settlement
// record; moving it through the generic payroll endpoints would leave the two disagreeing.
function assertNotFinalSettlementRun(run: {
  isFinalSettlement: boolean;
}): void {
  if (run.isFinalSettlement) {
    throw new BadRequestException(
      'This is a final-settlement payslip - manage it from Settlements, not from Payroll.',
    );
  }
}

// A supplementary run's figures are fixed when it is created (its tax was worked out against that month's position);
// to change one, delete it and create it again.
function assertNotSupplementaryRun(
  run: { runSequence: number },
  what: string,
): void {
  if (run.runSequence > 0) {
    throw new BadRequestException(
      `A supplementary payroll cannot be ${what}. Delete it and create a new one instead.`,
    );
  }
}

const TRANSITIONS: Record<PayrollTransitionAction, TransitionConfig> = {
  verify: {
    fromStatuses: [PayrollRunStatus.CALCULATED],
    toStatus: PayrollRunStatus.VERIFIED,
    atField: 'verifiedAt',
    actorField: 'verifiedById',
  },
  approve: {
    fromStatuses: [PayrollRunStatus.VERIFIED],
    toStatus: PayrollRunStatus.APPROVED,
    atField: 'approvedAt',
    actorField: 'approvedById',
  },
  lock: {
    fromStatuses: [PayrollRunStatus.APPROVED],
    toStatus: PayrollRunStatus.LOCKED,
    atField: 'lockedAt',
    actorField: 'lockedById',
  },
  pay: {
    fromStatuses: [PayrollRunStatus.LOCKED],
    toStatus: PayrollRunStatus.PAID,
    atField: 'paidAt',
    actorField: 'paidById',
  },
};

// A run transitionMany() did not move, and why. `reason` carries a
// user-facing explanation for the checks that have one (non-numeric amounts,
// a stale loan EMI at lock).
export interface TransitionSkip {
  id: string;
  status: string;
  reason?: string;
}

// The shape the earnings/deductions JSON columns are read back as.
interface PayrollLineRecord {
  code: string;
  name: string;
  amount: number;
  sourceIds?: string[];
}

export interface CalculatedPayroll {
  attendanceSummary: AttendanceSummary;
  earnings: {
    code: string;
    name: string;
    amount: number;
    taxable?: boolean;
    sourceIds?: string[];
    note?: string;
    cycleKey?: string;
  }[];
  deductions: {
    code: string;
    name: string;
    amount: number;
    sourceIds?: string[];
  }[];
  employerContributions: {
    code: string;
    name: string;
    amount: number;
    // Employer PF only: how the amount splits between EPS (pension) and EPF, for ECR filing.
    breakup?: { eps: number; epf: number; epsWages?: number };
    // The statutory wage base this contribution was calculated on (PF: capped at the ceiling; ESI: gross) — kept
    // on the run so statutory returns (ECR / ESIC) reproduce it without re-deriving it later.
    wages?: number;
  }[];
  taxDetails: TaxDetails | null;
  grossSalary: number;
  // Sum of the earning lines that are taxable (taxable !== false) — the income-tax base for this month, persisted
  // on the run so later months' YTD taxable income doesn't have to re-derive it from grossSalary.
  taxableGross: number;
  totalDeductions: number;
  totalEmployerContributions: number;
  netPay: number;
  ctcMonthly: number;
  financialYear: string;
  // Variable pay not paid this run because the company performance % isn't
  // entered yet — see variable-pay.ts.
  heldVariablePay: HeldVariablePay[];
}

// What an employee may see of their own payroll. Draft and calculated rows are still being worked on by HR and can
// change, so they are not shown (the payslip PDF is already limited to the same statuses).
// An employee sees a payslip only once it is final (LOCKED or PAID). An APPROVED run can still be sent back for
// recalculation when attendance, leave or overtime changes, and the employee must not be shown - or download - amounts
// that may then change.
export const EMPLOYEE_VISIBLE_STATUSES: PayrollRunStatus[] = [
  PayrollRunStatus.LOCKED,
  PayrollRunStatus.PAID,
];

// Why someone is left out of a payroll run for a month, or null when they belong in it: nobody is on payroll for a
// month that ended before they joined, nor (while it is still running) before their joining date arrives.
function notOnPayrollReason(
  joiningDate: Date,
  month: number,
  year: number,
  today: string,
): string | null {
  const joined = joiningDate.toISOString().slice(0, 10);
  if (joined > lastDayOfMonth(month, year)) {
    return `Joined after ${month}/${year} - not on payroll for this month.`;
  }
  if (joined > today) return `Joins on ${joined} - not on payroll yet.`;
  return null;
}

const MONEY_TOTAL_FIELDS = [
  'grossSalary',
  'totalDeductions',
  'totalEmployerContributions',
  'netPay',
  'ctcMonthly',
] as const;
const MONEY_LINE_FIELDS = [
  'earnings',
  'deductions',
  'employerContributions',
] as const;

// Names the first money figure on a run (a calculated snapshot or a stored
// PayrollRun) that is not a finite number, or returns null when every total
// and line amount is finite. A NaN/Infinity amount used to be saved and could
// be verified, approved, locked and paid like any other run (the netPay < 0
// guard is false for NaN). JSON line amounts that were NaN/Infinity come back
// from Postgres as null, so anything that isn't a finite number counts.
export function nonFiniteMoneyField(run: {
  grossSalary: number;
  totalDeductions: number;
  totalEmployerContributions: number;
  netPay: number;
  ctcMonthly: number;
  earnings: unknown;
  deductions: unknown;
  employerContributions: unknown;
}): string | null {
  for (const field of MONEY_TOTAL_FIELDS) {
    if (!Number.isFinite(run[field])) return field;
  }
  for (const field of MONEY_LINE_FIELDS) {
    const lines = run[field];
    if (!Array.isArray(lines)) continue;
    for (const line of lines as { code?: string; amount?: unknown }[]) {
      if (typeof line?.amount !== 'number' || !Number.isFinite(line.amount)) {
        return `${field} line ${line?.code ?? '?'}`;
      }
    }
  }
  return null;
}

// The financial and lifecycle fields of a run that a revision keeps. Everything a payslip, the register and the bank
// export are built from; nothing is derived or looked up later.
const REVISION_FIELDS = [
  'financialYear',
  'status',
  'attendanceSummary',
  'earnings',
  'deductions',
  'employerContributions',
  'taxDetails',
  'heldVariablePay',
  'grossSalary',
  'taxableGross',
  'totalDeductions',
  'totalEmployerContributions',
  'netPay',
  'ctcMonthly',
  'netPayInWords',
  'payslipNumber',
  'calculatedAt',
  'calculatedById',
  'verifiedAt',
  'verifiedById',
  'approvedAt',
  'approvedById',
  'lockedAt',
  'lockedById',
  'paidAt',
  'paidById',
  'paymentMode',
  'paymentReference',
  'paymentDate',
  'designation',
  'departmentName',
  'gradeLevel',
] as const;

// Lines whose amount differs between two versions of a payroll, as {code, kind, from, to} (a missing line counts as 0).
export function changedPayrollLines(
  oldEarnings: { code: string; amount: number }[],
  newEarnings: { code: string; amount: number }[],
  oldDeductions: { code: string; amount: number }[],
  newDeductions: { code: string; amount: number }[],
): { code: string; kind: 'earning' | 'deduction'; from: number; to: number }[] {
  const diff = (
    kind: 'earning' | 'deduction',
    before: { code: string; amount: number }[],
    after: { code: string; amount: number }[],
  ) => {
    const was = new Map(before.map((l) => [l.code, Number(l.amount) || 0]));
    const now = new Map(after.map((l) => [l.code, Number(l.amount) || 0]));
    return [...new Set([...was.keys(), ...now.keys()])]
      .filter((code) => (was.get(code) ?? 0) !== (now.get(code) ?? 0))
      .map((code) => ({
        code,
        kind,
        from: was.get(code) ?? 0,
        to: now.get(code) ?? 0,
      }));
  };
  return [
    ...diff('earning', oldEarnings ?? [], newEarnings ?? []),
    ...diff('deduction', oldDeductions ?? [], newDeductions ?? []),
  ];
}

export function revisionSnapshotOf(run: PayrollRun): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const key of REVISION_FIELDS) snapshot[key] = run[key] ?? null;
  return snapshot;
}

// Last day of a month and the day after a date (YYYY-MM-DD), for paying the rest of a month still running.
const monthEndOf = (month: number, year: number) =>
  `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth(month, year)).padStart(2, '0')}`;
const nextDay = (date: string) =>
  new Date(new Date(`${date}T00:00:00.000Z`).getTime() + 86400000)
    .toISOString()
    .slice(0, 10);

@Injectable()
export class PayrollService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly payrollSettingsService: PayrollSettingsService,
    private readonly statutoryConfigService: StatutoryConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly timelineService: EmployeeTimelineService,
    private readonly payslipPdfService: PayslipPdfService,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly payslipEmailQueueService: PayslipEmailQueueService,
    private readonly emailTemplatesService: EmailTemplatesService,
    private readonly loansService: LoansService,
    @Optional() private readonly leaveBalanceService?: LeaveBalanceService,
  ) {}
  private readonly logger = new Logger(PayrollService.name);

  // Whether ESI was already deducted for this employee earlier in the current ESI contribution period
  // (April-September or October-March). Under the ESI Act an employee covered during a period stays covered until
  // it ends even if wages cross the ceiling mid-period — see ESI_APPLICABLE in formula-context.ts.
  private async hadEsiThisContributionPeriod(
    employeeId: string,
    month: number,
    year: number,
    organizationId: string,
  ): Promise<boolean> {
    const startMonth = month >= 10 ? 10 : month >= 4 ? 4 : 10;
    const startYear = month <= 3 ? year - 1 : year;
    const earlier: { month: number; year: number }[] = [];
    for (
      let m = startMonth, y = startYear;
      y < year || (y === year && m < month);
      m = m === 12 ? 1 : m + 1, y = m === 1 ? y + 1 : y
    ) {
      earlier.push({ month: m, year: y });
    }
    if (earlier.length === 0) return false;
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId,
        isFinalSettlement: false,
        runSequence: 0,
        status: { not: PayrollRunStatus.DRAFT },
        OR: earlier,
      },
      select: { deductions: true, employerContributions: true },
    });
    // Covered means ESI was charged on this employee's wages - their own share OR the employer's. An employee whose
    // average daily wage is Rs 176 or less pays no share (so no ESI deduction line) but is covered all the same and
    // the employer's share is still due; looking only at the deduction lost that coverage when wages later crossed
    // the ceiling inside the same period.
    const charged = (lines: unknown, code: string) =>
      ((lines ?? []) as { code: string; amount: number }[]).some(
        (l) => l.code === code && l.amount > 0,
      );
    return runs.some(
      (r) =>
        charged(r.deductions, 'ESI') ||
        charged(r.employerContributions, 'ESI_EMPLOYER'),
    );
  }

  // Computes a full payroll snapshot for one employee for one month/year.
  // Does NOT persist anything — callers (draft/calculate) decide when to
  // write a PayrollRun row. Ported verbatim from the original release's
  // payrollEngine.js calculatePayroll.
  // Days of the previous month that its payroll paid as present because they had not happened yet (assumedPresentDates on
  // that run), which the person then did not work. Counted from what is recorded now: an Absent or Incomplete day, a
  // working day with no record, or unpaid leave (half a day for a half-day leave). Holidays and weekly offs never count.
  private async priorMonthAssumedLop(
    organizationId: string,
    employee: { id: string; departmentId: string | null },
    month: number,
    year: number,
    weeklyOffs: Parameters<typeof offDayCalendar>[2],
  ): Promise<number> {
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    const prev = await this.scopedPrisma.payrollRun.findFirst({
      where: {
        organizationId,
        employeeId: employee.id,
        month: prevMonth,
        year: prevYear,
        isFinalSettlement: false,
      },
      orderBy: { runSequence: 'desc' },
      select: { attendanceSummary: true },
    });
    const dates = ((
      prev?.attendanceSummary as { assumedPresentDates?: unknown } | null
    )?.assumedPresentDates ?? []) as string[];
    if (!Array.isArray(dates) || dates.length === 0) return 0;
    const from = dates[0];
    const to = dates[dates.length - 1];
    const [rows, leaves, holidays] = await Promise.all([
      this.scopedPrisma.attendance.findMany({
        where: { organizationId, employeeId: employee.id, date: { in: dates } },
        select: { date: true, status: true },
      }),
      this.scopedPrisma.leave.findMany({
        where: {
          organizationId,
          employeeId: employee.id,
          status: LeaveStatus.APPROVED,
          startDate: { lte: to },
          endDate: { gte: from },
        },
        select: {
          startDate: true,
          endDate: true,
          isHalfDay: true,
          leaveType: { select: { isPaid: true } },
        },
      }),
      this.scopedPrisma.holiday.findMany({
        where: {
          organizationId,
          AND: [holidayInEffect],
          isOptional: false,
          date: { in: dates },
          OR: employee.departmentId
            ? [{ departmentId: null }, { departmentId: employee.departmentId }]
            : [{ departmentId: null }],
        },
        select: { date: true },
      }),
    ]);
    const calendar = offDayCalendar(
      from,
      to,
      weeklyOffs,
      holidays.map((h) => h.date),
    );
    const statusOn = new Map(rows.map((r) => [r.date, r.status]));
    let lop = 0;
    for (const d of dates) {
      const unpaidLeave = leaves.find(
        (l) => !l.leaveType.isPaid && l.startDate <= d && l.endDate >= d,
      );
      if (unpaidLeave) {
        lop += unpaidLeave.isHalfDay ? 0.5 : 1;
        continue;
      }
      if (
        leaves.some(
          (l) => l.leaveType.isPaid && l.startDate <= d && l.endDate >= d,
        )
      )
        continue;
      const status = statusOn.get(d);
      if (
        status === AttendanceStatus.ABSENT ||
        status === AttendanceStatus.INCOMPLETE
      ) {
        lop += 1;
        continue;
      }
      if (
        !status &&
        !calendar.weeklyOffDates.has(d) &&
        !calendar.holidayDates.has(d)
      )
        lop += 1;
    }
    return lop;
  }

  async calculatePayroll(
    employeeId: string,
    month: number,
    year: number,
    organizationId: string,
    // lopDaysOverride: used by adjust()'s manual LOP correction to re-run
    // this whole engine — formula components, proration, statutory
    // deductions, tax — against a corrected day count instead of what
    // attendance/leave records alone would have produced. Every other
    // input (attendance rows, leave rows, overtime, salary structure) is
    // still read fresh, exactly as a normal calculate() would.
    options?: {
      lopDaysOverride?: number;
      // The same for Leave Without Pay days (unpaid leave): a manual correction made when editing the run.
      lwpDaysOverride?: number;
      // Late-mark days of pay deducted, typed by hand when editing the run: replaces what the late-mark rule gives, and the
      // Late Mark Deduction line is worked out again from it.
      latePenaltyDaysOverride?: number;
      // Final settlement: the pending-salary preview is allowed to be negative (the settlement nets it against
      // recoveries), tax is trued up on actual income (no projection of months that will not be worked), and
      // one-off taxable settlement payments (leave encashment, bonus) are taxed with it.
      finalSettlement?: {
        extraTaxableEarnings: number;
        // The LWD month was already paid (and taxed) by a locked regular run — only the extras are taxed now.
        monthAlreadyPaid: boolean;
        // YYYY-MM-DD last working day. Days after it are outside the employment, so they pay nothing and count as
        // neither unpaid nor paid weekly offs.
        lastWorkingDay: string;
      };
      // Supplementary run tax probe: adds this much taxable pay to the month's income, so the difference in annual tax
      // against a run without it is the tax the supplementary payment itself causes. Nothing else changes.
      supplementary?: { extraTaxable: number };
    },
  ): Promise<CalculatedPayroll> {
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: employeeId, organizationId },
    });
    if (!employee) throw new NotFoundException('Employee not found.');

    const settingsRow =
      await this.payrollSettingsService.getOrCreate(organizationId);
    // Last day of the period (not the 1st) so a revision effective any
    // time during the month is picked up when that month is processed.
    const periodDate = lastDayOfMonth(month, year);

    const effectiveConfigs: EffectiveConfigsByModule = {};
    for (const statutoryModule of Object.values(StatutoryModule)) {
      const { version } = await this.statutoryConfigService.getEffective(
        statutoryModule,
        periodDate,
        organizationId,
      );
      if (version) {
        effectiveConfigs[statutoryModule] = {
          config: version.config,
          isEnabled: version.isEnabled,
        };
      }
    }
    const settings = applyStatutoryOverrides(settingsRow, effectiveConfigs);
    // A PF version that starts part-way through the month (e.g. the 17-Sep-2026 ceiling change) splits the PF ceiling.
    const pfSegments = settings.pfEnabled
      ? await this.pfCeilingSegmentsFor(month, year, periodDate, organizationId)
      : [];

    const totalDaysInMonth = daysInMonth(month, year);
    const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
    const monthEndStr = `${monthPrefix}-${String(totalDaysInMonth).padStart(2, '0')}`;

    const [
      attendanceRows,
      leaveRows,
      overtimeRows,
      holidayRows,
      department,
      org,
    ] = await Promise.all([
      this.scopedPrisma.attendance.findMany({
        where: {
          organizationId,
          employeeId,
          date: { startsWith: monthPrefix },
        },
      }),
      this.scopedPrisma.leave.findMany({
        where: {
          organizationId,
          employeeId,
          status: LeaveStatus.APPROVED,
          startDate: { lte: monthEndStr },
          endDate: { gte: `${monthPrefix}-01` },
        },
        include: {
          leaveType: {
            select: { isPaid: true, salaryImpactPercent: true, rules: true },
          },
        },
      }),
      // Overtime switched off for the org: no overtime reaches the payslip.
      this.scopedPrisma.overtimeRecord.findMany({
        where: {
          organizationId,
          employeeId,
          status: OvertimeStatus.APPROVED,
          date: { gte: `${monthPrefix}-01`, lte: monthEndStr },
        },
        // take: 0 returns nothing - used when the org has switched Overtime off.
        take: (await isOvertimePayEnabled(this.scopedPrisma, organizationId))
          ? undefined
          : 0,
      }),
      // The holidays that apply to this employee (company-wide plus their own department's), optional ones excluded.
      this.scopedPrisma.holiday.findMany({
        where: {
          organizationId,
          AND: [holidayInEffect],
          isOptional: false,
          date: { startsWith: monthPrefix },
          OR: employee.departmentId
            ? [{ departmentId: null }, { departmentId: employee.departmentId }]
            : [{ departmentId: null }],
        },
        select: { date: true },
      }),
      employee.departmentId
        ? this.scopedPrisma.department.findFirst({
            where: { id: employee.departmentId, organizationId },
          })
        : Promise.resolve(null),
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: {
          attendancePayrollPrefs: true,
          orgPayrollAttendancePrefs: true,
          timezone: true,
        },
      }),
    ]);

    // Weekly offs and holidays are paid days even when no attendance row was ever written for them (an imported or
    // backfilled month, or one the daily job never ran for). The days before the employee joined are not unpaid
    // leave, they are simply outside their employment. See off-days.ts.
    const { weeklyOffs } = resolveShiftConfigFor(
      department,
      employee,
      org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
    );
    // A month still running is paid for the days that have finished so far (up to yesterday - today is not over yet),
    // not for days to come: those are neither unpaid nor paid weekly offs yet. A final settlement does its own period
    // handling.
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    // A regular run for someone leaving stops at their last working day (exitDate, kept in step with the offboarding
    // case): paying the whole month and then calling the settlement's pending salary "already paid" overpaid them for
    // the days after they had left.
    const runThrough = lastCountedDay(today, month, year);
    const employed = employmentWindow(
      employee.joiningDate,
      month,
      year,
      options?.finalSettlement
        ? options.finalSettlement.lastWorkingDay
        : employee.exitDate && employee.exitDate < runThrough
          ? employee.exitDate
          : runThrough,
    );
    const elapsedAttendanceRows = attendanceRows.filter(
      (r) => r.date <= employed.to,
    );
    // A rule set that pays a fixed amount per overtime hour (Overtime rule sets): each record takes the set in force for
    // its own date, and is then paid hours x multiplier x that amount, or hours x the flat amount for its type when the set
    // pays flat (OT_FIXED_PAY), instead of from the salary.
    const otRuleSets = overtimeRows.length
      ? await this.scopedPrisma.overtimeRuleSet.findMany({
          where: { organizationId, isActive: true },
        })
      : [];
    const otPerson = {
      id: employee.id,
      departmentId: employee.departmentId,
      employeeType: employee.employeeType,
      designation: employee.designation,
    };
    const elapsedOvertimeRows = overtimeRows
      .filter((o) => o.date <= employed.to)
      .map((o) => {
        const fixed = fixedOvertimeRateOf(
          pickRuleSet(otRuleSets, otPerson, o.date),
          o.type,
        );
        return {
          ...o,
          fixedHourlyAmount: fixed?.amount ?? null,
          fixedIsFlat: fixed?.flat ?? false,
        };
      });
    const elapsedLeaveRows = leaveRows
      .filter((l) => l.startDate <= employed.to)
      .map((l) => ({
        ...l,
        endDate: l.endDate > employed.to ? employed.to : l.endDate,
      }));
    const calendar = offDayCalendar(
      employed.from,
      employed.to,
      weeklyOffs,
      holidayRows.map((h) => h.date),
    );
    const leaveInputs = elapsedLeaveRows.map((l) => ({
      startDate: l.startDate,
      endDate: l.endDate,
      isHalfDay: l.isHalfDay,
      leaveType: l.leaveType,
      // A weekly off or holiday inside a leave is only part of the leave when its type's sandwich rule takes that
      // kind of day in.
      sandwich: sandwichKindsOf(
        l.leaveType.rules as Partial<LeaveRules> | null,
      ),
    }));
    // Approving a leave stamps ON_LEAVE on its weekends/holidays too; without the sandwich rule those go back to being
    // paid off days.
    // An "always present" employee's working days with no row are Present, not Loss of Pay.
    const keptRows = [
      ...dropLeaveRowsOnOffDays(elapsedAttendanceRows, calendar, leaveInputs),
      ...missingAlwaysPresentRows(
        employee,
        calendar,
        employed.from,
        employed.to,
        new Set(elapsedAttendanceRows.map((r) => r.date)),
        elapsedLeaveRows,
      ),
    ];
    const leaves: LeaveRowWithSandwich[] = splitLeavesAroundOffDays(
      leaveInputs,
      calendar,
    );
    // Nobody who was absent on every working day of the period is paid for the weekly offs and holidays in between.
    const absentThroughout = hasNoAttendedDay(
      keptRows,
      leaves,
      calendar,
      employed.from,
      employed.to,
    );
    // The company's sandwich rule for absences: off days between two unpaid working days are not paid either.
    const sandwichedOffDays = absenceSandwichedDates(
      keptRows,
      leaves,
      calendar,
      employed.from,
      employed.to,
      resolveAbsenceSandwich(org?.orgPayrollAttendancePrefs),
    );
    const attendanceForPay = absentThroughout
      ? keptRows.filter(
          (r) =>
            r.status !== AttendanceStatus.WEEKLY_OFF &&
            r.status !== AttendanceStatus.HOLIDAY,
        )
      : [
          ...keptRows,
          ...missingOffDayRows(calendar, new Set(keptRows.map((r) => r.date))),
        ].filter((r) => !sandwichedOffDays.has(r.date));
    // The company covers half days from leave (Attendance rules): each half day worked (late arrival or short hours, not
    // a half-day leave) takes 0.5 day from the first listed leave type with balance and is paid in full; the leave is
    // recorded when the run is locked (afterLock). Not for a final settlement, which settles the leave balance itself.
    // The company deducts half a day's pay for a Half Day (Attendance rules; off = a Half Day is paid in full): the half
    // days the attendance engine marked (late arrival past the cut-off, or too few hours) pay 0.5. A half-day leave's own
    // stamp (source SYSTEM) is paid through the leave as before.
    const dayRules = resolveAttendanceRules(org?.attendancePayrollPrefs);
    const rowsForPay = dayRules.halfDayDeduction
      ? attendanceForPay.map((r) =>
          r.status === AttendanceStatus.HALF_DAY &&
          (r as { source?: unknown }).source !== AttendanceSource.SYSTEM
            ? { ...r, halfDayUnpaid: true }
            : r,
        )
      : attendanceForPay;
    const halfDayCover =
      options?.finalSettlement || absentThroughout || !dayRules.halfDayDeduction
        ? []
        : await this.planHalfDayLeaveCover(
            employee,
            attendanceForPay,
            leaves,
            org?.attendancePayrollPrefs,
            organizationId,
          );
    const leavesForPay = [
      ...leaves,
      ...halfDayCover.map((c) => ({
        startDate: c.date,
        endDate: c.date,
        isHalfDay: true,
        leaveType: { isPaid: true, salaryImpactPercent: 100, rules: null },
      })),
    ];
    const attendanceSummary = computeAttendanceSummary(
      rowsForPay,
      leavesForPay,
      elapsedOvertimeRows,
      month,
      year,
      employed.daysBeforeJoining + employed.daysNotElapsed,
    );
    if (halfDayCover.length > 0)
      attendanceSummary.halfDayLeaveCover = halfDayCover;
    attendanceSummary.daysBeforeJoining = employed.daysBeforeJoining;
    // The company's late-mark rule: late marks beyond the free ones cost days of pay (the Late Mark Deduction line).
    attendanceSummary.latePenaltyDays = latePenaltyDays(
      attendanceSummary.lateMarks,
      resolveAttendanceRules(org?.attendancePayrollPrefs),
    );
    if (options?.latePenaltyDaysOverride !== undefined) {
      attendanceSummary.latePenaltyDays = round(
        options.latePenaltyDaysOverride,
        'nearest',
        2,
      );
    }
    attendanceSummary.absenceSandwichDays = absentThroughout
      ? 0
      : sandwichedOffDays.size;
    // Payroll run before the month is over (e.g. November run on the 28th): the days still to come, up to the month end or
    // the person's last working day, are paid as present. Approved unpaid leave already on those dates is still unpaid. A
    // final settlement and days after someone's exit stay unpaid. Nothing is taken back later if they turn out absent.
    let notElapsed = employed.daysNotElapsed;
    if (
      !options?.finalSettlement &&
      runThrough < monthEndOf(month, year) &&
      employed.to === runThrough &&
      !absentThroughout
    ) {
      const lastPaid =
        employee.exitDate && employee.exitDate < monthEndOf(month, year)
          ? employee.exitDate
          : monthEndOf(month, year);
      const firstFuture = nextDay(runThrough);
      if (
        firstFuture <= lastPaid &&
        employed.daysBeforeJoining < daysInMonth(month, year)
      ) {
        const start = firstFuture > employed.from ? firstFuture : employed.from;
        const futureDays = start <= lastPaid ? daysInRange(start, lastPaid) : 0;
        const futureUnpaid = leaveRows
          .filter((l) => !l.leaveType.isPaid)
          .reduce((n, l) => n + clampLeaveDaysToRange(l, start, lastPaid), 0);
        const assumed = Math.max(0, futureDays - futureUnpaid);
        // The exact dates paid as present, so next month's payroll can deduct any of them the person then missed.
        const unpaidDates = new Set<string>();
        for (const l of leaveRows.filter(
          (x) => !x.leaveType.isPaid && !x.isHalfDay,
        )) {
          for (
            let d = l.startDate > start ? l.startDate : start;
            d <= l.endDate && d <= lastPaid;
            d = nextDay(d)
          )
            unpaidDates.add(d);
        }
        const assumedDates: string[] = [];
        for (let d = start; d <= lastPaid; d = nextDay(d))
          if (!unpaidDates.has(d)) assumedDates.push(d);
        attendanceSummary.assumedPresentDates = assumedDates;
        attendanceSummary.presentDays += assumed;
        if (attendanceSummary.workedDays !== undefined)
          attendanceSummary.workedDays += assumed;
        attendanceSummary.payableDays = Math.min(
          attendanceSummary.totalDaysInMonth,
          attendanceSummary.payableDays + assumed,
        );
        attendanceSummary.unpaidLeaveDays += futureUnpaid;
        attendanceSummary.assumedPresentDays = assumed;
        notElapsed = Math.max(0, notElapsed - futureDays);
      }
    }
    attendanceSummary.daysNotElapsed = notElapsed;
    // Last month was paid before it ended: any of those days paid as present that the person then did not work (absent,
    // unmarked on a working day, incomplete, or unpaid leave approved later) is Loss of Pay in this month's run.
    if (!options?.finalSettlement) {
      const carried = await this.priorMonthAssumedLop(
        organizationId,
        employee,
        month,
        year,
        weeklyOffs,
      );
      if (carried > 0) {
        // Each missed day is worth a day of LAST month's pay (its own day count), so it is taken out of this month's
        // payable days scaled by this month's length: 2 November days (30-day month) = 2 x 31/30 December days.
        const prevMonth = month === 1 ? 12 : month - 1;
        const prevYear = month === 1 ? year - 1 : year;
        const equivalent =
          (carried * daysInMonth(month, year)) /
          daysInMonth(prevMonth, prevYear);
        attendanceSummary.priorMonthLopDays = carried;
        attendanceSummary.lopDays = round(
          attendanceSummary.lopDays + carried,
          'nearest',
          2,
        );
        attendanceSummary.payableDays = Math.max(
          0,
          round(attendanceSummary.payableDays - equivalent, 'nearest', 4),
        );
      }
    }
    // Payable days before a manual LOP correction replaces them (a month split by a mid-month revision is paid
    // segment by segment from raw attendance, so the correction has to be carried into the segments as well).
    const computedPayableDays = attendanceSummary.payableDays;
    if (
      options?.lopDaysOverride !== undefined ||
      options?.lwpDaysOverride !== undefined
    ) {
      // Inverse of computeAttendanceSummary's own lopDays formula —
      // payableDays moves opposite LOP and LWP so everything downstream (formula
      // proration, LOP_DAYS/PAYABLE_DAYS in formula-context.ts, statutory
      // and tax calculations) sees a fully consistent corrected summary.
      if (options?.lopDaysOverride !== undefined) {
        attendanceSummary.lopDays = round(
          options.lopDaysOverride,
          'nearest',
          2,
        );
      }
      if (options?.lwpDaysOverride !== undefined) {
        attendanceSummary.unpaidLeaveDays = round(
          options.lwpDaysOverride,
          'nearest',
          2,
        );
      }
      attendanceSummary.payableDays = Math.max(
        0,
        round(
          attendanceSummary.totalDaysInMonth -
            attendanceSummary.lopDays -
            attendanceSummary.unpaidLeaveDays -
            employed.daysBeforeJoining -
            notElapsed,
          'nearest',
          2,
        ),
      );
    }
    const roundAmount = (n: number) =>
      round(n, settings.roundingRule, settings.roundingDecimals);

    // State-wise statutory rules (LWF, Professional Tax): the employee's state is their effective work
    // location's state (own override, else the department's). Only looked up when the org actually has state rates configured, so orgs on the single
    // org-wide rate pay no extra query.
    let state: string | null = null;
    if (
      (settings.lwfStateRates.length > 0 || settings.ptStateRates.length > 0) &&
      (employee.departmentId || employee.workLocationId)
    ) {
      const loc = await this.scopedPrisma.user.findFirst({
        where: { id: employeeId, organizationId },
        select: {
          workLocation: { select: { state: true } },
          department: {
            select: { workLocation: { select: { state: true } } },
          },
        },
      });
      state = (loc && effectiveWorkLocation(loc)?.state) || null;
    }

    const baseContext = buildBaseContext(attendanceSummary, settings, month, {
      state,
      gender: employee.gender,
      lwfExempt: employee.lwfExempt,
    });

    const [masterComponents, overrideRows, cityClass] = await Promise.all([
      this.scopedPrisma.salaryComponent.findMany({
        where: { organizationId, isActive: true },
        orderBy: { displayOrder: 'asc' },
      }),
      this.scopedPrisma.employeeSalaryComponent.findMany({
        where: { organizationId, employeeId },
      }),
      employeeCityClass(this.scopedPrisma, employeeId, organizationId),
    ]);
    // HRA without a saved line of its own follows the work location's city class (50% metro / 40% / 0 rural).
    const allComponents = withCityHra(masterComponents, cityClass);
    const currentOverrides = resolveCurrentRows(overrideRows, periodDate);
    // Without a salary structure there is nothing to pay from: HRA and the like are calculated off Basic, so the row
    // would come out as a "calculated" payslip of zeros. Fail this employee with a reason instead.
    if (
      !options?.finalSettlement &&
      !currentOverrides.some((r) => r.isEnabled)
    ) {
      throw new Error(
        'No salary structure is set for this employee for this month - add their salary components (Employees > Salary) before running payroll',
      );
    }
    const overridesByCode = new Map<string, EmployeeSalaryComponent>(
      currentOverrides.map((r) => [r.componentCode, r]),
    );
    // PF and ESI (both shares) follow the statutory settings, as on the salary screen: a fixed amount saved on the
    // structure goes stale when the settings change and would make the payslip differ from what the screen shows.
    dropFixedPfEsiOverrides(allComponents, overridesByCode);

    const applicable = allComponents.filter((c) =>
      this.isApplicable(
        c,
        overridesByCode.get(c.code) ?? null,
        month,
        settings,
      ),
    );

    // A formula/percentage component (e.g. the default HRA, 40% of BASIC)
    // can reference a real component's code that exists in the org but
    // isn't applicable *for this employee* — BASIC is FIXED/opt-in, so an
    // employee with no override for it never has BASIC in scope even
    // though HRA still auto-applies. Without this, resolveComponentValue
    // throws "Unknown reference" for every such employee instead of
    // treating the un-opted-in base as 0, which is what "40% of a Basic
    // this employee was never given" actually means.
    const applicableCodes = new Set(applicable.map((c) => c.code));
    for (const c of allComponents) {
      if (!applicableCodes.has(c.code)) baseContext[c.code] = 0;
    }

    const earningComponents = applicable.filter(
      (c) =>
        c.type === SalaryComponentType.EARNING && !c.isEmployerContribution,
    );
    const attendanceProration =
      attendanceSummary.totalDaysInMonth > 0
        ? attendanceSummary.payableDays / attendanceSummary.totalDaysInMonth
        : 1;

    // A salary revision effective partway through the month used to be
    // resolved once, as of month end, so the whole month was paid at the new
    // rate. The month is now split at every revision boundary and each part
    // paid at the rate in force for it; with no mid-month revision (the
    // usual case) there is one segment and the calculation is unchanged.
    // Only earning revisions split the month — deductions and employer
    // contributions are derived from the combined earnings as before.
    const earningCodes = new Set(
      allComponents
        .filter(
          (c) =>
            c.type === SalaryComponentType.EARNING && !c.isEmployerContribution,
        )
        .map((c) => c.code),
    );
    const segments = splitPeriodAtRevisions(
      overrideRows.filter((r) => earningCodes.has(r.componentCode)),
      `${monthPrefix}-01`,
      periodDate,
    );
    const earningsResults =
      segments.length === 1
        ? this.resolveGroup(
            earningComponents,
            overridesByCode,
            baseContext,
            attendanceProration,
            roundAmount,
          ).results
        : this.resolveSegmentedEarnings({
            segments,
            overrideRows,
            allComponents,
            month,
            settings,
            baseContext,
            attendanceRows: rowsForPay,
            leaves: leavesForPay,
            totalDaysInMonth,
            roundAmount,
            payableDaysOverride:
              options?.lopDaysOverride !== undefined ||
              options?.lwpDaysOverride !== undefined
                ? {
                    computed: computedPayableDays,
                    corrected: attendanceSummary.payableDays,
                  }
                : undefined,
          });

    // What the days not paid took out of the earnings, split between Leave Without Pay and Absent / unmarked days by their
    // share of the unpaid days, so the payslip can show it under Deductions (the earnings above are already reduced).
    // The same earnings are resolved once more at full attendance; a month split by a mid-month revision is left out.
    if (segments.length === 1 && attendanceProration < 1) {
      const fullEarnings = this.resolveGroup(
        earningComponents,
        overridesByCode,
        baseContext,
        1,
        roundAmount,
      ).results;
      const sum = (lines: { amount: number }[]) =>
        lines.reduce((t, l) => t + l.amount, 0);
      const cut = Math.max(0, sum(fullEarnings) - sum(earningsResults));
      const unpaid =
        attendanceSummary.unpaidLeaveDays + attendanceSummary.lopDays;
      if (cut > 0 && unpaid > 0) {
        attendanceSummary.lwpPayCut = roundAmount(
          (cut * attendanceSummary.unpaidLeaveDays) / unpaid,
        );
        attendanceSummary.lopPayCut = roundAmount(
          cut - attendanceSummary.lwpPayCut,
        );
      }
    }

    const financialYear = getFinancialYear(
      month,
      year,
      settings.financialYearStartMonth,
    );

    // Variable Pay — a non-monthly earning is scaled by the employee's
    // PerformanceRating.payoutPercentage for this financial year (no rating
    // on file -> 100%) and, when Company Performance is enabled, also by the
    // company's achievement % — held until that % is entered. See
    // applyVariablePay and variable-pay.ts.
    const variableEarningCodes = new Set(
      earningsResults
        .filter(
          (l) =>
            l.component && l.component.payFrequency !== PayFrequency.MONTHLY,
        )
        .map((l) => l.code),
    );
    const { held: heldVariablePay, released: releasedVariableLines } =
      await this.applyVariablePay({
        organizationId,
        employeeId,
        departmentId: employee.departmentId,
        month,
        year,
        financialYear,
        enabled: settingsRow.companyPerformanceEnabled,
        roundingRule: settings.roundingRule,
        roundingDecimals: settings.roundingDecimals,
        earningsResults,
        variableEarningCodes,
        allComponents,
        overrideRows,
        baseContext,
        roundAmount,
      });

    // Any approved-but-not-yet-processed leave encashment gets folded in
    // as an earning line — stays APPROVED (not PROCESSED) until the run
    // that pays it out is locked (Batch 8b), so recalculating before lock
    // always reflects the current approved-unprocessed total.
    const pendingEncashments = await this.scopedPrisma.leaveEncashment.findMany(
      {
        where: {
          organizationId,
          employeeId,
          status: LeaveEncashmentStatus.APPROVED,
        },
      },
    );
    const encashmentAmount = pendingEncashments.reduce(
      (s, r) => s + r.amount,
      0,
    );
    const rawEarningsLines: ResolvedLine[] = [
      ...earningsResults,
      ...releasedVariableLines,
    ];
    if (encashmentAmount > 0) {
      rawEarningsLines.push({
        code: 'LEAVE_ENCASHMENT',
        name: 'Leave Encashment',
        amount: encashmentAmount,
        taxable: true,
        sourceIds: pendingEncashments.map((e) => e.id),
      });
    }

    // Arrears of earlier months recorded on this month's payroll (kept on the run, so a recalculation keeps them).
    const arrears = arrearLines(
      options?.finalSettlement
        ? []
        : await this.storedArrears(employeeId, month, year, organizationId),
    );
    for (const a of arrears.earnings)
      rawEarningsLines.push({ ...a, taxable: true });
    const arrearsPaid = arrears.earnings.reduce((s, a) => s + a.amount, 0);

    // Round every earning line exactly once, here, and use these rounded
    // amounts for everything downstream (the gross total, the context
    // value later components/tax can reference, and the persisted
    // `earnings` array) — previously the gross total was rounded from the
    // *raw* unrounded sum while the displayed `earnings` array rounded
    // each line independently afterward, so "sum of the lines shown on
    // the payslip" could differ from "gross shown on the payslip" by the
    // smallest rounding unit (e.g. three lines of 10.005 each round
    // individually to 10.01, summing to 30.03, while the raw total 30.015
    // rounds to 30.02 — a visible ₹0.01 mismatch).
    const earningsLines: ResolvedLine[] = rawEarningsLines.map((e) => ({
      ...e,
      amount: round(e.amount, settings.roundingRule, settings.roundingDecimals),
    }));

    // NOTE: includeInGross is deliberately NOT applied here. Excluding a
    // line from gross also excludes it from netPay (= gross - deductions),
    // i.e. it would stop being paid at all — and "pay it but keep it out of
    // the statutory base" needs netPay and the payslip's
    // "Gross - Deductions" band to grow a separate non-gross earnings
    // concept first. Every seeded component with includeInGross:false is an
    // employer contribution, which never reaches earningsLines anyway, so
    // this only affects custom components. Flagged rather than guessed.
    const grossSalary = round(
      earningsLines.reduce((s, e) => s + e.amount, 0),
      settings.roundingRule,
      settings.roundingDecimals,
    );
    const taxableGross = round(
      earningsLines
        .filter((e) => e.taxable !== false)
        .reduce((s, e) => s + e.amount, 0),
      settings.roundingRule,
      settings.roundingDecimals,
    );
    // The context the deduction and employer formulas see carries each
    // earning at exactly the amount printed on the payslip. It used to carry
    // the raw unrounded (and, for variable pay, unscaled) value, so e.g. PF
    // was 12% of 14516.13 while the payslip showed Basic 14516.
    const afterEarnings: Record<string, number> = { ...baseContext };
    for (const line of earningsLines) {
      if (line.component) afterEarnings[line.code] = line.amount;
    }
    afterEarnings.GROSS_EARNINGS = grossSalary;
    // ESIC wages exclude non-monthly pay (annual bonus, variable payouts) and the earnings switched off for ESI (bonus,
    // HRA, conveyance, ...), which count only up to 50% of pay when the Labour Codes rule is on.
    const monthlyLines = earningsLines.filter(
      (l) => l.component && l.component.payFrequency === PayFrequency.MONTHLY,
    );
    afterEarnings.ESI_WAGES = esiWagesOf(
      monthlyLines.reduce((s, l) => s + l.amount, 0),
      monthlyLines
        .filter((l) => isEsiExcludedEarning(l.component!))
        .reduce((s, l) => s + l.amount, 0),
      settings.esiUseWagesRule,
    );
    // What the structure pays for a FULL month (no LOP/joining proration): ESI coverage and bonus eligibility are
    // judged on this rate, not on a part month's earnings.
    const fullMonthLines = this.recurringMonthlyEarnings(
      earningComponents,
      overridesByCode,
      baseContext,
      roundAmount,
    );
    if (fullMonthLines) {
      afterEarnings.FULL_MONTH_ESI_WAGES = esiWagesOf(
        fullMonthLines.reduce((sum, l) => sum + l.amount, 0),
        fullMonthLines
          .filter((l) => l.component && isEsiExcludedEarning(l.component))
          .reduce((sum, l) => sum + l.amount, 0),
        settings.esiUseWagesRule,
      );
      // Everything the structure pays for a full month (monthly earnings, before LOP / joining proration): a day's pay
      // for the late-mark deduction is this / the days in the month.
      afterEarnings.FULL_MONTH_GROSS = fullMonthLines.reduce(
        (sum, l) => sum + l.amount,
        0,
      );
      afterEarnings.FULL_MONTH_BASIC_DA = fullMonthLines
        .filter((l) => l.code === 'BASIC' || l.code === 'DA')
        .reduce((sum, l) => sum + l.amount, 0);
    }
    if (!afterEarnings.FULL_MONTH_GROSS)
      afterEarnings.FULL_MONTH_GROSS = afterEarnings.GROSS_EARNINGS ?? 0;
    // Wage bases and the ESI coverage flag — all depend on this month's gross, so they're derived here.
    Object.assign(
      afterEarnings,
      deriveStatutoryContext(
        // Arrears carry their own PF/ESI (priced in their own month), so they stay out of this month's wage bases.
        { ...afterEarnings, GROSS_EARNINGS: grossSalary - arrearsPaid },
        settings,
        settings.esiEnabled
          ? await this.hadEsiThisContributionPeriod(
              employeeId,
              month,
              year,
              organizationId,
            )
          : false,
        allComponents.filter((c) => c.countsTowardsPfWages).map((c) => c.code),
        hasDisability(employee.personalData),
        {
          ...npsProfileOf(employee.personalData),
          extraWageCodes: allComponents
            .filter((c) => c.countsTowardsNpsWages)
            .map((c) => c.code),
        },
        allComponents
          .filter((c) => c.countsTowardsGratuityWages)
          .map((c) => c.code),
      ),
    );
    // Charge the month's PF wages at each period's own ceiling (see pf-ceiling-split.ts). The blended figure stands in
    // for the ceiling in every PF formula, the EPS/EPF split and the stored wages the ECR reads.
    let pfSettings = settings;
    // "Contribute on actual wages": the PF formulas' ceiling becomes the employee's own PF wages for the month (never below
    // the statutory ceiling). pfSettings keeps the real ceiling, which still limits EPS and the EDLI/ECR wage bases.
    const pfOnActual =
      settings.pfOnActualWages && settings.pfEnabled
        ? Math.max(afterEarnings.PF_WAGES ?? 0, settings.pfWageCeiling)
        : null;
    if (pfOnActual !== null) {
      afterEarnings.PF_WAGE_CEILING = pfOnActual;
    }
    const blendedPf =
      pfOnActual !== null
        ? null
        : blendedPfCeiling(afterEarnings.PF_WAGES ?? 0, pfSegments);
    if (blendedPf) {
      const wageCeiling = Math.round(blendedPf.wageCeiling);
      const edliMax = Math.round(blendedPf.edliMax);
      afterEarnings.PF_WAGE_CEILING = wageCeiling;
      afterEarnings.PF_EDLI_MAX = edliMax;
      pfSettings = {
        ...settings,
        pfWageCeiling: wageCeiling,
        pfEdliMax: edliMax,
      };
    }

    const deductionComponents = applicable.filter(
      (c) =>
        c.type === SalaryComponentType.DEDUCTION &&
        !c.isEmployerContribution &&
        c.statutoryKey !== StatutoryKey.INCOME_TAX,
    );
    const { results: deductionsResults, context: afterDeductions } =
      this.resolveGroup(
        deductionComponents,
        overridesByCode,
        afterEarnings,
        attendanceProration,
        roundAmount,
      );

    // Perquisite of a concessional employer loan (below the SBI benchmark rate): taxable, but not paid out. Added to the
    // income base each month (and kept in the run's taxableGross so year-to-date and Form 130 carry it).
    let perquisiteMonthly = 0;
    if (settingsRow.perquisiteLoanBenchmarkRate > 0) {
      const loans = await this.scopedPrisma.loan.findMany({
        where: {
          organizationId,
          employeeId,
          status: LoanStatus.ACTIVE,
          loanType: LoanType.LOAN,
        },
        select: { outstandingBalance: true, interestRate: true },
      });
      // No perquisite while the total outstanding stays within 20,000.
      const total = loans.reduce((s, l) => s + l.outstandingBalance, 0);
      if (total > 20000) {
        perquisiteMonthly = Math.round(
          loans.reduce(
            (s, l) =>
              s +
              (l.outstandingBalance *
                Math.max(
                  0,
                  settingsRow.perquisiteLoanBenchmarkRate - l.interestRate,
                )) /
                100 /
                12,
            0,
          ),
        );
      }
    }
    const taxableForTax = taxableGross + perquisiteMonthly;

    let taxDetails: TaxDetails | null = null;
    const incomeTaxComponent = applicable.find(
      (c) => c.statutoryKey === StatutoryKey.INCOME_TAX,
    );
    if (incomeTaxComponent && settings.incomeTaxEnabled) {
      const storedDeclaration =
        await this.scopedPrisma.employeeTaxDeclaration.findFirst({
          where: { organizationId, employeeId, financialYear },
        });
      // The regime the employee (or HR) chose drives TDS from the first run, whatever state the declaration is in:
      // intimating the regime to the employer is separate from proving investments. The declared figures are another
      // matter: a DRAFT is work in progress and never counts, and with "require verification" on only a VERIFIED
      // declaration does - until then the employee is taxed under their regime with no declared deductions.
      const declaration =
        storedDeclaration &&
        (storedDeclaration.status === TaxDeclarationStatus.VERIFIED ||
          (storedDeclaration.status === TaxDeclarationStatus.SUBMITTED &&
            !settingsRow.taxDeclarationRequiresVerification))
          ? storedDeclaration
          : // Section 89 relief is entered by HR, not declared by the employee: it counts whatever state the declaration is in.
            (storedDeclaration?.section89Relief ?? 0) > 0
            ? { section89Relief: storedDeclaration!.section89Relief }
            : null;
      const regime = storedDeclaration?.regimeChosen ?? TaxRegime.NEW;
      let taxSlabConfig = await this.scopedPrisma.taxSlabConfig.findFirst({
        where: { organizationId, financialYear, regime, isActive: true },
      });
      // A new financial year starts on 1 April with no slab rows of its own. Carry the organization's most recent
      // earlier configuration for this regime forward (slabs are normally unchanged year to year) instead of failing
      // every employee's April run; HR can still edit the new year's slabs afterwards.
      if (!taxSlabConfig) {
        const previous = await this.scopedPrisma.taxSlabConfig.findFirst({
          where: {
            organizationId,
            regime,
            isActive: true,
            financialYear: { lt: financialYear },
          },
          orderBy: { financialYear: 'desc' },
        });
        if (previous) {
          try {
            taxSlabConfig = await this.scopedPrisma.taxSlabConfig.create({
              data: {
                organizationId,
                financialYear,
                regime,
                slabs: previous.slabs as Prisma.InputJsonValue,
                standardDeduction: previous.standardDeduction,
                cessRate: previous.cessRate,
                surchargeSlabs:
                  previous.surchargeSlabs as Prisma.InputJsonValue,
                isCarriedForward: true,
                carriedForwardFrom: previous.financialYear,
                rebate87ALimit: previous.rebate87ALimit,
                rebate87AAmount: previous.rebate87AAmount,
              },
            });
          } catch {
            // A concurrent run created it first - read that one.
            taxSlabConfig = await this.scopedPrisma.taxSlabConfig.findFirst({
              where: { organizationId, financialYear, regime, isActive: true },
            });
          }
        }
      }
      // Income tax is on for the org but there's nothing to compute it
      // against. This used to silently skip TDS (paying the month with zero
      // tax withheld); it now fails this employee so the run's failures[]
      // says exactly what to configure.
      if (!taxSlabConfig) {
        const otherRegime = await this.scopedPrisma.taxSlabConfig.findFirst({
          where: { organizationId, financialYear, isActive: true },
          select: { id: true },
        });
        throw new Error(
          otherRegime
            ? `No income tax slabs configured for the ${regime} regime for FY ${financialYear} — add them under Statutory Compliance before running payroll`
            : `No income tax slabs configured for FY ${financialYear} — add them under Statutory Compliance before running payroll`,
        );
      }
      const fs = options?.finalSettlement;
      // When the LWD month is already paid by a locked run, that run is part of the year-to-date.
      const ytdBefore = fs?.monthAlreadyPaid
        ? {
            month: month === 12 ? 1 : month + 1,
            year: month === 12 ? year + 1 : year,
          }
        : { month, year };
      const ytd = await this.getYtdFigures(
        employeeId,
        financialYear,
        ytdBefore.month,
        ytdBefore.year,
        organizationId,
      );
      const { ytdTDS, ytdMonths, ytdProfessionalTax } = ytd;
      // Months worked before this system's first payroll for the employee, when no opening balance records them:
      // their salary is part of the year's income (at the regular monthly salary) with no tax taken as paid. A saved
      // opening balance replaces this.
      const unrecordedMonths = ytd.hasOpeningBalance
        ? 0
        : missingPastMonths({
            joiningDate: employee.joiningDate,
            fyStartYear: Number(financialYear.slice(0, 4)),
            fyStartMonth: settings.financialYearStartMonth,
            currentMonth: ytd.firstRun?.month ?? ytdBefore.month,
            currentYear: ytd.firstRun?.year ?? ytdBefore.year,
            monthsAlreadyCounted: 0,
          });
      const remainingMonthsInFY = monthsRemainingInFY(
        month,
        year,
        settings.financialYearStartMonth,
      );
      // Months of this FY the income base spans: what this employer already paid + this month onwards (just this
      // month for a leaver). HRA / Basic annualisation below uses the same span.
      const employmentMonths = Math.min(
        12,
        ytdMonths +
          unrecordedMonths +
          (fs ? (fs.monthAlreadyPaid ? 0 : 1) : remainingMonthsInFY),
      );
      const recurringResults = this.recurringMonthlyEarnings(
        earningComponents,
        overridesByCode,
        baseContext,
        roundAmount,
      );
      // Basic/HRA annualized from the regular (non-prorated) monthly
      // structure — not from this month's earningsLines, which on a
      // LOP/joining/exit month are prorated and would understate the HRA
      // exemption and 80CCD2 cap, over-deducting TDS that month. Falls back
      // to earningsLines only if the recurring structure couldn't be
      // resolved (recurringMonthlyEarnings returned undefined).
      const recurringBasicLine = recurringResults?.find(
        (e) => e.code === SALARY_COMPONENT_CODES.BASIC,
      );
      const recurringHraLine = recurringResults?.find(
        (e) => e.code === SALARY_COMPONENT_CODES.HRA,
      );
      const basicMonthly = recurringBasicLine
        ? roundAmount(recurringBasicLine.amount)
        : (earningsLines.find((e) => e.code === SALARY_COMPONENT_CODES.BASIC)
            ?.amount ?? 0);
      const hraMonthly = recurringHraLine
        ? roundAmount(recurringHraLine.amount)
        : (earningsLines.find((e) => e.code === SALARY_COMPONENT_CODES.HRA)
            ?.amount ?? 0);

      const recurringTaxableGross = this.recurringMonthlyTaxableGross(
        recurringResults,
        roundAmount,
      );
      const recurringMonthlyGross =
        recurringTaxableGross === undefined
          ? undefined
          : recurringTaxableGross + perquisiteMonthly;
      const ytdGross =
        ytd.ytdGross +
        unrecordedMonths * (recurringMonthlyGross ?? taxableForTax);

      taxDetails = calculateTax({
        month,
        year,
        currentMonthGross: fs
          ? (fs.monthAlreadyPaid ? 0 : taxableForTax) + fs.extraTaxableEarnings
          : taxableForTax + (options?.supplementary?.extraTaxable ?? 0),
        finalMonth: !!fs,
        refundExcess: !!fs && settingsRow.refundExcessTdsOnExit,
        refundableTds:
          fs && settingsRow.refundExcessTdsOnExit
            ? await this.undepositedTds(
                employeeId,
                getFinancialYear(
                  month,
                  year,
                  settingsRow.financialYearStartMonth,
                ),
                month,
                year,
                organizationId,
              )
            : undefined,
        employmentMonthsInFY: employmentMonths,
        professionalTaxAnnual: (() => {
          const ptThisMonth = deductionsResults
            .filter((d) => d.code === 'PT')
            .reduce((sum, d) => sum + d.amount, 0);
          // This month's amount stands in for the months still to come (February's higher slab is not projected).
          const months = fs
            ? fs.monthAlreadyPaid
              ? 0
              : 1
            : remainingMonthsInFY;
          return ytdProfessionalTax + ptThisMonth * (months + unrecordedMonths);
        })(),
        ageAtFYEnd: ageOnFYEnd(
          employeeDob(employee.personalData),
          financialYear,
        ),
        // Remaining months are projected from the regular monthly structure,
        // not from this month's actual (possibly prorated / one-off-inflated)
        // taxable gross.
        recurringMonthlyGross,
        ytdGross,
        ytdTDS,
        basicAnnual: basicMonthly * employmentMonths,
        basicPlusDaAnnual:
          (basicMonthly +
            roundAmount(
              recurringResults?.find((e) => e.code === 'DA')?.amount ??
                earningsLines.find((e) => e.code === 'DA')?.amount ??
                0,
            )) *
          employmentMonths,
        hraReceivedAnnual: hraMonthly * employmentMonths,
        // The LTA exemption is limited to LTA the employer actually pays (0 when the structure has none).
        ltaReceivedAnnual:
          roundAmount(
            recurringResults?.find((e) => e.code === 'LTA')?.amount ??
              earningsLines.find((e) => e.code === 'LTA')?.amount ??
              0,
          ) * employmentMonths,
        declaration,
        taxSlabConfig: {
          regime: taxSlabConfig.regime,
          standardDeduction: taxSlabConfig.standardDeduction,
          slabs: taxSlabConfig.slabs as unknown as TaxSlab[],
          surchargeSlabs: taxSlabConfig.surchargeSlabs as unknown as TaxSlab[],
          cessRate: taxSlabConfig.cessRate,
          rebate87ALimit: taxSlabConfig.rebate87ALimit,
          rebate87AAmount: taxSlabConfig.rebate87AAmount,
        },
        // Employer NPS / PF for the span of the year the income base covers (from the regular, un-prorated structure,
        // like Basic and HRA above). Zero when the employee has no such line in payroll.
        employerNpsAnnual: applicable.some((c) => c.code === 'NPS_EMPLOYER')
          ? Math.round(
              ((basicMonthly +
                roundAmount(
                  recurringResults?.find((e) => e.code === 'DA')?.amount ??
                    earningsLines.find((e) => e.code === 'DA')?.amount ??
                    0,
                )) *
                employmentMonths *
                settings.npsEmployerRate) /
                100,
            )
          : 0,
        employerPfAnnual: applicable.some(
          (c) => c.code === SALARY_COMPONENT_CODES.PF_EMPLOYER,
        )
          ? Math.round(
              (Math.min(
                afterEarnings.PF_WAGES ?? 0,
                afterEarnings.PF_WAGE_CEILING ?? settings.pfWageCeiling,
              ) *
                settings.pfEmployerRate) /
                100,
            ) * employmentMonths
          : 0,
        financialYearStartMonth: settings.financialYearStartMonth,
      });
      // No TDS withheld for a month with zero actual taxable gross (e.g. a
      // full month of LOP/0 payable days) — monthlyTDS here is computed by
      // spreading the employee's PROJECTED annual liability evenly across
      // remaining months (see calculateTax's recurringMonthlyGross usage),
      // independent of what was actually earned this specific month. Taking
      // a full month's TDS installment out of ₹0 earned produces a negative
      // net pay for no real income. Skipping it here doesn't lose the tax
      // due — the annualized calc naturally recovers it across the
      // remaining months once ytdGross/ytdTDS reflect this month as a gap.
      // A settlement always settles the year's tax (which may be a refund of excess withholding, a negative amount);
      // a regular month with no taxable pay withholds nothing.
      let incomeTaxAmount = fs
        ? taxDetails.monthlyTDS || 0
        : taxableGross > 0
          ? Math.max(0, taxDetails.monthlyTDS || 0)
          : 0;
      // Section 397(2) (old 206AA): no valid PAN -> at least 20% of the month's taxable pay. It is the law, not a company
      // choice. Applied only where tax is payable for the year: nothing is taken from pay the rebate leaves tax-free.
      const panRaw = (employee.personalData as Record<string, unknown> | null)
        ?.panNumber;
      const validPan =
        typeof panRaw === 'string' &&
        /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panRaw.trim().toUpperCase());
      if (
        !validPan &&
        taxableGross > 0 &&
        (taxDetails.totalAnnualTax ?? 0) > 0
      ) {
        incomeTaxAmount = Math.max(
          incomeTaxAmount,
          Math.round(taxableGross * 0.2),
        );
      }
      // HR fixed this month's tax while adding arrears; the rest is collected over the months left.
      if (arrears.tds !== null) incomeTaxAmount = arrears.tds;
      // What the tax details show for "this month's TDS" is what is actually deducted: a month with no taxable pay
      // withholds nothing, so it must not show the projected instalment.
      taxDetails.monthlyTDS = incomeTaxAmount;
      deductionsResults.push({
        code: SALARY_COMPONENT_CODES.INCOME_TAX,
        name: incomeTaxComponent.name,
        amount: incomeTaxAmount,
        component: incomeTaxComponent,
      });
      afterDeductions.INCOME_TAX = roundAmount(incomeTaxAmount);
    }

    // Same shape as the leave-encashment fold-in above: any ACTIVE loan/
    // advance whose repayment period has started gets its EMI (capped at
    // whatever's still outstanding, for the final installment) shown as a
    // deduction line here — read-only, nothing is persisted until the run
    // is locked (afterLock actually decrements the balance, same
    // calculate-is-a-preview-until-lock rule leave encashment follows).
    for (const { loan, amount } of await this.getDueLoanEmis(
      employeeId,
      month,
      year,
      organizationId,
    )) {
      deductionsResults.push({
        code: 'LOAN_EMI',
        name: `${loan.loanType === LoanType.ADVANCE ? 'Advance' : 'Loan'} EMI`,
        amount,
        sourceIds: [loan.id],
      });
    }

    for (const a of arrears.deductions) deductionsResults.push({ ...a });

    // Round every deduction line exactly once, now that the group is fully
    // assembled (component-resolved + income tax + loan EMI) — same
    // rounding-order fix as earnings above, so totalDeductions and the
    // persisted `deductions` array always agree with each other.
    for (const d of deductionsResults) {
      d.amount = round(
        d.amount,
        settings.roundingRule,
        settings.roundingDecimals,
      );
    }

    const includedDeductions = deductionsResults.filter(
      (d) => d.component?.includeInNet !== false,
    );
    const totalDeductions = round(
      includedDeductions.reduce((s, d) => s + d.amount, 0),
      settings.roundingRule,
      settings.roundingDecimals,
    );

    const employerComponents = applicable.filter(
      (c) => c.isEmployerContribution,
    );
    const { results: employerResults } = this.resolveGroup(
      employerComponents,
      overridesByCode,
      { ...afterDeductions, TOTAL_DEDUCTIONS: totalDeductions },
      attendanceProration,
      roundAmount,
    );
    for (const a of arrears.employer) employerResults.push({ ...a });
    // Same rounding-order fix as earnings/deductions above.
    for (const e of employerResults) {
      e.amount = round(
        e.amount,
        settings.roundingRule,
        settings.roundingDecimals,
      );
    }
    const totalEmployerContributions = round(
      employerResults.reduce((s, e) => s + e.amount, 0),
      settings.roundingRule,
      settings.roundingDecimals,
    );

    const netPay = round(
      grossSalary - totalDeductions,
      settings.roundingRule,
      settings.roundingDecimals,
    );
    // A negative net is saved and shown as it is, so HR can see the shortfall and fix its cause (LOP correction, loan
    // EMI, manual deduction). It cannot be verified, approved, locked or paid while it stays negative (transitionMany).
    const ctcMonthly = round(
      grossSalary + totalEmployerContributions,
      settings.roundingRule,
      settings.roundingDecimals,
    );

    const result: CalculatedPayroll = {
      attendanceSummary,
      // earningsLines/deductionsResults/employerResults are already
      // rounded (see the comments where each is built) — mapped here
      // as-is rather than rounded a second time, so these are exactly the
      // line amounts the gross/deduction/employer totals below were summed
      // from.
      // deductions carries only the lines that make up totalDeductions. The
      // payslip prints this array against run.totalDeductions, so listing an
      // includeInNet:false line here (while the total left it out) made the
      // printed column stop adding up to its own printed total.
      earnings: earningsLines.map((e) => ({
        code: e.code,
        name: e.name,
        amount: e.amount,
        taxable: e.taxable,
        ...(e.sourceIds ? { sourceIds: e.sourceIds } : {}),
        ...(e.note ? { note: e.note } : {}),
        ...(e.cycleKey ? { cycleKey: e.cycleKey } : {}),
      })),
      deductions: includedDeductions.map((d) => ({
        code: d.code,
        name: d.name,
        amount: d.amount,
        ...(d.sourceIds ? { sourceIds: d.sourceIds } : {}),
      })),
      employerContributions: employerResults.map((e) => ({
        code: e.code,
        name: e.name,
        amount: e.amount,
        ...(e.code === SALARY_COMPONENT_CODES.PF_EMPLOYER
          ? {
              breakup: splitEmployerPf(e.amount, afterEarnings, pfSettings, {
                // A member outside EPS (or only enrolled part-way through the month) is charged EPS on the days they
                // belong to it, day-weighted at each day's wage ceiling.
                ...(employee.epsExcluded
                  ? {
                      epsWages: epsWagesForMonth(
                        afterEarnings.PF_WAGES ?? 0,
                        pfSegments,
                        month,
                        year,
                        employee.epsExcludedUntil ?? null,
                        settings.pfWageCeiling,
                      ),
                    }
                  : {}),
                epsEligible: !(
                  (ageOnDate(employeeDob(employee.personalData), periodDate) ??
                    0) >= EPS_PENSION_AGE
                ),
              }),
              wages:
                pfOnActual !== null
                  ? (afterEarnings.PF_WAGES ?? 0)
                  : Math.min(
                      afterEarnings.PF_WAGES ?? 0,
                      pfSettings.pfWageCeiling,
                    ),
            }
          : {}),
        ...(e.code === 'ESI_EMPLOYER'
          ? {
              wages:
                afterEarnings.ESI_WAGES ?? afterEarnings.GROSS_EARNINGS ?? 0,
            }
          : {}),
      })),
      taxDetails,
      grossSalary,
      taxableGross: taxableForTax,
      totalDeductions,
      totalEmployerContributions,
      netPay,
      ctcMonthly,
      financialYear,
      heldVariablePay,
    };
    // Last line of defence: never hand back a snapshot that would save (and
    // later pay) NaN/Infinity. Thrown as a per-employee error so it lands in
    // calculate()'s failures[] like any other misconfiguration.
    const badField = nonFiniteMoneyField(result);
    if (badField || !Number.isFinite(taxableGross)) {
      throw new Error(
        `Payroll calculation produced a non-numeric amount (${badField ?? 'taxableGross'}) — check this employee's salary component formulas.`,
      );
    }
    return result;
  }

  // The PF ceiling periods inside a month: empty unless a PF version starts after the 1st (the common month costs two
  // cached lookups and no history query).
  private async pfCeilingSegmentsFor(
    month: number,
    year: number,
    periodDate: string,
    organizationId: string,
  ) {
    const first = `${year}-${String(month).padStart(2, '0')}-01`;
    const [start, end] = await Promise.all([
      this.statutoryConfigService.getEffective(
        StatutoryModule.PF,
        first,
        organizationId,
      ),
      this.statutoryConfigService.getEffective(
        StatutoryModule.PF,
        periodDate,
        organizationId,
      ),
    ]);
    if (start.version?.id === end.version?.id) return [];
    const history = await this.statutoryConfigService.getHistory(
      StatutoryModule.PF,
      organizationId,
    );
    return pfCeilingSegments(history, month, year);
  }

  // "Today" (YYYY-MM-DD) in the organization's own timezone.
  // Leave Freeze (Policies > leaveFreezeDay): with a freeze day set, a payroll run waits until the month's leave has been
  // decided. HR or an Admin can run anyway ("allowPendingLeave"); the pending requests then stay out of the pay.
  private async assertNoPendingLeave(
    dto: { month: number; year: number; allowPendingLeave?: boolean },
    organizationId: string,
    employeeIds: string[],
  ) {
    if (dto.allowPendingLeave || employeeIds.length === 0) return;
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { policies: true },
    });
    if (
      leaveFreezeDayOf(
        (org?.policies as { leaveFreezeDay?: unknown } | null)?.leaveFreezeDay,
      ) === null
    )
      return;
    const monthStart = `${dto.year}-${String(dto.month).padStart(2, '0')}-01`;
    const monthEnd = lastDayOfMonth(dto.month, dto.year);
    const pending = await this.scopedPrisma.leave.count({
      where: {
        organizationId,
        employeeId: { in: employeeIds },
        startDate: { lte: monthEnd },
        endDate: { gte: monthStart },
        OR: [
          { status: 'PENDING' },
          { status: 'APPROVED', cancelRequestedAt: { not: null } },
        ],
      },
    });
    if (pending > 0) {
      throw new BadRequestException(
        `${pending} leave request${pending === 1 ? ' is' : 's are'} still waiting for a decision for ${monthStart.slice(0, 7)}. Decide them in Approvals first, or run payroll anyway if you accept that they are left out.`,
      );
    }
  }

  private async orgToday(organizationId: string): Promise<string> {
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    return todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
  }

  // Payroll for a month that has not started would pay for days that have not happened at all.
  private assertMonthStarted(month: number, year: number, today: string) {
    if (`${year}-${String(month).padStart(2, '0')}-01` > today) {
      throw new BadRequestException(
        `Payroll cannot be run for ${month}/${year} yet - that month has not started.`,
      );
    }
  }

  // Salary-structure builder: the same maths payroll runs, for a hypothetical package. Reads settings and the effective
  // statutory versions as of today, saves nothing.
  // Today's payroll settings with the statutory versions in force, and the active components: what a package is worked
  // out on, whether it is being built or only read back.
  // `from`: work with the statutory rules in force on that later date instead of today's.
  private async packageContext(organizationId: string, from?: string) {
    const settingsRow =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    const effectiveConfigs: EffectiveConfigsByModule = {};
    for (const statutoryModule of Object.values(StatutoryModule)) {
      const { version } = await this.statutoryConfigService.getEffective(
        statutoryModule,
        from && from > today ? from : today,
        organizationId,
      );
      if (version) {
        effectiveConfigs[statutoryModule] = {
          config: version.config,
          isEnabled: version.isEnabled,
        };
      }
    }
    const settings = applyStatutoryOverrides(settingsRow, effectiveConfigs);
    const components = await this.scopedPrisma.salaryComponent.findMany({
      where: { organizationId, isActive: true },
      orderBy: { displayOrder: 'asc' },
    });
    return { settings, components, today };
  }

  // Suggested opening balances: the salary, PF and Professional tax of the months before payroll started here, from each
  // person's salary structure and the dates PF / PT were configured. TDS is only an estimate (a hint on screen): what was
  // really deducted is not known here. Nothing is stored; payroll uses saved balances only.
  async openingBalanceSuggestions(
    organizationId: string,
    financialYear: string,
    maxMonths: number,
    employeeIds: string[],
  ) {
    const out = new Map<
      string,
      {
        monthsCovered: number;
        taxableEarnings: number;
        pfPaid: number;
        ptPaid: number;
        tdsEstimate: number | null;
      }
    >();
    if (maxMonths <= 0 || employeeIds.length === 0) return out;
    const { settings, components, today } =
      await this.packageContext(organizationId);
    const [users, rows, versions, runs, slab] = await Promise.all([
      this.scopedPrisma.user.findMany({
        where: { organizationId, id: { in: employeeIds } },
        select: {
          id: true,
          gender: true,
          joiningDate: true,
          personalData: true,
          workLocation: { select: { cityClass: true, state: true } },
          department: {
            select: {
              workLocation: { select: { cityClass: true, state: true } },
            },
          },
        },
      }),
      this.scopedPrisma.employeeSalaryComponent.findMany({
        where: { organizationId, employeeId: { in: employeeIds } },
      }),
      this.scopedPrisma.statutoryConfigVersion.findMany({
        where: {
          organizationId,
          module: { in: [StatutoryModule.PF, StatutoryModule.PT] },
        },
        select: {
          module: true,
          effectiveFrom: true,
          effectiveTo: true,
          isEnabled: true,
        },
      }),
      this.scopedPrisma.payrollRun.findMany({
        where: { organizationId, financialYear, isFinalSettlement: false },
        select: { employeeId: true, month: true, year: true },
      }),
      this.scopedPrisma.taxSlabConfig.findFirst({
        where: {
          organizationId,
          financialYear,
          regime: TaxRegime.NEW,
          isActive: true,
        },
      }),
    ]);
    const fyStart = settings.financialYearStartMonth;
    const monthsIn = (month: number) => (month - fyStart + 12) % 12;
    const pfCodes = new Set(
      components
        .filter(
          (c) =>
            c.statutoryKey === StatutoryKey.PF && !c.isEmployerContribution,
        )
        .map((c) => c.code),
    );
    const ptCodes = new Set(
      components
        .filter((c) => c.statutoryKey === StatutoryKey.PT)
        .map((c) => c.code),
    );
    const pfVersions = versions.filter((v) => v.module === StatutoryModule.PF);
    const ptVersions = versions.filter((v) => v.module === StatutoryModule.PT);
    const firstRun = (list: typeof runs) =>
      list.length ? Math.min(...list.map((r) => monthsIn(r.month))) : null;
    const companyGoLive = firstRun(runs);

    for (const u of users) {
      const mine = rows.filter((r) => r.employeeId === u.id);
      const goLive =
        firstRun(runs.filter((r) => r.employeeId === u.id)) ??
        companyGoLive ??
        maxMonths;
      const months = suggestionMonths(
        Number(financialYear.slice(0, 4)),
        fyStart,
        Math.min(goLive, maxMonths),
        u.joiningDate ? u.joiningDate.toISOString().slice(0, 10) : null,
      );
      const location = effectiveWorkLocation(u);
      const own = withCityHra(components, location?.cityClass ?? 'NON_METRO');
      const profile = {
        state: location?.state ?? null,
        gender: u.gender,
        disabled: hasDisability(u.personalData),
        nps: npsProfileOf(u.personalData),
      };
      let taxableEarnings = 0;
      let pfPaid = 0;
      let ptPaid = 0;
      let monthlyGross = 0;
      for (const m of months) {
        // The structure in force that month; a structure entered later stands in when there was none yet.
        const then = resolveCurrentRows(mine, m.end);
        const structure = then.length ? then : resolveCurrentRows(mine, today);
        const gross = monthlyFiguresForStructure({
          components: own,
          settings,
          rows: structure,
        }).gross;
        if (gross <= 0) continue;
        monthlyGross = gross;
        taxableEarnings += gross * m.share;
        const lines: { code: string; amount: number; annual?: number }[] =
          employeeContributionLinesForStructure({
            components: own,
            settings,
            rows: structure,
            profile,
          });
        for (const l of lines) {
          if (pfCodes.has(l.code) && appliedIn(pfVersions, m))
            pfPaid += l.amount * m.share;
          if (ptCodes.has(l.code) && appliedIn(ptVersions, m)) {
            ptPaid +=
              m.month === 2 && l.annual !== undefined
                ? l.annual - l.amount * 11
                : l.amount;
          }
        }
      }
      if (taxableEarnings <= 0) continue;
      let tdsEstimate: number | null = null;
      if (slab && settings.incomeTaxEnabled) {
        const yearly = calculateTax({
          month: fyStart,
          year: Number(financialYear.slice(0, 4)),
          currentMonthGross: monthlyGross,
          recurringMonthlyGross: monthlyGross,
          financialYearStartMonth: fyStart,
          declaration: null,
          taxSlabConfig: slab as unknown as Parameters<
            typeof calculateTax
          >[0]['taxSlabConfig'],
        }).totalAnnualTax;
        tdsEstimate = Math.round((yearly / 12) * months.length);
      }
      out.set(u.id, {
        monthsCovered: months.length,
        taxableEarnings: Math.round(taxableEarnings),
        pfPaid: Math.round(pfPaid),
        ptPaid: Math.round(ptPaid),
        tdsEstimate,
      });
    }
    return out;
  }

  // What the company pays on top for the structure in force on each revision date, by today's rules, so the CTC in the
  // revision history is worked out the same way as the CTC on the Salary details screen.
  async employerCostByRevision(organizationId: string, employeeId: string) {
    const { settings, components } = await this.packageContext(organizationId);
    const user = await this.scopedPrisma.user.findFirst({
      where: { id: employeeId, organizationId },
      select: {
        personalData: true,
        gender: true,
        workLocation: { select: { cityClass: true, state: true } },
        department: {
          select: {
            workLocation: { select: { cityClass: true, state: true } },
          },
        },
      },
    });
    if (!user) throw new NotFoundException('Employee not found.');
    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: { organizationId, employeeId },
    });
    const cityClass = effectiveWorkLocation(user)?.cityClass ?? 'NON_METRO';
    const dates = [...new Set(rows.map((r) => r.effectiveFrom))].sort();
    return dates.map((effectiveFrom) => {
      const args = {
        components: withCityHra(components, cityClass),
        settings,
        rows: resolveCurrentRows(rows, effectiveFrom),
        profile: {
          disabled: hasDisability(user.personalData),
          nps: npsProfileOf(user.personalData),
          state: effectiveWorkLocation(user)?.state ?? null,
          gender: user.gender ?? null,
        },
      };
      const lines = employerLinesForStructure(args);
      return {
        effectiveFrom,
        employerMonthly: lines.reduce((s, l) => s + l.amount, 0),
        lines,
        // The employee's own PF, ESI, Professional Tax and NPS under this revision.
        employeeLines: employeeContributionLinesForStructure(args),
      };
    });
  }

  // A statutory change already scheduled for later is not part of a breakup worked out today; say so, so the take-home
  // and the CTC do not move on that date without warning.
  private async scheduledStatutoryWarnings(
    organizationId: string,
    today: string,
    asOf: string,
  ): Promise<string[]> {
    const names: Partial<Record<StatutoryModule, string>> = {
      PF: 'PF',
      ESI: 'ESI',
      PT: 'Professional Tax',
      LWF: 'Labour Welfare Fund',
      NPS: 'NPS',
      GRATUITY: 'Gratuity',
      BONUS: 'Bonus',
    };
    const later = await this.scopedPrisma.statutoryConfigVersion.findMany({
      where: { organizationId, effectiveFrom: { gt: asOf } },
      select: { module: true, effectiveFrom: true },
      orderBy: { effectiveFrom: 'asc' },
    });
    const dmy = (d: string) => d.split('-').reverse().join('-');
    const rules =
      asOf === today ? "today's rules" : `the rules in force on ${dmy(asOf)}`;
    return Object.entries(names).flatMap(([module, name]) => {
      const on = later.find((v) => v.module === module)?.effectiveFrom;
      return on
        ? [
            `${name} settings change on ${dmy(on)}. This breakup uses ${rules}, so take-home and CTC can differ from that date.`,
          ]
        : [];
    });
  }

  // What the employer pays on top of each employee's pay every month (PF, EDLI, admin charge, ESI, gratuity and bonus
  // accrual, NPS), worked out from the structure saved for today - the part of the CTC that the pay lines do not show.
  // Everyone on payroll when no id is given.
  async employerCost(
    organizationId: string,
    employeeId?: string,
  ): Promise<
    {
      employeeId: string;
      employerMonthly: number;
      lines: { code: string; name: string; amount: number }[];
      /** The employee's own PF and ESI (deducted from their pay). */
      employeeLines: { code: string; name: string; amount: number }[];
      /** PF and ESI lines the company has on that are worked out as nil for this person (above the wage limit, or exempt), so a screen can say "not applicable". */
      notApplicableLines: {
        code: string;
        name: string;
        amount: number;
        employer: boolean;
      }[];
    }[]
  > {
    const { settings, components, today } =
      await this.packageContext(organizationId);
    const users = await this.scopedPrisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        ...(employeeId ? { id: employeeId } : {}),
      },
      select: {
        id: true,
        gender: true,
        personalData: true,
        workLocation: { select: { cityClass: true, state: true } },
        department: {
          select: {
            workLocation: { select: { cityClass: true, state: true } },
          },
        },
      },
    });
    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: { organizationId, employeeId: { in: users.map((u) => u.id) } },
    });
    const byEmployee = new Map<string, typeof rows>();
    for (const r of rows) {
      byEmployee.set(r.employeeId, [
        ...(byEmployee.get(r.employeeId) ?? []),
        r,
      ]);
    }
    const switchedOn = statutoryCodesOn(settings);
    const statutoryCodes = [...switchedOn.employee, ...switchedOn.employer];
    return users.map((u) => {
      const current = resolveCurrentRows(byEmployee.get(u.id) ?? [], today);
      // HRA that has no line of its own follows the work location, the same as everywhere else.
      const cityClass = effectiveWorkLocation(u)?.cityClass ?? 'NON_METRO';
      const lines = employerLinesForStructure({
        components: withCityHra(components, cityClass),
        settings,
        rows: current,
        profile: {
          disabled: hasDisability(u.personalData),
          nps: npsProfileOf(u.personalData),
        },
      });
      const employeeLines = employeeContributionLinesForStructure({
        components: withCityHra(components, cityClass),
        settings,
        rows: current,
        profile: {
          state: effectiveWorkLocation(u)?.state ?? null,
          gender: u.gender,
          disabled: hasDisability(u.personalData),
          nps: npsProfileOf(u.personalData),
        },
      });
      const notApplicableLines = components
        .filter((c) => statutoryCodes.includes(c.code) && c.isActive)
        .filter(
          (c) =>
            !(c.isEmployerContribution ? lines : employeeLines).some(
              (l) => l.code === c.code,
            ),
        )
        .map((c) => ({
          code: c.code,
          name: c.name,
          amount: 0,
          employer: !!c.isEmployerContribution,
        }));
      return {
        employeeId: u.id,
        employerMonthly: lines.reduce((s, l) => s + l.amount, 0),
        lines,
        employeeLines,
        notApplicableLines,
      };
    });
  }

  // The employee's own and the employer's PF / ESI (and the other employer lines) for salary lines about to be saved, so an
  // upload preview can show them before saving. The work location decides HRA, the same as everywhere else.
  async contributionLinesForRows(
    rows: SavedStructureRow[],
    employee: {
      workLocationId?: string | null;
      departmentId?: string | null;
      gender?: string | null;
      personalData?: unknown;
    },
    organizationId: string,
    context: Awaited<ReturnType<PayrollService['packageContext']>>,
  ): Promise<{
    employeeLines: { code: string; name: string; amount: number }[];
    employerLines: { code: string; name: string; amount: number }[];
  }> {
    let cityClass: CityClassName = 'NON_METRO';
    let state: string | null = null;
    if (employee.workLocationId) {
      const loc = await this.scopedPrisma.workLocation.findFirst({
        where: { id: employee.workLocationId, organizationId },
        select: { cityClass: true, state: true },
      });
      if (loc) {
        cityClass = loc.cityClass;
        state = loc.state ?? null;
      }
    } else if (employee.departmentId) {
      const dep = await this.scopedPrisma.department.findFirst({
        where: { id: employee.departmentId, organizationId },
        select: { workLocation: { select: { cityClass: true, state: true } } },
      });
      if (dep?.workLocation) {
        cityClass = dep.workLocation.cityClass;
        state = dep.workLocation.state ?? null;
      }
    }
    const args = {
      components: withCityHra(context.components, cityClass),
      settings: context.settings,
      rows,
      profile: {
        state,
        gender: employee.gender ?? null,
        disabled: hasDisability(employee.personalData),
        nps: npsProfileOf(employee.personalData),
      },
    };
    return {
      employeeLines: employeeContributionLinesForStructure(args),
      employerLines: employerLinesForStructure(args),
    };
  }

  // "Which regime saves more": the tax for the whole financial year under the Old and the New regime, worked out with the
  // same tax engine, year-to-date figures and slabs payroll uses, from the employee's current salary structure and what they
  // have declared so far (a draft included - this is a what-if, not what TDS uses). An estimate: it assumes the structure
  // stays as it is for the rest of the year.
  async compareRegimes(
    employeeIdParam: string | undefined,
    financialYearParam: string | undefined,
    actor: Actor,
    organizationId: string,
  ) {
    const isHr = actor.role === Role.ADMIN || actor.role === Role.HR;
    const employeeId = isHr ? (employeeIdParam ?? actor.id) : actor.id;
    const { settings, components, today } =
      await this.packageContext(organizationId);
    const settingsRow =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const todayMonth = Number(today.slice(5, 7));
    const todayYear = Number(today.slice(0, 4));
    const financialYear =
      financialYearParam ??
      getFinancialYear(
        todayMonth,
        todayYear,
        settingsRow.financialYearStartMonth,
      );

    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: employeeId, organizationId },
      select: {
        id: true,
        personalData: true,
        joiningDate: true,
        workLocation: { select: { cityClass: true } },
        department: {
          select: { workLocation: { select: { cityClass: true } } },
        },
      },
    });
    if (!employee) throw new NotFoundException('Employee not found.');

    const rows = resolveCurrentRows(
      await this.scopedPrisma.employeeSalaryComponent.findMany({
        where: { organizationId, employeeId },
      }),
      today,
    );
    const cityClass = effectiveWorkLocation(employee)?.cityClass ?? 'NON_METRO';
    const figures = monthlyFiguresForStructure({
      components: withCityHra(components, cityClass),
      settings,
      rows,
    });
    if (figures.gross <= 0) {
      return {
        available: false as const,
        reason: 'No salary structure is set up yet.',
      };
    }
    // Yearly variable pay (paid outside the monthly figures) counts once, as one more month's pay - at the share of it the
    // year's approved performance rating earns, the same rule payroll pays it by (applyVariablePay): rating 3 = 50%, and
    // 100% while no rating is approved.
    // A yearly-paid component counts however its amount was entered (a monthly-basis amount on a yearly component is
    // also paid in its month, and monthlyFiguresForStructure leaves it out of the monthly gross).
    const frequencyByCode = new Map(
      components.map((c) => [c.code, c.payFrequency]),
    );
    const variableFull = rows
      .filter((r) => r.isEnabled !== false)
      .reduce((sum, r) => {
        if (r.valueType === 'MANUAL' && r.amountBasis === 'ANNUAL') {
          return sum + Number(r.fixedAmount ?? 0);
        }
        const frequency =
          frequencyByCode.get(r.componentCode) ?? PayFrequency.MONTHLY;
        return (r.valueType === 'FIXED' || r.valueType === 'MANUAL') &&
          frequency !== PayFrequency.MONTHLY
          ? sum +
              Number(r.fixedAmount ?? 0) *
                (OCCURRENCES_PER_YEAR[frequency] || 1)
          : sum;
      }, 0);
    const approvedRating =
      variableFull > 0
        ? await this.scopedPrisma.performanceRating.findFirst({
            where: {
              organizationId,
              employeeId,
              financialYear,
              status: 'APPROVED',
            },
            select: { rating: true, payoutPercentage: true },
          })
        : null;
    const variablePayoutPercent = approvedRating
      ? approvedRating.payoutPercentage
      : 100;
    const variableAnnual = (variableFull * variablePayoutPercent) / 100;

    const declaration =
      await this.scopedPrisma.employeeTaxDeclaration.findFirst({
        where: { organizationId, employeeId, financialYear },
      });
    const ytdFigures = await this.getYtdFigures(
      employeeId,
      financialYear,
      todayMonth,
      todayYear,
      organizationId,
    );
    const { ytdTDS, ytdProfessionalTax } = ytdFigures;
    // A year that has already ended has no months left to project: its comparison is those 12 months only.
    const currentFinancialYear = getFinancialYear(
      todayMonth,
      todayYear,
      settingsRow.financialYearStartMonth,
    );
    const yearEnded = financialYear < currentFinancialYear;
    const remaining = yearEnded
      ? 0
      : monthsRemainingInFY(
          todayMonth,
          todayYear,
          settingsRow.financialYearStartMonth,
        );
    // This is a what-if for the whole year, so months the system holds no pay for (they pre-date it) are taken at today's
    // monthly salary instead of being left out - otherwise someone who joined in April would see only the months from now on.
    const missing = yearEnded
      ? 0
      : missingPastMonths({
          joiningDate: employee.joiningDate,
          fyStartYear: Number(financialYear.slice(0, 4)),
          fyStartMonth: settingsRow.financialYearStartMonth,
          currentMonth: todayMonth,
          currentYear: todayYear,
          monthsAlreadyCounted: ytdFigures.ytdMonths,
        });
    const ytdMonths = ytdFigures.ytdMonths + missing;
    const ytdGross = ytdFigures.ytdGross + missing * figures.gross;
    const employmentMonths = Math.min(12, ytdMonths + remaining);
    const ageAtFYEnd = ageOnFYEnd(
      employeeDob(employee.personalData),
      financialYear,
    );

    // Professional tax for the months still to come: what the latest payslip of the year deducted.
    const latestRun = await this.scopedPrisma.payrollRun.findFirst({
      where: {
        organizationId,
        employeeId,
        financialYear,
        isFinalSettlement: false,
      },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      select: { deductions: true },
    });
    const ptMonthly = Number(
      (
        (latestRun?.deductions ?? []) as { code: string; amount: number }[]
      ).find((d) => d.code === 'PT')?.amount ?? 0,
    );

    const run = async (regime: TaxRegime) => {
      const cfg = await this.scopedPrisma.taxSlabConfig.findFirst({
        where: { organizationId, financialYear, regime, isActive: true },
        orderBy: { financialYear: 'desc' },
      });
      const config =
        cfg ??
        (await this.scopedPrisma.taxSlabConfig.findFirst({
          where: {
            organizationId,
            regime,
            isActive: true,
            financialYear: { lt: financialYear },
          },
          orderBy: { financialYear: 'desc' },
        }));
      if (!config) return null;
      // An ended year is taxed on what it actually paid (the year to date): nothing is projected beyond its last month.
      const fyEndYear = Number(financialYear.slice(0, 4)) + 1;
      const fyLastMonth =
        settingsRow.financialYearStartMonth === 1
          ? 12
          : settingsRow.financialYearStartMonth - 1;
      const t = calculateTax({
        month: yearEnded ? fyLastMonth : todayMonth,
        year: yearEnded
          ? settingsRow.financialYearStartMonth === 1
            ? fyEndYear - 1
            : fyEndYear
          : todayYear,
        currentMonthGross: yearEnded ? 0 : figures.gross + variableAnnual,
        recurringMonthlyGross: yearEnded ? 0 : figures.gross,
        ytdGross,
        ytdTDS,
        employmentMonthsInFY: employmentMonths,
        professionalTaxAnnual: ytdProfessionalTax + ptMonthly * remaining,
        ageAtFYEnd,
        basicAnnual: figures.basic * employmentMonths,
        basicPlusDaAnnual: (figures.basic + figures.da) * employmentMonths,
        hraReceivedAnnual: figures.hra * employmentMonths,
        ltaReceivedAnnual: figures.lta * employmentMonths,
        declaration,
        taxSlabConfig: {
          regime: config.regime,
          standardDeduction: config.standardDeduction,
          slabs: config.slabs as unknown as TaxSlab[],
          surchargeSlabs: config.surchargeSlabs as unknown as TaxSlab[],
          cessRate: config.cessRate,
          rebate87ALimit: config.rebate87ALimit,
          rebate87AAmount: config.rebate87AAmount,
        },
        financialYearStartMonth: settingsRow.financialYearStartMonth,
      });
      const deductionsTotal =
        Object.values(t.deductions).reduce((a, b) => a + b, 0) +
        t.exemptions.hra +
        t.exemptions.lta;
      return {
        annualTax: t.totalAnnualTax,
        taxableIncome: Math.round(t.taxableIncome),
        grossIncome: Math.round(t.grossAnnualIncome),
        deductionsAndExemptions: Math.round(deductionsTotal),
        rebate: Math.round(t.rebate),
        // A past month with no payroll yet is still to be processed, so its deduction is still to come: it counts as one of
        // the pay months left (the run for it will find the same remaining tax and months).
        monthlyTDS: Math.round(
          Math.max(0, t.totalAnnualTax - t.ytdTDS - t.previousEmployerTDS) /
            (t.remainingMonths + missing),
        ),
        // How the monthly figure is reached: tax for the year, less tax already withheld (payroll, opening balance and the
        // previous employer), spread over the pay months still to come. They always add back up to the annual tax.
        tdsDeducted: Math.round(t.ytdTDS + t.previousEmployerTDS),
        remainingTax: Math.max(
          0,
          Math.round(t.totalAnnualTax - t.ytdTDS - t.previousEmployerTDS),
        ),
        remainingMonths: t.remainingMonths + missing,
        averageMonthlyTax: Math.round(t.totalAnnualTax / 12),
      };
    };
    const [oldRegime, newRegime] = await Promise.all([
      run(TaxRegime.OLD),
      run(TaxRegime.NEW),
    ]);
    if (!oldRegime || !newRegime) {
      return {
        available: false as const,
        reason: 'Income tax slabs are not set up for this year yet.',
      };
    }
    const saving = Math.abs(oldRegime.annualTax - newRegime.annualTax);
    const better =
      oldRegime.annualTax === newRegime.annualTax
        ? null
        : oldRegime.annualTax < newRegime.annualTax
          ? TaxRegime.OLD
          : TaxRegime.NEW;
    return {
      available: true as const,
      financialYear,
      current: declaration?.regimeChosen ?? TaxRegime.NEW,
      // The salary the comparison starts from: what the employee earns in a month, and over a full year.
      salary: {
        monthlyGross: Math.round(figures.gross),
        yearlyFixed: Math.round(figures.gross * 12),
        // The variable pay the year's rating earns (what payroll will pay), with the full amount and the share for reference.
        yearlyVariable: Math.round(variableAnnual),
        yearlyVariableFull: Math.round(variableFull),
        variablePayoutPercent,
        variableRating: approvedRating?.rating ?? null,
        yearlyGross: Math.round(figures.gross * 12 + variableAnnual),
      },
      // How "Income for the year" in the regime table is made up: months already paid count at what was actually paid
      // (a salary change, overtime, arrears or unpaid days make it differ from today's salary), the rest at today's salary.
      // The parts add up to grossIncome.
      incomeBreakdown: {
        paidMonths: ytdFigures.ytdMonths,
        paidGross: Math.round(ytdFigures.ytdGross),
        notInPayrollMonths: missing,
        notInPayrollGross: Math.round(missing * figures.gross),
        monthsLeft: remaining,
        monthsLeftGross: Math.round(remaining * figures.gross),
        variable: Math.round(variableAnnual),
        // Previous employer's income, declared other income and employer NPS: whatever else the engine counts.
        other: Math.max(
          0,
          newRegime.grossIncome -
            Math.round(ytdFigures.ytdGross) -
            Math.round(missing * figures.gross) -
            Math.round(remaining * figures.gross) -
            Math.round(variableAnnual),
        ),
        total: newRegime.grossIncome,
      },
      old: oldRegime,
      new: newRegime,
      better,
      saving,
      // The Old regime only has figures to work with once something has been declared.
      hasDeclaration: !!declaration,
      tdsSoFar: ytdTDS,
      remainingMonths: remaining + missing,
      // Shown instead of silently guessing when the figures rest on an assumption.
      warnings: [
        ...(missing > 0
          ? [
              `${missing} earlier month${missing > 1 ? 's' : ''} of this year ${missing > 1 ? 'have' : 'has'} no payroll yet: ${missing > 1 ? 'they are' : 'it is'} counted at today's salary and ${missing > 1 ? 'their' : 'its'} TDS is still to be deducted, so ${missing > 1 ? 'they count' : 'it counts'} among the pay months left. If that tax was already deducted elsewhere, ask HR to add an opening balance.`,
            ]
          : []),
        ...(ytdTDS === 0 && ytdMonths > 0
          ? [
              'No tax has been deducted so far this year, so the remaining tax is spread over the months left.',
            ]
          : []),
      ],
    };
  }

  /** The organisation's settings and components the structure calculator needs; a bulk upload reads them once for every row. */
  structureContext(organizationId: string) {
    return this.packageContext(organizationId);
  }

  async previewStructure(
    dto: StructurePreviewDto,
    organizationId: string,
    context?: Awaited<ReturnType<PayrollService['packageContext']>>,
  ) {
    const { settings, components, today } =
      context ?? (await this.packageContext(organizationId, dto.effectiveDate));
    const asOf =
      dto.effectiveDate && dto.effectiveDate > today
        ? dto.effectiveDate
        : today;

    // Where the employee is hired: their own work location, else the department's, else what was sent.
    let cityClass: CityClassName = dto.cityClass ?? 'NON_METRO';
    let cityClassSource: 'work location' | 'department' | 'given' = 'given';
    if (dto.workLocationId) {
      const loc = await this.scopedPrisma.workLocation.findFirst({
        where: { id: dto.workLocationId, organizationId },
        select: { cityClass: true },
      });
      if (loc) {
        cityClass = loc.cityClass;
        cityClassSource = 'work location';
      }
    } else if (dto.departmentId) {
      const dep = await this.scopedPrisma.department.findFirst({
        where: { id: dto.departmentId, organizationId },
        select: { workLocation: { select: { cityClass: true } } },
      });
      if (dep?.workLocation) {
        cityClass = dep.workLocation.cityClass;
        cityClassSource = 'department';
      }
    }

    const preview = computeStructurePreview({
      input: {
        mode: dto.mode,
        annualCtc: dto.annualCtc,
        monthlyGross: dto.monthlyGross,
        variableAnnual: dto.variableAnnual,
        variableIncludedInCtc: dto.variableIncludedInCtc,
        cityClass,
        employeeType: dto.employeeType,
        basicPercent: dto.basicPercent,
        hra: dto.hra,
        da: dto.da,
        allowances: dto.allowances,
        statutory: dto.statutory,
      },
      components,
      settings,
    });
    const scheduled = await this.scheduledStatutoryWarnings(
      organizationId,
      today,
      asOf,
    );
    return {
      ...preview,
      warnings: [...preview.warnings, ...scheduled],
      cityClass,
      cityClassSource,
    };
  }

  async draft(dto: DraftPayrollDto, actor: Actor, organizationId: string) {
    const today = await this.orgToday(organizationId);
    this.assertMonthStarted(dto.month, dto.year, today);
    const skipped: {
      employeeId: string;
      name: string;
      code: string;
      reason: string;
    }[] = [];
    const employees = (
      await this.targetEmployees(
        dto.employeeId,
        organizationId,
        dto.excludeEmployeeIds,
      )
    ).filter((e) => {
      const reason = notOnPayrollReason(
        e.joiningDate,
        dto.month,
        dto.year,
        today,
      );
      if (reason) {
        skipped.push({
          employeeId: e.id,
          name: e.name,
          code: e.employeeId,
          reason,
        });
      }
      return !reason;
    });
    await this.assertNoPendingLeave(
      dto,
      organizationId,
      employees.map((e) => e.id),
    );

    // One batched existence check instead of one findFirst per employee,
    // then one batched createMany for whoever's missing a row — 3 queries
    // total regardless of employee count, instead of up to 2N.
    const existing = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId: { in: employees.map((e) => e.id) },
        month: dto.month,
        year: dto.year,
        isFinalSettlement: false,
        runSequence: 0,
      },
    });
    const existingByEmployeeId = new Map(
      existing.map((r) => [r.employeeId, r]),
    );
    const missing = employees.filter((e) => !existingByEmployeeId.has(e.id));
    if (missing.length > 0) {
      await this.scopedPrisma.payrollRun.createMany({
        data: missing.map((employee) => ({
          organizationId,
          employeeId: employee.id,
          brandId: employee.brandId ?? null,
          month: dto.month,
          year: dto.year,
          status: PayrollRunStatus.DRAFT,
        })),
        // Two drafts for the same month racing each other: the loser must not fail on the unique key.
        skipDuplicates: true,
      });
    }
    const runs =
      missing.length > 0
        ? await this.scopedPrisma.payrollRun.findMany({
            where: {
              organizationId,
              employeeId: { in: employees.map((e) => e.id) },
              month: dto.month,
              year: dto.year,
              isFinalSettlement: false,
              runSequence: 0,
            },
          })
        : existing;

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_DRAFT_CREATED',
      module: 'PAYROLL',
      organizationId,
      details: { month: dto.month, year: dto.year, count: runs.length },
    });
    return {
      count: runs.length,
      // How many of them were created by this call; the rest already had a row for the month.
      created: missing.length,
      skipped,
      runs,
    };
  }

  // Employees whose final settlement is processed or paid and whose last working day falls in `month`/`year` or
  // earlier: employeeId -> last working day.
  private async settledEmployees(
    employeeIds: string[],
    month: number,
    year: number,
    organizationId: string,
  ): Promise<Map<string, string>> {
    if (employeeIds.length === 0) return new Map();
    const monthEnd = lastDayOfMonth(month, year);
    const settlements = await this.scopedPrisma.settlement.findMany({
      where: {
        organizationId,
        employeeId: { in: employeeIds },
        status: { in: [SettlementStatus.PROCESSED, SettlementStatus.PAID] },
        lastWorkingDay: { lte: monthEnd },
      },
      select: { employeeId: true, lastWorkingDay: true },
    });
    // A settlement's last working day month must not be after the month being run: it ends the employment for that
    // month and every later one. An earlier month (before the exit) still runs normally.
    const settled = new Map<string, string>();
    for (const row of settlements) {
      if (row.lastWorkingDay.slice(0, 7) <= monthEnd.slice(0, 7)) {
        settled.set(row.employeeId, row.lastWorkingDay);
      }
    }
    return settled;
  }

  async calculate(
    dto: CalculatePayrollDto,
    actor: Actor,
    organizationId: string,
  ) {
    const today = await this.orgToday(organizationId);
    this.assertMonthStarted(dto.month, dto.year, today);
    const employees =
      !dto.employeeId && dto.employeeIds?.length
        ? await this.scopedPrisma.user.findMany({
            // Named people already have a run for the month, so the standing excludeFromPayroll flag does not apply.
            where: {
              id: { in: dto.employeeIds },
              organizationId,
              isActive: true,
            },
            orderBy: EMPLOYEE_ORDER_BY,
          })
        : await this.targetEmployees(
            dto.employeeId,
            organizationId,
            dto.excludeEmployeeIds,
          );
    await this.assertNoPendingLeave(
      dto,
      organizationId,
      employees.map((e) => e.id),
    );
    const results: PayrollRun[] = [];
    const failures: {
      employeeId: string;
      name: string;
      code: string;
      message: string;
    }[] = [];
    const skipped: {
      employeeId: string;
      name: string;
      code: string;
      reason: string;
    }[] = [];

    // Runs recalculated with the LOP / LWP / late days someone corrected by hand kept (said in the result).
    const keptManualDays: {
      employeeId: string;
      name: string;
      code: string;
      lop?: number;
      lwp?: number;
      late?: number;
    }[] = [];

    // One batched existence check instead of one findFirst per employee —
    // the per-employee calculatePayroll()/create/update below still has to
    // run individually (real computation, and one employee's failure must
    // not abort the batch), but the lookup itself no longer is N+1.
    const existingRuns = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId: { in: employees.map((e) => e.id) },
        month: dto.month,
        year: dto.year,
        isFinalSettlement: false,
        runSequence: 0,
      },
    });
    const existingRunByEmployeeId = new Map(
      existingRuns.map((r) => [r.employeeId, r]),
    );

    // Department names for the payslip snapshot (PayrollRun.departmentName) — one batched lookup.
    const departmentIds = [
      ...new Set(
        employees.map((e) => e.departmentId).filter((d): d is string => !!d),
      ),
    ];
    const departmentNameById = new Map(
      (
        await this.scopedPrisma.department.findMany({
          where: { organizationId, id: { in: departmentIds } },
          select: { id: true, name: true },
        })
      ).map((d) => [d.id, d.name]),
    );

    // Bounded concurrency, not fully sequential — each employee's
    // calculatePayroll() does several DB round-trips, and a few hundred
    // employees awaited one at a time in a single request is a real
    // timeout risk. Order-independent (results/failures are per-employee,
    // not accumulated), and results.push/failures.push from concurrent
    // workers is safe — JS has no true parallelism, so a synchronous
    // array push is never interleaved by another worker mid-operation.
    // Whoever's final settlement is already processed or paid has been paid for their last month (and nothing is due
    // after it) through that settlement, so a regular run for that month or a later one would pay them twice.
    const settledByEmployeeId = await this.settledEmployees(
      employees.map((e) => e.id),
      dto.month,
      dto.year,
      organizationId,
    );

    await mapWithConcurrency(employees, 8, async (employee) => {
      const settledOn = settledByEmployeeId.get(employee.id);
      const existingForSettled = existingRunByEmployeeId.get(employee.id);
      if (
        settledOn &&
        !(
          existingForSettled &&
          (existingForSettled.status === PayrollRunStatus.APPROVED ||
            existingForSettled.status === PayrollRunStatus.LOCKED ||
            existingForSettled.status === PayrollRunStatus.PAID)
        )
      ) {
        skipped.push({
          employeeId: employee.id,
          name: employee.name,
          code: employee.employeeId,
          reason: `Final settlement (last working day ${dmyText(settledOn)}) is already processed - paid through the settlement, not a regular run.`,
        });
        if (
          existingForSettled &&
          (existingForSettled.status === PayrollRunStatus.DRAFT ||
            existingForSettled.status === PayrollRunStatus.CALCULATED)
        ) {
          await this.scopedPrisma.payrollRun.deleteMany({
            where: { id: existingForSettled.id, organizationId },
          });
        }
        return;
      }
      // Already gone: their last working day is before this month, so nothing is earned in it (the exit month was
      // paid by its regular run or the final settlement). The account stays open until the offboarding is completed,
      // which is why they are still in this list.
      const monthFirstDay = `${dto.year}-${String(dto.month).padStart(2, '0')}-01`;
      if (
        !dto.employeeId &&
        employee.exitDate &&
        employee.exitDate < monthFirstDay
      ) {
        skipped.push({
          employeeId: employee.id,
          name: employee.name,
          code: employee.employeeId,
          reason: `Last working day (${dmyText(employee.exitDate)}) was before this month - nothing to pay. Final dues go through the final settlement.`,
        });
        const gone = existingRunByEmployeeId.get(employee.id);
        if (
          gone &&
          (gone.status === PayrollRunStatus.DRAFT ||
            gone.status === PayrollRunStatus.CALCULATED)
        ) {
          await this.scopedPrisma.payrollRun.deleteMany({
            where: { id: gone.id, organizationId },
          });
        }
        return;
      }
      // Not employed yet: no payroll for a month that ended before the joining date.
      const notOnPayroll = notOnPayrollReason(
        employee.joiningDate,
        dto.month,
        dto.year,
        today,
      );
      if (notOnPayroll) {
        skipped.push({
          employeeId: employee.id,
          name: employee.name,
          code: employee.employeeId,
          reason: notOnPayroll,
        });
        // A row made for this month before the joining date was known (or corrected) is meaningless; drop it unless
        // it has already moved past calculation.
        const stale = existingRunByEmployeeId.get(employee.id);
        if (
          stale &&
          (stale.status === PayrollRunStatus.DRAFT ||
            stale.status === PayrollRunStatus.CALCULATED)
        ) {
          await this.scopedPrisma.payrollRun.deleteMany({
            where: { id: stale.id, organizationId },
          });
        }
        return;
      }
      // Onboarding not finished: someone still in ONBOARDING with no bank account on file cannot be paid, so a bulk
      // run leaves them out (and says why) instead of silently producing a payslip nobody can disburse. Running
      // payroll for that one employee is a deliberate action and still goes through.
      if (!dto.employeeId && employee.employmentStatus === 'ONBOARDING') {
        const pd = (employee.personalData ?? {}) as Record<string, unknown>;
        const has = (key: string) =>
          typeof pd[key] === 'string' && pd[key].trim() !== '';
        const missing = [
          !has('bankAccountNo') && 'bank account number',
          !has('bankIFSC') && 'IFSC code',
        ].filter((m): m is string => !!m);
        if (missing.length > 0) {
          skipped.push({
            employeeId: employee.id,
            name: employee.name,
            code: employee.employeeId,
            reason: `Onboarding is incomplete - ${missing.join(' and ')} missing. Complete the profile (or confirm the employee) to include them.`,
          });
          return;
        }
      }
      let run = existingRunByEmployeeId.get(employee.id) ?? null;
      if (
        run &&
        (run.status === PayrollRunStatus.APPROVED ||
          run.status === PayrollRunStatus.LOCKED ||
          run.status === PayrollRunStatus.PAID)
      ) {
        // Not recalculated — reported in skipped[] so callers can tell a
        // no-op from a real recalculation. Still included in payrolls/count
        // for backward compatibility.
        results.push(run);
        skipped.push({
          employeeId: employee.id,
          name: employee.name,
          code: employee.employeeId,
          reason: `Payroll run is ${run.status} — not recalculated.`,
        });
        return;
      }

      // Figures from an uploaded sheet are not a calculation: working them out again would replace them. Edit the payslip, or
      // delete it and run payroll, to change them.
      if (run?.importedAt) {
        results.push(run);
        skipped.push({
          employeeId: employee.id,
          name: employee.name,
          code: employee.employeeId,
          reason:
            'Payroll for this month was uploaded from a sheet, so it is not recalculated. Edit the payslip, or delete it and run payroll again.',
        });
        return;
      }

      // One employee's misconfigured/missing salary structure must not
      // abort the whole company's payroll run — isolate it.
      try {
        // A run whose days were corrected by hand (Edit Payroll) keeps those days when it is worked out again, instead of
        // going back to what attendance alone gives. Type the attendance days into Edit Payroll to use them instead.
        const manualDays = run
          ? await this.manualDaysOfRun(run, organizationId)
          : undefined;
        if (manualDays) {
          keptManualDays.push({
            employeeId: employee.id,
            name: employee.name,
            code: employee.employeeId,
            lop: manualDays.lopDaysOverride,
            lwp: manualDays.lwpDaysOverride,
            late: manualDays.latePenaltyDaysOverride,
          });
        }
        const calc = await this.calculatePayroll(
          employee.id,
          dto.month,
          dto.year,
          organizationId,
          manualDays,
        );
        const badField = nonFiniteMoneyField(calc);
        if (badField) {
          throw new Error(
            `Payroll calculation produced a non-numeric amount (${badField}) — not saved.`,
          );
        }
        // Issued once (stable across recalculation before lock) from the
        // org's documentNumbering.payslip config — a short transaction
        // just for the row-locked issue, not the whole calculation.
        const payslipNumber =
          run?.payslipNumber ??
          (await this.scopedPrisma.$transaction((tx) =>
            // The number's date is the last day of the payroll month, not the day it was calculated.
            issueDocumentNumber(
              tx,
              organizationId,
              'payslip',
              new Date(dto.year, dto.month, 0),
              employee.employeeId,
              employee.name,
            ),
          ));
        const data = {
          // The company name on the payslip: refreshed with each recalculation, frozen once the run is locked.
          brandId: employee.brandId ?? null,
          financialYear: calc.financialYear,
          status: PayrollRunStatus.CALCULATED,
          payslipNumber,
          attendanceSummary:
            calc.attendanceSummary as unknown as Prisma.InputJsonValue,
          earnings: calc.earnings as unknown as Prisma.InputJsonValue,
          deductions: calc.deductions as unknown as Prisma.InputJsonValue,
          employerContributions:
            calc.employerContributions as unknown as Prisma.InputJsonValue,
          taxDetails: calc.taxDetails
            ? (calc.taxDetails as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
          heldVariablePay:
            calc.heldVariablePay as unknown as Prisma.InputJsonValue,
          grossSalary: calc.grossSalary,
          taxableGross: calc.taxableGross,
          totalDeductions: calc.totalDeductions,
          totalEmployerContributions: calc.totalEmployerContributions,
          netPay: calc.netPay,
          ctcMonthly: calc.ctcMonthly,
          netPayInWords: amountInWords(calc.netPay),
          calculatedAt: new Date(),
          calculatedById: actor.id,
          // Calculated against the records as they are now.
          inputsChangedAt: null,
          // Point-in-time snapshot for the payslip (falls back to live values on older runs).
          designation: employee.designation,
          gradeLevel: employee.gradeLevel,
          departmentName: employee.departmentId
            ? (departmentNameById.get(employee.departmentId) ?? null)
            : null,
        };
        if (run) {
          // Re-asserts the editable statuses in the write itself: the status check above ran on a snapshot taken
          // before the loop, so an approve/lock/pay that landed in between must not be overwritten (and flipped
          // back to CALCULATED) with this recalculation.
          const { count } = await this.scopedPrisma.payrollRun.updateMany({
            where: {
              id: run.id,
              organizationId,
              status: { in: EDITABLE_RUN_STATUSES },
            },
            data,
          });
          run = await this.scopedPrisma.payrollRun.findFirstOrThrow({
            where: { id: run.id, organizationId },
          });
          if (count === 0) {
            results.push(run);
            skipped.push({
              employeeId: employee.id,
              name: employee.name,
              code: employee.employeeId,
              reason: `Payroll run is ${run.status} — not recalculated.`,
            });
            return;
          }
        } else {
          try {
            run = await this.scopedPrisma.payrollRun.create({
              data: {
                organizationId,
                employeeId: employee.id,
                month: dto.month,
                year: dto.year,
                ...data,
              },
            });
          } catch (createErr) {
            // Two concurrent calculate() calls for the same employee+period
            // can both pass the existingRunByEmployeeId lookup above with no
            // row yet (it's a single findMany taken before this loop, not a
            // lock), then both reach this create() — the
            // @@unique([employeeId, month, year, isFinalSettlement])
            // constraint lets exactly one win; the loser landed here with a
            // raw Prisma constraint-violation error (a stack trace
            // including a local filesystem path) that would otherwise leak
            // straight into the API response's failures[].message. Treat
            // the loss as "someone else just created it" and fall back to
            // updating that row with this call's freshly computed data,
            // same as the `run` (recalculation) branch above — a real
            // upsert instead of a surfaced 500-shaped failure.
            if (
              createErr instanceof Prisma.PrismaClientKnownRequestError &&
              createErr.code === 'P2002'
            ) {
              const winner = await this.scopedPrisma.payrollRun.findFirst({
                where: {
                  organizationId,
                  employeeId: employee.id,
                  month: dto.month,
                  year: dto.year,
                  isFinalSettlement: false,
                  runSequence: 0,
                },
              });
              if (!winner) throw createErr;
              const { count: winnerCount } =
                await this.scopedPrisma.payrollRun.updateMany({
                  where: {
                    id: winner.id,
                    organizationId,
                    status: { in: EDITABLE_RUN_STATUSES },
                  },
                  data,
                });
              if (winnerCount === 0) {
                results.push(winner);
                skipped.push({
                  employeeId: employee.id,
                  name: employee.name,
                  code: employee.employeeId,
                  reason: `Payroll run is ${winner.status} — not recalculated.`,
                });
                return;
              }
              run = await this.scopedPrisma.payrollRun.findFirstOrThrow({
                where: { id: winner.id, organizationId },
              });
            } else {
              throw createErr;
            }
          }
        }
        results.push(run);
      } catch (err) {
        failures.push({
          employeeId: employee.id,
          name: employee.name,
          code: employee.employeeId,
          message: err instanceof Error ? err.message : 'Unknown error',
        });
      }
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_CALCULATED',
      module: 'PAYROLL',
      organizationId,
      details: {
        month: dto.month,
        year: dto.year,
        count: results.length,
        failed: failures.length,
        skipped: skipped.length,
      },
    });
    // Heads-up (never blocks): details the payslip and the payout need that an employee has not filled in yet.
    const warnings = employees
      .filter((e) => results.some((r) => r.employeeId === e.id))
      .map((e) => {
        const pd = (e.personalData ?? {}) as Record<string, unknown>;
        const has = (key: string) =>
          typeof pd[key] === 'string' && pd[key].trim() !== '';
        const missing = [
          !has('bankAccountNo') && 'Bank account number',
          !has('bankIFSC') && 'IFSC code',
          !has('panNumber') && 'PAN',
        ].filter((m): m is string => !!m);
        return {
          employeeId: e.id,
          name: e.name,
          code: e.employeeId,
          missing,
        };
      })
      .filter((w) => w.missing.length > 0);
    // Tax slabs that were copied from an earlier year rather than entered for this one: TDS in this run used them.
    const years = [
      ...new Set(
        results.map((r) => r.financialYear).filter((y): y is string => !!y),
      ),
    ];
    const carried = years.length
      ? await this.scopedPrisma.taxSlabConfig.findMany({
          where: {
            organizationId,
            financialYear: { in: years },
            isCarriedForward: true,
            isActive: true,
          },
          select: {
            financialYear: true,
            regime: true,
            carriedForwardFrom: true,
          },
        })
      : [];
    const notices = carried.map(
      (c) =>
        `Income tax slabs for FY ${c.financialYear} (${c.regime} regime) were copied from FY ${c.carriedForwardFrom ?? 'an earlier year'}, not entered for this year. TDS in this run used them - check them against the current Budget under Tax Slabs and save to confirm.`,
    );
    return {
      count: results.length,
      payrolls: results,
      failures,
      skipped,
      warnings,
      notices,
      keptManualDays,
    };
  }

  // Off-cycle payment for an employee and month: a bonus, incentive, arrears or correction that is not part of the
  // regular run. The earnings are exactly what HR enters (no attendance proration, no PF/ESI/PT/LWF - the regular run
  // already covered those on wages); the only deduction is the income tax the payment itself causes. It then goes
  // through the same verify / approve / lock / pay steps as any run.
  //
  // TDS = annual tax with the payment minus annual tax without it, both worked out by the regular engine from the
  // employee's declaration, year-to-date and structure, and withheld in full now (never under-deducts; later months
  // see it in their year-to-date and withhold correspondingly less).
  async createSupplementary(
    dto: CreateSupplementaryPayrollDto,
    actor: Actor,
    organizationId: string,
    extra: {
      arrearsDetail?: (Partial<ArrearEntry> & {
        month: number;
        year: number;
        amount: number;
      })[];
      // Salary arrears: this payment's tax is spread over the months left (or fixed by HR), not taken at once.
      spreadTds?: boolean;
      tds?: number;
    } = {},
  ) {
    const today = await this.orgToday(organizationId);
    this.assertMonthStarted(dto.month, dto.year, today);
    assertNotOwnPayroll(
      actor,
      dto.employeeId,
      'create a supplementary payroll for',
    );
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: dto.employeeId, organizationId, isActive: true },
    });
    if (!employee) throw new NotFoundException('Employee not found.');
    const notOnPayroll = notOnPayrollReason(
      employee.joiningDate,
      dto.month,
      dto.year,
      today,
    );
    if (notOnPayroll) throw new BadRequestException(notOnPayroll);

    const settingsRow =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const roundAmount = (n: number) =>
      round(n, settingsRow.roundingRule, settingsRow.roundingDecimals);

    const codes = [
      ...new Set(
        dto.earnings
          .map((l) => l.componentCode)
          .filter((c): c is string => !!c),
      ),
    ];
    const components = codes.length
      ? await this.scopedPrisma.salaryComponent.findMany({
          where: {
            organizationId,
            isActive: true,
            code: { in: codes },
            type: SalaryComponentType.EARNING,
            isEmployerContribution: false,
          },
        })
      : [];
    const known = new Map(components.map((c) => [c.code, c]));
    const unknown = codes.filter((c) => !known.has(c));
    if (unknown.length > 0) {
      throw new BadRequestException(
        `Unknown earning component: ${unknown.join(', ')}.`,
      );
    }

    const earnings = dto.earnings.map((l) => ({
      code: l.componentCode ?? 'SUPPLEMENTARY',
      name: l.name.trim(),
      amount: roundAmount(l.amount),
      taxable: l.taxable !== false,
    }));
    const grossSalary = roundAmount(earnings.reduce((s, e) => s + e.amount, 0));
    const taxableExtra = roundAmount(
      earnings.filter((e) => e.taxable).reduce((s, e) => s + e.amount, 0),
    );

    // The regular engine, twice: as the month stands, and with this payment's taxable pay added to the month.
    const without = await this.calculatePayroll(
      employee.id,
      dto.month,
      dto.year,
      organizationId,
      { supplementary: { extraTaxable: 0 } },
    );
    const withExtra = await this.calculatePayroll(
      employee.id,
      dto.month,
      dto.year,
      organizationId,
      { supplementary: { extraTaxable: taxableExtra } },
    );
    let tds = 0;
    if (withExtra.taxDetails && without.taxDetails && taxableExtra > 0) {
      tds = Math.max(
        0,
        Math.round(
          withExtra.taxDetails.totalAnnualTax -
            without.taxDetails.totalAnnualTax,
        ),
      );
    }
    // Section 397(2) (old 206AA): no valid PAN -> at least 20% of the taxable payment, where tax is payable for the year.
    const panRaw = (employee.personalData as Record<string, unknown> | null)
      ?.panNumber;
    const validPan =
      typeof panRaw === 'string' &&
      /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panRaw.trim().toUpperCase());
    if (
      withExtra.taxDetails &&
      (withExtra.taxDetails.totalAnnualTax ?? 0) > 0 &&
      !validPan &&
      taxableExtra > 0
    ) {
      tds = Math.max(tds, Math.round(taxableExtra * 0.2));
    }
    if (extra.spreadTds) {
      const left = monthsRemainingInFY(
        dto.month,
        dto.year,
        settingsRow.financialYearStartMonth,
      );
      tds = extra.tds ?? Math.round(tds / Math.max(1, left));
    }
    // PF and ESI of the months the arrears belong to (none for any other off-cycle payment).
    const statutory = arrearLines((extra.arrearsDetail ?? []) as ArrearEntry[]);
    const contributions = statutory.deductions.reduce(
      (s, l) => s + l.amount,
      0,
    );
    tds = Math.min(tds, Math.max(0, grossSalary - contributions));
    const netPay = roundAmount(grossSalary - tds - contributions);
    const employerCost = roundAmount(
      statutory.employer.reduce((s, l) => s + l.amount, 0),
    );

    const taxDetails = withExtra.taxDetails
      ? { ...withExtra.taxDetails, monthlyTDS: tds }
      : null;
    const department = employee.departmentId
      ? await this.scopedPrisma.department.findFirst({
          where: { id: employee.departmentId, organizationId },
          select: { name: true },
        })
      : null;

    // The next free sequence for this employee and month; the unique key settles a concurrent create.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const last = await this.scopedPrisma.payrollRun.aggregate({
        where: {
          organizationId,
          employeeId: employee.id,
          month: dto.month,
          year: dto.year,
          isFinalSettlement: false,
        },
        _max: { runSequence: true },
      });
      const runSequence = (last._max.runSequence ?? 0) + 1;
      try {
        const payslipNumber = await this.scopedPrisma.$transaction((tx) =>
          issueDocumentNumber(
            tx,
            organizationId,
            'payslip',
            new Date(dto.year, dto.month, 0),
            employee.employeeId,
            employee.name,
          ),
        );
        const run = await this.scopedPrisma.payrollRun.create({
          data: {
            organizationId,
            employeeId: employee.id,
            brandId: employee.brandId ?? null,
            month: dto.month,
            year: dto.year,
            runSequence,
            runLabel: dto.label.trim(),
            ...(extra.arrearsDetail
              ? {
                  arrearsDetail: extra.arrearsDetail,
                }
              : {}),
            financialYear: withExtra.financialYear,
            status: PayrollRunStatus.CALCULATED,
            payslipNumber,
            attendanceSummary: {},
            earnings: earnings,
            deductions: [
              ...statutory.deductions,
              ...(tds > 0
                ? [
                    {
                      code: SALARY_COMPONENT_CODES.INCOME_TAX,
                      name: 'Income Tax (TDS)',
                      amount: tds,
                    },
                  ]
                : []),
            ],
            employerContributions: statutory.employer,
            taxDetails: taxDetails
              ? (taxDetails as unknown as Prisma.InputJsonValue)
              : Prisma.JsonNull,
            heldVariablePay: [],
            grossSalary,
            taxableGross: taxableExtra,
            totalDeductions: roundAmount(tds + contributions),
            totalEmployerContributions: employerCost,
            netPay,
            ctcMonthly: roundAmount(grossSalary + employerCost),
            netPayInWords: amountInWords(netPay),
            calculatedAt: new Date(),
            calculatedById: actor.id,
            designation: employee.designation,
            gradeLevel: employee.gradeLevel,
            departmentName: department?.name ?? null,
          },
        });
        await this.auditLogService.log({
          actorId: actor.id,
          action: 'PAYROLL_SUPPLEMENTARY_CREATED',
          module: 'PAYROLL',
          organizationId,
          targetId: run.id,
          details: {
            employeeId: employee.id,
            month: dto.month,
            year: dto.year,
            runSequence,
            label: dto.label.trim(),
            reason: dto.reason.trim(),
            gross: grossSalary,
            tds,
          },
        });
        return run;
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002' &&
          attempt < 2
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new ConflictException(
      'Could not create the supplementary payroll - please try again.',
    );
  }

  // Arrears for a salary revision recorded with a backdated effective date (backdateForArrears) over months that are
  // already locked/paid. Each such month is re-priced with the employee's current structure, keeping that payslip's own
  // LOP days so attendance changes do not leak in, and compared with what was actually paid on the regular run. Only
  // recurring earning lines count (encashment and non-monthly variable pay are excluded). Arrears already paid for a
  // month through an earlier arrears run are deducted, so the same difference is never paid twice.
  async previewArrears(dto: ArrearsPreviewDto, organizationId: string) {
    const start = dto.fromYear * 12 + dto.fromMonth;
    const end = dto.toYear * 12 + dto.toMonth;
    if (end < start) {
      throw new BadRequestException(
        'The arrears period ends before it starts.',
      );
    }
    if (end - start > 35) {
      throw new BadRequestException(
        'Arrears can cover at most 36 months at a time.',
      );
    }
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: dto.employeeId, organizationId },
      select: { id: true },
    });
    if (!employee) throw new NotFoundException('Employee not found.');

    const periods: { month: number; year: number }[] = [];
    for (let i = start; i <= end; i += 1) {
      periods.push({
        year: Math.floor((i - 1) / 12),
        month: ((i - 1) % 12) + 1,
      });
    }
    const [runs, arrearsRuns] = await Promise.all([
      this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId,
          employeeId: dto.employeeId,
          isFinalSettlement: false,
          runSequence: 0,
          status: { in: [PayrollRunStatus.LOCKED, PayrollRunStatus.PAID] },
          OR: periods,
        },
      }),
      this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId,
          employeeId: dto.employeeId,
          arrearsDetail: { not: Prisma.DbNull },
        },
        select: { arrearsDetail: true },
      }),
    ]);
    const alreadyPaid = new Map<string, number>();
    for (const r of arrearsRuns) {
      for (const d of (r.arrearsDetail ?? []) as unknown as {
        month: number;
        year: number;
        amount: number;
        type?: string;
      }[]) {
        // Unpaid days paid back, and hand-entered amounts, are not part of a salary revision's difference.
        if (d.type === 'LOP' || d.type === 'MANUAL') continue;
        const key = `${d.year}-${d.month}`;
        alreadyPaid.set(key, (alreadyPaid.get(key) ?? 0) + d.amount);
      }
    }

    const months: {
      month: number;
      year: number;
      paidGross: number;
      revisedGross: number;
      difference: number;
      alreadyPaidAsArrears: number;
      arrears: number;
      pf: number;
      pfEmployer: number;
      pfCharges: number;
      esi: number;
      esiEmployer: number;
    }[] = [];
    const failures: { month: number; year: number; message: string }[] = [];
    for (const run of [...runs].sort(
      (a, b) => a.year - b.year || a.month - b.month,
    )) {
      try {
        const lop = (run.attendanceSummary as { lopDays?: number } | null)
          ?.lopDays;
        const lwp = (
          run.attendanceSummary as { unpaidLeaveDays?: number } | null
        )?.unpaidLeaveDays;
        const recalculated = await this.calculatePayroll(
          dto.employeeId,
          run.month,
          run.year,
          organizationId,
          lop === undefined
            ? undefined
            : { lopDaysOverride: lop, lwpDaysOverride: lwp },
        );
        const paidGross = recurringGross(run as unknown as MonthFigures);
        const revisedGross = recurringGross(recalculated);
        const statutory = monthArrear({
          type: 'REVISION',
          month: run.month,
          year: run.year,
          paid: run as unknown as MonthFigures,
          before: run as unknown as MonthFigures,
          after: recalculated,
        });
        const paidAsArrears = alreadyPaid.get(`${run.year}-${run.month}`) ?? 0;
        const difference = Math.round((revisedGross - paidGross) * 100) / 100;
        months.push({
          month: run.month,
          year: run.year,
          paidGross,
          revisedGross,
          difference,
          alreadyPaidAsArrears: paidAsArrears,
          arrears: Math.max(
            0,
            Math.round((difference - paidAsArrears) * 100) / 100,
          ),
          // Nothing more to charge once the month's difference has already been paid.
          pf: difference > paidAsArrears ? statutory.pf : 0,
          pfEmployer: difference > paidAsArrears ? statutory.pfEmployer : 0,
          pfCharges: difference > paidAsArrears ? statutory.pfCharges : 0,
          esi: difference > paidAsArrears ? statutory.esi : 0,
          esiEmployer: difference > paidAsArrears ? statutory.esiEmployer : 0,
        });
      } catch (err) {
        failures.push({
          month: run.month,
          year: run.year,
          message: err instanceof Error ? err.message : 'Unknown error',
        });
      }
    }
    const total =
      Math.round(months.reduce((s, m) => s + m.arrears, 0) * 100) / 100;
    return { employeeId: dto.employeeId, months, failures, total };
  }

  // Pays the previewed arrears as a supplementary run (taxed like any off-cycle payment) and records which months it
  // made good.
  async createArrears(
    dto: CreateArrearsDto,
    actor: Actor,
    organizationId: string,
  ) {
    const preview = await this.previewArrears(dto, organizationId);
    if (preview.failures.length > 0) {
      throw new BadRequestException(
        `Arrears could not be worked out for ${preview.failures
          .map((f) => `${f.month}/${f.year}: ${f.message}`)
          .join(' | ')}`,
      );
    }
    const due = preview.months.filter((m) => m.arrears > 0);
    if (preview.total <= 0 || due.length === 0) {
      throw new BadRequestException(
        'No arrears are due for this period - the revised salary is not higher than what was paid, or it has already been paid as arrears.',
      );
    }
    const today = await this.orgToday(organizationId);
    const payMonth = dto.payMonth ?? Number(today.slice(5, 7));
    const payYear = dto.payYear ?? Number(today.slice(0, 4));
    const hasArrearsComponent =
      await this.scopedPrisma.salaryComponent.findFirst({
        where: {
          organizationId,
          code: 'ARREARS',
          isActive: true,
          type: SalaryComponentType.EARNING,
          isEmployerContribution: false,
        },
        select: { id: true },
      });
    const period = `${dto.fromMonth}/${dto.fromYear} - ${dto.toMonth}/${dto.toYear}`;
    return this.createSupplementary(
      {
        employeeId: dto.employeeId,
        month: payMonth,
        year: payYear,
        label: dto.label ?? `Arrears ${period}`,
        reason: dto.reason,
        earnings: [
          {
            name: `Salary arrears ${period}`,
            amount: preview.total,
            ...(hasArrearsComponent ? { componentCode: 'ARREARS' } : {}),
          },
        ],
      },
      actor,
      organizationId,
      {
        arrearsDetail: due.map((m) => ({
          type: 'REVISION' as const,
          month: m.month,
          year: m.year,
          amount: m.arrears,
          pf: m.pf,
          pfEmployer: m.pfEmployer,
          pfCharges: m.pfCharges,
          esi: m.esi,
          esiEmployer: m.esiEmployer,
        })),
        spreadTds: true,
        tds: dto.tds,
      },
    );
  }

  private async storedArrears(
    employeeId: string,
    month: number,
    year: number,
    organizationId: string,
  ): Promise<ArrearEntry[]> {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: {
        organizationId,
        employeeId,
        month,
        year,
        runSequence: 0,
        isFinalSettlement: false,
      },
      select: { arrearsDetail: true },
    });
    return Array.isArray(run?.arrearsDetail)
      ? (run.arrearsDetail as unknown as ArrearEntry[])
      : [];
  }

  // Arrears of one month recorded on any payroll except `exceptRunId` (the one being edited).
  private async recordedArrears(
    employeeId: string,
    organizationId: string,
    exceptRunId?: string,
  ): Promise<(ArrearEntry & { type?: string })[]> {
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId,
        arrearsDetail: { not: Prisma.DbNull },
      },
      select: { id: true, arrearsDetail: true },
    });
    return runs
      .filter((r) => r.id !== exceptRunId)
      .flatMap((r) => (r.arrearsDetail ?? []) as unknown as ArrearEntry[]);
  }

  // The original month's saved payroll, which arrears are measured against.
  private async paidMonthRun(
    employeeId: string,
    month: number,
    year: number,
    organizationId: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: {
        organizationId,
        employeeId,
        month,
        year,
        runSequence: 0,
        isFinalSettlement: false,
        status: { in: [PayrollRunStatus.LOCKED, PayrollRunStatus.PAID] },
      },
    });
    if (!run) {
      throw new BadRequestException(
        `${month}/${year} has no locked or paid payroll here, so its arrears can't be worked out. Add them as a manual amount.`,
      );
    }
    return run;
  }

  private unpaidDays(run: PayrollRun) {
    const a = (run.attendanceSummary ?? {}) as {
      lopDays?: number;
      unpaidLeaveDays?: number;
    };
    return { lop: Number(a.lopDays ?? 0), lwp: Number(a.unpaidLeaveDays ?? 0) };
  }

  private async editableArrearsRun(
    id: string,
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotFinalSettlementRun(run);
    assertNotOwnPayroll(actor, run.employeeId, 'edit');
    assertNotSupplementaryRun(run, 'edited');
    if (!EDITABLE_RUN_STATUSES.includes(run.status)) {
      throw new BadRequestException(
        'This payroll is approved/locked/paid — it can no longer be edited (unlock it first).',
      );
    }
    return run;
  }

  // Unpaid days left to pay back in a month, after earlier reversals.
  private async reversibleDays(
    source: PayrollRun,
    organizationId: string,
    exceptRunId: string,
  ) {
    const prior = (
      await this.recordedArrears(source.employeeId, organizationId, exceptRunId)
    ).filter((p) => p.month === source.month && p.year === source.year);
    const reversed = prior
      .filter((p) => p.type === 'LOP')
      .reduce((s, p) => s + Number(p.days ?? 0), 0);
    const { lop, lwp } = this.unpaidDays(source);
    return { prior, reversed, left: Math.max(0, lop + lwp - reversed) };
  }

  async previewArrearLines(
    id: string,
    dto: ArrearLinePreviewDto,
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.editableArrearsRun(id, actor, organizationId);
    const from = dto.fromYear * 12 + dto.fromMonth - 1;
    const to =
      dto.type === 'REVISION'
        ? (dto.toYear ?? dto.fromYear) * 12 + (dto.toMonth ?? dto.fromMonth) - 1
        : from;
    if (to < from || to - from > 35)
      throw new BadRequestException('Check the arrears period.');
    if (to >= run.year * 12 + run.month - 1) {
      throw new BadRequestException(
        'Arrears must be for a month before the one being paid.',
      );
    }
    const entries: ArrearEntry[] = [];
    for (let i = from; i <= to; i += 1) {
      const month = (i % 12) + 1;
      const year = Math.floor(i / 12);
      const source = await this.paidMonthRun(
        run.employeeId,
        month,
        year,
        organizationId,
      );
      const { prior, reversed, left } = await this.reversibleDays(
        source,
        organizationId,
        run.id,
      );
      const { lop, lwp } = this.unpaidDays(source);
      // The month priced again with `back` of its unpaid days paid (LOP days first, then unpaid leave).
      const priced = (back: number) =>
        this.calculatePayroll(run.employeeId, month, year, organizationId, {
          lopDaysOverride: Math.max(0, lop - back),
          lwpDaysOverride: Math.max(0, lwp - Math.max(0, back - lop)),
        }) as Promise<MonthFigures>;
      const paid = source as unknown as MonthFigures;
      if (dto.type === 'LOP') {
        if (!dto.days)
          throw new BadRequestException(
            'Enter the number of days to pay back.',
          );
        if (dto.days > left) {
          throw new BadRequestException(
            `${month}/${year} has ${left} unpaid day(s) left to pay back.`,
          );
        }
        entries.push(
          monthArrear({
            type: 'LOP',
            month,
            year,
            days: dto.days,
            paid,
            before: await priced(reversed),
            after: await priced(reversed + dto.days),
          }),
        );
      } else {
        const entry = monthArrear({
          type: 'REVISION',
          month,
          year,
          paid,
          before: paid,
          after: await priced(0),
          prior: prior.filter((p) => p.type !== 'LOP' && p.type !== 'MANUAL'),
        });
        if (entry.amount > 0) entries.push(entry);
      }
    }
    return { entries };
  }

  async arrearLinesFor(id: string, organizationId: string) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    const entries = (Array.isArray(run.arrearsDetail)
      ? run.arrearsDetail
      : []) as unknown as ArrearEntry[];
    return { entries, tds: arrearLines(entries).tds };
  }

  // Replaces the arrears on a month's payroll and calculates it again with them.
  async saveArrearLines(
    id: string,
    dto: SaveArrearLinesDto,
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.editableArrearsRun(id, actor, organizationId);
    for (const e of dto.entries) {
      if (e.year * 12 + e.month >= run.year * 12 + run.month) {
        throw new BadRequestException(
          'Arrears must be for a month before the one being paid.',
        );
      }
      if (e.type === 'LOP') {
        const source = await this.paidMonthRun(
          run.employeeId,
          e.month,
          e.year,
          organizationId,
        );
        const { left } = await this.reversibleDays(
          source,
          organizationId,
          run.id,
        );
        const asked = dto.entries
          .filter(
            (x) => x.type === 'LOP' && x.month === e.month && x.year === e.year,
          )
          .reduce((s, x) => s + Number(x.days ?? 0), 0);
        if (!e.days || asked > left) {
          throw new BadRequestException(
            `${e.month}/${e.year} has ${left} unpaid day(s) left to pay back.`,
          );
        }
      }
    }
    // A month's salary revision is paid once: not twice on this payroll, and not again after another one has paid it.
    const revisions = dto.entries.filter((e) => e.type === 'REVISION');
    if (
      new Set(revisions.map((e) => `${e.year}-${e.month}`)).size !==
      revisions.length
    ) {
      throw new BadRequestException(
        'The same month is added twice as a salary revision. Remove one.',
      );
    }
    if (revisions.length) {
      const elsewhere = await this.recordedArrears(
        run.employeeId,
        organizationId,
        run.id,
      );
      for (const e of revisions) {
        if (
          !elsewhere.some(
            (p) =>
              p.type !== 'LOP' &&
              p.type !== 'MANUAL' &&
              p.month === e.month &&
              p.year === e.year,
          )
        )
          continue;
        const { entries: due } = await this.previewArrearLines(
          id,
          { type: 'REVISION', fromMonth: e.month, fromYear: e.year },
          actor,
          organizationId,
        );
        if (!due.length)
          throw new BadRequestException(
            `The salary revision for ${e.month}/${e.year} has already been paid as arrears.`,
          );
      }
    }
    const entries: ArrearEntry[] = dto.entries.map((e) => ({
      ...e,
      tds: dto.tds ?? null,
    }));
    const before = run.arrearsDetail;
    const store = (value: unknown) =>
      this.scopedPrisma.payrollRun.updateMany({
        where: { id, organizationId, status: { in: EDITABLE_RUN_STATUSES } },
        data: {
          arrearsDetail:
            value === null || (Array.isArray(value) && !value.length)
              ? Prisma.DbNull
              : (value as Prisma.InputJsonValue),
        },
      });
    await store(entries);
    let result: Awaited<ReturnType<PayrollService['calculate']>>;
    try {
      result = await this.calculate(
        { month: run.month, year: run.year, employeeId: run.employeeId },
        actor,
        organizationId,
      );
    } catch (err) {
      await store(before);
      throw err;
    }
    const problem = result.failures[0]?.message ?? result.skipped[0]?.reason;
    if (problem) {
      await store(before);
      throw new BadRequestException(`The arrears were not saved: ${problem}`);
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_ADJUSTED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        reason: dto.reason.trim(),
        arrears: entries as unknown as Prisma.InputJsonValue,
      },
    });
    return this.scopedPrisma.payrollRun.findFirstOrThrow({
      where: { id, organizationId },
    });
  }

  // Records how and when a PAID payslip was actually paid (bank UTR, mode, date). The "Pay" step only says the money was
  // released; this ties each payslip to the bank's own reference so the payout can be reconciled against the statement.
  async recordPayment(
    id: string,
    dto: RecordPaymentDto,
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotOwnPayroll(actor, run.employeeId, 'record the payment of');
    if (run.status !== PayrollRunStatus.PAID) {
      throw new BadRequestException(
        'Payment details can only be recorded on a payslip that is marked as paid.',
      );
    }
    const paymentDate =
      dto.paymentDate ?? (await this.orgToday(organizationId));
    if (paymentDate > (await this.orgToday(organizationId))) {
      throw new BadRequestException(
        'The payment date cannot be in the future.',
      );
    }
    await this.scopedPrisma.payrollRun.updateMany({
      where: { id, organizationId, status: PayrollRunStatus.PAID },
      data: {
        paymentMode: dto.paymentMode ?? null,
        paymentReference: dto.paymentReference.trim(),
        paymentDate,
      },
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_PAYMENT_RECORDED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: run.employeeId,
        month: run.month,
        year: run.year,
        paymentMode: dto.paymentMode ?? null,
        paymentReference: dto.paymentReference.trim(),
        paymentDate,
        previousReference: run.paymentReference,
      },
    });
    return this.scopedPrisma.payrollRun.findFirstOrThrow({
      where: { id, organizationId },
    });
  }

  // Corrects the date a paid payslip shows as "Paid on" (the pay step stamps the day it was clicked, which may not be the
  // day the money went out). The old date is kept in the audit log.
  async changePaidDate(
    id: string,
    dto: ChangePaidDateDto,
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotOwnPayroll(actor, run.employeeId, 'change the paid date of');
    if (run.status !== PayrollRunStatus.PAID) {
      throw new BadRequestException(
        'The paid date can only be changed on a payslip that is marked as paid.',
      );
    }
    if (dto.paidDate > (await this.orgToday(organizationId))) {
      throw new BadRequestException('The paid date cannot be in the future.');
    }
    // Midday UTC keeps the same calendar day in every time zone.
    const paidAt = new Date(`${dto.paidDate}T12:00:00.000Z`);
    await this.scopedPrisma.payrollRun.updateMany({
      where: { id, organizationId, status: PayrollRunStatus.PAID },
      data: { paidAt },
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_PAID_DATE_CHANGED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: run.employeeId,
        month: run.month,
        year: run.year,
        previousPaidAt: run.paidAt,
        paidDate: dto.paidDate,
      },
    });
    return this.scopedPrisma.payrollRun.findFirstOrThrow({
      where: { id, organizationId },
    });
  }

  // Each run is changed exactly as the single change would be; the ones refused are listed with why and never stop the rest.
  async bulkChangePaidDate(
    dto: BulkChangePaidDateDto,
    actor: Actor,
    organizationId: string,
  ) {
    const skipped: TransitionSkip[] = [];
    let updatedCount = 0;
    for (const id of [...new Set(dto.ids)]) {
      try {
        await this.changePaidDate(
          id,
          { paidDate: dto.paidDate },
          actor,
          organizationId,
        );
        updatedCount++;
      } catch (err) {
        const response = (err as { response?: { message?: string | string[] } })
          .response;
        const message = Array.isArray(response?.message)
          ? response.message.join(' ')
          : response?.message;
        skipped.push({
          id,
          status: 'paid_date_refused',
          reason: message ?? (err as Error).message,
        });
      }
    }
    return { updatedCount, skipped };
  }

  // Bulk version of recordPayment for a bank statement / payout file: rows are matched by payslip number; a row whose
  // amount differs from the payslip's net pay, or whose payslip is not paid, is reported and skipped.
  async importPayments(
    dto: ImportPaymentsDto,
    actor: Actor,
    organizationId: string,
  ) {
    const today = await this.orgToday(organizationId);
    const numbers = [...new Set(dto.rows.map((r) => r.payslipNumber.trim()))];
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: { organizationId, payslipNumber: { in: numbers } },
    });
    const byNumber = new Map(runs.map((r) => [r.payslipNumber, r]));
    const updated: string[] = [];
    const importedRows: {
      payslipNumber: string;
      paymentReference: string;
      paymentDate: string;
    }[] = [];
    const failed: { row: number; payslipNumber: string; error: string }[] = [];
    const tick = trackProgress(dto.rows.length);
    for (const [i, row] of dto.rows.entries()) {
      tick();
      const payslipNumber = row.payslipNumber.trim();
      const fail = (error: string) =>
        failed.push({ row: i + 1, payslipNumber, error });
      const run = byNumber.get(payslipNumber);
      if (!run) {
        fail('No payslip with this number.');
        continue;
      }
      if (run.status !== PayrollRunStatus.PAID) {
        fail(`The payslip is ${run.status}, not paid.`);
        continue;
      }
      if (run.employeeId === actor.id && actor.role !== Role.ADMIN) {
        fail('You cannot record the payment of your own payslip.');
        continue;
      }
      if (
        row.amount !== undefined &&
        Math.abs(row.amount - run.netPay) > 0.01
      ) {
        fail(`Amount ${row.amount} does not match the net pay ${run.netPay}.`);
        continue;
      }
      const paymentDate = row.paymentDate ?? today;
      if (paymentDate > today) {
        fail('The payment date cannot be in the future.');
        continue;
      }
      await this.scopedPrisma.payrollRun.updateMany({
        where: { id: run.id, organizationId, status: PayrollRunStatus.PAID },
        data: {
          paymentMode: row.paymentMode ?? null,
          paymentReference: row.paymentReference.trim(),
          paymentDate,
        },
      });
      updated.push(run.id);
      importedRows.push({
        payslipNumber,
        paymentReference: row.paymentReference.trim(),
        paymentDate,
      });
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_PAYMENTS_IMPORTED',
      module: 'PAYROLL',
      organizationId,
      // Which payslips were marked as paid (with the bank reference) and which rows were refused and why, not only the
      // counts: this is the record of what the bank file said. Capped so one large import cannot bloat the entry.
      details: {
        updated: updated.length,
        failed: failed.length,
        updatedPayslips: importedRows.slice(0, 200),
        failedRows: failed.slice(0, 200),
      },
    });
    return { updated: updated.length, failed };
  }

  // Locked/paid regular and supplementary runs whose lock side effects were never recorded as applied (the process died
  // between the status change and the effects), i.e. a payslip whose loan EMIs / encashments may not be reflected.
  async lockEffectsPending(organizationId: string) {
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        isFinalSettlement: false,
        status: { in: [PayrollRunStatus.LOCKED, PayrollRunStatus.PAID] },
        lockEffectsAppliedAt: null,
      },
      select: {
        id: true,
        employeeId: true,
        month: true,
        year: true,
        runSequence: true,
        status: true,
        lockedAt: true,
        employee: { select: { name: true, employeeId: true } },
      },
      orderBy: [{ year: 'asc' }, { month: 'asc' }],
    });
    return { count: runs.length, runs };
  }

  // Applies a locked run's loan/encashment effects again. Safe to repeat: afterLock is idempotent per loan and run.
  async reapplyLockEffects(id: string, actor: Actor, organizationId: string) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotFinalSettlementRun(run);
    assertNotOwnPayroll(actor, run.employeeId, 're-apply the lock effects of');
    if (
      run.status !== PayrollRunStatus.LOCKED &&
      run.status !== PayrollRunStatus.PAID
    ) {
      throw new BadRequestException(
        'Only a locked or paid payroll has lock effects.',
      );
    }
    await this.afterLock(run, organizationId);
    await this.scopedPrisma.payrollRun.updateMany({
      where: { id, organizationId },
      data: { lockEffectsAppliedAt: new Date() },
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_LOCK_EFFECTS_REAPPLIED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: run.employeeId,
        month: run.month,
        year: run.year,
        previouslyApplied: run.lockEffectsAppliedAt !== null,
      },
    });
    return this.scopedPrisma.payrollRun.findFirstOrThrow({
      where: { id, organizationId },
    });
  }

  // Discards a supplementary run that has not been approved yet (wrong amount, wrong employee). Approved, locked or
  // paid ones are unlocked/reopened through the normal steps first.
  // Statuses a run can be deleted from: nothing has been finalised yet (loans, claims and leave encashments are only
  // settled when a run is LOCKED, and an unlock reverses that), so removing it leaves no side effects behind and the
  // month can simply be run again. LOCKED / PAID runs must be unlocked first.
  private static readonly DELETABLE_RUN_STATUSES: PayrollRunStatus[] = [
    PayrollRunStatus.DRAFT,
    PayrollRunStatus.CALCULATED,
    PayrollRunStatus.VERIFIED,
    PayrollRunStatus.APPROVED,
  ];

  // Deleting a signed-off payroll needs a recorded reason, like unlocking one.
  private static assertDeleteRemark(remark: string) {
    if (remark.length < 5) {
      throw new BadRequestException(
        'Give a remark of at least 5 characters to delete an approved payroll.',
      );
    }
  }

  /** Deletes one payroll run (not a final settlement) that has not been locked, so it can be calculated again. */
  async removeRun(
    id: string,
    actor: Actor,
    organizationId: string,
    remark?: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
      include: { employee: { select: { name: true } } },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    if (run.isFinalSettlement) {
      throw new BadRequestException(
        'A final settlement payroll is managed from Settlements and cannot be deleted here.',
      );
    }
    assertNotOwnPayroll(actor, run.employeeId, 'delete');
    if (!PayrollService.DELETABLE_RUN_STATUSES.includes(run.status)) {
      throw new BadRequestException(
        'Locked or paid payroll cannot be deleted. Unlock it first, then delete it.',
      );
    }
    const note = remark?.trim() ?? '';
    if (run.status === PayrollRunStatus.APPROVED)
      PayrollService.assertDeleteRemark(note);
    // Only in the status just checked: one approved meanwhile must not be deleted without a remark.
    const { count } = await this.scopedPrisma.payrollRun.deleteMany({
      where: { id, organizationId, status: run.status },
    });
    if (count === 0)
      throw new BadRequestException(
        'This payroll changed status while you were deleting it. Reload and try again.',
      );
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_RUN_DELETED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: run.employeeId,
        employeeName: run.employee?.name,
        month: run.month,
        year: run.year,
        runSequence: run.runSequence,
        status: run.status,
        ...(note && { remark: note }),
      },
    });
    return { id };
  }

  /** Deletes every not-yet-locked regular run of a month in one go, ready for a fresh Run Payroll. Locked/paid ones stay. */
  async removeMonthRuns(
    month: number,
    year: number,
    actor: Actor,
    organizationId: string,
    remark?: string,
  ) {
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        month,
        year,
        runSequence: 0,
        isFinalSettlement: false,
        status: { in: PayrollService.DELETABLE_RUN_STATUSES },
        // An HR user cannot delete their own payslip; an Admin can.
        ...(actor.role !== Role.ADMIN ? { employeeId: { not: actor.id } } : {}),
      },
      select: { id: true, status: true },
    });
    const ids = runs.map((r) => r.id);
    if (ids.length === 0) return { deleted: 0, kept: 0 };
    const note = remark?.trim() ?? '';
    if (runs.some((r) => r.status === PayrollRunStatus.APPROVED))
      PayrollService.assertDeleteRemark(note);
    const { count } = await this.scopedPrisma.payrollRun.deleteMany({
      where: {
        id: { in: ids },
        organizationId,
        // Without a remark, a run approved meanwhile is left alone.
        status: {
          in: PayrollService.DELETABLE_RUN_STATUSES.filter(
            (s) => note || s !== PayrollRunStatus.APPROVED,
          ),
        },
      },
    });
    const kept = await this.scopedPrisma.payrollRun.count({
      where: {
        organizationId,
        month,
        year,
        runSequence: 0,
        isFinalSettlement: false,
      },
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_MONTH_DELETED',
      module: 'PAYROLL',
      organizationId,
      targetId: `${year}-${String(month).padStart(2, '0')}`,
      details: {
        month,
        year,
        deleted: count,
        keptLocked: kept,
        ...(note && { remark: note }),
      },
    });
    return { deleted: count, kept };
  }

  async removeSupplementary(id: string, actor: Actor, organizationId: string) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    if (run.runSequence === 0 || run.isFinalSettlement) {
      throw new BadRequestException(
        'Only a supplementary payroll can be deleted.',
      );
    }
    assertNotOwnPayroll(actor, run.employeeId, 'delete');
    if (!EDITABLE_RUN_STATUSES.includes(run.status)) {
      throw new BadRequestException(
        'Only a supplementary payroll that is not yet approved can be deleted.',
      );
    }
    await this.scopedPrisma.payrollRun.deleteMany({
      where: { id, organizationId, status: { in: EDITABLE_RUN_STATUSES } },
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_SUPPLEMENTARY_DELETED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: run.employeeId,
        month: run.month,
        year: run.year,
        runSequence: run.runSequence,
        label: run.runLabel,
      },
    });
    return { id };
  }

  // Months whose regular payslip has been worked out but not yet finalised (locked), for the caller's own record -
  // the employee cannot open these (see EMPLOYEE_VISIBLE_STATUSES), so the list carries only month and year: no
  // amounts, no status detail. A DRAFT row has no figures yet and is not counted.
  // The latest month whose regular payroll is done (every run LOCKED or PAID), so the Payroll screen can open on the month
  // after it. Null when no month is done yet.
  async lastCompletedPeriod(
    organizationId: string,
  ): Promise<{ month: number; year: number } | null> {
    const runs = await this.scopedPrisma.payrollRun.groupBy({
      by: ['year', 'month', 'status'],
      where: { organizationId, isFinalSettlement: false },
      _count: { _all: true },
    });
    const byPeriod = new Map<
      string,
      { month: number; year: number; open: boolean }
    >();
    for (const r of runs) {
      const key = `${r.year}-${String(r.month).padStart(2, '0')}`;
      const cur = byPeriod.get(key) ?? {
        month: r.month,
        year: r.year,
        open: false,
      };
      if (
        r.status !== PayrollRunStatus.LOCKED &&
        r.status !== PayrollRunStatus.PAID
      )
        cur.open = true;
      byPeriod.set(key, cur);
    }
    const done = [...byPeriod.entries()]
      .filter(([, v]) => !v.open)
      .sort(([a], [b]) => b.localeCompare(a));
    return done.length
      ? { month: done[0][1].month, year: done[0][1].year }
      : null;
  }

  async pendingPayslipMonths(actor: Actor, organizationId: string) {
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId: actor.id,
        isFinalSettlement: false,
        runSequence: 0,
        status: {
          in: [
            PayrollRunStatus.CALCULATED,
            PayrollRunStatus.VERIFIED,
            PayrollRunStatus.APPROVED,
          ],
        },
      },
      select: { month: true, year: true },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });
    return { data: runs };
  }

  async findAll(query: QueryPayrollDto, actor: Actor, organizationId: string) {
    const where: Prisma.PayrollRunWhereInput = {
      organizationId,
      isFinalSettlement: false,
    };
    if (query.month) where.month = query.month;
    if (query.year) where.year = query.year;
    if (query.status) where.status = query.status;

    // Only the employee themself (EMPLOYEE or MANAGER acting as an employee), HR and ADMIN may read payslips —
    // a manager never sees their reports' payslips.
    if (actor.role === Role.EMPLOYEE || actor.role === Role.MANAGER) {
      where.employeeId = actor.id;
      where.publishedAt = { not: null };
      where.status = {
        in: query.status
          ? EMPLOYEE_VISIBLE_STATUSES.filter((st) => st === query.status)
          : EMPLOYEE_VISIBLE_STATUSES,
      };
    } else if (query.employeeId) {
      where.employeeId = query.employeeId;
    }

    const page = await paginate(
      () =>
        this.scopedPrisma.payrollRun.findMany({
          where,
          include: {
            employee: {
              select: {
                id: true,
                name: true,
                employeeId: true,
                departmentId: true,
                profileImage: true,
              },
            },
          },
          orderBy: [
            ...EMPLOYEE_RELATION_ORDER_BY,
            { year: 'desc' },
            { month: 'desc' },
          ],
          skip: skip(query.page, query.limit),
          take: query.limit,
        }),
      () => this.scopedPrisma.payrollRun.count({ where }),
      query.page,
      query.limit,
    );
    // HR's reason for a hold is not for the employee's own payslip list.
    if (actor.role === Role.EMPLOYEE || actor.role === Role.MANAGER) {
      return { ...page, data: page.data.map(redactHoldForEmployee) };
    }
    return page;
  }

  async findOne(id: string, actor: Actor, organizationId: string) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            employeeId: true,
            departmentId: true,
            designation: true,
            joiningDate: true,
          },
        },
      },
    });
    if (!run) throw new NotFoundException('Payslip not found.');
    if (
      (actor.role === Role.EMPLOYEE || actor.role === Role.MANAGER) &&
      run.employeeId !== actor.id
    ) {
      throw new ForbiddenException('Not authorized to view this payslip.');
    }
    if (
      (actor.role === Role.EMPLOYEE || actor.role === Role.MANAGER) &&
      (!EMPLOYEE_VISIBLE_STATUSES.includes(run.status) || !run.publishedAt)
    ) {
      throw new NotFoundException('Payslip not found.');
    }
    if (actor.role === Role.EMPLOYEE || actor.role === Role.MANAGER) {
      return redactHoldForEmployee(run);
    }
    return run;
  }

  // The corrected-payroll history of one run: each time it was unlocked, the figures it had been finalised with (and
  // who reopened it, when and why). ADMIN/HR only - the route is restricted; the run must belong to the organisation.
  async listRevisions(id: string, organizationId: string) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
      select: { id: true, revisionNumber: true },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    const rows = await this.scopedPrisma.payrollRunRevision.findMany({
      where: { organizationId, payrollRunId: id },
      orderBy: { revision: 'desc' },
    });
    const users = await this.scopedPrisma.user.findMany({
      where: {
        organizationId,
        id: { in: [...new Set(rows.map((r) => r.createdById))] },
      },
      select: { id: true, name: true, employeeId: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return {
      currentRevision: run.revisionNumber,
      data: rows.map((r) => {
        const snap = r.snapshot as Record<string, unknown>;
        return {
          revision: r.revision,
          createdAt: r.createdAt,
          reopenedBy: byId.get(r.createdById) ?? null,
          reason: r.reason,
          previousStatus: r.previousStatus,
          grossSalary: snap.grossSalary ?? null,
          totalDeductions: snap.totalDeductions ?? null,
          netPay: snap.netPay ?? null,
          paymentReference: snap.paymentReference ?? null,
          payslipNumber: snap.payslipNumber ?? null,
        };
      }),
    };
  }

  async getRevision(id: string, revision: number, organizationId: string) {
    const row = await this.scopedPrisma.payrollRunRevision.findFirst({
      where: { organizationId, payrollRunId: id, revision },
    });
    if (!row) throw new NotFoundException('Payroll revision not found.');
    return row;
  }

  // Every draft/calculate/adjust/verify/approve/lock/pay/unlock action,
  // newest first — sourced from the audit log rather than a dedicated
  // table, same as LeavesService.getCreditHistory. Batch-level actions
  // (draft/calculate) have no targetId, so they're only resolvable to a
  // run via the query filters below; per-run actions always carry one.
  async getHistory(
    query: QueryPayrollDto,
    actor: Actor,
    organizationId: string,
  ) {
    const where: Prisma.AuditLogWhereInput = {
      organizationId,
      module: 'PAYROLL',
      action: { in: PAYROLL_HISTORY_ACTIONS },
    };

    if (query.employeeId || query.month || query.year) {
      const runWhere: Prisma.PayrollRunWhereInput = {
        organizationId,
        isFinalSettlement: false,
        ...(query.employeeId && { employeeId: query.employeeId }),
        ...(query.month && { month: query.month }),
        ...(query.year && { year: query.year }),
      };
      const runs = await this.scopedPrisma.payrollRun.findMany({
        where: runWhere,
        select: { id: true },
      });
      const runIds = runs.map((r) => r.id);
      where.OR = [
        { targetId: { in: runIds } },
        ...(!query.employeeId
          ? [
              {
                targetId: null,
                action: { in: ['PAYROLL_DRAFT_CREATED', 'PAYROLL_CALCULATED'] },
              },
            ]
          : []),
      ];
    }

    const logs = await this.scopedPrisma.auditLog.findMany({
      where,
      include: {
        actor: {
          select: { id: true, name: true, employeeId: true, role: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });

    const targetIds = [
      ...new Set(
        logs.map((l) => l.targetId).filter((id): id is string => !!id),
      ),
    ];
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: { id: { in: targetIds }, organizationId },
      include: {
        employee: { select: { id: true, name: true, employeeId: true } },
      },
    });
    const runById = new Map(runs.map((r) => [r.id, r]));

    return {
      history: logs.map((log) => ({
        ...log,
        run: log.targetId ? (runById.get(log.targetId) ?? null) : null,
      })),
    };
  }

  // Manual correction of a run's computed earnings/deductions before it's
  // finalized. Not allowed once approved/locked/paid (unlock a locked/paid
  // run first). Editing an already-verified run invalidates that sign-off,
  // so it drops back to CALCULATED for re-review rather than silently
  // keeping a stale verification on changed numbers.
  // The engine re-run for corrected LOP / LWP days; null when neither is corrected. Shared by adjust() and its preview,
  // so what the edit screen shows is what saving produces.
  private async recalculateForDays(
    run: {
      employeeId: string;
      month: number;
      year: number;
      attendanceSummary: unknown;
    },
    dto: {
      lopDaysOverride?: number;
      lwpDaysOverride?: number;
      latePenaltyDaysOverride?: number;
    },
    organizationId: string,
  ) {
    if (
      dto.lopDaysOverride === undefined &&
      dto.lwpDaysOverride === undefined &&
      dto.latePenaltyDaysOverride === undefined
    )
      return null;
    const summary = run.attendanceSummary as {
      lopDays?: number;
      unpaidLeaveDays?: number;
    } | null;
    return this.calculatePayroll(
      run.employeeId,
      run.month,
      run.year,
      organizationId,
      {
        latePenaltyDaysOverride: dto.latePenaltyDaysOverride,
        // Whichever one was not corrected keeps the run's own figure.
        lopDaysOverride: dto.lopDaysOverride ?? summary?.lopDays,
        lwpDaysOverride:
          dto.lwpDaysOverride ??
          (dto.lopDaysOverride !== undefined
            ? undefined
            : summary?.unpaidLeaveDays),
      },
    );
  }

  // The LOP / LWP / late-mark days a person corrected by hand on this run (Edit Payroll writes them to the audit trail),
  // as the run holds them now. undefined when none was ever corrected.
  private async manualDaysOfRun(
    run: { id: string; attendanceSummary: unknown },
    organizationId: string,
  ) {
    const logs = await this.scopedPrisma.auditLog.findMany({
      where: {
        organizationId,
        action: 'PAYROLL_ADJUSTED',
        targetId: run.id,
      },
      select: { details: true },
    });
    const corrected = (key: string) =>
      logs.some(
        (l) =>
          (l.details as Record<string, unknown> | null)?.[key] !== undefined,
      );
    const summary = (run.attendanceSummary ?? {}) as {
      lopDays?: number;
      unpaidLeaveDays?: number;
      latePenaltyDays?: number;
    };
    const out: {
      lopDaysOverride?: number;
      lwpDaysOverride?: number;
      latePenaltyDaysOverride?: number;
    } = {};
    if (corrected('lopDaysOverride') && summary.lopDays !== undefined)
      out.lopDaysOverride = summary.lopDays;
    if (corrected('lwpDaysOverride') && summary.unpaidLeaveDays !== undefined)
      out.lwpDaysOverride = summary.unpaidLeaveDays;
    if (
      corrected('latePenaltyDaysOverride') &&
      summary.latePenaltyDays !== undefined
    )
      out.latePenaltyDaysOverride = summary.latePenaltyDays;
    return Object.keys(out).length ? out : undefined;
  }

  // Earnings and deductions for corrected days, without saving anything.
  async previewAdjust(
    id: string,
    dto: {
      lopDaysOverride?: number;
      lwpDaysOverride?: number;
      latePenaltyDaysOverride?: number;
    },
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotFinalSettlementRun(run);
    assertNotOwnPayroll(actor, run.employeeId, 'edit');
    assertNotSupplementaryRun(run, 'edited');
    if (!EDITABLE_RUN_STATUSES.includes(run.status)) {
      throw new BadRequestException(
        'This payroll is approved/locked/paid — it can no longer be edited.',
      );
    }
    const recalculated = await this.recalculateForDays(
      run,
      dto,
      organizationId,
    );
    // Opening the edit screen (no days changed): every active employee deduction component, with what it works out to today,
    // so one the run does not carry can still be filled in. A statutory one only if it applies to this person. Nothing is saved.
    const opening =
      dto.lopDaysOverride === undefined &&
      dto.lwpDaysOverride === undefined &&
      dto.latePenaltyDaysOverride === undefined;
    const today = opening
      ? await this.calculatePayroll(
          run.employeeId,
          run.month,
          run.year,
          organizationId,
        ).catch(() => null)
      : null;
    const components = opening
      ? await this.scopedPrisma.salaryComponent.findMany({
          where: {
            organizationId,
            isActive: true,
            type: SalaryComponentType.DEDUCTION,
            isEmployerContribution: false,
          },
          orderBy: { displayOrder: 'asc' },
          select: { code: true, name: true, isStatutory: true },
        })
      : [];
    const worked = new Map(
      (today?.deductions ?? []).map((d) => [d.code, d.amount]),
    );
    return {
      earnings: (recalculated?.earnings ??
        run.earnings) as unknown as PayrollLineDto[],
      deductions: (recalculated?.deductions ??
        run.deductions) as unknown as PayrollLineDto[],
      // The loan EMI line is not a component (it belongs to the loan ledger), so it is never offered as a blank line.
      ...(opening && {
        enabledDeductions: components
          .filter((c) => !c.isStatutory || worked.has(c.code))
          .map((c) => ({
            code: c.code,
            name: c.name,
            amount: worked.get(c.code) ?? 0,
          })),
      }),
      // LOP and Leave Without Pay days as attendance and leave give them now, which may differ from the saved run.
      ...(today && {
        attendanceDays: {
          lopDays: today.attendanceSummary.lopDays,
          lwpDays: today.attendanceSummary.unpaidLeaveDays,
        },
      }),
    };
  }

  async adjust(
    id: string,
    dto: AdjustPayrollDto,
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotFinalSettlementRun(run);
    assertNotOwnPayroll(actor, run.employeeId, 'edit');
    assertNotSupplementaryRun(run, 'edited');
    // The DTO enforces this too; checked here as well so no caller can edit money without saying why.
    if ((dto.reason ?? '').trim().length < 5) {
      throw new BadRequestException(
        'A reason (at least 5 characters) is required to edit a payroll.',
      );
    }
    if (
      run.status === PayrollRunStatus.APPROVED ||
      run.status === PayrollRunStatus.LOCKED ||
      run.status === PayrollRunStatus.PAID
    ) {
      throw new BadRequestException(
        'This payroll is approved/locked/paid — it can no longer be edited (unlock a locked/paid run first).',
      );
    }

    // A manual LOP correction re-runs the whole calculation engine against
    // the corrected day count, so the resulting earnings/deductions/tax/
    // employer contributions are what calculate() itself would have
    // produced had attendance genuinely shown that many LOP days — not
    // just a relabeled day count with stale money still attached to it.
    // dto.earnings/dto.deductions (if also sent in the same request) still
    // apply on top of that recalculation, same as they would on top of the
    // run's existing figures below.
    const recalculated = await this.recalculateForDays(
      run,
      dto,
      organizationId,
    );
    const baselineEarnings = (recalculated?.earnings ??
      run.earnings) as unknown as PayrollLineDto[];
    const baselineDeductions = (recalculated?.deductions ??
      run.deductions) as unknown as PayrollLineDto[];

    // A line may only use a salary component the organisation has defined, one already on this run (arrears, leave
    // encashment and the like), or be a one-off CUSTOM_ line added by hand: any other invented code would put money on
    // the payslip that no register, report or statutory return knows how to classify.
    if (dto.earnings || dto.deductions) {
      // A source id decides what gets settled on lock (which loan is charged): only the run's own are accepted.
      const ownSources = new Set(
        [
          ...baselineEarnings,
          ...baselineDeductions,
          ...((run.earnings ?? []) as unknown as PayrollLineDto[]),
          ...((run.deductions ?? []) as unknown as PayrollLineDto[]),
        ].flatMap((l) => l.sourceIds ?? []),
      );
      if (
        [...(dto.earnings ?? []), ...(dto.deductions ?? [])].some((l) =>
          l.sourceIds?.some((id) => !ownSources.has(id)),
        )
      ) {
        throw new BadRequestException(
          'A line refers to a record that is not on this payroll. Reopen the payroll and try again.',
        );
      }
      const known = new Set<string>([
        'ARREARS', // "Add Arrears" on the edit screen, whether or not the company defines it as a component.
        ...baselineEarnings.map((l) => l.code),
        ...baselineDeductions.map((l) => l.code),
        ...(run.earnings as unknown as PayrollLineDto[]).map((l) => l.code),
        ...(run.deductions as unknown as PayrollLineDto[]).map((l) => l.code),
        ...(
          await this.scopedPrisma.salaryComponent.findMany({
            where: { organizationId },
            select: { code: true },
          })
        ).map((c) => c.code),
      ]);
      // CUSTOM_* is the code the edit screen gives a one-off line added by hand ("Add earning" / "Add deduction").
      const unknown = [...(dto.earnings ?? []), ...(dto.deductions ?? [])]
        .map((l) => l.code)
        .filter((code) => !known.has(code) && !code.startsWith('CUSTOM_'));
      if (unknown.length > 0) {
        throw new BadRequestException(
          `Unknown salary component${unknown.length > 1 ? 's' : ''}: ${[...new Set(unknown)].join(', ')}. Use a component defined in Salary Components, or one already on this payroll.`,
        );
      }
    }

    // The org's configured rounding rule/decimals — not a hardcoded
    // 'nearest'/2 — so a manually-adjusted run rounds the same way a
    // normally-calculated one does (calculate() resolves this same
    // ROUNDING override via applyStatutoryOverrides).
    const settingsRow =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const { version: roundingVersion } =
      await this.statutoryConfigService.getEffective(
        StatutoryModule.ROUNDING,
        lastDayOfMonth(run.month, run.year),
        organizationId,
      );
    const roundingConfig = roundingVersion?.config as
      { rule: string; decimals: number } | undefined;
    const roundingRule = roundingConfig?.rule ?? settingsRow.roundingRule;
    const roundingDecimals =
      roundingConfig?.decimals ?? settingsRow.roundingDecimals;
    const roundTwo = (n: number) => round(n, roundingRule, roundingDecimals);

    // An edited line that doesn't say whether it's taxable keeps the flag the
    // baseline line with the same code had, so the run's taxableGross (the
    // YTD income-tax base) doesn't silently change on a manual correction.
    const previousTaxable = new Map(
      baselineEarnings.map((e) => [e.code, e.taxable]),
    );
    const baselineTaxableLines = baselineEarnings
      .filter((e) => e.taxable !== false)
      .reduce((sum, e) => sum + Number(e.amount || 0), 0);
    const baselineTaxableGross =
      recalculated?.taxableGross ??
      Number(run.taxableGross ?? baselineTaxableLines);
    const perquisiteKept = Math.max(
      0,
      roundTwo(baselineTaxableGross - baselineTaxableLines),
    );
    const earnings: PayrollLineDto[] = dto.earnings
      ? dto.earnings.map((e) => {
          const taxable = e.taxable ?? previousTaxable.get(e.code);
          return {
            ...e,
            amount: roundTwo(e.amount),
            ...(taxable !== undefined ? { taxable } : {}),
          };
        })
      : baselineEarnings;
    let deductions: PayrollLineDto[] = dto.deductions
      ? dto.deductions.map((d) => ({ ...d, amount: roundTwo(d.amount) }))
      : baselineDeductions;
    // Deleting the Arrears line removes the arrears themselves, with their PF and ESI - otherwise the saved record
    // would keep the days marked as paid and the next recalculation would bring the money back.
    const dropArrears =
      Array.isArray(run.arrearsDetail) &&
      !!dto.earnings &&
      !dto.earnings.some((e) => e.code === 'ARREARS');
    if (dropArrears) {
      const own = new Set<string>(Object.values(ARREAR_CODES));
      deductions = deductions.filter((d) => !own.has(d.code));
    }

    const grossSalary = roundTwo(
      earnings.reduce((s, e) => s + Number(e.amount || 0), 0),
    );
    const totalDeductions = roundTwo(
      deductions.reduce((s, d) => s + Number(d.amount || 0), 0),
    );
    const netPay = roundTwo(grossSalary - totalDeductions);
    // A manual edit can't take the payslip below zero: a negative net would only be caught later, at verify, after the
    // numbers had already been saved (and shown) as if they were fine.
    if (netPay < 0) {
      throw new BadRequestException(
        `These edits would make the net pay negative (${netPay}). Reduce the deductions or increase the earnings.`,
      );
    }
    // ctcMonthly = grossSalary + employer contributions. Employer
    // contributions aren't part of this DTO directly, but a recalculation
    // refreshes them too (PF/ESI employer-side amounts move with payable
    // days the same way the employee-side ones do) — otherwise they just
    // carry over from the run unchanged, as before.
    let totalEmployerContributions =
      recalculated?.totalEmployerContributions ??
      run.totalEmployerContributions;
    let employerLines = (recalculated?.employerContributions ??
      run.employerContributions) as unknown as PayrollLineDto[];
    if (dropArrears) {
      const own = new Set<string>(Object.values(ARREAR_CODES));
      const removed = employerLines
        .filter((l) => own.has(l.code))
        .reduce((s, l) => s + Number(l.amount || 0), 0);
      employerLines = employerLines.filter((l) => !own.has(l.code));
      totalEmployerContributions = roundTwo(
        totalEmployerContributions - removed,
      );
    }
    const ctcMonthly = roundTwo(grossSalary + totalEmployerContributions);

    const data: Prisma.PayrollRunUpdateManyMutationInput = {
      earnings: earnings as unknown as Prisma.InputJsonValue,
      deductions: deductions as unknown as Prisma.InputJsonValue,
      grossSalary,
      // Taxable but not paid out (a concessional-loan perquisite) is not an earning line: keep it in the tax base.
      taxableGross: roundTwo(
        earnings
          .filter((e) => e.taxable !== false)
          .reduce((s, e) => s + Number(e.amount || 0), 0) + perquisiteKept,
      ),
      totalDeductions,
      netPay,
      ctcMonthly,
      netPayInWords: amountInWords(netPay),
    };
    if (run.status === PayrollRunStatus.VERIFIED) {
      data.status = PayrollRunStatus.CALCULATED;
    }
    if (dropArrears) {
      data.arrearsDetail = Prisma.DbNull;
      data.employerContributions =
        employerLines as unknown as Prisma.InputJsonValue;
      data.totalEmployerContributions = totalEmployerContributions;
    }
    if (recalculated) {
      // The engine re-read the records, so the run is current again.
      data.inputsChangedAt = null;
      data.attendanceSummary =
        recalculated.attendanceSummary as unknown as Prisma.InputJsonValue;
      data.employerContributions =
        employerLines as unknown as Prisma.InputJsonValue;
      data.totalEmployerContributions = roundTwo(totalEmployerContributions);
      data.taxDetails = recalculated.taxDetails
        ? (recalculated.taxDetails as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull;
      // A manual LOP correction re-runs the whole engine, so which variable
      // pay is on hold can change with it (see applyVariablePay).
      data.heldVariablePay =
        recalculated.heldVariablePay as unknown as Prisma.InputJsonValue;
    }

    // An edited TDS line must not leave the stored tax breakdown (shown as "This month's TDS") disagreeing with the
    // payslip: keep the engine's annual figures, but show the TDS actually on the payslip and flag it as manual.
    if (!recalculated && dto.deductions) {
      const tdsLine = deductions.find(
        (d) => d.code === SALARY_COMPONENT_CODES.INCOME_TAX,
      );
      const storedTax = run.taxDetails as Record<string, unknown> | null;
      if (storedTax && tdsLine) {
        data.taxDetails = {
          ...storedTax,
          monthlyTDS: Number(tdsLine.amount),
          manuallyAdjusted: true,
        };
      }
    }

    // The status was read at the top, before a possibly long recalculation; re-assert it in the write so a run that
    // was approved/locked/paid meanwhile is never overwritten and sent back to CALCULATED.
    const { count: adjusted } = await this.scopedPrisma.payrollRun.updateMany({
      where: { id, organizationId, status: { in: EDITABLE_RUN_STATUSES } },
      data,
    });
    if (adjusted === 0) {
      throw new ConflictException(
        'This payroll run was approved, locked or paid while you were editing it, so the changes were not saved.',
      );
    }
    const updated = await this.scopedPrisma.payrollRun.findFirstOrThrow({
      where: { id, organizationId },
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_ADJUSTED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        netPay,
        reason: dto.reason.trim(),
        // What the edit changed, so the trail shows the money moving and not just the new total.
        before: {
          grossSalary: run.grossSalary,
          totalDeductions: run.totalDeductions,
          netPay: run.netPay,
        },
        after: { grossSalary, totalDeductions, netPay },
        changedLines: changedPayrollLines(
          run.earnings as unknown as PayrollLineDto[],
          earnings,
          run.deductions as unknown as PayrollLineDto[],
          deductions,
        ),
        ...(dto.lopDaysOverride !== undefined
          ? { lopDaysOverride: dto.lopDaysOverride }
          : {}),
        ...(dto.lwpDaysOverride !== undefined
          ? { lwpDaysOverride: dto.lwpDaysOverride }
          : {}),
        ...(dto.latePenaltyDaysOverride !== undefined
          ? { latePenaltyDaysOverride: dto.latePenaltyDaysOverride }
          : {}),
      },
    });
    return updated;
  }

  async verify(id: string, actor: Actor, organizationId: string) {
    const run = await this.transitionOne(
      id,
      TRANSITIONS.verify,
      actor,
      organizationId,
    );
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_VERIFIED',
      module: 'PAYROLL',
      organizationId,
      targetId: run.id,
      details: { employeeId: run.employeeId, month: run.month, year: run.year },
    });
    return run;
  }

  async approve(id: string, actor: Actor, organizationId: string) {
    const run = await this.transitionOne(
      id,
      TRANSITIONS.approve,
      actor,
      organizationId,
    );
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_APPROVED',
      module: 'PAYROLL',
      organizationId,
      targetId: run.id,
      details: { employeeId: run.employeeId, month: run.month, year: run.year },
    });
    return run;
  }

  async lock(id: string, actor: Actor, organizationId: string) {
    const run = await this.transitionOne(
      id,
      TRANSITIONS.lock,
      actor,
      organizationId,
    );
    const lockFailure = await this.afterLockOrRevert(run, organizationId);
    if (lockFailure) {
      throw new ConflictException(
        `${lockFailure} The payroll was moved back to Approved - lock it again to retry.`,
      );
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_LOCKED',
      module: 'PAYROLL',
      organizationId,
      targetId: run.id,
      details: { employeeId: run.employeeId, month: run.month, year: run.year },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: run.employeeId,
      eventKey: 'PAYROLL_PROCESSED',
      performedById: actor.id,
      description: `${run.month}/${run.year} payroll locked`,
    });
    await this.publishLocked([run], actor, organizationId);
    return run;
  }

  // Locking releases the payslip to the employee at once (visible in My Payslips, with a notification); HR can still
  // unpublish it. The lock has already committed, so a failure here is only logged - "Publish" retries it.
  private async publishLocked(runs: PayrollRun[], actor: Actor, organizationId: string) {
    if (runs.length === 0) return;
    try {
      await this.publish({ ids: runs.map((r) => r.id), publish: true }, actor, organizationId);
    } catch (err) {
      new Logger(PayrollService.name).warn(
        `Publishing locked payslips failed: ${(err as Error).message}`,
      );
    }
  }

  async pay(id: string, actor: Actor, organizationId: string) {
    const run = await this.transitionOne(
      id,
      TRANSITIONS.pay,
      actor,
      organizationId,
    );
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_PAID',
      module: 'PAYROLL',
      organizationId,
      targetId: run.id,
      details: { employeeId: run.employeeId, month: run.month, year: run.year },
    });
    await this.afterPay(run, organizationId);
    return run;
  }

  // Notifies the employee + emails them their payslip with the generated
  // PDF attached — ported from the original release's afterPay side effect.
  // A failure here (e.g. PDF generation choking on bad data) must never
  // fail the payment transition itself, which has already committed.
  private async afterPay(run: PayrollRun, organizationId: string) {
    try {
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: run.employeeId, organizationId },
      });
      if (!employee) return;
      // Nothing about a payslip goes out before HR publishes it.
      if (!run.publishedAt) return;
      // Already delivered for this version of the payslip (unlocking clears the marker) — don't notify twice.
      if (run.payslipEmailSentAt) return;

      const revised = !!run.unlockedAt;
      const title = revised
        ? `Revised payslip for ${run.month}/${run.year}`
        : `Payslip for ${run.month}/${run.year}`;
      const message = revised
        ? `Your payslip for ${run.month}/${run.year} was corrected and re-issued. Net pay: ${run.netPay}.`
        : `Your salary for ${run.month}/${run.year} has been paid. Net pay: ${run.netPay}.`;

      // In-app notification is a fast DB write — always synchronous, the
      // employee should see it immediately regardless of queue state.
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        message,
        category: NotificationCategory.PAYROLL,
      });

      // PDF rendering + email delivery are the slow/flaky part — queued
      // via BullMQ when REDIS_URL is configured (PayslipEmailWorker does
      // the actual build+send off the request thread, with retries).
      // Falls back to doing it inline here, exactly as before, when the
      // queue isn't configured — same opt-in-with-unchanged-fallback
      // pattern as every other driver in this codebase.
      const queued = await this.payslipEmailQueueService.enqueue({
        runId: run.id,
        organizationId,
      });
      if (!queued) {
        const { buffer, filename } =
          await this.payslipPdfService.buildPayslipPdfBuffer(
            run.id,
            organizationId,
          );
        const rendered = await this.emailTemplatesService.renderOccasion(
          organizationId,
          'PAYSLIP_ISSUED',
          {
            employeeName: employee.name,
            month: String(run.month),
            year: String(run.year),
            netPay: String(run.netPay),
          },
          { subject: title, html: message },
        );
        await this.emailService.send({
          organizationId,
          to: employee.email,
          subject: rendered.subject,
          html: rendered.html,
          attachments: [{ filename, content: buffer }],
        });
        // Same idempotency marker the queue worker sets, so both delivery modes record that it was sent.
        await this.scopedPrisma.payrollRun.updateMany({
          where: { id: run.id, organizationId },
          data: { payslipEmailSentAt: new Date() },
        });
      }
    } catch (err) {
      // Never fails the payment (it has already committed) — but a failed payslip e-mail must not vanish silently.
      new Logger(PayrollService.name).warn(
        `Payslip notification/e-mail for run ${run.id} failed: ${(err as Error).message}`,
      );
    }
  }

  // Multi-select version of verify/approve/lock/pay. Runs not currently in
  // the right status for the requested action are skipped and reported
  // back rather than silently dropped, since a mixed-status selection is
  // expected (not every employee reaches each step together).
  async bulkTransition(
    dto: BulkTransitionPayrollDto,
    actor: Actor,
    organizationId: string,
  ) {
    const config = TRANSITIONS[dto.action];
    const { updated, skipped } = await this.transitionMany(
      dto.ids,
      config,
      actor,
      organizationId,
    );
    if (dto.action === 'lock') {
      // One failing run must not stop the rest: each run's side effects are applied on their own, and a run whose
      // side effects fail is returned to APPROVED (reported as skipped) instead of staying LOCKED half-processed.
      const confirmed: PayrollRun[] = [];
      for (const run of updated) {
        const failure = await this.afterLockOrRevert(run, organizationId);
        if (failure) {
          skipped.push({
            id: run.id,
            status: 'lock_side_effects_failed',
            reason: `${failure} It was moved back to Approved - lock it again to retry.`,
          });
        } else {
          confirmed.push(run);
        }
      }
      await this.publishLocked(confirmed, actor, organizationId);
      return {
        updatedCount: confirmed.length,
        skipped,
        runs: confirmed,
      };
    }
    return { updatedCount: updated.length, skipped, runs: updated };
  }

  // Lock = status change + its side effects (encashments marked processed, loan EMIs charged). The transition has
  // already committed by the time this runs, so a failure here would leave a LOCKED payslip that no loan balance or
  // encashment reflects (and which can't be locked again). The run is put back to APPROVED instead, so the whole
  // lock fails together and can simply be retried (afterLock is idempotent per loan and run). Returns the failure
  // message, or null on success.
  private async afterLockOrRevert(
    run: PayrollRun,
    organizationId: string,
  ): Promise<string | null> {
    try {
      await this.afterLock(run, organizationId);
      await this.scopedPrisma.payrollRun.updateMany({
        where: { id: run.id, organizationId },
        data: { lockEffectsAppliedAt: new Date() },
      });
      // Keep the payslip's look as issued, whatever changes in templates or company details later.
      void this.payslipPdfService
        .freezeIssuedPayslips?.(organizationId)
        ?.catch(() => {});
      return null;
    } catch (err) {
      await this.scopedPrisma.payrollRun.updateMany({
        where: { id: run.id, organizationId, status: PayrollRunStatus.LOCKED },
        data: {
          status: PayrollRunStatus.APPROVED,
          lockedAt: null,
          payslipSnapshot: Prisma.DbNull,
          lockedById: null,
          lockEffectsAppliedAt: null,
        },
      });
      return `Locking ${run.month}/${run.year} failed while applying its loan/encashment effects: ${
        err instanceof Error ? err.message : 'unknown error'
      }.`;
    }
  }

  // Reverts a Locked/Paid run back to Calculated so it can be corrected
  // and re-run through the workflow.
  // Hold a salary: calculated and approved as usual, but not paid (and left out of the bank file) until released.
  async holdSalary(
    id: string,
    dto: HoldPayrollDto,
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotFinalSettlementRun(run);
    assertNotOwnPayroll(actor, run.employeeId, 'hold');
    if (run.status === PayrollRunStatus.PAID) {
      throw new BadRequestException('This salary is already paid.');
    }
    if (run.heldAt) {
      throw new BadRequestException('This salary is already on hold.');
    }
    const { count } = await this.scopedPrisma.payrollRun.updateMany({
      where: { id, organizationId, heldAt: null },
      data: {
        heldAt: new Date(),
        heldById: actor.id,
        holdReason: dto.reason.trim(),
      },
    });
    if (count === 0) {
      throw new BadRequestException('This salary is already on hold.');
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_SALARY_HELD',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: run.employeeId,
        month: run.month,
        year: run.year,
        reason: dto.reason.trim(),
      },
    });
    return this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
  }

  async releaseHold(id: string, actor: Actor, organizationId: string) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotOwnPayroll(actor, run.employeeId, 'release the hold on');
    if (!run.heldAt) {
      throw new BadRequestException('This salary is not on hold.');
    }
    await this.scopedPrisma.payrollRun.updateMany({
      where: { id, organizationId },
      data: { heldAt: null, heldById: null, holdReason: null },
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_SALARY_RELEASED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: run.employeeId,
        month: run.month,
        year: run.year,
        heldReason: run.holdReason,
      },
    });
    return this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
  }

  // The checklist before running a month's payroll: what will stop a clean run (no salary structure), what will stop
  // someone being paid (no bank details), attendance not marked, and who joins or leaves in the month.
  async getReadiness(month: number, year: number, organizationId: string) {
    const employees = await this.targetEmployees(undefined, organizationId);
    const monthEnd = lastDayOfMonth(month, year);
    const monthStart = `${year}-${String(month).padStart(2, '0')}-01`;
    const ids = employees.map((e) => e.id);

    const payrollSettings =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const financialYear = getFinancialYear(
      month,
      year,
      payrollSettings.financialYearStartMonth,
    );
    const [structureRows, exitCases, gaps, openingRows, priorRuns] =
      await Promise.all([
        this.scopedPrisma.employeeSalaryComponent.findMany({
          where: { organizationId, employeeId: { in: ids } },
          select: {
            employeeId: true,
            componentCode: true,
            effectiveFrom: true,
            effectiveTo: true,
            isEnabled: true,
          },
        }),
        this.scopedPrisma.offboardingCase.findMany({
          where: {
            organizationId,
            employeeId: { in: ids },
            status: { in: ['INITIATED', 'IN_PROGRESS', 'COMPLETED'] },
            lastWorkingDay: { gte: monthStart, lte: monthEnd },
          },
          select: { employeeId: true, lastWorkingDay: true },
        }),
        this.getAttendanceGaps(month, year, organizationId),
        this.scopedPrisma.employeeOpeningBalance.findMany({
          where: { organizationId, employeeId: { in: ids }, financialYear },
          select: { employeeId: true },
        }),
        this.scopedPrisma.payrollRun.findMany({
          where: {
            organizationId,
            employeeId: { in: ids },
            financialYear,
            isFinalSettlement: false,
            OR: [{ year: { lt: year } }, { year, month: { lt: month } }],
          },
          select: { employeeId: true },
        }),
      ]);
    const statutoryOff = await this.statutoryConfigService.isStatutoryOff(
      organizationId,
      monthEnd,
    );

    const rowsByEmployee = new Map<string, typeof structureRows>();
    for (const r of structureRows) {
      rowsByEmployee.set(r.employeeId, [
        ...(rowsByEmployee.get(r.employeeId) ?? []),
        r,
      ]);
    }
    // Same rule the calculation applies: the structure in force on the last day of the month, with something switched on.
    const withStructure = new Set(
      ids.filter((id) =>
        resolveCurrentRows(rowsByEmployee.get(id) ?? [], monthEnd).some(
          (r) => r.isEnabled,
        ),
      ),
    );

    // While the SBI benchmark rate is 0 (off), a loan at a low or nil interest rate is not taxed as a perquisite: name who it affects.
    let loansUntaxed: {
      employeeId: string;
      outstanding: number;
      interestRate: number;
    }[] = [];
    if (!(payrollSettings.perquisiteLoanBenchmarkRate > 0)) {
      const loans = await this.scopedPrisma.loan.findMany({
        where: {
          organizationId,
          employeeId: { in: ids },
          status: LoanStatus.ACTIVE,
          loanType: LoanType.LOAN,
        },
        select: {
          employeeId: true,
          outstandingBalance: true,
          interestRate: true,
        },
      });
      const byEmployee = new Map<
        string,
        { outstanding: number; interestRate: number }
      >();
      for (const l of loans) {
        const cur = byEmployee.get(l.employeeId) ?? {
          outstanding: 0,
          interestRate: l.interestRate,
        };
        cur.outstanding += l.outstandingBalance;
        cur.interestRate = Math.min(cur.interestRate, l.interestRate);
        byEmployee.set(l.employeeId, cur);
      }
      // Same limit the calculation uses: nothing is taxed while the total outstanding stays within 20,000.
      loansUntaxed = [...byEmployee.entries()]
        .filter(([, v]) => v.outstanding > 20000)
        .map(([employeeId, v]) => ({ employeeId, ...v }));
    }
    const checks = buildReadiness({
      month,
      year,
      employees: employees.map((e) => ({
        id: e.id,
        name: e.name,
        code: e.employeeId ?? '',
        joiningDate: e.joiningDate.toISOString().slice(0, 10),
        personalData: e.personalData,
      })),
      withStructure,
      fyStartMonth: payrollSettings.financialYearStartMonth,
      hasYtd: new Set([
        ...openingRows.map((r) => r.employeeId),
        ...priorRuns.map((r) => r.employeeId),
      ]),
      exits: new Map(exitCases.map((c) => [c.employeeId, c.lastWorkingDay])),
      statutoryOff,
      higherTdsWithoutPan: true,
      npsOn: payrollSettings.npsEnabled,
      loansUntaxed,
    });
    if (gaps.length > 0) {
      // Between "no salary structure" and "bank details": unmarked days are paid as unpaid leave.
      checks.splice(
        checks.findIndex((c) => c.level === 'info') === -1
          ? checks.length
          : checks.findIndex((c) => c.level === 'info'),
        0,
        {
          key: 'attendance',
          level: 'warning',
          title: 'Attendance not marked (unmarked days are unpaid)',
          people: gaps.map((g) => ({
            id: g.employeeId,
            name: g.name,
            code: g.employeeCode ?? '',
            detail: `${g.unmarkedDays} of ${g.daysSoFar} days`,
          })),
        },
      );
    }
    // Requests still waiting for a decision that would change this month's pay.
    const monthPrefix = monthStart.slice(0, 7);
    const [pendingLeave, pendingOvertime, pendingRegularization] =
      await Promise.all([
        this.scopedPrisma.leave.findMany({
          where: {
            organizationId,
            employeeId: { in: ids },
            status: 'PENDING',
            startDate: { lte: monthEnd },
            endDate: { gte: monthStart },
          },
          select: { employeeId: true },
        }),
        this.scopedPrisma.overtimeRecord.findMany({
          where: {
            organizationId,
            employeeId: { in: ids },
            status: 'PENDING',
            date: { startsWith: monthPrefix },
            id: {
              notIn: await notEligibleOvertimeIds(
                this.scopedPrisma,
                organizationId,
              ),
            },
          },
          select: { employeeId: true },
          take: (await isOvertimePayEnabled(this.scopedPrisma, organizationId))
            ? undefined
            : 0,
        }),
        this.scopedPrisma.attendance.findMany({
          where: {
            organizationId,
            employeeId: { in: ids },
            date: { startsWith: monthPrefix },
            regularization: { path: ['status'], equals: 'pending' },
          },
          select: { employeeId: true },
        }),
      ]);
    const pendingBy = new Map<
      string,
      { leave: number; overtime: number; regularization: number }
    >();
    const bump = (id: string, k: 'leave' | 'overtime' | 'regularization') => {
      const row = pendingBy.get(id) ?? {
        leave: 0,
        overtime: 0,
        regularization: 0,
      };
      row[k] += 1;
      pendingBy.set(id, row);
    };
    pendingLeave.forEach((r) => bump(r.employeeId, 'leave'));
    pendingOvertime.forEach((r) => bump(r.employeeId, 'overtime'));
    pendingRegularization.forEach((r) => bump(r.employeeId, 'regularization'));
    if (pendingBy.size > 0) {
      const byId = new Map(employees.map((e) => [e.id, e]));
      checks.splice(
        checks.findIndex((c) => c.level === 'info') === -1
          ? checks.length
          : checks.findIndex((c) => c.level === 'info'),
        0,
        {
          key: 'approvals',
          level: 'warning',
          title:
            'Requests still waiting for approval (leave, overtime, regularization)',
          people: [...pendingBy.entries()].map(([id, n]) => ({
            id,
            name: byId.get(id)?.name ?? 'Unknown',
            code: byId.get(id)?.employeeId ?? '',
            detail: [
              n.leave && `${n.leave} leave`,
              n.overtime && `${n.overtime} overtime`,
              n.regularization && `${n.regularization} regularization`,
            ]
              .filter(Boolean)
              .join(', '),
          })),
        },
      );
    }
    return {
      month,
      year,
      employeeCount: employees.length,
      checks,
      verdict: readinessVerdict(checks),
    };
  }

  // What to send the bank for a month: every locked, un-held, regular payslip with its account details, plus the ones
  // left out and why. Locked only - the file is made after sign-off and before "mark paid".
  async bankAdvice(month: number, year: number, organizationId: string) {
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        month,
        year,
        status: PayrollRunStatus.LOCKED,
        isFinalSettlement: false,
      },
      orderBy: [{ runSequence: 'asc' }],
    });
    const users = runs.length
      ? await this.scopedPrisma.user.findMany({
          where: {
            organizationId,
            id: { in: [...new Set(runs.map((r) => r.employeeId))] },
          },
          select: {
            id: true,
            name: true,
            employeeId: true,
            personalData: true,
          },
        })
      : [];
    // The account the salary is paid from, if the company has saved it (Organization Settings > Policies).
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { policies: true },
    });
    const policies = (org?.policies ?? {}) as {
      salaryDebitAccountNumber?: unknown;
      salaryDebitAccountIfsc?: unknown;
    };
    const payerAccount =
      typeof policies.salaryDebitAccountNumber === 'string'
        ? policies.salaryDebitAccountNumber.trim()
        : '';
    const payerIfsc =
      typeof policies.salaryDebitAccountIfsc === 'string'
        ? policies.salaryDebitAccountIfsc.trim().toUpperCase()
        : '';
    const advice = buildBankAdvice(
      runs,
      new Map(
        users.map((u) => [
          u.id,
          {
            employeeId: u.employeeId ?? '',
            name: u.name,
            personalData: u.personalData,
          },
        ]),
      ),
      payerIfsc || null,
    );
    return {
      month,
      year,
      ...advice,
      payer: payerAccount
        ? { accountNumber: payerAccount, ifsc: payerIfsc }
        : null,
    };
  }

  // Several locked or paid runs, one reason. Each goes through unlock() itself, so every rule of the single unlock holds for
  // each run; the ones that cannot be unlocked are listed with why, and never stop the rest.
  // Takes a paid run one step back to Locked: the payment is cleared (date, mode, bank reference) and the payslip stays
  // locked, so it can be paid again or unlocked from there. Only an Admin: marking salary unpaid reopens money that has gone out.
  async markUnpaid(
    id: string,
    dto: UnlockPayrollDto,
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotFinalSettlementRun(run);
    assertNotOwnPayroll(actor, run.employeeId, 'mark as unpaid');
    if (actor.role !== Role.ADMIN) {
      throw new ForbiddenException(
        'Only an Admin can mark paid payroll as unpaid.',
      );
    }
    if (run.status !== PayrollRunStatus.PAID) {
      throw new BadRequestException(
        'Only paid payroll can be marked as unpaid.',
      );
    }
    if ((dto.reason ?? '').trim().length < 5) {
      throw new BadRequestException(
        'Give a reason of at least 5 characters for marking payroll unpaid.',
      );
    }
    const { count } = await this.scopedPrisma.payrollRun.updateMany({
      where: { id, organizationId, status: PayrollRunStatus.PAID },
      data: {
        status: PayrollRunStatus.LOCKED,
        paidAt: null,
        paidById: null,
        paymentMode: null,
        paymentReference: null,
        paymentDate: null,
        // Paid again later, the employee gets the payslip e-mail again.
        payslipEmailSentAt: null,
      },
    });
    if (count === 0) {
      throw new ConflictException(
        'This payroll run was already marked unpaid (or its status changed). Reload it to see its current state.',
      );
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_MARKED_UNPAID',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        reason: dto.reason.trim(),
        employeeId: run.employeeId,
        month: run.month,
        year: run.year,
        previousPayment: {
          paidAt: run.paidAt,
          mode: run.paymentMode,
          reference: run.paymentReference,
          date: run.paymentDate,
        },
      },
    });
    return this.scopedPrisma.payrollRun.findFirstOrThrow({
      where: { id, organizationId },
    });
  }

  // Each paid run is marked unpaid exactly as the single action would; the ones refused are listed with why.
  async bulkMarkUnpaid(
    dto: BulkUnlockPayrollDto,
    actor: Actor,
    organizationId: string,
  ) {
    const done: PayrollRun[] = [];
    const skipped: TransitionSkip[] = [];
    for (const id of [...new Set(dto.ids)]) {
      try {
        done.push(
          await this.markUnpaid(
            id,
            { reason: dto.reason },
            actor,
            organizationId,
          ),
        );
      } catch (err) {
        const response = (err as { response?: { message?: string | string[] } })
          .response;
        const message = Array.isArray(response?.message)
          ? response.message.join(' ')
          : response?.message;
        skipped.push({
          id,
          status: 'mark_unpaid_refused',
          reason: message ?? (err as Error).message,
        });
      }
    }
    return { updatedCount: done.length, skipped, runs: done };
  }

  async bulkUnlock(
    dto: BulkUnlockPayrollDto,
    actor: Actor,
    organizationId: string,
  ) {
    const unlocked: PayrollRun[] = [];
    const skipped: TransitionSkip[] = [];
    for (const id of [...new Set(dto.ids)]) {
      try {
        unlocked.push(
          await this.unlock(id, { reason: dto.reason }, actor, organizationId),
        );
      } catch (err) {
        const response = (err as { response?: { message?: string | string[] } })
          .response;
        const message = Array.isArray(response?.message)
          ? response.message.join(' ')
          : response?.message;
        skipped.push({
          id,
          status: 'unlock_refused',
          reason: message ?? (err as Error).message,
        });
      }
    }
    return { updatedCount: unlocked.length, skipped, runs: unlocked };
  }

  // Publishing is what lets an employee see a locked or paid payslip. A paid one is notified and e-mailed here (Mark Paid
  // holds that back until published). Final settlement payslips are published as they are created and stay that way.
  async publish(dto: PublishPayrollDto, actor: Actor, organizationId: string) {
    const ids = [...new Set(dto.ids)];
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: { id: { in: ids }, organizationId },
    });
    const skipped: TransitionSkip[] = [];
    let updatedCount = 0;
    for (const id of ids) {
      const run = runs.find((r) => r.id === id);
      const refuse = (reason: string) =>
        skipped.push({ id, status: 'publish_refused', reason });
      if (!run) {
        refuse('Payroll run not found.');
        continue;
      }
      if (run.isFinalSettlement) {
        refuse('Final settlement payslips are published automatically.');
        continue;
      }
      if (!EMPLOYEE_VISIBLE_STATUSES.includes(run.status)) {
        refuse('Only locked or paid payslips can be published.');
        continue;
      }
      const publishedAt = dto.publish ? new Date() : null;
      // Condition repeated in the write, so a double click or a simultaneous unlock cannot publish or notify twice.
      const { count } = await this.scopedPrisma.payrollRun.updateMany({
        where: {
          id,
          organizationId,
          status: { in: EMPLOYEE_VISIBLE_STATUSES },
          publishedAt: dto.publish ? null : { not: null },
        },
        data: { publishedAt, publishedById: dto.publish ? actor.id : null },
      });
      if (count === 0) {
        refuse(dto.publish ? 'Already published.' : 'Not published.');
        continue;
      }
      updatedCount++;
      await this.auditLogService.log({
        actorId: actor.id,
        action: dto.publish ? 'PAYROLL_PUBLISHED' : 'PAYROLL_UNPUBLISHED',
        module: 'PAYROLL',
        organizationId,
        targetId: id,
        details: { month: run.month, year: run.year },
      });
      if (!dto.publish) continue;
      if (run.status === PayrollRunStatus.PAID) {
        await this.afterPay({ ...run, publishedAt }, organizationId);
        continue;
      }
      try {
        await this.notificationsService.create({
          organizationId,
          userId: run.employeeId,
          title: `Payslip for ${run.month}/${run.year}`,
          message: `Your payslip for ${run.month}/${run.year} is now available.`,
          category: NotificationCategory.PAYROLL,
        });
      } catch (err) {
        new Logger(PayrollService.name).warn(
          `Payslip notification for run ${id} failed: ${(err as Error).message}`,
        );
      }
    }
    return { updatedCount, skipped };
  }

  async unlock(
    id: string,
    dto: UnlockPayrollDto,
    actor: Actor,
    organizationId: string,
  ) {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id, organizationId },
    });
    if (!run) throw new NotFoundException('Payroll run not found.');
    assertNotFinalSettlementRun(run);
    assertNotOwnPayroll(actor, run.employeeId, 'unlock');
    if (
      run.status !== PayrollRunStatus.LOCKED &&
      run.status !== PayrollRunStatus.PAID
    ) {
      throw new BadRequestException(
        'Only locked or paid payroll can be unlocked.',
      );
    }
    // Salary already marked PAID has left the building — only an Admin may reopen it.
    if (run.status === PayrollRunStatus.PAID && actor.role !== Role.ADMIN) {
      throw new ForbiddenException(
        'Only an Admin can unlock payroll that is already marked as paid.',
      );
    }

    // Unlocking takes this run's loan EMIs back. That is only possible while they are the loan's latest repayment; if
    // something was recorded after them the balance cannot be restored safely, and the unlock used to go ahead anyway
    // leaving the loan charged. Refuse it instead, saying why.
    await this.assertLoanRepaymentsReversible(run, organizationId);

    // The status is re-asserted in the write itself: two simultaneous unlocks (a double-click, a retry, two admins) both
    // pass the status check above on the same snapshot, and each used to go on to reverse the run's effects, write an
    // audit row and send the employee a "payslip withdrawn" notice. Only the request whose update matches the run still
    // being in the status read above carries on; the other is told the run was already unlocked.
    // The figures as they stand now (what was finalised, and possibly paid) are written to PayrollRunRevision in the
    // same transaction as the reopening, so the original result stays reproducible after the run is corrected and
    // recalculated; revisionNumber counts the corrections.
    const unlocked = await this.scopedPrisma.$transaction(async (tx) => {
      const { count } = await tx.payrollRun.updateMany({
        where: { id, organizationId, status: run.status },
        data: {
          status: PayrollRunStatus.CALCULATED,
          unlockedById: actor.id,
          unlockedAt: new Date(),
          unlockReason: dto.reason.trim(),
          // Back to Calculated means none of the later steps have happened any more: leaving their dates behind showed
          // an old Pay Date on the payslip of a run that is not paid (the audit log keeps the history).
          verifiedAt: null,
          verifiedById: null,
          approvedAt: null,
          approvedById: null,
          lockedAt: null,
          payslipSnapshot: Prisma.DbNull,
          lockedById: null,
          lockEffectsAppliedAt: null,
          paidAt: null,
          paidById: null,
          // A corrected payslip is a new payslip: allow the e-mail to go out again when it is re-paid.
          payslipEmailSentAt: null,
          // A corrected payslip is hidden from the employee until it is published again.
          publishedAt: null,
          publishedById: null,
          // The bank reference, mode and date confirmed a payment of the amounts that are now being corrected. Left in place
          // they would sit on the corrected payslip and show up in the bank export as if it had been paid with that UTR.
          // The old values stay in the audit entry below.
          paymentMode: null,
          paymentReference: null,
          paymentDate: null,
          revisionNumber: { increment: 1 },
          // An uploaded payslip becomes an ordinary run once unlocked; its uploaded figures stay in the revision saved below.
          importedAt: null,
        },
      });
      if (count === 0) return 0;
      await tx.payrollRunRevision.create({
        data: {
          organizationId,
          payrollRunId: run.id,
          employeeId: run.employeeId,
          month: run.month,
          year: run.year,
          runSequence: run.runSequence,
          revision: run.revisionNumber,
          previousStatus: run.status,
          reason: dto.reason.trim(),
          createdById: actor.id,
          snapshot: revisionSnapshotOf(run) as unknown as Prisma.InputJsonValue,
        },
      });
      return count;
    });

    if (unlocked === 0) {
      throw new ConflictException(
        'This payroll run was already unlocked (or its status changed) while you were doing this. Reload it to see its current state.',
      );
    }
    const updated = await this.scopedPrisma.payrollRun.findFirstOrThrow({
      where: { id, organizationId },
    });
    const reversal = await this.undoAfterLock(run, organizationId, actor.id);
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'PAYROLL_UNLOCKED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        reason: dto.reason.trim(),
        previousStatus: run.status,
        previousPayment: run.paymentReference
          ? {
              mode: run.paymentMode,
              reference: run.paymentReference,
              date: run.paymentDate,
            }
          : null,
        reversedLoanRepayments: reversal.reversedLoanRepaymentIds,
        revertedLeaveEncashments: reversal.revertedEncashmentIds,
      },
    });
    // The employee was already paid and sent this payslip: tell them it has been taken back and a corrected one will follow.
    if (
      run.status === PayrollRunStatus.PAID &&
      (run.publishedAt || run.payslipEmailSentAt)
    ) {
      await this.notifyPayslipWithdrawn(run, organizationId);
    }
    return updated;
  }

  private async assertLoanRepaymentsReversible(
    run: PayrollRun,
    organizationId: string,
  ): Promise<void> {
    const repayments = await this.scopedPrisma.loanRepayment.findMany({
      where: { organizationId, payrollRunId: run.id },
    });
    for (const repayment of repayments) {
      const latest = await this.scopedPrisma.loanRepayment.findFirst({
        where: { organizationId, loanId: repayment.loanId },
        orderBy: { createdAt: 'desc' },
      });
      if (latest && latest.id !== repayment.id) {
        throw new BadRequestException(
          `This payroll cannot be unlocked: the loan EMI of ${repayment.amount} taken in it cannot be reversed because a later repayment (${latest.month}/${latest.year}, ${latest.amount}) was recorded on the same loan. Unlock the later payroll first.`,
        );
      }
    }
  }

  // Tells the employee that a payslip they already received has been withdrawn for correction. Never fails the unlock
  // (it has committed): a failed notification is only logged.
  private async notifyPayslipWithdrawn(
    run: PayrollRun,
    organizationId: string,
  ) {
    try {
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: run.employeeId, organizationId },
      });
      if (!employee) return;
      const title = `Payslip for ${run.month}/${run.year} withdrawn`;
      const message = `The payslip for ${run.month}/${run.year} that you received earlier has been withdrawn for correction. Please disregard it; a revised payslip will be issued to you.`;
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        message,
        category: NotificationCategory.PAYROLL,
      });
      // Through the shared email shell, like every other designed email.
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'PAYSLIP_WITHDRAWN',
        { employeeName: employee.name },
        {
          subject: title,
          html: `<p>Hi ${escapeHtml(employee.name)},</p><p>${escapeHtml(message)}</p>`,
        },
      );
      void this.emailService.send({
        organizationId,
        to: employee.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    } catch (err) {
      new Logger(PayrollService.name).warn(
        `Payslip-withdrawn notification for run ${run.id} failed: ${(err as Error).message}`,
      );
    }
  }

  // Symmetric undo of afterLock()'s side effects, scoped to exactly this
  // run (by payrollRunId) — called whenever a LOCKED/PAID run is unlocked,
  // so "unlock to fix something, then recalculate" doesn't leave stale
  // financial state behind: previously neither the loan EMI nor the leave
  // encashment afterLock() had charged/processed for this run was ever
  // reversed, so (a) relocking the same run recharged the same loan EMI a
  // second time (draining an extra installment off the real balance for
  // one calendar month), and (b) the recalculated preview silently lost
  // the encashment payout from its total (it had already flipped to
  // PROCESSED and dropped out of the "pending, APPROVED" query afterLock
  // itself reads), with no error or indication of why net pay just
  // dropped.
  private async undoAfterLock(
    run: PayrollRun,
    organizationId: string,
    actorId: string,
  ): Promise<{
    reversedLoanRepaymentIds: string[];
    revertedEncashmentIds: string[];
  }> {
    await this.undoHalfDayLeaveCover(run, organizationId);
    const revertedEncashments =
      await this.scopedPrisma.leaveEncashment.findMany({
        where: {
          organizationId,
          payrollRunId: run.id,
          status: LeaveEncashmentStatus.PROCESSED,
        },
      });
    if (revertedEncashments.length > 0) {
      await this.scopedPrisma.leaveEncashment.updateMany({
        where: {
          organizationId,
          payrollRunId: run.id,
          status: LeaveEncashmentStatus.PROCESSED,
        },
        data: {
          status: LeaveEncashmentStatus.APPROVED,
          payrollRunId: null,
          processedAt: null,
        },
      });
    }

    const repayments = await this.scopedPrisma.loanRepayment.findMany({
      where: { organizationId, payrollRunId: run.id },
    });
    const reversedLoanRepaymentIds: string[] = [];
    for (const repayment of repayments) {
      await this.scopedPrisma.$transaction(async (tx) => {
        const loan = await tx.loan.findFirst({
          where: { id: repayment.loanId, organizationId },
        });
        if (!loan) return;
        // Only safe to reverse if no later repayment has been recorded
        // against this same loan since — otherwise restoring the balance
        // by simply adding back this repayment's principalComponent could
        // land on the wrong number relative to whatever happened after it.
        // This shouldn't occur for the ordinary same-month unlock/relock
        // flow this exists for; it's a defensive backstop, not the
        // expected path.
        const latest = await tx.loanRepayment.findFirst({
          where: { organizationId, loanId: loan.id },
          orderBy: { createdAt: 'desc' },
        });
        if (latest?.id !== repayment.id) return;

        const restoredBalance =
          loan.outstandingBalance + repayment.principalComponent;
        await tx.loan.updateMany({
          where: { id: loan.id, organizationId },
          data: {
            outstandingBalance: restoredBalance,
            status:
              loan.status === LoanStatus.CLOSED
                ? LoanStatus.ACTIVE
                : loan.status,
          },
        });
        await tx.loanRepayment.deleteMany({
          where: { id: repayment.id, organizationId },
        });
        reversedLoanRepaymentIds.push(repayment.id);
      });
    }

    if (reversedLoanRepaymentIds.length > 0) {
      await this.auditLogService.log({
        actorId,
        action: 'LOAN_REPAYMENT_REVERSED',
        module: 'PAYROLL',
        organizationId,
        targetId: run.id,
        details: { repaymentIds: reversedLoanRepaymentIds },
      });
    }

    return {
      reversedLoanRepaymentIds,
      revertedEncashmentIds: revertedEncashments.map((e) => e.id),
    };
  }

  // Core of both the single-row and bulk transition endpoints — moves
  // every run in `runIds` that's currently in `fromStatuses` to
  // `toStatus`, reporting which ones were skipped (wrong status, or not
  // found) instead of silently ignoring them.
  private async transitionMany(
    runIds: string[],
    config: TransitionConfig,
    actor: Actor,
    organizationId: string,
  ): Promise<{
    updated: PayrollRun[];
    skipped: TransitionSkip[];
  }> {
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: { id: { in: runIds }, organizationId },
    });
    // Earliest month first, so a one-off payment (leave encashment) is claimed by the month it belongs to.
    runs.sort((a, b) => a.year - b.year || a.month - b.month);
    const byId = new Map(runs.map((r) => [r.id, r]));
    const skipped: TransitionSkip[] = [];
    for (const id of runIds) {
      if (!byId.has(id)) skipped.push({ id, status: 'not_found' });
    }

    const updated: PayrollRun[] = [];
    // A run for a month that has not started yet (one calculated before the period guard existed) can never be
    // signed off or paid.
    const orgToday = await this.orgToday(organizationId);
    // Encashments already claimed by a run locked earlier in this same batch (they only turn PROCESSED after the batch).
    const claimedEncashments = new Set<string>();
    for (const run of runs) {
      if (!config.fromStatuses.includes(run.status)) {
        skipped.push({ id: run.id, status: run.status });
        continue;
      }
      if (run.isFinalSettlement) {
        skipped.push({
          id: run.id,
          status: 'final_settlement',
          reason:
            'This is a final-settlement payslip - manage it from Settlements, not from Payroll.',
        });
        continue;
      }
      // A salary on hold is signed off like any other but is not paid until the hold is released.
      if (config.toStatus === PayrollRunStatus.PAID && run.heldAt) {
        skipped.push({
          id: run.id,
          status: 'on_hold',
          reason: `Salary is on hold${run.holdReason ? ` (${run.holdReason})` : ''}. Release the hold before paying.`,
        });
        continue;
      }
      // Payment must not be released for a lock whose loan/encashment effects were never applied (a crash between the
      // status change and the effects): repair it first with POST /payroll/:id/reapply-lock-effects.
      if (
        config.toStatus === PayrollRunStatus.PAID &&
        !run.isFinalSettlement &&
        run.lockEffectsAppliedAt === null
      ) {
        skipped.push({
          id: run.id,
          status: 'lock_effects_pending',
          reason:
            "This payroll was locked but its loan/leave-encashment effects were not applied (the lock was interrupted). Re-apply them with 'Re-apply lock effects' before paying.",
        });
        continue;
      }
      if (`${run.year}-${String(run.month).padStart(2, '0')}-01` > orgToday) {
        skipped.push({
          id: run.id,
          status: 'future_period',
          reason: `Payroll for ${run.month}/${run.year} cannot be moved forward yet - that month has not started.`,
        });
        continue;
      }
      // A month still running can be locked and paid too: its payroll pays the days still to come as present
      // (assumedPresentDates). Those days stay open for attendance and leave after the lock (payroll-period-guard), and
      // any of them then missed or taken unpaid is deducted as LOP in the next month's payroll.
      // A payroll run that would pay a negative amount (e.g. a full-LOP
      // month with a loan EMI still due) is blocked from progressing any
      // further — "paying" a negative salary isn't a meaningful instruction
      // to a bank/payroll processor. unlock() is unaffected (it's a
      // separate method, never routed through transitionMany), so a run
      // stuck here can still be unlocked/recalculated to fix the
      // underlying deduction/attendance issue.
      //
      // A NaN/Infinity figure is blocked the same way — `NaN < 0` is false, so
      // the negative check alone let a non-numeric payslip through to paid.
      // Separation of duties (Admin exempt): nobody but an Admin signs off their own payslip, and approval / payment
      // must come from someone other than the person who calculated, verified or approved the run.
      if (actor.role !== Role.ADMIN) {
        let blocked: string | null = null;
        if (run.employeeId === actor.id) {
          blocked = `You cannot ${config.toStatus === PayrollRunStatus.VERIFIED ? 'verify' : config.toStatus === PayrollRunStatus.APPROVED ? 'approve' : config.toStatus === PayrollRunStatus.LOCKED ? 'lock' : 'pay'} your own payslip. Another HR user or an Admin must do it.`;
        } else if (
          config.toStatus === PayrollRunStatus.APPROVED &&
          (run.calculatedById === actor.id || run.verifiedById === actor.id)
        ) {
          blocked =
            'This run must be approved by someone other than the person who calculated or verified it.';
        } else if (
          config.toStatus === PayrollRunStatus.PAID &&
          run.approvedById === actor.id
        ) {
          blocked =
            'This run must be paid by someone other than the person who approved it.';
        }
        if (blocked) {
          skipped.push({
            id: run.id,
            status: 'separation_of_duties',
            reason: blocked,
          });
          // A refused sign-off is part of the trail too: who tried to approve or pay what they must not.
          await this.auditLogService.log({
            actorId: actor.id,
            action: 'PAYROLL_SIGNOFF_REFUSED',
            module: 'PAYROLL',
            outcome: 'FAILURE',
            organizationId,
            targetId: run.id,
            details: {
              attempted: config.toStatus,
              employeeId: run.employeeId,
              month: run.month,
              year: run.year,
              reason: blocked,
            },
          });
          continue;
        }
      }
      const badField = nonFiniteMoneyField(run);
      if (badField) {
        skipped.push({
          id: run.id,
          status: 'non_finite_amount',
          reason: `This payroll run has a non-numeric amount (${badField}) — recalculate it before it can proceed.`,
        });
        continue;
      }
      if (run.netPay < 0) {
        skipped.push({ id: run.id, status: 'negative_net_pay' });
        continue;
      }
      // A run with nothing to pay (gross 0) can be verified: HR sees it flagged in "Before you run" (No earnings this
      // month) and decides. A negative net is still refused above.
      // Attendance, leave or overtime changed after this run was calculated: its figures are out of date.
      if (run.inputsChangedAt) {
        skipped.push({
          id: run.id,
          status: 'outdated',
          reason:
            'Attendance, leave or overtime for this month changed after the payroll was calculated, so the amounts are out of date. Recalculate it first.',
        });
        continue;
      }
      if (config.toStatus === PayrollRunStatus.LOCKED) {
        const loanProblem = await this.staleLoanEmiReason(run, organizationId);
        const lockProblem =
          loanProblem ??
          (await this.staleEncashmentReason(
            run,
            organizationId,
            claimedEncashments,
          ));
        if (lockProblem) {
          // An APPROVED run can't otherwise be recalculated (calculate() and
          // adjust() both leave approved runs alone, and unlock() needs a
          // LOCKED one), so the stale sign-off is dropped — the same way
          // adjust() demotes an edited VERIFIED run — to make "recalculate"
          // actually possible.
          await this.scopedPrisma.payrollRun.updateMany({
            where: {
              id: run.id,
              organizationId,
              status: PayrollRunStatus.APPROVED,
            },
            data: { status: PayrollRunStatus.CALCULATED },
          });
          await this.auditLogService.log({
            actorId: actor.id,
            action: 'PAYROLL_LOCK_REFUSED',
            module: 'PAYROLL',
            outcome: 'FAILURE',
            organizationId,
            targetId: run.id,
            details: { reason: lockProblem },
          });
          skipped.push({
            id: run.id,
            status: loanProblem ? 'loan_emi_stale' : 'encashment_stale',
            reason: `${lockProblem} It has been moved back to Calculated so it can be recalculated.`,
          });
          continue;
        }
      }

      const data: Prisma.PayrollRunUpdateManyMutationInput = {
        status: config.toStatus,
        [config.actorField]: actor.id,
        [config.atField]: new Date(),
      };
      // Guarded compare-and-swap, done per-run rather than batched across
      // `eligibleIds`: the old batched updateMany's `where` never
      // re-asserted fromStatuses, so two concurrent transitions on the
      // same run (double-click, or two admins acting on the same batch)
      // could both report success — and since verify/approve/lock/pay
      // each drive real side effects (lock charges loan EMIs and marks
      // leave encashments processed; pay emails a payslip), a "successful"
      // second caller meant those side effects could double-fire even
      // though the DB row only actually flipped once. Only the request
      // whose updateMany actually matches a row (count > 0) is reported
      // back as updated — everyone else sees a clean skip instead of a
      // false success.
      const { count } = await this.scopedPrisma.payrollRun.updateMany({
        where: {
          id: run.id,
          organizationId,
          status: { in: config.fromStatuses },
        },
        data,
      });
      if (count === 0) {
        const current = await this.scopedPrisma.payrollRun.findFirst({
          where: { id: run.id, organizationId },
        });
        skipped.push({ id: run.id, status: current?.status ?? 'unknown' });
        continue;
      }
      const fresh = await this.scopedPrisma.payrollRun.findFirstOrThrow({
        where: { id: run.id, organizationId },
      });
      updated.push(fresh);
    }

    return { updated, skipped };
  }

  private async transitionOne(
    id: string,
    config: TransitionConfig,
    actor: Actor,
    organizationId: string,
  ): Promise<PayrollRun> {
    const { updated, skipped } = await this.transitionMany(
      [id],
      config,
      actor,
      organizationId,
    );
    if (updated.length === 0) {
      if (skipped[0]?.status === 'not_found') {
        throw new NotFoundException('Payroll run not found.');
      }
      if (skipped[0]?.status === 'negative_net_pay') {
        throw new BadRequestException(
          'This payroll run has a negative net pay — adjust the underlying deductions or attendance before it can proceed.',
        );
      }
      if (skipped[0]?.reason) {
        throw new BadRequestException(skipped[0].reason);
      }
      throw new BadRequestException(
        `Cannot move payroll from "${skipped[0].status}" to "${config.toStatus}".`,
      );
    }
    return updated[0];
  }

  // Locking freezes the calculation, so everything settled here must be
  // settled against what this run's LOCKED payslip actually contains — not
  // against whatever the world looks like at lock time.
  //
  // Both halves used to re-query live state instead, which broke whenever
  // something changed in the calculate -> lock window:
  //   * an encashment approved after calculate was marked PROCESSED against
  //     a payslip that never paid it, so the employee never got the money;
  //   * a loan that became due after calculate had a real EMI charged
  //     against its balance with no matching line on the locked payslip.
  // The calculate step now records the source row ids on the lines it
  // builds (see ResolvedLine.sourceIds), and this reads them back.
  // Which half days of the month the company's "cover half days from leave" rule pays from leave, and from which type.
  // Uses each listed type the employee is eligible for, that is paid and allows half days, with what is free on it now
  // (balance less leave waiting for approval).
  private async planHalfDayLeaveCover(
    employee: Parameters<typeof isEligible>[1] & { id: string },
    rows: { date: string; status: AttendanceStatus; source?: unknown }[],
    leaves: { startDate: string; endDate: string }[],
    prefs: unknown,
    organizationId: string,
  ): Promise<HalfDayCover[]> {
    const order = resolveAttendanceRules(prefs).halfDayLeaveCover;
    if (order.length === 0) return [];
    // Half days the attendance engine marked; a half-day leave's own stamp (source SYSTEM) and any day with leave are not.
    const dates = rows
      .filter(
        (r) =>
          r.status === AttendanceStatus.HALF_DAY &&
          r.source !== AttendanceSource.SYSTEM,
      )
      .map((r) => r.date)
      .filter((d) => !leaves.some((l) => l.startDate <= d && d <= l.endDate));
    if (dates.length === 0) return [];
    const types = await this.scopedPrisma.leaveType.findMany({
      where: {
        organizationId,
        id: { in: order },
        isActive: true,
        isPaid: true,
      },
    });
    const usable = order
      .map((id) => types.find((t) => t.id === id))
      .filter(
        (t): t is NonNullable<typeof t> =>
          !!t && halfDayAllowed(t.rules) && isEligible(t, employee),
      );
    if (usable.length === 0) return [];
    const cfg = await getLeaveYearConfig(this.scopedPrisma, organizationId);
    const yearOf = (d: string) => currentLeaveYear(d, cfg);
    const balances = await this.scopedPrisma.leaveBalance.findMany({
      where: {
        organizationId,
        employeeId: employee.id,
        leaveTypeId: { in: usable.map((t) => t.id) },
        year: { in: [...new Set(dates.map(yearOf))] },
      },
    });
    return planHalfDayCover(
      dates,
      usable.map((t) => ({
        id: t.id,
        name: t.name,
        availableByYear: new Map(
          balances
            .filter((b) => b.leaveTypeId === t.id)
            .map((b) => [b.year, Math.max(0, b.closing - b.pending)]),
        ),
      })),
      yearOf,
    );
  }

  // Lock: the half days the run paid from leave become approved half-day leave (taken off the balance), and the employee
  // is told. Refused when a balance no longer has the day free (leave taken since the run was calculated) - recalculate.
  // Idempotent: a cover already recorded (leaveId) is skipped.
  private async recordHalfDayLeaveCover(
    run: PayrollRun,
    organizationId: string,
  ) {
    const summary = (run.attendanceSummary ?? {}) as {
      halfDayLeaveCover?: HalfDayCover[];
    };
    const covers = summary.halfDayLeaveCover ?? [];
    const todo = covers.filter((c) => !c.leaveId);
    if (todo.length === 0) return;
    const cfg = await getLeaveYearConfig(this.scopedPrisma, organizationId);
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: run.employeeId, organizationId },
      select: { departmentId: true },
    });
    await this.scopedPrisma.$transaction(async (tx) => {
      for (const c of todo) {
        const clash = await tx.leave.findFirst({
          where: {
            organizationId,
            employeeId: run.employeeId,
            status: { in: [LeaveStatus.APPROVED, LeaveStatus.PENDING] },
            startDate: { lte: c.date },
            endDate: { gte: c.date },
          },
          select: { id: true },
        });
        if (clash)
          throw new Error(
            `leave was added on ${c.date} after the run was calculated. Recalculate the run first.`,
          );
        const balance = await tx.leaveBalance.findFirst({
          where: {
            organizationId,
            employeeId: run.employeeId,
            leaveTypeId: c.leaveTypeId,
            year: currentLeaveYear(c.date, cfg),
          },
        });
        if (!balance || balance.closing - balance.pending < 0.5) {
          throw new Error(
            `${c.leaveTypeName} no longer has half a day free for ${c.date}. Recalculate the run first.`,
          );
        }
        const leave = await tx.leave.create({
          data: {
            organizationId,
            employeeId: run.employeeId,
            leaveTypeId: c.leaveTypeId,
            departmentId: employee?.departmentId ?? null,
            startDate: c.date,
            endDate: c.date,
            isHalfDay: true,
            halfDaySession: HalfDaySession.FIRST_HALF,
            totalDays: 0.5,
            remarks: halfDayCoverRemark,
            status: LeaveStatus.APPROVED,
            reviewedAt: new Date(),
            reviewComments: `Payroll ${run.month}/${run.year}`,
          },
        });
        await tx.leaveBalance.updateMany({
          where: { id: balance.id, organizationId },
          data: { availed: { increment: 0.5 } },
        });
        await this.leaveBalanceService?.recalculate(
          tx,
          balance.id,
          organizationId,
        );
        c.leaveId = leave.id;
      }
      await tx.payrollRun.updateMany({
        where: { id: run.id, organizationId },
        data: {
          attendanceSummary: {
            ...summary,
            halfDayLeaveCover: covers,
          } as unknown as Prisma.InputJsonValue,
        },
      });
    });
    const list = todo
      .map(
        (c) => `${c.date.split('-').reverse().join('-')} (${c.leaveTypeName})`,
      )
      .join(', ');
    try {
      await this.notificationsService.create({
        organizationId,
        userId: run.employeeId,
        title:
          todo.length === 1
            ? 'Half day covered from your leave'
            : `${todo.length} half days covered from your leave`,
        message: `For the ${new Date(Date.UTC(run.year, run.month - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })} ${run.year} payroll, half a day of leave was used for each Half Day so it is paid in full: ${list}.`,
        category: NotificationCategory.LEAVE,
      });
    } catch (err) {
      this.logger.warn(
        `Half-day cover notice for ${run.employeeId} failed: ${(err as Error).message}`,
      );
    }
  }

  // Unlock: the half-day leave recorded at lock is cancelled and its half day returned to the balance, so a recalculation
  // starts from the balance as it was.
  private async undoHalfDayLeaveCover(run: PayrollRun, organizationId: string) {
    const summary = (run.attendanceSummary ?? {}) as {
      halfDayLeaveCover?: HalfDayCover[];
    };
    const covers = summary.halfDayLeaveCover ?? [];
    const done = covers.filter((c) => c.leaveId);
    if (done.length === 0) return;
    const cfg = await getLeaveYearConfig(this.scopedPrisma, organizationId);
    await this.scopedPrisma.$transaction(async (tx) => {
      for (const c of done) {
        const { count } = await tx.leave.updateMany({
          where: {
            id: c.leaveId,
            organizationId,
            status: LeaveStatus.APPROVED,
          },
          data: {
            status: LeaveStatus.CANCELLED,
            cancelledAt: new Date(),
            cancelReason: 'Payroll run unlocked',
          },
        });
        if (count > 0) {
          const balance = await tx.leaveBalance.findFirst({
            where: {
              organizationId,
              employeeId: run.employeeId,
              leaveTypeId: c.leaveTypeId,
              year: currentLeaveYear(c.date, cfg),
            },
          });
          if (balance) {
            await tx.leaveBalance.updateMany({
              where: { id: balance.id, organizationId },
              data: { availed: { decrement: 0.5 } },
            });
            await this.leaveBalanceService?.recalculate(
              tx,
              balance.id,
              organizationId,
            );
          }
        }
        delete c.leaveId;
      }
      await tx.payrollRun.updateMany({
        where: { id: run.id, organizationId },
        data: {
          attendanceSummary: {
            ...summary,
            halfDayLeaveCover: covers,
          } as unknown as Prisma.InputJsonValue,
        },
      });
    });
  }

  private async afterLock(run: PayrollRun, organizationId: string) {
    await this.recordHalfDayLeaveCover(run, organizationId);
    const earnings = (run.earnings ?? []) as unknown as PayrollLineRecord[];
    const deductions = (run.deductions ?? []) as unknown as PayrollLineRecord[];

    const encashmentLine = earnings.find((e) => e.code === 'LEAVE_ENCASHMENT');
    if (encashmentLine) {
      await this.scopedPrisma.leaveEncashment.updateMany({
        where: {
          organizationId,
          employeeId: run.employeeId,
          status: LeaveEncashmentStatus.APPROVED,
          // Runs calculated before sourceIds existed have none; fall back to
          // the old "every approved row" behaviour for those rather than
          // silently paying an encashment line and processing nothing.
          ...(encashmentLine.sourceIds
            ? { id: { in: encashmentLine.sourceIds } }
            : {}),
        },
        data: {
          status: LeaveEncashmentStatus.PROCESSED,
          payrollRunId: run.id,
          processedAt: new Date(),
        },
      });
    }

    // Actually deduct each loan/advance EMI now that the run is locked (not
    // at calculate — a recalculation before lock must stay a free preview,
    // same reasoning as leave encashment above). Reuses
    // LoansService.recordRepayment so the balance-decrement/auto-close-at-
    // zero logic lives in exactly one place, not duplicated here.
    //
    // Idempotent per (loan, payrollRunId): unlocking and re-locking the
    // *same* run (e.g. to fix an attendance mistake) re-runs afterLock()
    // from scratch — without this check, every relock recharged the same
    // EMI again, silently draining the loan balance an extra time per
    // relock. unlock() reverses this run's repayments (see undoAfterLock
    // below), so in the normal unlock-fix-relock flow this guard never
    // actually skips anything real; it only protects against a relock
    // that, for whatever reason, runs before the reversal has landed.
    const emiLines = deductions.filter((d) => d.code === 'LOAN_EMI');
    const charges = emiLines.every((l) => l.sourceIds?.length)
      ? emiLines.map((l) => ({
          loanId: l.sourceIds![0],
          amount: l.amount,
        }))
      : // Legacy run with no sourceIds on its EMI lines — recompute the way
        // this used to, so an old DRAFT locked after this change still has
        // its loans charged.
        (
          await this.getDueLoanEmis(
            run.employeeId,
            run.month,
            run.year,
            organizationId,
          )
        ).map(({ loan, amount }) => ({ loanId: loan.id, amount }));

    for (const { loanId, amount } of charges) {
      const alreadyCharged = await this.scopedPrisma.loanRepayment.findFirst({
        where: { organizationId, loanId, payrollRunId: run.id },
      });
      if (alreadyCharged) continue;
      // A loan closed or repaid between calculate and lock is refused up front
      // by staleLoanEmiReason() (the lock doesn't happen, so the payslip can't
      // keep an EMI that is never charged). This remains only as a guard for a
      // loan closed in the instant between that check and this write;
      // recordRepayment rejects a non-ACTIVE loan.
      const loan = await this.scopedPrisma.loan.findFirst({
        where: { id: loanId, organizationId, status: LoanStatus.ACTIVE },
      });
      if (!loan) continue;
      await this.loansService.recordRepayment(
        loanId,
        { month: run.month, year: run.year, amount, payrollRun: run.id },
        organizationId,
      );
    }
  }

  // Why a run can't be locked because of a loan EMI on its payslip, or null.
  // The EMI line was computed at calculate time; if the loan has since been
  // closed/cancelled, or the balance fell below the EMI (another month's run
  // was locked in between, or a manual repayment was recorded), locking would
  // either keep a deduction that is never charged against the loan or charge
  // more than is owed. Either way the payslip is stale — refuse and ask for a
  // recalculation instead of silently diverging.
  // A leave encashment is paid by whichever run locks first, so a second open month that was calculated before that
  // still carries the same line. Locking it would pay the employee twice; this stops that and asks for a recalculation
  // (which drops the line, since the encashment is no longer pending).
  private async staleEncashmentReason(
    run: PayrollRun,
    organizationId: string,
    claimedInBatch: Set<string>,
  ): Promise<string | null> {
    const earnings = (run.earnings ?? []) as unknown as PayrollLineRecord[];
    const line = earnings.find((e) => e.code === 'LEAVE_ENCASHMENT');
    if (!line?.sourceIds?.length) return null;
    const rows = await this.scopedPrisma.leaveEncashment.findMany({
      where: { organizationId, id: { in: line.sourceIds } },
    });
    const gone =
      line.sourceIds.some((id) => claimedInBatch.has(id)) ||
      rows.length < line.sourceIds.length ||
      rows.some(
        (r) =>
          r.status !== LeaveEncashmentStatus.APPROVED &&
          r.payrollRunId !== run.id,
      );
    if (gone) {
      return 'The leave encashment on this payslip has already been paid in another payroll run (or is no longer approved) - recalculate this payroll run before locking it.';
    }
    for (const id of line.sourceIds) claimedInBatch.add(id);
    return null;
  }

  private async staleLoanEmiReason(
    run: PayrollRun,
    organizationId: string,
  ): Promise<string | null> {
    const deductions = (run.deductions ?? []) as unknown as PayrollLineRecord[];
    for (const line of deductions) {
      if (line.code !== 'LOAN_EMI' || !line.sourceIds?.length) continue;
      const loanId = line.sourceIds[0];
      // Already charged for this very run (a relock) — nothing more to take.
      const charged = await this.scopedPrisma.loanRepayment.findFirst({
        where: { organizationId, loanId, payrollRunId: run.id },
        select: { id: true },
      });
      if (charged) continue;
      const loan = await this.scopedPrisma.loan.findFirst({
        where: { id: loanId, organizationId },
      });
      if (!loan || loan.status !== LoanStatus.ACTIVE) {
        return `The ${line.name || 'loan EMI'} on this payslip is for a loan that is no longer active${loan ? ` (${loan.status.toLowerCase()})` : ''} — recalculate this payroll run before locking it.`;
      }
      const owed = payoffAmount(loan.outstandingBalance, loan.interestRate);
      // Tolerates the payslip's own rounding (under one currency unit).
      if (line.amount - owed >= 1) {
        return `The ${line.name || 'loan EMI'} on this payslip (${line.amount}) is more than is still owed on the loan (${owed}) — recalculate this payroll run before locking it.`;
      }
    }
    return null;
  }

  // ACTIVE loans/advances whose repayment period has started (loan.
  // startYear/startMonth <= this run's year/month) and still have a
  // balance — each one's EMI, capped at whatever's left outstanding so
  // the final installment never overshoots. Shared by calculatePayroll
  // (a read-only preview line) and afterLock (which actually records the
  // repayment), same "approved-but-not-yet-processed" split leave
  // encashment uses.
  //
  // "Outstanding" accounts for EMIs already sitting on this employee's OTHER
  // calculated-but-not-yet-locked regular runs: the balance only drops when a
  // run is locked, so two open months each used to preview the full EMI off
  // the same live balance and, once both were locked, deduct more than was
  // ever owed (e.g. a 1,500 balance recovered as 1,500 + 1,500).
  private async getDueLoanEmis(
    employeeId: string,
    month: number,
    year: number,
    organizationId: string,
  ): Promise<Array<{ loan: Loan; amount: number }>> {
    const loans = await this.scopedPrisma.loan.findMany({
      where: {
        organizationId,
        employeeId,
        status: LoanStatus.ACTIVE,
        outstandingBalance: { gt: 0 },
      },
    });
    const dueLoans = loans.filter(
      (l) =>
        l.startYear < year || (l.startYear === year && l.startMonth <= month),
    );
    if (dueLoans.length === 0) return [];

    const openRuns = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId,
        isFinalSettlement: false,
        status: {
          in: [
            PayrollRunStatus.CALCULATED,
            PayrollRunStatus.VERIFIED,
            PayrollRunStatus.APPROVED,
          ],
        },
        NOT: { month, year },
      },
      select: { month: true, year: true, deductions: true },
      orderBy: [{ year: 'asc' }, { month: 'asc' }],
    });
    const pendingByLoan = new Map<string, number[]>();
    for (const r of openRuns) {
      for (const d of (r.deductions ?? []) as unknown as PayrollLineRecord[]) {
        const loanId = d.code === 'LOAN_EMI' ? d.sourceIds?.[0] : undefined;
        if (!loanId) continue;
        pendingByLoan.set(loanId, [
          ...(pendingByLoan.get(loanId) ?? []),
          d.amount,
        ]);
      }
    }

    return dueLoans
      .map((l) => {
        // Walk the balance forward through the EMIs other open runs will
        // charge, the same interest-first way recordRepayment() will.
        let balance = l.outstandingBalance;
        for (const pending of pendingByLoan.get(l.id) ?? []) {
          const { principalComponent } = splitRepayment(
            pending,
            balance,
            l.interestRate,
          );
          balance = Math.max(0, balance - principalComponent);
        }
        return {
          loan: l,
          // Capped at the full payoff (balance + this month's interest), not
          // the bare balance: the EMI is split interest-first, so a final
          // installment capped at the balance alone would leave the interest
          // unpaid and the balance could never reach zero.
          amount: Math.min(l.emiAmount, payoffAmount(balance, l.interestRate)),
        };
      })
      .filter(({ amount }) => amount > 0);
  }

  // Resolves a group of same-type components (all earnings, or all
  // deductions, etc.) in dependency order. Proration (`prorationFactor`,
  // payable days / days in the period) is applied only to FIXED-type values —
  // PERCENTAGE/FORMULA/MANUAL authors are expected to reference
  // PAYABLE_DAYS/LOP_DAYS themselves if they want proration.
  //
  // Later components in the group (and, via the caller, later groups) read
  // each resolved value back out of the context ROUNDED the way the payslip
  // line will be, so a formula like PF = 12% of BASIC matches the Basic
  // printed on the payslip; the returned line amount stays raw and is rounded
  // exactly once by the caller, giving the same figure.
  // The shared component resolver (resolve-group.ts) - also what the salary-structure preview runs, so what is
  // previewed is what payroll pays.
  private resolveGroup(
    components: SalaryComponent[],
    overridesByCode: Map<string, EmployeeSalaryComponent>,
    context: Record<string, number>,
    prorationFactor: number,
    roundAmount: (n: number) => number,
  ): { results: ResolvedLine[]; context: Record<string, number> } {
    return resolveGroup(
      components,
      overridesByCode,
      context,
      prorationFactor,
      roundAmount,
    );
  }

  // Earnings for a month that a salary revision splits into segments (see
  // splitPeriodAtRevisions). Each segment is resolved against the structure
  // in force for it, as if it were a whole month — FIXED values prorated by
  // the payable days within the segment over its calendar days — and then
  // weighted by its share of the month's calendar days. With a single segment
  // this reduces exactly to the ordinary calculation (weight 1, proration
  // payableDays / daysInMonth), so a full-attendance month revised on the
  // 16th of a 30-day month pays 15/30 at the old rate + 15/30 at the new.
  //
  // MANUAL amounts (bonus, arrears, one-off incentives) are lump sums, not
  // monthly rates: they are never pro-rated by calendar days and are taken as
  // they stand at month end, exactly as before.
  private resolveSegmentedEarnings(args: {
    segments: PeriodSegment[];
    overrideRows: EmployeeSalaryComponent[];
    allComponents: SalaryComponent[];
    month: number;
    settings: OverlaidSettings;
    baseContext: Record<string, number>;
    attendanceRows: DatedAttendanceRowLike[];
    leaves: LeaveRowWithType[];
    totalDaysInMonth: number;
    roundAmount: (n: number) => number;
    // A manual LOP correction: the month's payable days were corrected from `computed` to `corrected`. Each
    // segment's payable days are scaled by the same ratio so the earnings follow the correction.
    payableDaysOverride?: { computed: number; corrected: number };
  }): ResolvedLine[] {
    const combined = new Map<string, ResolvedLine>();
    const lastIndex = args.segments.length - 1;
    args.segments.forEach((segment, index) => {
      const overrides = new Map<string, EmployeeSalaryComponent>(
        resolveCurrentRows(args.overrideRows, segment.end).map((r) => [
          r.componentCode,
          r,
        ]),
      );
      dropFixedPfEsiOverrides(args.allComponents, overrides);
      const applicable = args.allComponents.filter((c) =>
        this.isApplicable(
          c,
          overrides.get(c.code) ?? null,
          args.month,
          args.settings,
        ),
      );
      const applicableCodes = new Set(applicable.map((c) => c.code));
      const context = { ...args.baseContext };
      for (const c of args.allComponents) {
        if (!applicableCodes.has(c.code)) context[c.code] = 0;
      }
      const calendarDays = daysInRange(segment.start, segment.end);
      let payableDays = payableDaysInRange(
        args.attendanceRows,
        args.leaves,
        segment.start,
        segment.end,
      );
      if (args.payableDaysOverride) {
        const { computed, corrected } = args.payableDaysOverride;
        payableDays =
          computed > 0
            ? Math.min(calendarDays, (payableDays * corrected) / computed)
            : Math.min(
                calendarDays,
                (calendarDays * corrected) / args.totalDaysInMonth,
              );
      }
      const { results } = this.resolveGroup(
        applicable.filter(
          (c) =>
            c.type === SalaryComponentType.EARNING && !c.isEmployerContribution,
        ),
        overrides,
        context,
        calendarDays > 0 ? payableDays / calendarDays : 1,
        args.roundAmount,
      );
      const weight = calendarDays / args.totalDaysInMonth;
      for (const line of results) {
        const valueType =
          overrides.get(line.code)?.valueType ?? line.component?.calcType;
        // Overtime (a formula on BASIC_RATE / OT_RATE_BASE and the month's approved hours) is a month-level amount too: it is paid
        // once, at the month-end rate. Splitting it by each segment's share of the calendar days cut a joiner's
        // overtime by the days before their joining, since no structure applies to those days.
        const isLumpSum =
          valueType === CalcType.MANUAL ||
          (!!line.component &&
            extractDependencies(
              line.component,
              overrides.get(line.code) ?? null,
            ).some((name) => name === 'BASIC_RATE' || name === 'OT_RATE_BASE'));
        if (isLumpSum && index !== lastIndex) continue;
        const amount = isLumpSum ? line.amount : line.amount * weight;
        const existing = combined.get(line.code);
        if (existing) existing.amount += amount;
        else combined.set(line.code, { ...line, amount });
      }
    });
    return [...combined.values()];
  }

  // This employee's regular full-month earnings under the month-end
  // structure: recurring (MONTHLY, non-MANUAL) components resolved for a
  // standard month — no proration, no overtime/holiday work, no LOP. Used
  // both to project the rest of the FY (instead of multiplying this month's
  // actual, possibly prorated or one-off-inflated, gross) and to annualize
  // Basic/HRA for HRA exemption / 80CCD2 without inheriting this month's
  // proration. Returns undefined if the structure can't be resolved that way.
  private recurringMonthlyEarnings(
    earningComponents: SalaryComponent[],
    overridesByCode: Map<string, EmployeeSalaryComponent>,
    baseContext: Record<string, number>,
    roundAmount: (n: number) => number,
  ): ResolvedLine[] | undefined {
    const recurring = earningComponents.filter((c) => {
      const valueType = overridesByCode.get(c.code)?.valueType ?? c.calcType;
      return (
        c.payFrequency === PayFrequency.MONTHLY && valueType !== CalcType.MANUAL
      );
    });
    const recurringCodes = new Set(recurring.map((c) => c.code));
    const totalDays = baseContext.TOTAL_DAYS_IN_MONTH ?? 0;
    const context: Record<string, number> = {
      ...baseContext,
      PRESENT_DAYS: baseContext.WORKING_DAYS ?? totalDays,
      PAYABLE_DAYS: totalDays,
      PAID_LEAVE_DAYS: 0,
      UNPAID_LEAVE_DAYS: 0,
      HALF_DAYS: 0,
      LOP_DAYS: 0,
      TOTAL_UNPAID_DAYS: 0,
      LATE_MARKS: 0,
      LATE_PENALTY_DAYS: 0,
      OT_HOURS: 0,
      OT_WEIGHTED_HOURS: 0,
      OT_DAY_PAY_DAYS: 0,
      HOLIDAY_WORK_DAYS: 0,
      WEEKEND_WORK_DAYS: 0,
    };
    for (const c of earningComponents) {
      if (!recurringCodes.has(c.code)) context[c.code] = 0;
    }
    try {
      const { results } = this.resolveGroup(
        recurring,
        overridesByCode,
        context,
        1,
        roundAmount,
      );
      return results;
    } catch {
      return undefined;
    }
  }

  // Sum of the taxable recurring lines — what the tax engine projects the
  // remaining FY months from.
  private recurringMonthlyTaxableGross(
    recurringResults: ResolvedLine[] | undefined,
    roundAmount: (n: number) => number,
  ): number | undefined {
    if (!recurringResults) return undefined;
    return recurringResults
      .filter((l) => l.taxable !== false)
      .reduce((s, l) => s + roundAmount(l.amount), 0);
  }

  // Scales variable (non-monthly) earnings and handles company-performance
  // holds/releases. With Company Performance off this is exactly the old
  // behaviour: scale by the approved individual payout % and nothing else.
  // With it on:
  //   Variable pay = Target x Company achievement % x Individual payout %
  // The department's % wins over the company-wide one. If no % is entered for
  // the financial year, the variable lines are removed from this run and
  // recorded as held; a later run pays them (stamped with the cycle they
  // settle, so a hold is never paid twice) once the % exists.
  private async applyVariablePay(a: {
    organizationId: string;
    employeeId: string;
    departmentId: string | null;
    month: number;
    year: number;
    financialYear: string;
    enabled: boolean;
    roundingRule: string;
    roundingDecimals: number;
    earningsResults: ResolvedLine[];
    variableEarningCodes: Set<string>;
    allComponents: SalaryComponent[];
    overrideRows: EmployeeSalaryComponent[];
    baseContext: Record<string, number>;
    roundAmount: (n: number) => number;
  }): Promise<{ held: HeldVariablePay[]; released: ResolvedLine[] }> {
    const held: HeldVariablePay[] = [];
    const released: ResolvedLine[] = [];
    const rate = (n: number) => round(n, a.roundingRule, a.roundingDecimals);

    const individualPercentFor = async (fy: string): Promise<number> => {
      const rating = await this.scopedPrisma.performanceRating.findFirst({
        where: {
          organizationId: a.organizationId,
          employeeId: a.employeeId,
          financialYear: fy,
          status: 'APPROVED',
        },
      });
      return rating ? rating.payoutPercentage : 100;
    };

    if (!a.enabled) {
      if (a.variableEarningCodes.size === 0) return { held, released };
      const factor = (await individualPercentFor(a.financialYear)) / 100;
      if (factor !== 1) {
        for (const line of a.earningsResults) {
          if (a.variableEarningCodes.has(line.code)) {
            line.amount = rate(line.amount * factor);
          }
        }
      }
      return { held, released };
    }

    const companyPercentFor = async (fy: string) => {
      const rows = await this.scopedPrisma.companyPerformance.findMany({
        where: {
          organizationId: a.organizationId,
          financialYear: fy,
          OR: [
            { departmentId: null },
            ...(a.departmentId ? [{ departmentId: a.departmentId }] : []),
          ],
        },
        select: { departmentId: true, achievementPercent: true },
      });
      return pickCompanyPercent(rows, a.departmentId);
    };

    // Other months' runs: what's already been paid out, and what's on hold.
    // This month's own run is excluded so recalculating it never counts its
    // own earlier lines as a release.
    const otherRuns = (
      await this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId: a.organizationId,
          employeeId: a.employeeId,
          year: { gte: a.year - 2 },
        },
        select: {
          month: true,
          year: true,
          earnings: true,
          heldVariablePay: true,
        },
      })
    ).filter((r) => !(r.month === a.month && r.year === a.year));
    const paidKeys = releasedKeys(otherRuns);
    const thisCycle = cycleKeyOf(a.month, a.year);

    // 1) This month's variable lines.
    if (a.variableEarningCodes.size > 0) {
      const picked = await companyPercentFor(a.financialYear);
      const individualPercent = await individualPercentFor(a.financialYear);
      for (let i = a.earningsResults.length - 1; i >= 0; i--) {
        const line = a.earningsResults[i];
        if (!a.variableEarningCodes.has(line.code)) continue;
        if (paidKeys.has(`${line.code}|${thisCycle}`)) {
          // Held earlier and already paid by a later run — not paid again
          // here. The hold stays recorded on this run: it is what lets that
          // later run keep (re)paying it when it is recalculated.
          held.push({
            code: line.code,
            name: line.name,
            cycleKey: thisCycle,
            financialYear: a.financialYear,
          });
          a.earningsResults.splice(i, 1);
        } else if (!picked) {
          held.push({
            code: line.code,
            name: line.name,
            cycleKey: thisCycle,
            financialYear: a.financialYear,
          });
          a.earningsResults.splice(i, 1);
        } else {
          const target = line.amount;
          line.amount = rate(
            target * (picked.percent / 100) * (individualPercent / 100),
          );
          line.note = describeVariablePay(
            target,
            picked.percent,
            individualPercent,
            picked.scope,
          );
        }
      }
    }

    // 2) Earlier holds that can now be paid.
    for (const entry of pendingHolds(otherRuns, a.month, a.year, paidKeys)) {
      const cycle = parseCycleKey(entry.cycleKey);
      const component = a.allComponents.find(
        (c) => c.code === entry.code && c.isActive,
      );
      if (!cycle || !component) continue;
      const picked = await companyPercentFor(entry.financialYear);
      if (!picked) continue;
      // The component's amount as it stood at the end of the held month.
      const atCycle = new Map<string, EmployeeSalaryComponent>(
        resolveCurrentRows(
          a.overrideRows,
          lastDayOfMonth(cycle.month, cycle.year),
        ).map((r) => [r.componentCode, r]),
      );
      const line = this.resolveGroup(
        [component],
        atCycle,
        a.baseContext,
        1,
        a.roundAmount,
      ).results[0];
      if (!line || !(line.amount > 0)) continue;
      const individualPercent = await individualPercentFor(entry.financialYear);
      released.push({
        code: entry.code,
        name: `${entry.name} (FY ${entry.financialYear})`,
        amount: rate(
          line.amount * (picked.percent / 100) * (individualPercent / 100),
        ),
        taxable: line.taxable,
        cycleKey: entry.cycleKey,
        note: describeVariablePay(
          line.amount,
          picked.percent,
          individualPercent,
          picked.scope,
        ),
      });
    }

    return { held, released };
  }

  private isApplicable(
    component: SalaryComponent,
    override: EmployeeSalaryComponent | null,
    month: number,
    settings: OverlaidSettings,
  ): boolean {
    return isComponentApplicable(component, override, month, settings);
  }

  // Sums TAXABLE earnings + TDS already recorded for this employee within
  // the given FY, for every month strictly before beforeMonth/beforeYear.
  //
  // ytdGross is the income-tax base, so it must use the same taxable-only
  // figure the current month uses (run.taxableGross) — summing grossSalary
  // counted non-taxable pay (reimbursement-type allowances etc.) in every
  // earlier month and over-withheld TDS for the rest of the year. Runs saved
  // before taxableGross existed are re-derived from their stored lines'
  // `taxable` flags, or fall back to grossSalary if the lines carry none.
  // This year's tax withheld from the employee that is in no challan yet: the only part an employer can hand back. Tax
  // already deposited (and an opening balance, deducted before payroll started here) is claimed in the income-tax return.
  private async undepositedTds(
    employeeId: string,
    financialYear: string,
    month: number,
    year: number,
    organizationId: string,
  ): Promise<number> {
    const [runs, challans] = await Promise.all([
      this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId,
          employeeId,
          financialYear,
          status: { not: PayrollRunStatus.DRAFT },
        },
        select: {
          month: true,
          year: true,
          brandId: true,
          isFinalSettlement: true,
          deductions: true,
        },
      }),
      this.scopedPrisma.tdsChallan.findMany({
        where: { organizationId, financialYear },
        select: { month: true, year: true, brandId: true },
      }),
    ]);
    const key = (r: { month: number; year: number; brandId: string | null }) =>
      `${r.year}-${r.month}-${r.brandId ?? ''}`;
    const deposited = new Set(challans.map(key));
    return runs
      .filter(
        (r) =>
          !r.isFinalSettlement &&
          r.year * 12 + r.month <= year * 12 + month &&
          !deposited.has(key(r)),
      )
      .flatMap(
        (r) =>
          (r.deductions ?? []) as unknown as { code: string; amount: number }[],
      )
      .filter((d) => d.code === SALARY_COMPONENT_CODES.INCOME_TAX)
      .reduce((sum, d) => sum + d.amount, 0);
  }

  private async getYtdFigures(
    employeeId: string,
    financialYear: string,
    beforeMonth: number,
    beforeYear: number,
    organizationId: string,
  ): Promise<{
    ytdGross: number;
    ytdTDS: number;
    ytdMonths: number;
    ytdProfessionalTax: number;
    hasOpeningBalance: boolean;
    firstRun: { month: number; year: number } | null;
  }> {
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId,
        financialYear,
        isFinalSettlement: false,
        status: {
          in: [
            PayrollRunStatus.CALCULATED,
            PayrollRunStatus.VERIFIED,
            PayrollRunStatus.APPROVED,
            PayrollRunStatus.LOCKED,
            PayrollRunStatus.PAID,
          ],
        },
      },
    });

    let ytdGross = 0;
    let ytdTDS = 0;
    let ytdProfessionalTax = 0;
    // Months (not runs) with pay: a month with a regular and a supplementary run is one month of employment.
    const paidMonths = new Set<string>();
    // The earliest earlier month with any payroll here (even one with no pay): months before it are unrecorded.
    let firstRun: { month: number; year: number } | null = null;
    for (const run of runs) {
      const isBefore =
        run.year < beforeYear ||
        (run.year === beforeYear && run.month < beforeMonth);
      // A supplementary run of the month being calculated is already-paid income and already-withheld tax for this
      // year, even though the month itself is still ahead of the cut-off.
      const isSameMonthSupplementary =
        run.runSequence > 0 &&
        run.year === beforeYear &&
        run.month === beforeMonth;
      if (!isBefore && !isSameMonthSupplementary) continue;
      if (
        isBefore &&
        (!firstRun ||
          run.year * 12 + run.month < firstRun.year * 12 + firstRun.month)
      )
        firstRun = { month: run.month, year: run.year };
      const runGross = this.runTaxableGross(run);
      if (isBefore && runGross > 0) paidMonths.add(`${run.year}-${run.month}`);
      ytdGross += runGross;
      const deductions = run.deductions as unknown as {
        code: string;
        amount: number;
      }[];
      const incomeTaxLine = deductions.find(
        (d) => d.code === SALARY_COMPONENT_CODES.INCOME_TAX,
      );
      ytdTDS += incomeTaxLine ? incomeTaxLine.amount : 0;
      ytdProfessionalTax += deductions
        .filter((d) => d.code === 'PT')
        .reduce((sum, d) => sum + d.amount, 0);
    }
    // Months paid before this system took over payroll (company started mid-year).
    const opening = await this.scopedPrisma.employeeOpeningBalance.findFirst({
      where: { organizationId, employeeId, financialYear },
    });
    return {
      ...withOpeningBalance(
        { ytdGross, ytdTDS, ytdMonths: paidMonths.size, ytdProfessionalTax },
        opening,
      ),
      hasOpeningBalance: !!opening,
      firstRun,
    };
  }

  private runTaxableGross(run: PayrollRun): number {
    if (run.taxableGross !== null && run.taxableGross !== undefined) {
      return run.taxableGross;
    }
    const lines = (run.earnings ?? []) as unknown as {
      amount: number;
      taxable?: boolean;
    }[];
    if (
      Array.isArray(lines) &&
      lines.some((l) => typeof l.taxable === 'boolean')
    ) {
      return lines
        .filter((l) => l.taxable !== false)
        .reduce((s, l) => s + (Number(l.amount) || 0), 0);
    }
    return run.grossSalary;
  }

  private async targetEmployees(
    employeeId: string | undefined,
    organizationId: string,
    excludeEmployeeIds?: string[],
  ) {
    if (employeeId) {
      // An explicit single-employee target is a deliberate action —
      // neither the standing excludeFromPayroll flag nor a per-run
      // excludeEmployeeIds list overrides it.
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: employeeId, organizationId, isActive: true },
      });
      if (!employee) throw new NotFoundException('Employee not found.');
      return [employee];
    }
    return this.scopedPrisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        // Bulk payroll runs cover everyone on payroll, Admin included (an Admin is paid like anyone else; one who is
        // not can be left out with the standing excludeFromPayroll flag below).
        role: { in: [Role.EMPLOYEE, Role.MANAGER, Role.HR, Role.ADMIN] },
        // Standing opt-out (e.g. an unpaid intern) — see the field's own
        // schema comment.
        excludeFromPayroll: false,
        ...(excludeEmployeeIds?.length
          ? { id: { notIn: excludeEmployeeIds } }
          : {}),
      },
      orderBy: EMPLOYEE_ORDER_BY,
    });
  }

  // Surfaces, per employee eligible for this month's payroll run, how
  // many calendar days have no attendance record at all — the exact gap
  // that silently becomes unpaid (LOP) once calculatePayroll() runs, with
  // no warning anywhere before that point today. Meant to be checked by
  // the frontend before Draft/Calculate, not during it — a day with a
  // real attendance row (PRESENT/ABSENT/ON_LEAVE/HOLIDAY/WEEKLY_OFF,
  // doesn't matter which) was actually looked at by someone; only a day
  // with no row at all is a genuine blind spot.
  async getAttendanceGaps(month: number, year: number, organizationId: string) {
    const allEmployees = await this.targetEmployees(undefined, organizationId);
    // Days that have not finished yet cannot be blind spots, so only the days up to yesterday are looked at (today may still get its punch).
    const today = await this.orgToday(organizationId);
    const totalDaysInMonth = daysInMonth(month, year);
    const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
    // Only people who had joined by the end of the month can have a gap in it.
    const monthEnd = lastDayOfMonth(month, year);
    const employees = allEmployees.filter(
      (e) => e.joiningDate.toISOString().slice(0, 10) <= monthEnd,
    );

    const [marked, holidays, departments, org] = await Promise.all([
      this.scopedPrisma.attendance.findMany({
        where: {
          organizationId,
          employeeId: { in: employees.map((e) => e.id) },
          date: { startsWith: monthPrefix },
        },
        select: { employeeId: true, date: true },
      }),
      this.scopedPrisma.holiday.findMany({
        where: {
          organizationId,
          AND: [holidayInEffect],
          isOptional: false,
          date: { startsWith: monthPrefix },
        },
        select: { date: true, departmentId: true },
      }),
      this.scopedPrisma.department.findMany({ where: { organizationId } }),
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { attendancePayrollPrefs: true },
      }),
    ]);
    const markedByEmployee = new Map<string, Set<string>>();
    for (const row of marked) {
      const set = markedByEmployee.get(row.employeeId) ?? new Set<string>();
      set.add(row.date);
      markedByEmployee.set(row.employeeId, set);
    }
    const departmentById = new Map(departments.map((d) => [d.id, d]));

    // A day is a real blind spot only when it is a working day the employee was employed for and nobody marked: a
    // weekly off or holiday is paid anyway (see off-days.ts), and days before they joined are not theirs.
    return employees
      .map((e) => {
        const department = e.departmentId
          ? (departmentById.get(e.departmentId) ?? null)
          : null;
        const { weeklyOffs } = resolveShiftConfigFor(
          department,
          e,
          org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
        );
        const employed = employmentWindow(
          e.joiningDate,
          month,
          year,
          lastCountedDay(today, month, year),
        );
        const calendar = offDayCalendar(
          employed.from,
          employed.to,
          weeklyOffs,
          holidays
            .filter((h) => !h.departmentId || h.departmentId === e.departmentId)
            .map((h) => h.date),
        );
        const markedDates = markedByEmployee.get(e.id) ?? new Set<string>();
        const offDates = new Set([
          ...calendar.weeklyOffDates,
          ...calendar.holidayDates,
        ]);
        let unmarkedDays = 0;
        let daysSoFar = 0;
        if (employed.from <= employed.to) {
          for (const date of enumerateDateStrings(employed.from, employed.to)) {
            daysSoFar += 1;
            if (!markedDates.has(date) && !offDates.has(date))
              unmarkedDays += 1;
          }
        }
        return {
          employeeId: e.id,
          name: e.name,
          employeeCode: e.employeeId,
          unmarkedDays,
          // Days of the month that have happened so far (and the employee was employed for) that were looked at.
          daysSoFar,
          totalDaysInMonth,
        };
      })
      .filter((row) => row.unmarkedDays > 0)
      .sort((a, b) => b.unmarkedDays - a.unmarkedDays);
  }
}
