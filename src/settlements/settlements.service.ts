// Purpose: Computes and processes full & final settlements for departing employees (pending salary, leave
// encashment, gratuity, bonus, minus recoveries/loan balance/notice-period recovery).
// Responsibilities: Owns settlement-figure calculation (calculate(), idempotent DRAFT preview) and
// process() (locks the settlement in, creates a linked isFinalSettlement PayrollRun so the same universal
// payslip renderer works, closes active loans, pays out APPROVED reimbursements) inside one transaction;
// delegates the pending-salary component to PayrollService.calculatePayroll.
// Important: process() does NOT deactivate the employee — that (with the exit gates, manager reassignment and
// final employmentStatus) belongs to OffboardingService.complete(). Pending salary is 0 when a LOCKED/PAID
// regular PayrollRun for the last-working-day month already exists (it was paid there, so paying it again would
// double-pay); while that month's regular run is still open (calculated but not locked) the settlement can't be
// calculated or processed at all — whether it pays the salary (and recovers that month's EMI) isn't settled yet.
// The loan balance recovered is re-checked inside process(). Gratuity is gated by the GRATUITY statutory
// version in force on the last working day (falling back to the legacy payroll-settings flag), like monthly
// payroll. Gratuity requires >= 5 years of service (YEARS_FOR_GRATUITY_ELIGIBILITY, Payment of Gratuity
// Act 1972, ported verbatim); leave-encashment sums every encashment-allowed LeaveType's closing balance
// with no minBalanceToRetain cap since there's no future balance to protect. The settlement notification
// email goes to the employee's personalEmail, not their login email, since by process() time the account is
// already deactivated.
import { round2 } from '../common/round';
import { isCleanDraft } from './settlement-clean';
import { getLeaveYearConfig } from '../leave-balances/leave-year-config';
import { leaveYearOf } from '../leave-balances/leave-year';
import { todayInOrgTz, dateStrInOrgTz } from '../common/org-date';
import { EMPLOYEE_RELATION_ORDER_BY } from '../common/employee-order';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AllocationType,
  LeaveEncashmentStatus,
  LeaveStatus,
  LoanStatus,
  NotificationCategory,
  Prisma,
  PayrollRunStatus,
  ReimbursementPaymentMode,
  ReimbursementStatus,
  Role,
  SettlementStatus,
  ReceivableStatus,
  StatutoryModule,
  User,
} from '@prisma/client';
import { StatutoryConfigService } from '../statutory-config/statutory-config.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { PayrollService } from '../payroll/payroll.service';
import { getFinancialYear } from '../payroll-settings/financial-year';
import { ListSettlementsQueryDto } from './dto/list-settlements-query.dto';
import { paginate, skip } from '../common/pagination';
import { deptScopedEmployeeIds, isScopedReviewer } from '../common/dept-scope';
import { PayrollSettingsService } from '../payroll-settings/payroll-settings.service';
import { EmployeeSalaryComponentsService } from '../employee-salary-components/employee-salary-components.service';
import { LeaveBalanceService } from '../leave-balances/leave-balance.service';
import { amountInWords } from '../payroll/number-to-words';
import { CalculateSettlementDto } from './dto/calculate-settlement.dto';
import {
  bonusMonthFromRun,
  bonusPaidIn,
  finalStatutoryBonus,
} from './final-bonus';
import { leaveEncashmentExemption, LEAVE_EXEMPTION_AVERAGE_MONTHS } from './leave-encashment-tax';
import { getOrgLeaveSwitches } from '../organizations/org-leave-switches';
import { isEligible } from '../leave-balances/leave-eligibility';
import { LEAVE_TYPE_CODES } from '../common/reserved-codes';
import { noticeRecoveryAmount, noticeShortfallDays } from './notice-shortfall';
import { PayslipPdfService } from '../payroll/payslip-pdf.service';
import { escapeHtml } from '../email-templates/email-layout';
import { personalEmailOf } from '../common/personal-email';
import { MarkSettlementPaidDto } from './dto/mark-settlement-paid.dto';
import { DeleteRecordDto } from './dto/delete-record.dto';
import { ReverseSettlementDto } from './dto/reverse-settlement.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import { SALARY_COMPONENT_CODES } from '../common/reserved-codes';
import { dailyRateFromMonthly } from '../payroll/payroll-date-math';
import {
  calculateGratuity,
  calculateHalfMonthGratuity,
  GRATUITY_COVERAGE_HEADCOUNT,
  gratuityTaxExemption,
  type GratuityCoverage,
  type GratuityPayoutFormula,
  calendarYearsOfService,
  finalWagesStatus,
  gratuityLateInterest,
  gratuityPayoutStatus,
  isFixedTermEmployeeType,
} from './gratuity-math';

import { dmyText } from '../payroll/format-date';
import { orgToday, orgTimezoneOf } from '../common/org-today';
type Actor = Omit<User, 'password'>;

export function assertConfirmedEmployee(typed: string, employeeCode: string | null | undefined) {
  if (!employeeCode || typed.trim().toLowerCase() !== employeeCode.toLowerCase()) {
    throw new BadRequestException("The employee ID does not match. Type this employee's ID to confirm.");
  }
}

interface EncashmentRule {
  allowed?: boolean;
}

interface SettlementPayrollLine {
  code: string;
  name: string;
  amount: number;
  taxable?: boolean;
}

// Settlement.pendingSalaryBreakdown — the LWD-month payroll lines behind pendingSalaryAmount.
interface PendingSalaryBreakdown {
  earnings: SettlementPayrollLine[];
  deductions: SettlementPayrollLine[];
  employerContributions: (SettlementPayrollLine & {
    breakup?: { eps: number; epf: number };
    wages?: number;
  })[];
  // Set when the LWD month was already paid by a locked regular run: the breakdown then carries only the TDS
  // withheld on the settlement's own taxable payments (leave encashment, bonus), not a second month of salary.
  extrasOnly?: boolean;
  // The tax computation behind the settlement's TDS (actual income to the exit, not a full-year projection) —
  // copied onto the final-settlement run so Form 130 reports what was really earned and taxed.
  taxDetails?: unknown;
}

// A regular run in one of these states has not paid anything yet and can still change.
const OPEN_REGULAR_RUN_STATUSES: PayrollRunStatus[] = [
  PayrollRunStatus.CALCULATED,
  PayrollRunStatus.VERIFIED,
  PayrollRunStatus.APPROVED,
];
// ...and in these it has — the LWD month's salary is covered by it.
const SETTLED_REGULAR_RUN_STATUSES: PayrollRunStatus[] = [
  PayrollRunStatus.LOCKED,
  PayrollRunStatus.PAID,
];

@Injectable()
export class SettlementsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly payrollService: PayrollService,
    private readonly payrollSettingsService: PayrollSettingsService,
    private readonly employeeSalaryComponentsService: EmployeeSalaryComponentsService,
    private readonly leaveBalanceService: LeaveBalanceService,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly timelineService: EmployeeTimelineService,
    private readonly emailTemplatesService: EmailTemplatesService,
    private readonly statutoryConfigService: StatutoryConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly payslipPdfService: PayslipPdfService,
  ) {}

  // Adds the Code on Social Security's 30-day gratuity deadline (from the last working day) to a settlement, and
  // whether it is / was paid late — informational, computed on read (paid date is when the row last changed to PAID).
  private withGratuityPayout<
    T extends {
      gratuityAmount: number;
      lastWorkingDay: string;
      status: SettlementStatus;
      updatedAt: Date;
      paidAt?: Date | null;
    },
  >(settlement: T, timeZone = 'UTC') {
    const paidOn =
      settlement.status === SettlementStatus.PAID
        ? (settlement.paidAt ?? settlement.updatedAt)
        : null;
    return {
      ...settlement,
      gratuityPayout:
        settlement.gratuityAmount > 0
          ? {
              ...gratuityPayoutStatus(settlement.lastWorkingDay, paidOn, new Date(), timeZone),
              // Up to the payment date, or to today while unpaid. Shown to HR only: it is not part of the payout.
              ...gratuityLateInterest(settlement.gratuityAmount, settlement.lastWorkingDay, dateStrInOrgTz(timeZone, paidOn ?? new Date())),
            }
          : null,
      // Final wages are due two working days after the last working day (Code on Wages s.17(2)).
      wagesPayout: finalWagesStatus(settlement.lastWorkingDay, paidOn, new Date(), timeZone),
    };
  }

  async findAll(
    query: ListSettlementsQueryDto,
    actor: Actor,
    organizationId: string,
  ) {
    const where: Prisma.SettlementWhereInput = { organizationId };
    if (actor.role === Role.EMPLOYEE) {
      where.employeeId = actor.id;
    } else if (await isScopedReviewer(this.scopedPrisma, actor, organizationId)) {
      where.employeeId = {
        in: await deptScopedEmployeeIds(
          this.scopedPrisma,
          actor,
          organizationId,
        ),
      };
    }
    // A draft is still being worked on: the person it is about sees it once it is processed.
    if (actor.role !== Role.ADMIN && actor.role !== Role.HR) {
      where.NOT = { employeeId: actor.id, status: 'DRAFT' };
    }

    const orgTz = await orgTimezoneOf(this.scopedPrisma, organizationId);
    return paginate(
      async () =>
        (
          await this.scopedPrisma.settlement.findMany({
            where,
            include: {
              employee: { select: { id: true, name: true, employeeId: true, profileImage: true } },
              offboardingCases: { select: { status: true } },
            },
            orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { createdAt: 'desc' }],
            skip: skip(query.page, query.limit),
            take: query.limit,
          })
        ).map(({ offboardingCases, ...row }) => {
          // A draft no open exit is linked to is a leftover: say so, and never call its wages "overdue".
          const orphaned =
            row.status === SettlementStatus.DRAFT &&
            !offboardingCases.some((c) => c.status === 'INITIATED' || c.status === 'IN_PROGRESS');
          const withPayout = this.withGratuityPayout(row, orgTz);
          return {
            ...withPayout,
            ...(orphaned ? { wagesPayout: { ...withPayout.wagesPayout, overdue: false } } : {}),
            orphaned,
            cleanDraft: isCleanDraft(row),
          };
        }),
      () => this.scopedPrisma.settlement.count({ where }),
      query.page,
      query.limit,
    );
  }

  // Computes the full settlement breakdown and stores/updates it as a
  // DRAFT — separate from process() so HR can preview numbers before
  // committing to a run. Re-calling this while a DRAFT already exists for
  // the employee updates that row in place (idempotent preview), matching
  // the original release.
  async calculate(
    dto: CalculateSettlementDto,
    actor: Actor,
    organizationId: string,
    // system: the draft is prepared automatically (see OffboardingAutomationService). It is recorded as calculated by nobody, so
    // the maker-checker rule is met by whoever reviews and processes it; `actor` is only who the audit / timeline entries name.
    // provisional: the draft is figured before the last working day (when a resignation is approved) as an early estimate; it is
    // recalculated automatically once the last working day has passed (see OffboardingAutomationService).
    opts: { system?: boolean; provisional?: boolean } = {},
  ) {
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: dto.employeeId, organizationId },
    });
    if (!employee) throw new NotFoundException('Employee not found.');

    // A closed account is not a reason to refuse: an employee deactivated before their settlement still has final
    // pay due. Only an already processed or paid settlement stops a second calculation.
    const alreadySettled = await this.scopedPrisma.settlement.findFirst({
      where: {
        organizationId,
        employeeId: dto.employeeId,
        status: { in: [SettlementStatus.PROCESSED, SettlementStatus.PAID] },
      },
      select: { status: true },
    });
    if (alreadySettled) {
      throw new BadRequestException(
        `This employee's final settlement has already been ${alreadySettled.status.toLowerCase()}, so it cannot be calculated again.`,
      );
    }

    // An exit in progress has one last working day; a settlement for another date would not match it.
    const openCase = await this.scopedPrisma.offboardingCase.findFirst({
      where: {
        organizationId,
        employeeId: dto.employeeId,
        status: { in: ['INITIATED', 'IN_PROGRESS'] },
      },
      select: {
        lastWorkingDay: true,
        createdAt: true,
        exitStatus: true,
        id: true,
      },
    });
    if (
      openCase &&
      openCase.lastWorkingDay.slice(0, 10) !== dto.lastWorkingDay.slice(0, 10)
    ) {
      throw new BadRequestException(
        `The offboarding case has last working day ${dmyText(openCase.lastWorkingDay.slice(0, 10))} - change it there first (early release / extension), then calculate the settlement.`,
      );
    }

    const lwd = new Date(dto.lastWorkingDay);
    if (Number.isNaN(lwd.getTime())) {
      throw new BadRequestException('lastWorkingDay is not a valid date.');
    }
    // The last working day has to be a real day of employment that has come: not before they joined, and not still to
    // come (pay for days not yet worked would be settled early). Calculate on or after the last working day.
    const lwdDate = dto.lastWorkingDay.slice(0, 10);
    const joinedOn = employee.joiningDate.toISOString().slice(0, 10);
    if (lwdDate < joinedOn) {
      throw new BadRequestException(
        `The last working day (${dmyText(lwdDate)}) cannot be before the joining date (${dmyText(joinedOn)}).`,
      );
    }
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    if (lwdDate > today && !opts.provisional) {
      throw new BadRequestException(
        `The last working day (${dmyText(lwdDate)}) has not come yet. Calculate the final settlement on or after the last working day.`,
      );
    }
    // Read from the date string, not lwd's local-time getters: the string parses as UTC midnight, which is the
    // previous day on a server west of UTC and would settle the wrong month.
    const month = Number(lwdDate.slice(5, 7));
    const year = Number(lwdDate.slice(0, 4));

    await this.assertNoOpenRegularRun(
      dto.employeeId,
      month,
      year,
      organizationId,
    );

    // Without a salary structure every amount (final pay, leave encashment, gratuity, notice pay) works out to 0, and
    // processing would still use up the leave balance being encashed - a Rs 0 settlement that looks complete. Someone
    // excluded from payroll is settled outside it, so they may go ahead.
    if (!employee.excludeFromPayroll) {
      const salaryLines = await this.scopedPrisma.employeeSalaryComponent.count({
        where: { organizationId, employeeId: dto.employeeId, isEnabled: true },
      });
      if (salaryLines === 0) {
        throw new BadRequestException(
          `${employee.name} has no salary structure, so final pay, leave encashment and gratuity would all come to 0. Add their salary (Employees > Salary) first, then calculate the settlement.`,
        );
      }
    }

    const activeLoans = await this.scopedPrisma.loan.findMany({
      where: {
        employeeId: dto.employeeId,
        organizationId,
        status: LoanStatus.ACTIVE,
      },
    });
    const loanOutstanding = activeLoans.reduce(
      (sum, loan) => sum + loan.outstandingBalance,
      0,
    );
    // A deduction taken from the final pay has to say what it is for.
    if ((dto.recoveriesAmount ?? 0) > 0 && !dto.recoveriesReason?.trim()) {
      throw new BadRequestException(
        'Say what the recoveries are for (recoveriesReason) - a deduction from final pay needs a stated reason.',
      );
    }

    const adjustmentAmount = dto.adjustmentAmount ?? 0;
    if (adjustmentAmount !== 0 && !dto.adjustmentReason?.trim()) {
      throw new BadRequestException(
        'Say what the adjustment is for (adjustmentReason).',
      );
    }

    const basicMonthly =
      await this.employeeSalaryComponentsService.getCurrentMonthlyValue(
        dto.employeeId,
        SALARY_COMPONENT_CODES.BASIC,
        dto.lastWorkingDay,
        organizationId,
      );
    const ratePerDay = dailyRateFromMonthly(basicMonthly);

    // Sums the closing balance (in days) across every LeaveType that
    // allows encashment — no minBalanceToRetain cap, since the employee is
    // leaving and there's no future balance to protect. See the schema
    // comment on Settlement.leaveEncashmentAmount for why this differs
    // from the original release's dead employee.leaveBalance.el field.
    const encashableTypes = await this.scopedPrisma.leaveType.findMany({
      where: { organizationId },
    });
    let leaveDaysEncashed = 0;
    // Company-wide "Allow Leave Encashment" switch (Organization Settings -> Policies). While it is off, no leave is paid
    // out here - it overrides every leave type's own setting, the same as for encashment requests. The unused days are
    // still counted (`leaveDaysNotPaid`) so a heads-up can tell HR what is not being paid.
    const { allowLeaveEncashment, leaveEncashmentBasis } = await getOrgLeaveSwitches(
      this.scopedPrisma,
      organizationId,
    );
    // Leave is paid on Basic, or on gross monthly pay when the company's leave policy says so.
    const encashmentGrossMonthly =
      leaveEncashmentBasis === 'GROSS'
        ? await this.employeeSalaryComponentsService.getCurrentMonthlyGross(dto.employeeId, dto.lastWorkingDay, organizationId)
        : 0;
    const encashmentRatePerDay = dailyRateFromMonthly(encashmentGrossMonthly > 0 ? encashmentGrossMonthly : basicMonthly);
    let leaveDaysNotPaid = 0;
    const leaveEncashmentDetail: {
      leaveTypeId: string;
      year: number;
      days: number;
    }[] = [];
    // The balance to pay out is the one for the leave year the last working day falls in (not necessarily its calendar
    // year when the organisation's leave year starts in another month).
    const leaveYearCfg = await getLeaveYearConfig(
      this.scopedPrisma,
      organizationId,
    );
    const lwdLeaveYear = leaveYearOf(
      dto.lastWorkingDay.slice(0, 10),
      leaveYearCfg,
    );
    await this.scopedPrisma.$transaction(async (tx) => {
      for (const leaveType of encashableTypes) {
        const rule = (leaveType.encashment ?? {}) as EncashmentRule;
        if (!rule.allowed) continue;
        // Only leave the employee actually has: an inactive type, one with no balance to speak of (comp-off, no
        // allocation, unlimited), or one whose eligibility rules (gender, employee category, department, months of service
        // on the last working day) they do not meet is not paid - and no balance row is built for it, which would
        // otherwise credit a full-year quota that was never theirs.
        if (
          !leaveType.isActive ||
          leaveType.code === LEAVE_TYPE_CODES.COMPOFF ||
          leaveType.allocationType === AllocationType.NONE ||
          leaveType.allocationType === AllocationType.UNLIMITED ||
          !isEligible(leaveType, employee, new Date(`${lwdDate}T00:00:00Z`))
        ) {
          continue;
        }
        const balanceRow = await this.leaveBalanceService.ensureBalanceRow(
          tx,
          dto.employeeId,
          leaveType.id,
          lwdLeaveYear,
          organizationId,
        );
        // Carried-in days that lapsed unused by the last working day are not paid out: `closing` still counts them,
        // but they can no longer be used (see LeaveBalanceService.forfeitedCarryIn).
        const lapsed =
          (
            await this.leaveBalanceService.forfeitedCarryIn(
              tx,
              [balanceRow],
              organizationId,
              dto.lastWorkingDay.slice(0, 10),
            )
          ).get(balanceRow.id) ?? 0;
        // Days already held by a pending leave application or encashment request are not payable here as well:
        // `closing` does not subtract them, so paying it in full would pay the same day twice.
        const days = Math.max(
          0,
          balanceRow.closing - lapsed - (balanceRow.pending ?? 0),
        );
        if (days > 0 && !allowLeaveEncashment) {
          leaveDaysNotPaid = round2(leaveDaysNotPaid + days);
        } else if (days > 0) {
          leaveDaysEncashed = round2(leaveDaysEncashed + days);
          leaveEncashmentDetail.push({
            leaveTypeId: leaveType.id,
            year: lwdLeaveYear,
            days,
          });
        }
      }
    });
    const leaveEncashmentAmount = Math.round(leaveDaysEncashed * encashmentRatePerDay);
    // The part of the encashment exempt from tax on leaving (s.10(10AA)); only the rest is taxed in the settlement.
    const daMonthly =
      await this.employeeSalaryComponentsService.getCurrentMonthlyValue(
        dto.employeeId,
        'DA',
        dto.lastWorkingDay,
        organizationId,
      );
    const serviceYears = calendarYearsOfService(
      employee.joiningDate.toISOString().slice(0, 10),
      lwdDate,
    );
    const leaveEncashmentExempt = leaveEncashmentExemption({
      amount: leaveEncashmentAmount,
      // s.10(10AA)(c) is the AVERAGE salary of the ten months before leaving, not the current figure.
      basicPlusDaMonthly: await this.averageBasicDaBefore(dto.employeeId, lwdDate, basicMonthly + daMonthly, organizationId),
      yearsOfService: serviceYears,
    });

    // Notice period, worked out from the notice days unless HR entered an amount (0 waives it).
    const notice = await this.computeNotice({
      dto,
      organizationId,
      lwdDate,
      openCase,
      basicPlusDaMonthly: basicMonthly + daMonthly,
    });
    const noticePayAmount = notice.payAmount;

    const monthAlreadyPaidForTax = await this.hasSettledRegularRun(
      dto.employeeId,
      month,
      year,
      organizationId,
    );
    // The last month's pay, with `extraTaxable` (leave encashment beyond its exemption, bonus, notice pay) taxed
    // together with it, on income actually earned (no projection past the exit).
    const calculateExitMonth = async (extraTaxable: number) => {
      try {
        return await this.payrollService.calculatePayroll(
          dto.employeeId,
          month,
          year,
          organizationId,
          {
            finalSettlement: {
              extraTaxableEarnings: extraTaxable,
              monthAlreadyPaid: monthAlreadyPaidForTax,
              lastWorkingDay: lwdDate,
            },
          },
        );
      } catch (err) {
        // A payroll misconfiguration (missing tax slabs, a broken formula) is
        // the caller's to fix, not a server error.
        if (err instanceof HttpException) throw err;
        throw new BadRequestException(
          `Could not calculate the ${month}/${year} pending salary: ${(err as Error).message}`,
        );
      }
    };
    // Gratuity: the amount (by the company's coverage / formula setting) and the part of it that is exempt from tax by
    // law - only the excess is taxed with the final pay.
    const gratuity = await this.computeGratuity({
      dto,
      employee,
      organizationId,
      basicMonthly,
      daMonthly,
      serviceYears,
    });
    const taxableBase =
      leaveEncashmentAmount -
      leaveEncashmentExempt +
      noticePayAmount +
      gratuity.taxable +
      adjustmentAmount;
    // HR's own bonus figure (0 included) wins; otherwise the statutory bonus due on exit is worked out below.
    let bonusResolved = dto.bonusAmount ?? 0;
    let calc = await calculateExitMonth(taxableBase + bonusResolved);

    // Statutory bonus: for the accounting year up to the last working day, less what the year already paid. It needs
    // the LWD month's own figures (from the calculation above), so it is worked out after it and the month is
    // re-taxed with the bonus included.
    const bonusDisqualified = dto.bonusDisqualified === true;
    let statutoryBonusDue = 0;
    let statutoryBonusPaid = 0;
    let bonusAuto = false;
    if (!bonusDisqualified) {
      const info = await this.statutoryBonusOnExit({
        employeeId: dto.employeeId,
        organizationId,
        lwdDate,
        month,
        year,
        calc,
        monthAlreadyPaid: monthAlreadyPaidForTax,
      });
      statutoryBonusDue = info.due;
      statutoryBonusPaid = info.alreadyPaid;
      if (dto.bonusAmount === undefined && info.payable > 0) {
        bonusResolved = info.payable;
        bonusAuto = true;
        calc = await calculateExitMonth(taxableBase + bonusResolved);
      }
    }
    // calculatePayroll() (a plain preview — it never calls
    // LoansService.recordRepayment, that only happens when a normal
    // payroll run is actually locked) includes a LOAN_EMI deduction line
    // for this month if the employee has a due EMI, since that's what a
    // regular month's payslip would show. A settlement recovers the
    // loan's full outstandingBalance separately below (loanBalanceRecovered),
    // so if this month's EMI deduction were left inside pendingSalaryAmount
    // too, the employee would be charged for it twice — once via reduced
    // pending salary, once via the full balance recovery. Add it back.
    const loanEmiDeduction = calc.deductions
      .filter((d) => d.code === 'LOAN_EMI')
      .reduce((sum, d) => sum + d.amount, 0);
    // A LOCKED/PAID regular (non-final) payroll run for the LWD month has paid that salary — paying it again
    // through the settlement would double-pay. Only a locked/paid run counts: a CALCULATED one used to count
    // too, so the settlement dropped the salary AND (since the loan is recovered in full below) the regular run,
    // once locked, deducted that month's EMI a second time. Open runs are refused above instead.
    const monthAlreadyPaid = await this.hasSettledRegularRun(
      dto.employeeId,
      month,
      year,
      organizationId,
    );
    const pendingSalaryAmount = monthAlreadyPaid
      ? 0
      : calc.netPay + loanEmiDeduction;
    // The real lines behind that figure, carried onto the final-settlement payroll run by process() so its
    // payslip (and statutory reports) show the actual earnings, PF/ESI/PT/TDS and employer contributions. The
    // EMI line is left out for the same reason it is added back above.
    // Negative when excess withholding is given back on exit.
    const settlementTds = monthAlreadyPaid
      ? (calc.deductions.find((d) => d.code === 'INCOME_TAX')?.amount ?? 0)
      : 0;
    const pendingSalaryBreakdown: PendingSalaryBreakdown | null =
      monthAlreadyPaid
        ? calc.taxDetails
          ? {
              extrasOnly: true,
              taxDetails: calc.taxDetails,
              earnings: [],
              deductions:
                settlementTds !== 0
                  ? [
                      {
                        code: 'INCOME_TAX',
                        name:
                          settlementTds < 0
                            ? 'Income Tax (TDS) refund on exit'
                            : 'Income Tax (TDS) on settlement',
                        amount: settlementTds,
                      },
                    ]
                  : [],
              employerContributions: [],
            }
          : null
        : {
            ...(calc.taxDetails ? { taxDetails: calc.taxDetails } : {}),
            earnings: calc.earnings.map((e) => ({
              code: e.code,
              name: e.name,
              amount: e.amount,
              ...(e.taxable !== undefined ? { taxable: e.taxable } : {}),
            })),
            deductions: calc.deductions
              .filter((d) => d.code !== 'LOAN_EMI')
              .map((d) => ({ code: d.code, name: d.name, amount: d.amount })),
            employerContributions: calc.employerContributions.map((e) => ({
              code: e.code,
              name: e.name,
              amount: e.amount,
              ...(e.breakup ? { breakup: e.breakup } : {}),
              ...(e.wages !== undefined ? { wages: e.wages } : {}),
            })),
          };

    // A deduction is a reduction of taxable pay, so it cannot be more than the taxable pay this settlement has.
    if (adjustmentAmount < 0) {
      const monthTaxable = monthAlreadyPaid
        ? 0
        : calc.earnings
            .filter((e) => e.taxable !== false)
            .reduce((sum, e) => sum + e.amount, 0);
      if (monthTaxable + taxableBase + bonusResolved < 0) {
        throw new BadRequestException(
          'The adjustment deducts more than the taxable pay in this settlement. Reduce it, or use Recoveries.',
        );
      }
    }

    const gratuityAmount = gratuity.amount;

    const reimbursementAmount = await this.sumApprovedReimbursements(
      this.scopedPrisma,
      dto.employeeId,
      organizationId,
    );
    const bonusAmount = bonusResolved;
    let recoveriesAmount = dto.recoveriesAmount ?? 0;
    let noticePeriodRecovery =
      dto.noticePeriodRecovery !== undefined
        ? dto.noticePeriodRecovery
        : notice.recovery;
    const payable =
      pendingSalaryAmount +
      leaveEncashmentAmount +
      bonusAmount +
      noticePayAmount +
      gratuityAmount +
      reimbursementAmount +
      adjustmentAmount;
    const otherDeductions =
      recoveriesAmount + noticePeriodRecovery + settlementTds;
    // The loan balance is recovered in full unless HR allowed a partial recovery: then it is limited to what is left
    // after everything else, and the rest stays an open loan to follow up.
    let loanBalanceRecovered = loanOutstanding;
    let loanBalanceUnrecovered = 0;
    if (dto.allowPartialLoanRecovery) {
      const room = Math.max(0, payable - otherDeductions);
      loanBalanceRecovered = Math.min(loanOutstanding, Math.floor(room));
      loanBalanceUnrecovered = loanOutstanding - loanBalanceRecovered;
    }
    let netSettlementAmount = Math.round(
      payable - otherDeductions - loanBalanceRecovered,
    );
    // The recoveries (notice shortfall, advances) are more than the payout: take what the payout can cover and record the
    // rest as owed by the employee, so the settlement can still be processed and the amount is not lost. The next
    // employer is never liable for it: it is collected from the employee directly (or waived by an Admin).
    let receivableAmount = 0;
    if (netSettlementAmount < 0) {
      let remaining = -netSettlementAmount;
      const fromNotice = Math.min(noticePeriodRecovery, remaining);
      noticePeriodRecovery -= fromNotice;
      remaining -= fromNotice;
      const fromRecoveries = Math.min(recoveriesAmount, remaining);
      recoveriesAmount -= fromRecoveries;
      remaining -= fromRecoveries;
      receivableAmount = fromNotice + fromRecoveries;
      netSettlementAmount = Math.round(
        payable -
          (recoveriesAmount + noticePeriodRecovery + settlementTds) -
          loanBalanceRecovered,
      );
    }

    // Heads-up (never blocks): things HR should look at before processing.
    const warnings: string[] = [];
    if (opts.provisional && lwdDate > today) {
      warnings.push('Provisional: figured before the last working day. It is recalculated automatically after that day, so check the final figures then.');
    }
    if (leaveDaysNotPaid > 0) {
      const days = Math.round(leaveDaysNotPaid * 100) / 100;
      warnings.push(
        `Leave encashment is turned off for the organization, so ${days} unused leave day(s) (about Rs ${Math.round(leaveDaysNotPaid * ratePerDay).toLocaleString('en-IN')}) are not paid in this settlement. Turn it on in Organization Settings > Leave and recalculate if they should be paid.`,
      );
    }
    const [pendingLeaveCount, pendingClaimCount] = await Promise.all([
      this.scopedPrisma.leave.count({
        where: {
          organizationId,
          employeeId: dto.employeeId,
          status: LeaveStatus.PENDING,
        },
      }),
      this.scopedPrisma.reimbursement.count({
        where: {
          organizationId,
          employeeId: dto.employeeId,
          status: ReimbursementStatus.PENDING,
        },
      }),
    ]);
    // A regular run locked before the exit was known pays the whole month: the days after the last working day were
    // paid although the employee had left. The settlement cannot take that back by itself, so say so.
    if (monthAlreadyPaid) {
      const monthLastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const daysAfterLwd = monthLastDay - Number(lwdDate.slice(8, 10));
      if (daysAfterLwd > 0) {
        const paidRun = await this.scopedPrisma.payrollRun.findFirst({
          where: { organizationId, employeeId: dto.employeeId, month, year, isFinalSettlement: false, runSequence: 0, status: { in: SETTLED_REGULAR_RUN_STATUSES } },
          select: { grossSalary: true, attendanceSummary: true },
        });
        const notElapsed = Number((paidRun?.attendanceSummary as { daysNotElapsed?: number } | null)?.daysNotElapsed ?? 0);
        if (paidRun && notElapsed < daysAfterLwd) {
          const extra = Math.round((paidRun.grossSalary / monthLastDay) * (daysAfterLwd - notElapsed));
          warnings.push(
            `The ${month}/${year} regular payroll was locked for the whole month, but the last working day is ${dmyText(lwdDate)}: about Rs ${extra.toLocaleString('en-IN')} was paid for ${daysAfterLwd - notElapsed} day(s) after they left. Enter it under Recoveries (reason: salary paid after last working day) and recalculate, or unlock that payroll and re-run it.`,
          );
        }
      }
    }
    if (pendingLeaveCount > 0)
      warnings.push(
        `${pendingLeaveCount} leave application(s) are still pending - decide them before processing.`,
      );
    if (pendingClaimCount > 0)
      warnings.push(
        `${pendingClaimCount} reimbursement claim(s) are still pending - they are not part of this settlement.`,
      );
    if (bonusAuto) {
      warnings.push(
        `Statutory bonus of ${bonusAmount} was added (due ${statutoryBonusDue} for the year, ${statutoryBonusPaid} already paid). Confirm the bonus rate with your CA; mark the settlement as disqualified if the employee was dismissed for misconduct.`,
      );
    }
    if (gratuity.warning) warnings.push(gratuity.warning);
    if (gratuity.taxable > 0) {
      warnings.push(
        `Gratuity of ${gratuityAmount} is above its tax-exempt limit by ${gratuity.taxable}: that part is taxed with the final pay.`,
      );
    }
    if (receivableAmount > 0)
      warnings.push(
        `The recoveries are Rs ${Math.round(receivableAmount).toLocaleString('en-IN')} more than the payout, so the payout is 0 and that amount is recorded as due from the employee. Collect it from them directly and mark it received afterwards, or have an Admin waive it. It cannot be recovered from a new employer.`,
      );
    if (loanBalanceUnrecovered > 0)
      warnings.push(
        `Loan balance of ${loanBalanceUnrecovered} could not be recovered from this payout and stays open.`,
      );
    const grossForCap = payable - bonusAmount;
    if (
      grossForCap > 0 &&
      recoveriesAmount + noticePeriodRecovery + loanBalanceRecovered >
        grossForCap * 0.5
    ) {
      warnings.push(
        'Deductions are more than half of the amount payable. Check they are authorised (Code on Wages limits deductions from wages).',
      );
    }

    const data = {
      lastWorkingDay: dto.lastWorkingDay,
      pendingSalaryAmount,
      pendingSalaryBreakdown: pendingSalaryBreakdown
        ? (pendingSalaryBreakdown as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      leaveEncashmentAmount,
      leaveEncashmentExempt,
      leaveEncashmentDetail:
        leaveEncashmentDetail.length > 0
          ? (leaveEncashmentDetail as unknown as Prisma.InputJsonValue)
          : Prisma.JsonNull,
      bonusAmount,
      recoveriesAmount,
      loanBalanceRecovered,
      noticePeriodRecovery,
      noticePayAmount,
      statutoryBonusDue,
      statutoryBonusPaid,
      bonusAuto,
      bonusDisqualified,
      noticeShortfallDays: notice.shortfallDays,
      noticeRecoveryAuto:
        dto.noticePeriodRecovery === undefined && notice.recovery > 0,
      recoveriesReason:
        recoveriesAmount > 0 ? dto.recoveriesReason?.trim() : null,
      loanBalanceUnrecovered,
      adjustmentAmount,
      adjustmentReason:
        adjustmentAmount !== 0 ? dto.adjustmentReason?.trim() : null,
      gratuityAmount,
      gratuityTaxableAmount: gratuity.taxable,
      reimbursementAmount,
      netSettlementAmount,
      receivableAmount,
      receivableStatus:
        receivableAmount > 0 ? ReceivableStatus.DUE : ReceivableStatus.NONE,
      receivableNote: null,
      receivableClosedAt: null,
      receivableClosedById: null,
      calculatedById: opts.system ? null : actor.id,
      processedById: opts.system ? null : actor.id,
    };
    const pendingSalaryNote = monthAlreadyPaid
      ? `Pending salary is 0 — the ${month}/${year} salary was already covered by a regular payroll run.`
      : null;

    const existing = await this.scopedPrisma.settlement.findFirst({
      where: {
        employeeId: dto.employeeId,
        organizationId,
        status: SettlementStatus.DRAFT,
      },
    });
    if (existing) {
      await this.scopedPrisma.settlement.updateMany({
        where: { id: existing.id, organizationId },
        data,
      });
      await this.logSettlementCalculated(
        actor.id,
        organizationId,
        existing.id,
        data,
        dto.employeeId,
      );
      await this.linkToOpenCase(dto.employeeId, existing.id, lwdDate, organizationId);
      return {
        ...this.withGratuityPayout(
          await this.scopedPrisma.settlement.findFirstOrThrow({
            where: { id: existing.id, organizationId },
          }),
          await orgTimezoneOf(this.scopedPrisma, organizationId),
        ),
        pendingSalaryNote,
        warnings,
      };
    }
    let created;
    try {
      created = await this.scopedPrisma.settlement.create({
        data: { organizationId, employeeId: dto.employeeId, ...data },
      });
    } catch (err) {
      // A concurrent calculation created the employee's one draft between the check above and this write (the
      // database allows one DRAFT per employee): update that one instead of failing.
      if ((err as { code?: string }).code !== 'P2002') throw err;
      const winner = await this.scopedPrisma.settlement.findFirstOrThrow({
        where: {
          employeeId: dto.employeeId,
          organizationId,
          status: SettlementStatus.DRAFT,
        },
      });
      await this.scopedPrisma.settlement.updateMany({
        where: { id: winner.id, organizationId },
        data,
      });
      await this.linkToOpenCase(dto.employeeId, winner.id, lwdDate, organizationId);
      return {
        ...this.withGratuityPayout(
          await this.scopedPrisma.settlement.findFirstOrThrow({
            where: { id: winner.id, organizationId },
          }),
          await orgTimezoneOf(this.scopedPrisma, organizationId),
        ),
        pendingSalaryNote,
        warnings,
      };
    }
    await this.logSettlementCalculated(
      actor.id,
      organizationId,
      created.id,
      data,
      dto.employeeId,
    );
    await this.linkToOpenCase(dto.employeeId, created.id, lwdDate, organizationId);
    // FNF_INITIATED — only on the first calculate() for this employee (the
    // `existing` branch above is a re-preview of the same in-flight draft,
    // not a new initiation), so re-calculating doesn't spam the timeline.
    await this.timelineService.logEvent({
      organizationId,
      employeeId: dto.employeeId,
      eventKey: 'FNF_INITIATED',
      performedById: actor.id,
    });
    return { ...this.withGratuityPayout(created, await orgTimezoneOf(this.scopedPrisma, organizationId)), pendingSalaryNote, warnings };
  }

  // A settlement figured for the last working day of an exit that is under way is linked to that offboarding case by itself, so
  // HR never links it by hand (and a recalculation keeps the link). A case with a different last working day is left alone.
  private async linkToOpenCase(employeeId: string, settlementId: string, lwdDate: string, organizationId: string) {
    await this.scopedPrisma.offboardingCase.updateMany({
      where: {
        organizationId,
        employeeId,
        status: { in: ['INITIATED', 'IN_PROGRESS'] },
        lastWorkingDay: lwdDate,
        OR: [{ settlementId: null }, { settlementId: { not: settlementId } }],
      },
      data: { settlementId },
    });
  }

  // Gratuity for the exit. The GRATUITY statutory version in force on the last working day decides whether it is
  // paid at all (an org with no version falls back to the legacy payroll-settings flag - same source of truth as
  // monthly payroll), by which coverage / formula, and with which minimum service. What is exempt from tax is then
  // worked out by law from the coverage - not from the formula the company chose to pay by.
  private async computeGratuity(args: {
    dto: CalculateSettlementDto;
    employee: { joiningDate: Date; employeeType: string | null };
    organizationId: string;
    basicMonthly: number;
    daMonthly: number;
    serviceYears: number;
  }): Promise<{
    amount: number;
    exempt: number;
    taxable: number;
    warning: string | null;
  }> {
    const none = { amount: 0, exempt: 0, taxable: 0, warning: null };
    const { dto, employee, organizationId, basicMonthly, daMonthly } = args;
    const settings =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const { version } = await this.statutoryConfigService.getEffective(
      StatutoryModule.GRATUITY,
      dto.lastWorkingDay.slice(0, 10),
      organizationId,
    );
    const enabled = version ? version.isEnabled : settings.gratuityEnabled;
    // HR can pay gratuity in this settlement even when it is switched off in Statutory Compliance; every other rule still applies.
    const forcedOn = !enabled && dto.includeGratuity === true;
    if (!enabled && !forcedOn) return none;

    const cfg = (version?.config ?? {}) as {
      applyFiftyPercentRule?: boolean;
      coverage?: GratuityCoverage;
      payoutFormula?: GratuityPayoutFormula;
      minimumServiceYears?: number;
    };
    const coverage: GratuityCoverage =
      cfg.coverage === 'NOT_COVERED' ? 'NOT_COVERED' : 'COVERED';
    // A covered employer is held to the Act's formula and minimum however the config reads.
    const formula: GratuityPayoutFormula =
      coverage === 'COVERED' ? 'ACT' : (cfg.payoutFormula ?? 'HALF_MONTH');
    const minYears =
      coverage === 'COVERED' ? undefined : (cfg.minimumServiceYears ?? 5);

    // Last drawn Basic + Dearness Allowance (the wages used by monthly accrual), not Basic alone; where the Labour
    // Codes' 50% wages rule is on, at least half of the latest full regular payslip's gross.
    let lastDrawn = basicMonthly + daMonthly;
    // Plus the earnings the company switched on as "Gratuity wages".
    const counted = await this.scopedPrisma.salaryComponent.findMany({
      where: { organizationId, isActive: true, countsTowardsGratuityWages: true, code: { notIn: ['BASIC', 'DA'] } },
      select: { code: true },
    });
    for (const { code } of counted ?? []) {
      lastDrawn += await this.employeeSalaryComponentsService.getCurrentMonthlyValue(
        dto.employeeId,
        code,
        dto.lastWorkingDay,
        organizationId,
      );
    }
    if (cfg.applyFiftyPercentRule === true) {
      const latest = await this.lastFullMonthRun(dto.employeeId, dto.lastWorkingDay.slice(0, 10), organizationId);
      lastDrawn = Math.max(lastDrawn, (latest?.grossSalary ?? 0) * 0.5);
    }
    // Average Basic + DA of the last ten months - the wages a non-covered employer's exemption is figured on.
    let averageWages = basicMonthly + daMonthly;
    if (coverage === 'NOT_COVERED') {
      const recent = await this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId,
          employeeId: dto.employeeId,
          isFinalSettlement: false,
          runSequence: 0,
          status: { in: SETTLED_REGULAR_RUN_STATUSES },
        },
        orderBy: [{ year: 'desc' }, { month: 'desc' }],
        take: 10,
        select: { earnings: true },
      });
      const figures = recent
        .map((r) =>
          bonusMonthFromRun({
            ...r,
            month: 0,
            year: 0,
            attendanceSummary: null,
          }),
        )
        .map((m) => m.basicDaEarned)
        .filter((v) => v > 0);
      if (figures.length > 0)
        averageWages = figures.reduce((a, b) => a + b, 0) / figures.length;
    }

    const deceased = dto.deceased === true;
    const exemptFromMinimumService = dto.deathOrDisablement === true || deceased;
    const amount =
      formula === 'HALF_MONTH'
        ? calculateHalfMonthGratuity(averageWages, args.serviceYears, {
            minYears,
            exemptFromMinimumService,
          })
        : calculateGratuity(lastDrawn, args.serviceYears, {
            fixedTerm:
              coverage === 'COVERED' &&
              isFixedTermEmployeeType(employee.employeeType),
            exemptFromMinimumService,
            // The pro rata rule is the Code's, so it applies to a covered employer.
            deceased: coverage === 'COVERED' && deceased,
            minYears,
          });
    const exempt = gratuityTaxExemption({
      coverage,
      paid: amount,
      lastDrawnWages: lastDrawn,
      averageWages,
      yearsOfService: args.serviceYears,
    });

    // A non-covered setting on an establishment with ten or more people is probably wrong: the Act's formula and
    // minimum are then a legal floor, not a choice.
    let warning: string | null = null;
    if (coverage === 'NOT_COVERED') {
      const headcount = await this.scopedPrisma.user.count({
        where: { organizationId, isActive: true },
      });
      if (headcount >= GRATUITY_COVERAGE_HEADCOUNT) {
        warning = `Gratuity is set as "not covered by the Act" but the organization has ${headcount} active employees - an establishment with ${GRATUITY_COVERAGE_HEADCOUNT} or more is generally covered, and the Act's formula and 5-year minimum are then the legal floor. Confirm with your CA.`;
      }
    }
    if (forcedOn && amount > 0) {
      warning =
        'Gratuity is included at your request although it is switched off in Statutory Compliance. It will not be accrued in monthly payroll.';
    }
    return { amount, exempt, taxable: Math.max(0, amount - exempt), warning };
  }

  // The statutory bonus owed on exit: the BONUS module's rate on the months worked in the accounting year, less the
  // bonus the year's payroll already paid. Zero when the module is off. See final-bonus.ts.
  private async statutoryBonusOnExit(args: {
    employeeId: string;
    organizationId: string;
    lwdDate: string;
    month: number;
    year: number;
    calc: Awaited<ReturnType<PayrollService['calculatePayroll']>>;
    monthAlreadyPaid: boolean;
  }): Promise<{ due: number; alreadyPaid: number; payable: number }> {
    const { employeeId, organizationId, lwdDate, month, year, calc } = args;
    const settings =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const { version } = await this.statutoryConfigService.getEffective(
      StatutoryModule.BONUS,
      lwdDate,
      organizationId,
    );
    const enabled = version ? version.isEnabled : settings.bonusEnabled;
    if (!enabled) return { due: 0, alreadyPaid: 0, payable: 0 };
    const c = (version?.config ?? {}) as {
      rate?: number;
      eligibilityCeiling?: number;
      calculationCeiling?: number;
      minimumWage?: number;
    };
    const config = {
      rate: c.rate ?? 8.33,
      eligibilityCeiling: c.eligibilityCeiling ?? 21000,
      calculationCeiling: c.calculationCeiling ?? 7000,
      minimumWage: c.minimumWage,
    };
    const financialYear = getFinancialYear(
      month,
      year,
      settings.financialYearStartMonth,
    );
    const signedOff = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId,
        financialYear,
        isFinalSettlement: false,
        runSequence: 0,
        status: { in: SETTLED_REGULAR_RUN_STATUSES },
      },
      select: {
        month: true,
        year: true,
        earnings: true,
        attendanceSummary: true,
      },
    });
    const months = signedOff.map((r) => bonusMonthFromRun(r));
    // The LWD month, when no signed-off regular run covers it, comes from this settlement's own calculation.
    const hasLwdMonth = months.some(
      (m) => m.month === month && m.year === year,
    );
    if (!hasLwdMonth && !args.monthAlreadyPaid && calc.attendanceSummary) {
      months.push(
        bonusMonthFromRun({
          month,
          year,
          earnings: calc.earnings,
          attendanceSummary: calc.attendanceSummary,
        }),
      );
    }
    // Any bonus already put through the year's payroll counts - regular lines and supplementary runs, whether or not
    // locked yet (a draft is not counted) - so the same bonus is not paid twice.
    const bonusRuns = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId,
        financialYear,
        isFinalSettlement: false,
        status: { not: PayrollRunStatus.DRAFT },
      },
      select: { earnings: true },
    });
    const result = finalStatutoryBonus({
      months,
      config,
      alreadyPaid: bonusPaidIn(bonusRuns),
    });
    return {
      due: result.due,
      alreadyPaid: result.alreadyPaid,
      payable: result.payable,
    };
  }

  // Notice period figures for the exit. A resignation's notice is the employee's (their days, else the company
  // default) running from the day they gave it: days short of it are recovered at the daily rate. When the company
  // ends the employment it is the company that owes the notice: the shortfall is paid in lieu only if HR asks
  // (payNoticeInLieu). The daily rate is the last full month's gross over 30, falling back to basic + DA.
  // Average Basic + DA earned over the (up to) ten finalised regular months before the last working day's month - what
  // the leave-encashment exemption is capped on. `fallback` (the current monthly Basic + DA) when there is no history.
  private async averageBasicDaBefore(employeeId: string, lwdDate: string, fallback: number, organizationId: string): Promise<number> {
    const year = Number(lwdDate.slice(0, 4));
    const month = Number(lwdDate.slice(5, 7));
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId,
        isFinalSettlement: false,
        runSequence: 0,
        status: { in: SETTLED_REGULAR_RUN_STATUSES },
        OR: [{ year: { lt: year } }, { year, month: { lt: month } }],
      },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      take: LEAVE_EXEMPTION_AVERAGE_MONTHS,
      select: { earnings: true },
    });
    const figures = runs
      .map((r) => bonusMonthFromRun({ ...r, month: 0, year: 0, attendanceSummary: null }).basicDaEarned)
      .filter((v) => v > 0);
    return figures.length > 0 ? figures.reduce((a, b) => a + b, 0) / figures.length : fallback;
  }

  // The latest regular payslip from a month BEFORE the last working day's: the exit month's own run is cut short at the
  // last working day, so its gross is part of a month and would understate the daily rate for notice pay and the
  // gratuity wage floor. Falls back to the latest run of any month when there is none earlier.
  private async lastFullMonthRun(employeeId: string, lwdDate: string, organizationId: string) {
    const year = Number(lwdDate.slice(0, 4));
    const month = Number(lwdDate.slice(5, 7));
    const base = { organizationId, employeeId, isFinalSettlement: false, runSequence: 0 };
    const order = [{ year: 'desc' as const }, { month: 'desc' as const }];
    return (
      (await this.scopedPrisma.payrollRun.findFirst({
        where: { ...base, OR: [{ year: { lt: year } }, { year, month: { lt: month } }] },
        orderBy: order,
        select: { grossSalary: true },
      })) ??
      (await this.scopedPrisma.payrollRun.findFirst({ where: base, orderBy: order, select: { grossSalary: true } }))
    );
  }

  private async computeNotice(args: {
    dto: CalculateSettlementDto;
    organizationId: string;
    lwdDate: string;
    openCase: { createdAt: Date; exitStatus: string; id: string } | null;
    basicPlusDaMonthly: number;
  }): Promise<{ recovery: number; payAmount: number; shortfallDays: number }> {
    const none = { recovery: 0, payAmount: 0, shortfallDays: 0 };
    const { dto, organizationId, lwdDate, openCase } = args;
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { policies: true },
    });
    const defaultNotice = Number(
      (org?.policies as { defaultNoticeDays?: number } | null)
        ?.defaultNoticeDays ?? 0,
    );
    const resignation = await this.scopedPrisma.resignation.findFirst({
      where: {
        organizationId,
        employeeId: dto.employeeId,
        status: 'APPROVED',
      },
      orderBy: { decidedAt: 'desc' },
    });
    const noticeDays = resignation?.noticePeriodDays ?? defaultNotice;
    const startedOn = resignation
      ? resignation.submittedOn
      : openCase
        ? openCase.createdAt.toISOString().slice(0, 10)
        : null;
    const shortfallDays = noticeShortfallDays(noticeDays, startedOn, lwdDate);
    if (shortfallDays <= 0) return none;

    const lastRun = await this.lastFullMonthRun(dto.employeeId, lwdDate, organizationId);
    const monthly =
      lastRun && lastRun.grossSalary > 0
        ? lastRun.grossSalary
        : args.basicPlusDaMonthly;
    const amount = noticeRecoveryAmount(
      shortfallDays,
      dailyRateFromMonthly(monthly),
    );
    if (resignation) return { recovery: amount, payAmount: 0, shortfallDays };
    return {
      recovery: 0,
      payAmount: dto.payNoticeInLieu ? amount : 0,
      shortfallDays,
    };
  }

  // Whether a LOCKED/PAID regular payroll run already paid the LWD month.
  private async hasSettledRegularRun(
    employeeId: string,
    month: number,
    year: number,
    organizationId: string,
  ): Promise<boolean> {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: {
        organizationId,
        employeeId,
        month,
        year,
        isFinalSettlement: false,
        runSequence: 0,
        status: { in: SETTLED_REGULAR_RUN_STATUSES },
      },
      select: { id: true },
    });
    return !!run;
  }

  // A regular run for the LWD month that is calculated but not yet locked
  // hasn't paid anything, but may still be locked and paid — so neither
  // "the settlement pays this month's salary" nor "the regular run does" is
  // safe to assume. (Treating it as paid dropped the salary from the
  // settlement while the run, once locked, charged that month's EMI on top of
  // the settlement's full loan recovery.) A bare DRAFT row carries no figures
  // and is not counted, as before.
  private async assertNoOpenRegularRun(
    employeeId: string,
    month: number,
    year: number,
    organizationId: string,
  ): Promise<void> {
    const open = await this.scopedPrisma.payrollRun.findFirst({
      where: {
        organizationId,
        employeeId,
        month,
        year,
        isFinalSettlement: false,
        runSequence: 0,
        status: { in: OPEN_REGULAR_RUN_STATUSES },
      },
      select: { status: true },
    });
    if (open) {
      throw new BadRequestException(
        `The regular ${month}/${year} payroll run for this employee is ${open.status.toLowerCase()} but not locked — lock that run first (it then pays the ${month}/${year} salary up to the last working day), or delete it from Payroll, then calculate the settlement.`,
      );
    }
  }

  // Closes the amount the employee still owed after the settlement: RECOVERED once it was collected from them (outside
  // payroll), or WAIVED - which only an Admin can do. Both need a note, and both are recorded in the audit trail.
  async closeReceivable(
    id: string,
    outcome: 'RECOVERED' | 'WAIVED',
    note: string,
    actor: { id: string; role: Role },
    organizationId: string,
  ) {
    const settlement = await this.scopedPrisma.settlement.findFirst({
      where: { id, organizationId },
    });
    if (!settlement) throw new NotFoundException('Settlement not found.');
    if (settlement.receivableStatus !== ReceivableStatus.DUE) {
      throw new BadRequestException(
        'Nothing is due from the employee on this settlement.',
      );
    }
    if (outcome === 'WAIVED' && actor.role !== Role.ADMIN) {
      throw new ForbiddenException(
        'Only an Admin can waive an amount the employee owes.',
      );
    }
    if (note.trim().length < 5) {
      throw new BadRequestException(
        outcome === 'WAIVED'
          ? 'Say why the amount is being waived (at least 5 characters).'
          : 'Say how and when the amount was received (at least 5 characters).',
      );
    }
    const { count } = await this.scopedPrisma.settlement.updateMany({
      where: { id, organizationId, receivableStatus: ReceivableStatus.DUE },
      data: {
        receivableStatus: outcome,
        receivableNote: note.trim(),
        receivableClosedAt: new Date(),
        receivableClosedById: actor.id,
      },
    });
    if (count === 0) {
      throw new ConflictException('This amount was already closed.');
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action:
        outcome === 'WAIVED'
          ? 'SETTLEMENT_RECEIVABLE_WAIVED'
          : 'SETTLEMENT_RECEIVABLE_RECOVERED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: settlement.employeeId,
        amount: settlement.receivableAmount,
        note: note.trim(),
      },
    });
    return this.scopedPrisma.settlement.findFirstOrThrow({
      where: { id, organizationId },
    });
  }

  private async logSettlementCalculated(
    actorId: string,
    organizationId: string,
    settlementId: string,
    data: {
      lastWorkingDay: string;
      pendingSalaryAmount: number;
      gratuityAmount: number;
      loanBalanceRecovered: number;
      netSettlementAmount: number;
    },
    employeeId: string,
  ) {
    await this.auditLogService.log({
      actorId,
      action: 'SETTLEMENT_CALCULATED',
      module: 'PAYROLL',
      organizationId,
      targetId: settlementId,
      details: {
        employeeId,
        lastWorkingDay: data.lastWorkingDay,
        pendingSalaryAmount: data.pendingSalaryAmount,
        gratuityAmount: data.gratuityAmount,
        loanBalanceRecovered: data.loanBalanceRecovered,
        netSettlementAmount: data.netSettlementAmount,
      },
    });
  }

  private async sumApprovedReimbursements(
    db: Pick<ExtendedPrismaClient, 'reimbursement'>,
    employeeId: string,
    organizationId: string,
  ): Promise<number> {
    const agg = await db.reimbursement.aggregate({
      where: {
        organizationId,
        employeeId,
        status: ReimbursementStatus.APPROVED,
      },
      _sum: { amount: true },
    });
    // Rupees and paise: summing claims must not leave floating-point tails (2233.5688).
    return Math.round((agg._sum.amount ?? 0) * 100) / 100;
  }

  // Locks in the settlement: creates the linked PayrollRun (isFinalSettlement)
  // with a full earnings/deductions snapshot so the same universal payslip
  // renderer/PDF can be used, closes out any active loans (they've just been
  // fully recovered via the deduction line above). It does NOT deactivate the employee - that is the offboarding
  // completion step (see the note at the top of this file); until then regular payroll skips them (see
  // PayrollService.settledEmployees).
  async process(id: string, actor: Actor, organizationId: string) {
    const settlement = await this.scopedPrisma.settlement.findFirst({
      where: { id, organizationId },
    });
    if (!settlement) throw new NotFoundException('Settlement not found.');
    if (settlement.status !== SettlementStatus.DRAFT) {
      throw new BadRequestException(
        'Only a draft settlement can be processed.',
      );
    }
    // An early estimate (made when the resignation was approved) cannot be paid out before the last working day has passed.
    const orgTz = (await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } }))?.timezone ?? 'Asia/Kolkata';
    if (settlement.lastWorkingDay.slice(0, 10) > todayInOrgTz(orgTz)) {
      throw new BadRequestException(
        `The last working day (${dmyText(settlement.lastWorkingDay.slice(0, 10))}) has not come yet. This settlement is an estimate until then - recalculate it on or after that day, then process it.`,
      );
    }
    // Leave still waiting on a decision (an application or an encashment request) holds days this settlement is about
    // to pay out - settle those first so the same day is not paid, or taken, twice.
    const [pendingLeaves, openEncashments] = await Promise.all([
      this.scopedPrisma.leave.count({
        where: {
          organizationId,
          employeeId: settlement.employeeId,
          status: LeaveStatus.PENDING,
        },
      }),
      this.scopedPrisma.leaveEncashment.count({
        where: {
          organizationId,
          employeeId: settlement.employeeId,
          status: {
            in: [LeaveEncashmentStatus.PENDING, LeaveEncashmentStatus.APPROVED],
          },
        },
      }),
    ]);
    if (pendingLeaves > 0 || openEncashments > 0) {
      throw new BadRequestException(
        `This employee still has ${pendingLeaves} pending leave application(s) and ${openEncashments} leave encashment request(s) not yet paid. Decide or pay them first, then recalculate the settlement.`,
      );
    }
    // The figures were worked out under the leave policy of that day. If leave encashment has been switched off for the
    // company since, a draft that still pays leave out must be recalculated (it then pays none) rather than paid.
    const { allowLeaveEncashment } = await getOrgLeaveSwitches(
      this.scopedPrisma,
      organizationId,
    );
    if (!allowLeaveEncashment && settlement.leaveEncashmentAmount > 0) {
      throw new BadRequestException(
        `Leave encashment has been turned off for the organization since this settlement was calculated, but it still includes a leave encashment payout of Rs ${Math.round(settlement.leaveEncashmentAmount).toLocaleString('en-IN')}. Recalculate the settlement (it will then pay no leave) before processing it.`,
      );
    }
    // Maker-checker: whoever calculated the figures cannot also approve them for payment, unless they are an Admin
    // (the organization's top approver, who may be its only administrator).
    if (
      settlement.calculatedById &&
      settlement.calculatedById === actor.id &&
      actor.role !== Role.ADMIN
    ) {
      throw new ForbiddenException(
        'A settlement must be approved by someone other than the person who calculated it - ask another HR user or an Admin to process it.',
      );
    }
    // One final settlement per person: say so plainly rather than letting the database's unique key reject the second
    // payroll run with a generic "record already exists".
    const earlierFinal = await this.scopedPrisma.payrollRun.findFirst({
      where: {
        organizationId,
        employeeId: settlement.employeeId,
        isFinalSettlement: true,
      },
      select: { month: true, year: true },
    });
    if (earlierFinal) {
      throw new BadRequestException(
        `A final settlement has already been processed for this employee (${earlierFinal.month}/${earlierFinal.year}). Only one can exist.`,
      );
    }
    // Same guard payroll applies before LOCK (payroll.service.ts's
    // transitionMany): paying a negative amount isn't a meaningful
    // instruction to a bank/payroll processor. Recalculate the settlement
    // (e.g. reduce the recovered loan/notice amount, or resolve the
    // underlying loan) before it can be processed.
    if (settlement.netSettlementAmount < 0) {
      throw new BadRequestException(
        `The employee owes the company Rs ${Math.abs(Math.round(settlement.netSettlementAmount)).toLocaleString('en-IN')}: the recoveries (notice shortfall, loan balance, advances) are more than what is due to them. Nothing can be paid out, so this cannot be processed as it is. Either collect the amount outside payroll and reduce the recovery here (edit the recovery lines and recalculate), or waive part of it, and then process it again.`,
      );
    }

    const lwdStr = new Date(settlement.lastWorkingDay)
      .toISOString()
      .slice(0, 10);
    const month = Number(lwdStr.slice(5, 7));
    const year = Number(lwdStr.slice(0, 4));

    // The LWD month's regular run may have moved since calculate(): still
    // open -> can't tell who pays the salary yet; now locked/paid while this
    // draft still pays the salary -> it would be paid twice.
    await this.assertNoOpenRegularRun(
      settlement.employeeId,
      month,
      year,
      organizationId,
    );
    const regularRunSettled = await this.hasSettledRegularRun(
      settlement.employeeId,
      month,
      year,
      organizationId,
    );
    if (regularRunSettled && settlement.pendingSalaryAmount > 0) {
      throw new ConflictException(
        `The regular ${month}/${year} payroll run was locked after this settlement was calculated, so it already pays that salary — recalculate the settlement first.`,
      );
    }
    const salaryAlreadyPaid =
      settlement.pendingSalaryAmount === 0 && regularRunSettled;
    const storedBreakdown =
      settlement.pendingSalaryBreakdown as unknown as PendingSalaryBreakdown | null;
    const breakdown =
      settlement.pendingSalaryAmount > 0 || storedBreakdown?.extrasOnly
        ? storedBreakdown
        : null;
    // The pending salary goes onto the final payslip as the LWD month's real
    // lines (Basic, HRA, ..., PF/ESI/PT/TDS and the employer contributions)
    // when calculate() recorded them; a draft calculated before that fall back
    // to the single net PENDING_SALARY line it always had. Either way the
    // pending-salary portion nets to settlement.pendingSalaryAmount.
    const earnings: SettlementPayrollLine[] = [
      ...(breakdown && !breakdown.extrasOnly
        ? breakdown.earnings
        : [
            {
              code: 'PENDING_SALARY',
              name: salaryAlreadyPaid
                ? `Pending Salary (already paid in ${month}/${year} payroll)`
                : 'Pending Salary',
              amount: settlement.pendingSalaryAmount,
              taxable: true,
            },
          ]),
      // The exempt part (s.10(10AA)) is shown as its own non-taxable line so taxable gross and Form 16 are right.
      {
        code: 'LEAVE_ENCASHMENT',
        name: 'Leave Encashment',
        amount:
          settlement.leaveEncashmentAmount -
          (settlement.leaveEncashmentExempt ?? 0),
        taxable: true,
      },
      ...((settlement.leaveEncashmentExempt ?? 0) > 0
        ? [
            {
              code: 'LEAVE_ENCASHMENT_EXEMPT',
              name: 'Leave Encashment (exempt u/s 10(10AA))',
              amount: settlement.leaveEncashmentExempt ?? 0,
              taxable: false,
            },
          ]
        : []),
    ];
    if ((settlement.noticePayAmount ?? 0) > 0) {
      earnings.push({
        code: 'NOTICE_PAY',
        name: 'Notice Pay (in lieu of notice)',
        amount: settlement.noticePayAmount,
        taxable: true,
      });
    }
    if (settlement.bonusAmount > 0) {
      earnings.push({
        code: 'BONUS',
        name: 'Bonus',
        amount: settlement.bonusAmount,
        taxable: true,
      });
    }
    // Negative for a deduction, so taxable gross (and Form 16) come down with it.
    if ((settlement.adjustmentAmount ?? 0) !== 0) {
      earnings.push({
        code: 'ADJUSTMENT',
        name: 'Settlement Adjustment',
        amount: settlement.adjustmentAmount,
        taxable: true,
      });
    }
    if (settlement.reimbursementAmount > 0) {
      earnings.push({
        code: 'REIMBURSEMENT',
        name: 'Approved Reimbursements',
        amount: settlement.reimbursementAmount,
        taxable: false,
      });
    }
    if (settlement.gratuityAmount > 0) {
      const taxablePart = settlement.gratuityTaxableAmount ?? 0;
      earnings.push({
        code: 'GRATUITY',
        name: 'Gratuity',
        amount: settlement.gratuityAmount - taxablePart,
        taxable: false,
      });
      // Above the s.10(10) exemption the gratuity is salary income, shown as its own taxable line.
      if (taxablePart > 0) {
        earnings.push({
          code: 'GRATUITY_TAXABLE',
          name: 'Gratuity (above the tax-exempt limit)',
          amount: taxablePart,
          taxable: true,
        });
      }
    }

    const deductions: SettlementPayrollLine[] = [
      ...(breakdown?.deductions ?? []),
    ];
    const employerContributions = breakdown?.employerContributions ?? [];
    if (settlement.recoveriesAmount > 0) {
      deductions.push({
        code: 'RECOVERIES',
        name: 'Recoveries',
        amount: settlement.recoveriesAmount,
      });
    }
    if (settlement.loanBalanceRecovered > 0) {
      deductions.push({
        code: 'LOAN_RECOVERY',
        name: 'Loan Balance Recovery',
        amount: settlement.loanBalanceRecovered,
      });
    }
    if (settlement.noticePeriodRecovery > 0) {
      deductions.push({
        code: 'NOTICE_PERIOD_RECOVERY',
        name: 'Notice Period Recovery',
        amount: settlement.noticePeriodRecovery,
      });
    }

    const grossSalary = earnings.reduce((sum, e) => sum + e.amount, 0);
    const taxableGross = earnings
      .filter((e) => e.taxable !== false)
      .reduce((sum, e) => sum + e.amount, 0);
    const totalDeductions = deductions.reduce((sum, d) => sum + d.amount, 0);
    const totalEmployerContributions = employerContributions.reduce(
      (sum, e) => sum + e.amount,
      0,
    );
    const now = new Date();

    const result = await this.scopedPrisma.$transaction(async (tx) => {
      // Guarded status flip runs FIRST, re-asserting DRAFT in the `where`
      // (not just the separate check above, which ran outside any lock)
      // — only the caller that wins this compare-and-swap goes on to
      // create the PayrollRun below. Without this ordering, two
      // concurrent process() calls (double-click "Process", or a retried
      // request) could both pass the pre-transaction DRAFT check and both
      // create their own PayrollRun — a duplicate isFinalSettlement
      // payslip, i.e. the employee's settlement paid out twice.
      const { count } = await tx.settlement.updateMany({
        where: { id, organizationId, status: SettlementStatus.DRAFT },
        data: { status: SettlementStatus.PROCESSED, processedById: actor.id },
      });
      if (count === 0) {
        throw new ConflictException('This settlement was already processed.');
      }

      // The loan balance recovered was captured at calculate() time; a
      // regular run locked since then (charging an EMI) or a manual repayment
      // lowers it, and recovering the stale figure would take that EMI twice.
      // Re-read it here, inside the transaction that closes the loans.
      const activeLoans = await tx.loan.findMany({
        where: {
          employeeId: settlement.employeeId,
          organizationId,
          status: LoanStatus.ACTIVE,
        },
        select: { outstandingBalance: true },
      });
      const loanBalanceNow = activeLoans.reduce(
        (sum, loan) => sum + loan.outstandingBalance,
        0,
      );
      const loanExpected =
        settlement.loanBalanceRecovered +
        (settlement.loanBalanceUnrecovered ?? 0);
      if (Math.abs(loanBalanceNow - loanExpected) > 0.005) {
        throw new ConflictException(
          `Outstanding loan balance changed since this settlement was calculated (${loanExpected} then, ${loanBalanceNow} now) — recalculate it first.`,
        );
      }

      const joiner = await tx.user.findFirst({ where: { id: settlement.employeeId, organizationId }, select: { brandId: true } });
      const run = await tx.payrollRun.create({
        data: {
          organizationId,
          employeeId: settlement.employeeId,
          brandId: joiner?.brandId ?? null,
          month,
          year,
          isFinalSettlement: true,
          // Without it the settlement was invisible to every financial-year report (Form 16 summary, statutory
          // reports) — its income and TDS were silently missing from the year.
          financialYear: getFinancialYear(
            month,
            year,
            (await this.payrollSettingsService.getOrCreate(organizationId))
              .financialYearStartMonth,
          ),
          // Settlements go straight to APPROVED so they can be paid
          // promptly, same as the original release.
          status: PayrollRunStatus.APPROVED,
          earnings: earnings as unknown as Prisma.InputJsonValue,
          deductions: deductions as unknown as Prisma.InputJsonValue,
          employerContributions:
            employerContributions as unknown as Prisma.InputJsonValue,
          grossSalary,
          taxableGross,
          totalDeductions,
          totalEmployerContributions,
          ctcMonthly: grossSalary + totalEmployerContributions,
          ...(breakdown?.taxDetails
            ? { taxDetails: breakdown.taxDetails }
            : {}),
          netPay: settlement.netSettlementAmount,
          netPayInWords: amountInWords(settlement.netSettlementAmount),
          calculatedById: actor.id,
          calculatedAt: now,
          // The checker is the actor approving; the person who calculated it is recorded as the verifier.
          verifiedById: settlement.calculatedById ?? actor.id,
          verifiedAt: now,
          approvedById: actor.id,
          approvedAt: now,
          // The leaver has no publish step to wait for; it still shows only once locked or paid.
          publishedAt: now,
          publishedById: actor.id,
        },
      });

      await tx.settlement.updateMany({
        where: { id, organizationId },
        data: { payrollRunId: run.id },
      });
      // Approved reimbursements are paid out with this settlement. If the set changed since calculate(),
      // the figure baked into the payslip would be wrong — force a recalculation instead.
      const reimbursementNow = await this.sumApprovedReimbursements(
        tx,
        settlement.employeeId,
        organizationId,
      );
      if (reimbursementNow !== settlement.reimbursementAmount) {
        throw new ConflictException(
          'Approved reimbursements changed since this settlement was calculated — recalculate it first.',
        );
      }
      if (reimbursementNow > 0) {
        await tx.reimbursement.updateMany({
          where: {
            organizationId,
            employeeId: settlement.employeeId,
            status: ReimbursementStatus.APPROVED,
          },
          data: {
            status: ReimbursementStatus.PAID,
            paidDate: await orgToday(this.scopedPrisma, organizationId, now),
            paidById: actor.id,
            paymentMode: ReimbursementPaymentMode.TRANSFER,
            payrollRunId: run.id,
          },
        });
      }
      // What each loan stood at, so a reversal can reopen it exactly.
      const closing = await tx.loan.findMany({
        where: {
          employeeId: settlement.employeeId,
          organizationId,
          status: LoanStatus.ACTIVE,
        },
        select: { id: true, outstandingBalance: true },
      });
      // The recovered amount is applied to the loans oldest first; a loan not fully recovered (partial recovery)
      // stays active at what remains, the rest are closed.
      let toApply = settlement.loanBalanceRecovered;
      for (const loan of closing) {
        const applied = Math.min(loan.outstandingBalance, toApply);
        toApply -= applied;
        const remaining =
          Math.round((loan.outstandingBalance - applied) * 100) / 100;
        await tx.loan.updateMany({
          where: { id: loan.id, organizationId },
          data:
            remaining > 0
              ? { outstandingBalance: remaining }
              : { status: LoanStatus.CLOSED, outstandingBalance: 0 },
        });
      }
      // The encashed days leave the balance, so they can neither be paid again nor taken as leave.
      const encashedDetail = (settlement.leaveEncashmentDetail ?? []) as {
        leaveTypeId: string;
        year: number;
        days: number;
      }[];
      for (const d of encashedDetail) {
        const balanceRow = await this.leaveBalanceService.ensureBalanceRow(
          tx,
          settlement.employeeId,
          d.leaveTypeId,
          d.year,
          organizationId,
        );
        await tx.leaveBalance.updateMany({
          where: { id: balanceRow.id, organizationId },
          data: { encashed: { increment: d.days } },
        });
        await this.leaveBalanceService.recalculate(
          tx,
          balanceRow.id,
          organizationId,
        );
      }
      await tx.settlement.updateMany({
        where: { id, organizationId },
        data: {
          closedLoans: closing,
        },
      });

      return {
        settlement: await tx.settlement.findFirstOrThrow({
          where: { id, organizationId },
        }),
        payrollRun: run,
      };
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'SETTLEMENT_PROCESSED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: settlement.employeeId,
        payrollRunId: result.payrollRun.id,
        netSettlementAmount: settlement.netSettlementAmount,
        loanBalanceRecovered: settlement.loanBalanceRecovered,
      },
    });

    // Sent to the personal email on file, not the login email — by this
    // point the employee is deactivated and the login inbox (if it was
    // even a personal mailbox to begin with) may no longer be checked.
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: settlement.employeeId, organizationId },
    });
    if (employee) {
      const personalData = (employee.personalData ?? {}) as Record<
        string,
        unknown
      >;
      const personalEmail =
        typeof personalData.personalEmail === 'string' &&
        personalData.personalEmail
          ? personalData.personalEmail
          : employee.email;
      const title = 'Full & Final Settlement Processed';
      const message = `Your full & final settlement has been processed. Net settlement amount: ${settlement.netSettlementAmount} (${amountInWords(settlement.netSettlementAmount)}). Your payslip for this settlement will follow separately.`;
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        message,
        category: NotificationCategory.PAYROLL,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'SETTLEMENT_PROCESSED',
        {
          employeeName: employee.name,
          netSettlementAmount: String(settlement.netSettlementAmount),
          netSettlementAmountInWords: amountInWords(
            settlement.netSettlementAmount,
          ),
        },
        { subject: title, html: message },
      );
      // Fire-and-forget — the settlement has already been processed.
      void this.emailService.send({
        organizationId,
        allowInactive: true, // addressed to a leaver on purpose
        to: personalEmail,
        subject: rendered.subject,
        html: rendered.html,
      });
    }
    await this.timelineService.logEvent({
      organizationId,
      employeeId: settlement.employeeId,
      eventKey: 'FNF_COMPLETED',
      performedById: actor.id,
    });

    return result;
  }

  private assertUndoable(settlement: { loanBalanceRecovered: number; closedLoans: unknown }) {
    if (settlement.loanBalanceRecovered > 0 && !settlement.closedLoans) {
      throw new BadRequestException(
        'This settlement was processed before loan balances were recorded, so its loans cannot be reopened automatically - contact support.',
      );
    }
  }

  // Gives back what processing booked: the final payslip run is removed, reimbursements it paid go back to APPROVED,
  // closed loans are reopened at the balance they had and the encashed leave days return to the balance.
  private async undoProcessing(
    tx: Prisma.TransactionClient,
    settlement: { employeeId: string; payrollRunId: string | null; closedLoans: unknown; leaveEncashmentDetail: unknown },
    organizationId: string,
  ) {
    const closedLoans = settlement.closedLoans as
      { id: string; outstandingBalance: number }[] | null;
    const encashedDetail = (settlement.leaveEncashmentDetail ?? []) as {
      leaveTypeId: string;
      year: number;
      days: number;
    }[];
    const runId = settlement.payrollRunId;
      if (runId) {
        await tx.reimbursement.updateMany({
          where: { organizationId, payrollRunId: runId },
          data: {
            status: ReimbursementStatus.APPROVED,
            paidDate: null,
            paidById: null,
            paymentMode: null,
            payrollRunId: null,
          },
        });
        await tx.payrollRun.deleteMany({
          where: { id: runId, organizationId, isFinalSettlement: true },
        });
      }
      for (const loan of closedLoans ?? []) {
        await tx.loan.updateMany({
          where: { id: loan.id, organizationId },
          data: {
            status: LoanStatus.ACTIVE,
            outstandingBalance: loan.outstandingBalance,
          },
        });
      }
      for (const d of encashedDetail) {
        const balanceRow = await this.leaveBalanceService.ensureBalanceRow(
          tx,
          settlement.employeeId,
          d.leaveTypeId,
          d.year,
          organizationId,
        );
        await tx.leaveBalance.updateMany({
          where: { id: balanceRow.id, organizationId },
          data: { encashed: { decrement: d.days } },
        });
        await this.leaveBalanceService.recalculate(
          tx,
          balanceRow.id,
          organizationId,
        );
      }
  }

  /** The settlement with its payslip, for the audit copy; refuses one that cannot be deleted safely. */
  async prepareDelete(id: string, actor: Actor, organizationId: string) {
    const settlement = await this.scopedPrisma.settlement.findFirst({
      where: { id, organizationId },
    });
    if (!settlement) throw new NotFoundException('Settlement not found.');
    if (settlement.employeeId === actor.id) {
      throw new ForbiddenException('You cannot delete your own settlement.');
    }
    if (settlement.status !== SettlementStatus.DRAFT) this.assertUndoable(settlement);
    const payrollRun = settlement.payrollRunId
      ? await this.scopedPrisma.payrollRun.findFirst({ where: { id: settlement.payrollRunId, organizationId } })
      : null;
    return { settlement, payrollRun };
  }

  // Removes a settlement at any stage inside the caller's transaction. Money already paid out is not recovered.
  async deleteInTx(
    tx: Prisma.TransactionClient,
    settlement: { id: string; status: SettlementStatus; employeeId: string; payrollRunId: string | null; closedLoans: unknown; leaveEncashmentDetail: unknown },
    organizationId: string,
  ) {
    await tx.offboardingCase.updateMany({
      where: { organizationId, settlementId: settlement.id },
      data: { settlementId: null },
    });
    // The settlement goes first: it points at its payslip run, which cannot be removed while it does.
    const { count } = await tx.settlement.deleteMany({
      where: { id: settlement.id, organizationId, status: settlement.status },
    });
    if (count === 0) {
      throw new ConflictException('This settlement was already changed.');
    }
    if (settlement.status !== SettlementStatus.DRAFT) {
      await this.undoProcessing(tx, settlement, organizationId);
    }
  }

  // Admin delete of a processed or paid settlement (a draft has its own discard). A full copy stays in the audit log.
  async deleteRecorded(id: string, dto: DeleteRecordDto, actor: Actor, organizationId: string) {
    const found = await this.prepareDelete(id, actor, organizationId);
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: found.settlement.employeeId, organizationId },
      select: { employeeId: true },
    });
    assertConfirmedEmployee(dto.confirmEmployeeId, employee?.employeeId);
    const completedExit = await this.scopedPrisma.offboardingCase.findFirst({
      where: { organizationId, settlementId: id, status: 'COMPLETED' },
      select: { id: true },
    });
    if (completedExit) {
      throw new BadRequestException(
        "This settlement belongs to a completed exit. Delete the exit instead (Offboarding), which removes both.",
      );
    }
    await this.scopedPrisma.$transaction((tx) => this.deleteInTx(tx as unknown as Prisma.TransactionClient, found.settlement, organizationId));
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'SETTLEMENT_DELETED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: { reason: dto.reason, copy: JSON.parse(JSON.stringify(found)) },
    });
    return { id, deleted: true };
  }

  // Takes a PROCESSED (not yet paid) settlement back to DRAFT so it can be corrected and recalculated: the final
  // payslip run is removed, reimbursements it paid go back to APPROVED, closed loans are reopened at the balance
  // they had and the encashed leave days are returned to the balance. A PAID settlement, or one whose offboarding is
  // already completed (account closed), is not reversed - money has moved and the exit is final.
  async reverse(
    id: string,
    dto: ReverseSettlementDto,
    actor: Actor,
    organizationId: string,
  ) {
    const settlement = await this.scopedPrisma.settlement.findFirst({
      where: { id, organizationId },
    });
    if (!settlement) throw new NotFoundException('Settlement not found.');
    if (settlement.status === SettlementStatus.PAID) {
      throw new BadRequestException(
        'This settlement has already been paid and cannot be reversed - record a correction through a supplementary payment or recovery.',
      );
    }
    if (settlement.status !== SettlementStatus.PROCESSED) {
      throw new BadRequestException(
        'Only a processed settlement can be reversed.',
      );
    }
    const completedExit = await this.scopedPrisma.offboardingCase.findFirst({
      where: {
        organizationId,
        employeeId: settlement.employeeId,
        status: 'COMPLETED',
      },
      select: { id: true },
    });
    if (completedExit) {
      throw new BadRequestException(
        "The employee's exit has been completed, so the settlement can no longer be reversed.",
      );
    }
    this.assertUndoable(settlement);
    const runId = settlement.payrollRunId;

    await this.scopedPrisma.$transaction(async (tx) => {
      const { count } = await tx.settlement.updateMany({
        where: { id, organizationId, status: SettlementStatus.PROCESSED },
        data: {
          status: SettlementStatus.DRAFT,
          payrollRunId: null,
          closedLoans: Prisma.JsonNull,
          reversedAt: new Date(),
          reversedById: actor.id,
          reversalReason: dto.reason,
        },
      });
      if (count === 0) {
        throw new ConflictException('This settlement was already changed.');
      }
      await this.undoProcessing(tx, settlement, organizationId);
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'SETTLEMENT_REVERSED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: settlement.employeeId,
        reason: dto.reason,
        payrollRunId: runId,
        netSettlementAmount: settlement.netSettlementAmount,
      },
    });
    return this.withGratuityPayout(
      await this.scopedPrisma.settlement.findFirstOrThrow({
        where: { id, organizationId },
      }),
      await orgTimezoneOf(this.scopedPrisma, organizationId),
    );
  }

  // Throws away a DRAFT - a preview calculated for the wrong employee or date. A draft has booked nothing (no payroll
  // run, loans, claims or leave touched), so it is deleted outright; an exit case it was linked to is unlinked first.
  // Processed and paid settlements are never deleted - reverse a processed one instead.
  async discardDraft(id: string, actor: Actor, organizationId: string) {
    const settlement = await this.scopedPrisma.settlement.findFirst({
      where: { id, organizationId },
    });
    if (!settlement) throw new NotFoundException('Settlement not found.');
    if (settlement.status !== SettlementStatus.DRAFT) {
      throw new BadRequestException(
        'Only a draft settlement can be discarded - reverse a processed settlement instead.',
      );
    }
    await this.scopedPrisma.$transaction(async (tx) => {
      await tx.offboardingCase.updateMany({
        where: { organizationId, settlementId: id },
        data: { settlementId: null },
      });
      const { count } = await tx.settlement.deleteMany({
        where: { id, organizationId, status: SettlementStatus.DRAFT },
      });
      if (count === 0) {
        throw new ConflictException('This settlement was already changed.');
      }
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'SETTLEMENT_DISCARDED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: settlement.employeeId,
        lastWorkingDay: settlement.lastWorkingDay,
        netSettlementAmount: settlement.netSettlementAmount,
      },
    });
    return { id, discarded: true };
  }

  async markPaid(
    id: string,
    actor: Actor,
    organizationId: string,
    dto: MarkSettlementPaidDto = {},
  ) {
    const settlement = await this.scopedPrisma.settlement.findFirst({
      where: { id, organizationId },
    });
    if (!settlement || settlement.status !== SettlementStatus.PROCESSED) {
      throw new BadRequestException(
        'Settlement must be processed before it can be marked paid.',
      );
    }
    // The date money actually moved: given, else today. Never a future date, never before the last working day.
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    const paidOnStr = dto.paidOn ?? today;
    if (paidOnStr > today) {
      throw new BadRequestException(
        'The payment date cannot be in the future.',
      );
    }
    if (paidOnStr < settlement.lastWorkingDay.slice(0, 10)) {
      throw new BadRequestException(
        'The payment date cannot be before the last working day.',
      );
    }
    const paidAt = new Date(`${paidOnStr}T12:00:00.000Z`);

    const paid = await this.scopedPrisma.$transaction(async (tx) => {
      // Re-asserts PROCESSED in the `where` — a second concurrent
      // markPaid() call (double-click) would otherwise still pass the
      // pre-transaction check and silently overwrite the payment record.
      const { count } = await tx.settlement.updateMany({
        where: { id, organizationId, status: SettlementStatus.PROCESSED },
        data: {
          status: SettlementStatus.PAID,
          paidAt,
          paidById: actor.id,
          paymentMode: dto.paymentMode ?? null,
          paymentReference: dto.paymentReference?.trim() || null,
        },
      });
      if (count === 0) {
        throw new ConflictException('This settlement was already paid.');
      }
      if (settlement.payrollRunId) {
        await tx.payrollRun.updateMany({
          where: { id: settlement.payrollRunId, organizationId },
          data: {
            status: PayrollRunStatus.PAID,
            paidById: actor.id,
            paidAt,
          },
        });
      }
      return this.withGratuityPayout(
        await tx.settlement.findFirstOrThrow({ where: { id, organizationId } }),
        await orgTimezoneOf(this.scopedPrisma, organizationId),
      );
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'SETTLEMENT_PAID',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: settlement.employeeId,
        payrollRunId: settlement.payrollRunId,
        netSettlementAmount: settlement.netSettlementAmount,
        paidOn: paidOnStr,
        paymentMode: dto.paymentMode ?? null,
        paymentReference: dto.paymentReference ?? null,
      },
    });
    // The payout has gone out: send the final payslip / settlement statement (PDF) to the employee. Their company
    // mailbox is closed at exit, so it goes to the personal address; best-effort - a mail problem never undoes a
    // payment record.
    void this.sendFinalDocuments(
      settlement,
      organizationId,
      paidOnStr,
      actor.id,
    );
    return paid;
  }

  private async sendFinalDocuments(
    settlement: {
      id: string;
      employeeId: string;
      payrollRunId: string | null;
      netSettlementAmount: number;
      lastWorkingDay: string;
    },
    organizationId: string,
    paidOn: string,
    actorId: string,
  ): Promise<void> {
    try {
      if (!settlement.payrollRunId) return;
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: settlement.employeeId, organizationId },
        select: { id: true, name: true, email: true, personalData: true },
      });
      if (!employee) return;
      const to = personalEmailOf(employee.personalData) ?? employee.email;
      const { buffer, filename } =
        await this.payslipPdfService.buildPayslipPdfBuffer(
          settlement.payrollRunId,
          organizationId,
        );
      const title = 'Your Full & Final Settlement statement';
      const message = `Hi ${escapeHtml(employee.name)},<br/><br/>Your full &amp; final settlement of ${settlement.netSettlementAmount} (${escapeHtml(amountInWords(settlement.netSettlementAmount))}) was paid on ${escapeHtml(paidOn)}. Your settlement statement and final payslip are attached to this email - please keep them for your records.`;
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'SETTLEMENT_PAID',
        {
          employeeName: employee.name,
          netSettlementAmount: String(settlement.netSettlementAmount),
          paidOn,
        },
        { subject: title, html: message },
      );
      await this.emailService.send({
        organizationId,
        allowInactive: true, // addressed to a leaver on purpose
        to,
        subject: rendered.subject,
        html: rendered.html,
        attachments: [{ filename, content: buffer }],
      });
      await this.auditLogService.log({
        actorId,
        action: 'SETTLEMENT_DOCUMENTS_EMAILED',
        module: 'PAYROLL',
        organizationId,
        targetId: settlement.id,
        details: {
          employeeId: employee.id,
          toPersonalEmail: to !== employee.email,
        },
      });
    } catch {
      // best-effort: the settlement is already marked paid.
    }
  }
}
