// Purpose: End-to-end leave lifecycle — apply, edit, single/two-level review, cancel — and its balance and
// attendance side effects.
// Responsibilities: Owns rule validation (via leave-rules/leave-balance-check), the pending/availed balance
// hold-and-release dance (createLeaveInternal/releaseHold), and orchestrates AttendanceService
// (write/revert attendance for approved leave), CompOffService (consume/release for COMPOFF-type leave),
// and ApprovalDelegationService (stand-in reviewer support) — none of those own their own side of this flow.
// Important: review() implements a two-level workflow where a MANAGER's approval on a 2-level leave type
// only records level-1 sign-off (status stays PENDING); only ADMIN/HR can give final approval. releaseHold()
// is the single place that reverses whatever a leave's current status implied, shared by update() and cancel().
import { trackProgress } from '../common/bulk-progress';
import { enumerateDateStrings, isWeeklyOff } from '../attendance/attendance-shift-config';
import { round2 } from '../common/round';
import { recalcClosing } from '../leave-balances/leave-balance-math';
import { managerIdsOf } from '../common/managers';
import { compOffOn, keepModuleEnabled } from '../module-access/module-gate';
import { EMPLOYEE_RELATION_ORDER_BY } from '../common/employee-order';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  AllocationType,
  HalfDaySession,
  Leave,
  LeaveStatus,
  LeaveType,
  NotificationCategory,
  OffboardingStatus,
  PayrollRunStatus,
  Prisma,
  Role,
  User,
} from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { LeaveAccrualService } from '../leave-balances/leave-accrual.service';
import { LeaveBalanceService } from '../leave-balances/leave-balance.service';
import { isEligible } from '../leave-balances/leave-eligibility';
import { LEAVE_TYPE_CODES } from '../common/reserved-codes';
import { CompOffService } from '../comp-offs/comp-off.service';
import { AttendanceService } from '../attendance/attendance.service';
import { PreviewLeaveDaysQueryDto } from './dto/preview-leave-days-query.dto';
import { ApplyLeaveDto } from './dto/apply-leave.dto';
import { ManualLeaveDto } from './dto/manual-leave.dto';
import { isWorkedByPerson } from '../attendance/attendance.service';
import { ImportLeavesDto } from './dto/import-leaves.dto';
import { isValidCalendarDateString } from '../common/is-valid-calendar-date.validator';
import { UpdateLeaveDto } from './dto/update-leave.dto';
import { ReviewLeaveDto } from './dto/review-leave.dto';
import { ListLeavesQueryDto } from './dto/list-leaves-query.dto';
import { TeamCalendarQueryDto } from './dto/team-calendar-query.dto';
import {
  checkLeaveRules,
  checkPolicyLimits,
  addDaysStr,
  applicationDocumentRule,
  chargedDatesInclusive,
  chargedKindsOf,
  countChargedDaysInclusive,
  effectiveLeaveRules,
  rangesOverlap,
  rejectedLeaveDates,
  sandwichGapDays,
  splitDaysByYear,
  LeaveRules,
} from './leave-rules';
import { readStoredFile } from '../files/file-storage.config';
import { signFileToken } from '../files/file-token';
import {
  negativeBalanceRuleFor,
  splitForLossOfPay,
} from './negative-leave-balance';
import {
  getOrgLeaveSwitches,
  readOrgLeaveSwitches,
} from '../organizations/org-leave-switches';
import { getLeaveYearConfig } from '../leave-balances/leave-year-config';
import {
  currentLeaveYear,
  LeaveYearConfig,
  leaveYearBounds,
  leaveYearLabel,
  leaveYearOf,
} from '../leave-balances/leave-year';
import {
    resolveShiftConfigFor,
  OrganizationAttendancePrefs
} from '../attendance/attendance-shift-config';
import { checkAffordability } from './leave-balance-check';
import { paginate, skip } from '../common/pagination';
import {
  assertManagerDeptScope,
  assertManagerScopeOrDelegate,
  deptScopedEmployeeIds,
  isScopedReviewer,
  reviewerScope,
} from '../common/dept-scope';
import { ApprovalDelegationService } from '../approval-delegation/approval-delegation.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import {
  formatDateDisplay,
  resolveOrgDateTimeFormat,
  dmyText,
} from '../payroll/format-date';
import { dateStrInOrgTz, todayInOrgTz } from '../common/org-date';
import { isLeaveFrozen, leaveFreezeDayOf, leaveFrozenMessage } from './leave-freeze';
import { leaveCancelAfterApprovalDaysOf, leaveCancelWindowDaysOf, ownerCancelOptions, adminCanCancelOthers, leaveTaken, ownerCanCancel, cancelReasonRequired } from './leave-cancel-rules';
import {
  DecideLeaveCancelDto,
  RequestLeaveCancelDto,
} from './dto/leave-cancel-request.dto';
import {
  assertPayrollMonthsUnlocked,
  monthsBetween,
  markPayrollInputsChanged,
} from '../payroll/payroll-period-guard';
import { orgToday } from '../common/org-today';

type Actor = Omit<User, 'password'>;

// The balance-changing actions LeaveTypesService writes (older accrual entries stay on record) — same fixed list the
// original release's getCreditHistory filtered on.
const CREDIT_HISTORY_ACTIONS = [
  'LEAVE_ACCRUAL_RUN',
  'LEAVE_ACCRUAL_REPAIRED',
  'LEAVE_BALANCES_RECALCULATED',
  'LEAVE_TYPE_POLICY_CHANGED',
  'LEAVE_CARRYFORWARD_RUN',
  'LEAVE_BALANCE_ADJUSTED',
];

// The original release's LEAVE_APPROVE_ROLES / LEAVE_VIEW_ROLES both collapse to this
// set — see the Batch 4b plan's role-mapping note.
const APPROVE_ROLES: Role[] = [Role.ADMIN, Role.HR, Role.MANAGER];
// The original release's LEAVE_CONFIG_ROLES — HR override for cancellation.
const CANCEL_OVERRIDE_ROLES: Role[] = [Role.ADMIN, Role.HR];

// The company's two limits on an employee cancelling their own approved leave directly (Policies).
const cancelPolicyOf = (policies: unknown) => {
  const p = (policies ?? {}) as { leaveCancelWindowDays?: unknown; leaveCancelAfterApprovalDays?: unknown };
  return {
    windowDays: leaveCancelWindowDaysOf(p.leaveCancelWindowDays),
    afterApprovalDays: leaveCancelAfterApprovalDaysOf(p.leaveCancelAfterApprovalDays),
  };
};
const approvedOnOf = (leave: { reviewedAt?: Date | null }, tz: string): string | null =>
  leave.reviewedAt ? dateStrInOrgTz(tz, leave.reviewedAt) : null;

function deriveLeaveYear(startDate: string, cfg: LeaveYearConfig): number {
  return leaveYearOf(startDate, cfg);
}

// The balance years a leave is charged to and how many days each: the split recorded when it was applied, or all of
// totalDays on its start year for a leave inside one year (and for every leave applied before the split existed).
function yearPartsOf(
  leave: {
    startDate: string;
    totalDays: number;
    yearSplit?: unknown;
  },
  cfg: LeaveYearConfig,
): { year: number; days: number }[] {
  const split = leave.yearSplit as { year: number; days: number }[] | null;
  if (Array.isArray(split) && split.length > 0) return split;
  return [
    { year: deriveLeaveYear(leave.startDate, cfg), days: leave.totalDays },
  ];
}

// Every distinct (month, year) a leave's date range touches, as
// PayrollRun-style `{ month, year }` filters — used by cancel()'s
// payroll-lock check so a leave spanning a month boundary is checked
// against every PayrollRun it could actually affect, not just the one its
// startDate happens to fall in.
function monthsInRange(
  startDate: string,
  endDate: string,
): { month: number; year: number }[] {
  const months: { month: number; year: number }[] = [];
  let year = Number(startDate.slice(0, 4));
  let month = Number(startDate.slice(5, 7));
  const endYear = Number(endDate.slice(0, 4));
  const endMonth = Number(endDate.slice(5, 7));
  while (year < endYear || (year === endYear && month <= endMonth)) {
    months.push({ month, year });
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}

export interface ImportLeaveRowResult {
  row: number;
  employeeId: string;
  employeeName?: string;
  leaveType: string;
  startDate: string;
  endDate: string;
  status: 'OK' | 'IMPORTED' | 'ERROR';
  totalDays?: number;
  message?: string;
}

export interface ImportLeavesResult {
  dryRun: boolean;
  total: number;
  ok: number;
  imported: number;
  failed: number;
  rows: ImportLeaveRowResult[];
}

// Options for recording past leave on an employee's behalf (the leave import).
interface ImportOptions {
  importing: true;
  dryRun?: boolean;
  extraRanges?: {
    start: string;
    end: string;
    isHalfDay: boolean;
    halfDaySession: HalfDaySession | null;
  }[];
  virtualDays?: Map<string, number>;
}

// The leave type's own rules about HOW and WHEN to apply (notice, backdating, duration limits, gaps, holiday
// restrictions) govern an employee's application, not migrated history. What stays is what decides how many days a
// leave costs (the type's sandwich rule and weekly offs / holidays) and the always-on checks (dates in order, no overlap,
// a half day is a single day).
function relaxedForImport(rules: LeaveRules): LeaveRules {
  return {
    ...rules,
    minDurationDays: 0,
    maxDurationDays: null,
    noticePeriodDays: 0,
    allowBackdated: true,
    maxBackdateDays: 36500,
    allowFutureDated: true,
    maxAdvanceDays: null,
    allowHalfDay: true,
    restrictPrefixSuffixHoliday: false,
    maxConsecutiveDays: null,
    minGapBetweenRequestsDays: 0,
  };
}

const NO_GRANT_MESSAGE =
  'No leave has been granted for this leave type, or the granted days are used up. HR grants it for a qualifying event.';

const INSUFFICIENT_BALANCE_MESSAGE =
  'Insufficient leave balance. For the extra days, apply for Leave Without Pay (pay is deducted for those days).';

function isCompOffType(leaveType: LeaveType): boolean {
  return leaveType.code === LEAVE_TYPE_CODES.COMPOFF;
}

// True for any leave type with no balance ledger to check/debit at all —
// UNLIMITED types (e.g. LWP), and NONE-allocation types other than
// COMPOFF (e.g. SPL, which is HR-discretionary and has no ledger of its
// own, unlike COMPOFF which is backed by the separate CompOff table).
// isCompOffType() must be checked first by callers — COMPOFF itself is
// also AllocationType.NONE but is handled by the comp-off ledger instead.
function isUnbalancedType(leaveType: LeaveType): boolean {
  return (
    leaveType.allocationType === AllocationType.UNLIMITED ||
    leaveType.allocationType === AllocationType.NONE
  );
}

// A leave's supporting document is stored as a durable key; every response that shows one carries a fresh signed link
// instead, so the approvals table can open it (a bare key is not something a browser can open).
function withSignedAttachment<T extends { organizationId: string; attachmentUrl?: string | null }>(leave: T): T {
  const key = leave.attachmentUrl;
  if (!key || /^https?:\/\//i.test(key) || key.startsWith('/')) return leave;
  return { ...leave, attachmentUrl: `/files/${signFileToken(leave.organizationId, key)}` };
}

@Injectable()
export class LeavesService {
  private readonly logger = new Logger(LeavesService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly leaveBalanceService: LeaveBalanceService,
    private readonly leaveAccrualService: LeaveAccrualService,
    private readonly compOffService: CompOffService,
    private readonly attendanceService: AttendanceService,
    private readonly delegationService: ApprovalDelegationService,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly auditLogService: AuditLogService,
    private readonly emailTemplatesService: EmailTemplatesService,
  ) {}

  // Leave Freeze (Policies > leaveFreezeDay): once the cut-off day has passed, leave dated in the month before is closed
  // to everyone except Admin and HR, so payroll reads figures that no longer move.
  private async assertLeaveNotFrozen(actor: Actor, organizationId: string, ...startDates: (string | undefined | null)[]) {
    if (actor.role === Role.ADMIN || actor.role === Role.HR) return;
    const dates = startDates.filter((d): d is string => !!d);
    if (dates.length === 0) return;
    const org = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true, policies: true } });
    const freezeDay = leaveFreezeDayOf((org?.policies as { leaveFreezeDay?: unknown } | null)?.leaveFreezeDay);
    if (freezeDay === null) return;
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    const frozen = dates.find((d) => isLeaveFrozen(d, today, freezeDay));
    if (frozen) throw new BadRequestException(leaveFrozenMessage(frozen));
  }

  async apply(dto: ApplyLeaveDto, actor: Actor, organizationId: string) {
    await this.assertLeaveNotFrozen(actor, organizationId, dto.startDate);
    await this.assertDatesCanTakeEffect(dto, actor, organizationId);
    const lossOfPay = await this.planLossOfPaySplit(dto, actor, organizationId);
    if (!lossOfPay) return this.createLeaveInternal(dto, actor, organizationId);
    return this.applyWithLossOfPay(dto, actor, organizationId, lossOfPay);
  }

  // A leave cannot be dated more than a year ahead (a typo such as 2035 would otherwise become a request).
  private async assertNotTooFarAhead(startDate: string, endDate: string, organizationId: string) {
    const limit = new Date(`${await orgToday(this.scopedPrisma, organizationId)}T00:00:00Z`);
    limit.setUTCFullYear(limit.getUTCFullYear() + 1);
    const limitYmd = limit.toISOString().slice(0, 10);
    if (startDate > limitYmd || endDate > limitYmd) {
      throw new BadRequestException(
        'Leave can be applied up to one year ahead. Check the dates.',
      );
    }
  }

  private async assertDatesCanTakeEffect(dto: ApplyLeaveDto, actor: Actor, organizationId: string) {
    if (!dto.startDate || !dto.endDate) return;
    await this.assertNotTooFarAhead(dto.startDate, dto.endDate, organizationId);
    // A leave for a month whose payroll is already locked/paid could never take effect in that payslip.
    await assertPayrollMonthsUnlocked(
      this.scopedPrisma,
      organizationId,
      actor.id,
      monthsBetween(dto.startDate, dto.endDate),
      'leave',
      { startDate: dto.startDate, endDate: dto.endDate },
    );
  }

  // Company switch Allow Negative Leave Balance, mode "Mark as Loss of Pay": when the request needs more days than the
  // balance has, the part the balance covers stays on the leave type and the days beyond it become a Loss of Pay leave
  // (pay deducted by payroll like any other Leave Without Pay). Returns null when none of that applies - the switch is
  // off or in another mode, the type has no balance, the request fits, spans two leave years, or the organization has no
  // active Leave Without Pay type - and the request then goes through the normal path (and the normal balance message).
  private async planLossOfPaySplit(
    dto: ApplyLeaveDto,
    actor: Actor,
    organizationId: string,
  ) {
    if (!dto.startDate || !dto.endDate || dto.endDate < dto.startDate) {
      return null;
    }
    const switches = await getOrgLeaveSwitches(
      this.scopedPrisma,
      organizationId,
    );
    if (
      !switches.allowNegativeLeaveBalance ||
      switches.negativeLeaveBalanceMode !== 'MARK_AS_LOP'
    ) {
      return null;
    }
    const leaveType = await this.scopedPrisma.leaveType.findFirst({
      where: { id: dto.leaveType, organizationId, isActive: true },
    });
    if (
      !leaveType ||
      isCompOffType(leaveType) ||
      isUnbalancedType(leaveType) ||
      leaveType.allocationType === AllocationType.EVENT_BASED
    ) {
      return null;
    }
    const lwpType = await this.scopedPrisma.leaveType.findFirst({
      where: {
        organizationId,
        code: 'LWP',
        isActive: true,
        id: { not: leaveType.id },
      },
    });
    if (!lwpType) return null;
    const [holidays, org, dept] = await Promise.all([
      this.holidaysFor(actor, organizationId),
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
      }),
      actor.departmentId
        ? this.scopedPrisma.department.findFirst({
            where: { id: actor.departmentId, organizationId },
          })
        : Promise.resolve(null),
    ]);
    const leaveYearCfg: LeaveYearConfig = {
      startMonth: org?.leaveYearStartMonth ?? 1,
      anchorYear: org?.leaveYearAnchorYear ?? null,
    };
    const year = leaveYearOf(dto.startDate, leaveYearCfg);
    if (leaveYearOf(dto.endDate, leaveYearCfg) !== year) return null;
    const { weeklyOffs } = resolveShiftConfigFor(
      dept,
      actor,
      org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
    );
    const rules = effectiveLeaveRules(
      leaveType.rules as unknown as LeaveRules,
      leaveType,
    );
    const holidayDates = new Set(holidays.map((h) => h.date));
    const kinds = chargedKindsOf(rules);
    const isHalfDay = dto.isHalfDay ?? false;
    const totalDays = isHalfDay
      ? 0.5
      : countChargedDaysInclusive(
          dto.startDate,
          dto.endDate,
          holidayDates,
          weeklyOffs,
          kinds,
        );
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    const available = await this.scopedPrisma.$transaction(async (tx) => {
      const row = await this.leaveBalanceService.ensureBalanceRow(
        tx,
        actor.id,
        leaveType.id,
        year,
        organizationId,
      );
      const forfeited = (
        await this.leaveBalanceService.forfeitedCarryIn(
          tx,
          [row],
          organizationId,
          today,
        )
      ).get(row.id);
      return checkAffordability(
        row,
        { allowed: false, maxNegativeDays: 0 },
        0,
        today,
        forfeited ?? 0,
      ).available;
    });
    const split = splitForLossOfPay({
      startDate: dto.startDate,
      endDate: dto.endDate,
      isHalfDay,
      totalDays,
      available,
      kinds,
      holidayDates,
      weeklyOffs,
    });
    if (split.lopDays <= 0 || !split.lopStart) return null;
    return { leaveType, lwpType, split };
  }

  private async applyWithLossOfPay(
    dto: ApplyLeaveDto,
    actor: Actor,
    organizationId: string,
    plan: NonNullable<Awaited<ReturnType<LeavesService['planLossOfPaySplit']>>>,
  ) {
    const { leaveType, lwpType, split } = plan;
    const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
    const note = `Loss of Pay: ${days(split.lopDays)} over the ${leaveType.name} balance, applied together with the same request.`;
    // The part the balance covers is created first, as an ordinary application.
    const covered = split.coveredEnd
      ? await this.createLeaveInternal(
          { ...dto, endDate: split.coveredEnd },
          actor,
          organizationId,
        )
      : null;
    let lossOfPay: Leave;
    try {
      lossOfPay = await this.createLeaveInternal(
        {
          ...dto,
          leaveType: lwpType.id,
          startDate: split.lopStart as string,
          remarks: dto.remarks ? `${note} ${dto.remarks}` : note,
        },
        actor,
        organizationId,
      );
    } catch (err) {
      // Never leave half a request behind.
      if (covered) {
        await this.cancel(covered.id, actor, organizationId).catch(
          () => undefined,
        );
      }
      throw err;
    }
    return {
      ...(covered ?? lossOfPay),
      lossOfPayLeave: covered ? lossOfPay : null,
      convertedToLossOfPay: !covered,
      lossOfPayDays: split.lopDays,
      lossOfPayNotice: covered
        ? `${days(split.coveredDays)} applied as ${leaveType.name}; the other ${days(split.lopDays)} as Loss of Pay (pay is deducted for those).`
        : `You have no ${leaveType.name} balance left, so ${days(split.lopDays)} applied as Loss of Pay (pay is deducted for those).`,
    };
  }

  // History of periodic accrual/carry-forward runs, for Admin and HR —
  // mirrors the original release's getCreditHistory, sourced from the audit log
  // rather than a dedicated table since these are infrequent admin actions.
  async getCreditHistory(organizationId: string) {
    const logs = await this.scopedPrisma.auditLog.findMany({
      where: {
        organizationId,
        module: 'LEAVE',
        action: { in: CREDIT_HISTORY_ACTIONS },
      },
      include: {
        actor: {
          select: { id: true, name: true, employeeId: true, role: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return { history: logs.map(({ ipAddress, requestId, ...log }) => log) };
  }

  async findAll(
    query: ListLeavesQueryDto,
    actor: Actor,
    organizationId: string,
  ) {
    const where: Prisma.LeaveWhereInput = { organizationId };
    if (actor.role === Role.EMPLOYEE) {
      where.employeeId = actor.id;
    } else if (await isScopedReviewer(this.scopedPrisma, actor, organizationId)) {
      const deptIds = await deptScopedEmployeeIds(
        this.scopedPrisma,
        actor,
        organizationId,
      );
      if (query.employeeId) {
        // Narrows to one department member (or the manager themself, for
        // "My Leave") instead of the whole department — never widens it:
        // the requested id must already be within the manager's own dept
        // scope, same boundary the unfiltered branch below enforces.
        if (!deptIds.includes(query.employeeId)) {
          throw new ForbiddenException(
            "Not authorized to view this employee's leaves.",
          );
        }
        where.employeeId = query.employeeId;
      } else {
        where.employeeId = { in: deptIds };
      }
    } else if (query.employeeId) {
      where.employeeId = query.employeeId;
    }
    if (query.status) where.status = query.status;
    // Approved leaves an employee has asked to have cancelled (the approver's "Cancellation requests" list).
    if (query.cancelRequested) {
      where.status = LeaveStatus.APPROVED;
      where.cancelRequestedAt = { not: null };
    }

    // What the caller may do with each of their own leaves today (see leave-cancel-rules.ts).
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true, policies: true },
    });
    const tz = org?.timezone ?? 'Asia/Kolkata';
    const today = todayInOrgTz(tz);
    const { windowDays, afterApprovalDays } = cancelPolicyOf(org?.policies);

    return paginate(
      async () =>
        (
          await this.scopedPrisma.leave.findMany({
          where,
          include: {
            employee: { select: { id: true, name: true, employeeId: true, profileImage: true } },
            leaveType: {
              select: {
                id: true,
                name: true,
                code: true,
                approvalLevels: true,
              },
            },
            // Who decided it, so the approvals lists can show a Decided by column.
            reviewedBy: { select: { id: true, name: true } },
            // A two-level leave waiting for HR/Admin: who gave the first (level 1) approval.
            level1ApprovedBy: { select: { id: true, name: true } },
          },
          orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { createdAt: 'desc' }],
          skip: skip(query.page, query.limit),
          take: query.limit,
        })
        ).map((row) => withSignedAttachment(row)).map((l) => ({
          ...l,
          ...(l.employeeId === actor.id
            ? ownerCancelOptions({ ...l, approvedOn: approvedOnOf(l, tz) }, today, windowDays, actor.role === Role.ADMIN, afterApprovalDays)
            : {
                // An Admin / HR can cancel a colleague's leave that has not started yet, even when it is approved.
                canCancel: (CANCEL_OVERRIDE_ROLES.includes(actor.role) || actor.role === Role.MANAGER) && adminCanCancelOthers(l, today),
                canRequestCancel: false,
              }),
        })),
      () => this.scopedPrisma.leave.count({ where }),
      query.page,
      query.limit,
    );
  }

  // Refuses a request that includes a day the employee already had a REJECTED request for, naming the day(s).
  private assertNoRejectedDates(
    rejected: { startDate: string; endDate: string; isHalfDay: boolean; halfDaySession: string | null }[],
    dto: { startDate: string; endDate: string; isHalfDay?: boolean; halfDaySession?: string | null },
  ) {
    const dates = rejectedLeaveDates(
      rejected.map((x) => ({ start: x.startDate, end: x.endDate, isHalfDay: x.isHalfDay, halfDaySession: x.halfDaySession })),
      { start: dto.startDate, end: dto.endDate, isHalfDay: dto.isHalfDay ?? false, halfDaySession: dto.halfDaySession ?? null },
    );
    if (dates.length === 0) return;
    const shown = dates.slice(0, 5).map((d) => formatDateDisplay(d)).join(', ');
    const more = dates.length > 5 ? ` and ${dates.length - 5} more` : '';
    throw new BadRequestException(
      dates.length === 1
        ? `Your leave request for ${shown} was rejected, so a new request for that date can't be submitted. Choose a different date or speak to HR.`
        : `Your leave requests for ${shown}${more} were rejected, so new requests for those dates can't be submitted. Remove ${dates.length === 1 ? 'that date' : 'those dates'} from the range or speak to HR.`,
    );
  }

  async getBalance(
    employeeIdParam: string | undefined,
    year: number | undefined,
    actor: Actor,
    organizationId: string,
  ) {
    const targetEmployeeId = await this.resolveViewTarget(
      employeeIdParam,
      actor,
      organizationId,
    );
    const orgForYear = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const yearCfg = await getLeaveYearConfig(this.scopedPrisma, organizationId);
    const todayStr = todayInOrgTz(orgForYear?.timezone ?? 'Asia/Kolkata');
    const currentYear = currentLeaveYear(todayStr, yearCfg);
    const resolvedYear = year ?? currentYear;

    const eligible = await this.leaveBalanceService.getEligibleLeaveTypes(
      targetEmployeeId,
      organizationId,
    );
    const balanceEligible = eligible.filter(
      (lt) =>
        lt.code !== LEAVE_TYPE_CODES.COMPOFF &&
        lt.allocationType !== AllocationType.NONE &&
        lt.allocationType !== AllocationType.UNLIMITED,
    );

    const balances = await this.scopedPrisma.$transaction(async (tx) => {
      const rows: (Prisma.LeaveBalanceGetPayload<object> & {
        leaveType: {
          id: string;
          name: string;
          code: string;
          // Web's Leave Encashment "Request" button reads
          // b.leaveType.encashment.allowed off this exact response — it was
          // dropped when this projection was narrowed to {id,name,code},
          // which silently left the button permanently disabled for every
          // employee (leaveType.encashment is on the Prisma row already in
          // scope below, just wasn't carried through).
          encashment: Prisma.JsonValue;
          // Profiles/dashboards sum only types with this on.
          countInTotalBalance: boolean;
          // Event-based leave is hidden from the balances shown to the employee unless this is ticked.
          showInLeaveTracker: boolean;
          // Lets My Leave treat an event-based type (built from HR grants) differently from a yearly one.
          allocationType: AllocationType;
        };
      })[] = [];
      for (const leaveType of balanceEligible) {
        const row = await this.leaveBalanceService.ensureBalanceRow(
          tx,
          targetEmployeeId,
          leaveType.id,
          resolvedYear,
          organizationId,
        );
        rows.push({
          ...row,
          leaveType: {
            id: leaveType.id,
            name: leaveType.name,
            code: leaveType.code,
            encashment: leaveType.encashment,
            countInTotalBalance: leaveType.countInTotalBalance,
            showInLeaveTracker: leaveType.showInLeaveTracker,
            allocationType: leaveType.allocationType,
          },
        });
      }
      return rows;
    });

    // `closing` still counts carried-in days that lapsed unused; what an employee can actually use (apply, encash)
    // does not, so the balances shown here exclude them and say how many lapsed.
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const lapsedByRow = await this.leaveBalanceService.forfeitedCarryIn(
      this.scopedPrisma,
      balances,
      organizationId,
      currentYear > resolvedYear
        ? leaveYearBounds(resolvedYear, yearCfg).end
        : todayInOrgTz(org?.timezone ?? 'Asia/Kolkata'),
    );
    const typeById = new Map(balanceEligible.map((t) => [t.id, t]));
    const targetUser = await this.scopedPrisma.user.findFirst({
      where: { id: targetEmployeeId, organizationId },
      select: { joiningDate: true },
    });
    const accrualInfo = (leaveTypeId: string) => {
      const type = typeById.get(leaveTypeId);
      return type && targetUser
        ? this.leaveAccrualService.describeForBalance(
            type,
            targetUser.joiningDate,
            resolvedYear,
            yearCfg,
            todayStr,
          )
        : null;
    };
    // `available` is what the employee can still apply for: closing minus the days already held by pending requests
    // (closing itself ignores pending), never below zero.
    const shown = balances.map((b) => {
      const lapsed = lapsedByRow.get(b.id) ?? 0;
      // Counters are counts of days, so a stray negative one (days released twice) is shown as zero and the closing
      // balance is worked out from the sane figures, not the stored one it distorted.
      const availed = Math.max(0, b.availed);
      const pending = Math.max(0, b.pending);
      const closing =
        Math.round(
          (recalcClosing({ ...b, availed }) - lapsed) * 100,
        ) / 100;
      const available = Math.max(
        0,
        Math.round((closing - pending) * 100) / 100,
      );
      const accrual = accrualInfo(b.leaveType.id);
      return {
        ...b,
        availed,
        pending,
        closing,
        ...(lapsed > 0 && { forfeitedCarryIn: lapsed }),
        available,
        // Present only for a periodic type: yearly entitlement, how it accrues and the next credit.
        ...(accrual && { accrual }),
      };
    });

    const compOffAvailable = await this.compOffService.available(
      targetEmployeeId,
      organizationId,
    );

    const bounds = leaveYearBounds(resolvedYear, yearCfg);
    return {
      balances: shown,
      compOffAvailable,
      leaveYear: {
        year: resolvedYear,
        label: leaveYearLabel(resolvedYear, yearCfg),
        start: bounds.start,
        end: bounds.end,
        startMonth: yearCfg.startMonth,
        isCurrent: resolvedYear === currentYear,
      },
    };
  }

  // Accrual ledger for one employee (self; HR/Admin anyone; a manager their department) - the same visibility as balances.
  async getAccrualHistory(
    employeeIdParam: string | undefined,
    year: number | undefined,
    actor: Actor,
    organizationId: string,
  ) {
    const targetEmployeeId = await this.resolveViewTarget(
      employeeIdParam,
      actor,
      organizationId,
    );
    return this.leaveAccrualService.history(
      targetEmployeeId,
      year,
      organizationId,
    );
  }

  async getTeamCalendar(
    query: TeamCalendarQueryDto,
    actor: Actor,
    organizationId: string,
  ) {
    const where: Prisma.LeaveWhereInput = {
      organizationId,
      status: { in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] },
      startDate: { lte: query.to },
      endDate: { gte: query.from },
    };
    if (await isScopedReviewer(this.scopedPrisma, actor, organizationId)) {
      where.employeeId = {
        in: await deptScopedEmployeeIds(
          this.scopedPrisma,
          actor,
          organizationId,
        ),
      };
    }

    return this.scopedPrisma.leave.findMany({
      where,
      include: {
        employee: { select: { id: true, name: true, employeeId: true, profileImage: true } },
        leaveType: { select: { id: true, name: true, color: true } },
      },
      orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { startDate: 'asc' }],
    });
  }

  // Who is away in a window - for Admin, HR and Managers (the controller rejects plain employees), so they can see who is
  // out before planning. Only what that needs: the person, the dates and whether it is a half-day. Never the leave type,
  // the remarks or any document (a sick or maternity leave is nobody else's business), and only approved leave. HR and
  // Admin see the whole organisation; a manager sees themself and their reporting line.
  async getWhosOut(
    query: TeamCalendarQueryDto,
    actor: Actor,
    organizationId: string,
  ) {
    const where: Prisma.LeaveWhereInput = {
      organizationId,
      status: LeaveStatus.APPROVED,
      startDate: { lte: query.to },
      endDate: { gte: query.from },
    };
    // HR and Admin see everyone; a manager sees themself and their reporting line (see reviewerScope).
    const scope = await reviewerScope(this.scopedPrisma, actor, organizationId);
    if (scope) where.employee = { id: { in: scope } };
    const leaves = await this.scopedPrisma.leave.findMany({
      where,
      select: {
        id: true,
        startDate: true,
        endDate: true,
        isHalfDay: true,
        halfDaySession: true,
        employee: {
          select: {
            id: true,
            name: true,
            employeeId: true,
            profileImage: true,
            department: { select: { name: true } },
          },
        },
      },
      orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { startDate: 'asc' }],
    });
    return {
      data: leaves.map((l) => ({
        id: l.id,
        employeeId: l.employee.id,
        employeeCode: l.employee.employeeId,
        name: l.employee.name,
        profileImage: l.employee.profileImage ?? null,
        department: l.employee.department?.name ?? null,
        startDate: l.startDate,
        endDate: l.endDate,
        isHalfDay: l.isHalfDay,
        halfDaySession: l.halfDaySession,
      })),
    };
  }

  async getHistory(employeeId: string, actor: Actor, organizationId: string) {
    if (employeeId !== actor.id && !APPROVE_ROLES.includes(actor.role)) {
      throw new ForbiddenException(
        "You cannot view another employee's leave history.",
      );
    }
    if (employeeId !== actor.id) {
      await assertManagerDeptScope(
        this.scopedPrisma,
        actor,
        organizationId,
        employeeId,
      );
    }

    const [leaves, balances] = await Promise.all([
      this.scopedPrisma.leave.findMany({
        where: { organizationId, employeeId },
        include: {
          leaveType: { select: { id: true, name: true, code: true } },
        },
        orderBy: { startDate: 'desc' },
      }),
      this.scopedPrisma.leaveBalance.findMany({
        where: { organizationId, employeeId },
        include: {
          leaveType: { select: { id: true, name: true, code: true } },
        },
        orderBy: { year: 'desc' },
      }),
    ]);

    return { leaves: leaves.map((l) => withSignedAttachment(l)), balances };
  }

  async update(
    id: string,
    dto: UpdateLeaveDto,
    actor: Actor,
    organizationId: string,
  ) {
    const existing = await this.findByIdOrThrow(id, organizationId);
    if (existing.employeeId !== actor.id) {
      throw new ForbiddenException(
        'You can only edit your own leave requests.',
      );
    }
    await this.assertLeaveNotFrozen(actor, organizationId, String(existing.startDate), dto.startDate);
    // A returned leave is waiting for the employee to correct it and send it again.
    if (existing.status !== LeaveStatus.PENDING && existing.status !== LeaveStatus.RETURNED) {
      throw new BadRequestException(
        'Only pending or returned leave requests can be edited.',
      );
    }
    await this.assertDatesCanTakeEffect(dto, actor, organizationId);

    // The original is replaced inside createLeaveInternal's own transaction, after the new request has been checked: a
    // request that fails validation or the balance check leaves the original exactly as it was.
    // The document already on the request stays unless a new one is sent.
    return this.createLeaveInternal(
      { ...dto, attachmentUrl: dto.attachmentUrl || existing.attachmentUrl || undefined },
      actor,
      organizationId,
      existing,
    );
  }

  async review(
    id: string,
    dto: ReviewLeaveDto,
    actor: Actor,
    organizationId: string,
  ) {
    const leave = await this.findByIdOrThrow(id, organizationId);
    if (leave.status !== LeaveStatus.PENDING) {
      throw new BadRequestException(
        'This leave request has already been reviewed.',
      );
    }
    await this.assertLeaveNotFrozen(actor, organizationId, String(leave.startDate));

    // An Admin may approve or reject their own leave (it is audit-logged as a self-approval above); HR and managers
    // cannot - assertManagerScopeOrDelegate below refuses a self-review from anyone but an Admin.

    // A rejection or return has to say why - the employee sees this text on the request and in the notification.
    if (
      (dto.decision === 'REJECTED' || dto.decision === 'RETURNED') &&
      !dto.comments?.trim()
    ) {
      throw new BadRequestException(
        'A comment is required when rejecting or returning a leave request.',
      );
    }

    // Same department-scope-or-delegate boundary as findAll()'s pending
    // queue (deptScopedEmployeeIds) and every other review action in the
    // app (attendance/overtime/comp-off — see assertManagerScopeOrDelegate).
    // This used to be a bespoke reportingManagerId-only check here, which
    // let a leave show up in a MANAGER's pending list (department match)
    // while still 403-ing them on the actual review — e.g. any employee
    // whose reportingManagerId isn't set (or points elsewhere) even though
    // they're in the reviewing manager's own department.
    await assertManagerScopeOrDelegate(
      this.scopedPrisma,
      this.delegationService,
      actor,
      organizationId,
      leave.employeeId,
    );
    await this.auditLogService.logSelfApproval(actor, {
      module: 'LEAVE',
      targetId: id,
      employeeId: leave.employeeId,
      request: 'Leave',
    });

    const leaveType = await this.scopedPrisma.leaveType.findFirstOrThrow({
      where: { id: leave.leaveTypeId, organizationId },
    });
    // Waiting comp-off leave can still be rejected or returned, but not approved, while comp-off is switched off.
    if (dto.decision === 'APPROVED' && isCompOffType(leaveType) && !(await compOffOn(organizationId))) {
      throw new BadRequestException('Comp-off is switched off for your company, so this leave cannot be approved.');
    }

    // Two-level workflow: a MANAGER's approval on a 2-level leave type only
    // records level-1 sign-off — status stays PENDING, balance untouched,
    // final decision (approve/reject/return) still required from ADMIN/HR.
    if (
      leaveType.approvalLevels === 2 &&
      actor.role === Role.MANAGER &&
      leave.level1ApprovedById === null &&
      dto.decision === 'APPROVED'
    ) {
      await this.scopedPrisma.leave.updateMany({
        where: { id, organizationId },
        data: {
          level1ApprovedById: actor.id,
          level1ApprovedAt: new Date(),
          level1Comments: dto.comments ?? '',
        },
      });
      await this.notifyLevel1Approved(leave, organizationId);
      await this.auditLogService.log({
        actorId: actor.id,
        action: 'LEAVE_LEVEL1_APPROVED',
        module: 'LEAVE',
        organizationId,
        targetId: id,
        details: {
          employeeId: leave.employeeId,
          startDate: leave.startDate,
          endDate: leave.endDate,
          comments: dto.comments ?? '',
        },
      });
      return this.findByIdOrThrow(id, organizationId);
    }

    // A MANAGER cannot give the FINAL approval on a 2-level type — only
    // the level-1 sign-off above, or a reject/return (handled below,
    // matches the original release's "a rejection/return at any level" carve-out).
    if (
      leaveType.approvalLevels === 2 &&
      actor.role === Role.MANAGER &&
      dto.decision === 'APPROVED'
    ) {
      throw new ForbiddenException(
        'This leave type requires final approval from HR/Admin after level-1 sign-off.',
      );
    }

    // ...and HR/Admin cannot skip level 1: while the reporting manager's sign-off is still outstanding, the final
    // approval has to wait for it (rejecting or returning is always allowed). If there is nobody who could give
    // level-1 (no manager above the employee), the final approver decides alone so the request is never stuck.
    let levelOneOverridden = false;
    if (
      leaveType.approvalLevels === 2 &&
      actor.role !== Role.MANAGER &&
      leave.level1ApprovedById === null &&
      dto.decision === 'APPROVED' &&
      (await this.levelOneApproverExists(leave, organizationId))
    ) {
      // HR / Admin may go ahead when the manager cannot act (away, on leave), but only with a stated reason.
      if (!dto.overrideLevelOne) {
        throw new BadRequestException(
          "This leave type needs level-1 approval from the employee's manager first. It is still waiting for them. If the manager is not available, HR or Admin can override with a reason.",
        );
      }
      if ((dto.comments ?? '').trim().length < 5) {
        throw new BadRequestException(
          "Say why the manager's level-1 approval is being skipped (at least 5 characters in the comment).",
        );
      }
      levelOneOverridden = true;
    }

    const decided = await this.applyDecision(
      leave,
      leaveType,
      dto.decision,
      dto.comments ?? '',
      actor.id,
      organizationId,
    );
    if (levelOneOverridden) {
      await this.auditLogService.log({
        actorId: actor.id,
        action: 'LEAVE_LEVEL1_OVERRIDDEN',
        module: 'LEAVE',
        organizationId,
        targetId: id,
        details: {
          employeeId: leave.employeeId,
          startDate: leave.startDate,
          endDate: leave.endDate,
          reason: dto.comments ?? '',
        },
      });
    }
    // The decision itself is on the leave row (reviewer, time, comment); the trail records it too, so "who approved
    // or rejected whose leave, and when" is in one place with every other change.
    await this.auditLogService.log({
      actorId: actor.id,
      action: `LEAVE_${dto.decision}`,
      module: 'LEAVE',
      organizationId,
      targetId: id,
      details: {
        employeeId: leave.employeeId,
        leaveType: leaveType.code,
        startDate: leave.startDate,
        endDate: leave.endDate,
        totalDays: leave.totalDays,
        comments: dto.comments ?? '',
      },
    });
    return decided;
  }

  // The actual status flip + balance/attendance/comp-off side effects,
  // shared by review() (a human decision) and autoApprovePendingLeaves
  // below (an unattended one — reviewedById is null there). Callers are
  // responsible for whatever permission/two-level checks apply to them;
  // this only enforces the data-integrity guarantee (status:PENDING
  // compare-and-swap) that makes it safe to call from either place,
  // including both racing for the same leave at once.
  private async applyDecision(
    leave: Leave,
    leaveType: LeaveType,
    decision: 'APPROVED' | 'REJECTED' | 'RETURNED',
    comments: string,
    reviewedById: string | null,
    organizationId: string,
    // The leave import records the decision without telling anyone.
    quiet = false,
    // The leave import also leaves a day that already has recorded or punched attendance as it is.
    keepWorkedDays = false,
  ) {
    // Approving a leave rewrites attendance and balances for its dates: refuse when one of those months is already
    // locked/paid, and send a signed-off run back for recalculation (see payroll-period-guard.ts).
    const leaveMonths = monthsBetween(leave.startDate, leave.endDate);
    if (decision === 'APPROVED') {
      await assertPayrollMonthsUnlocked(
        this.scopedPrisma,
        organizationId,
        leave.employeeId,
        leaveMonths,
        'leave',
        { startDate: leave.startDate, endDate: leave.endDate },
      );
    }
    // The days this leave stamps as On Leave: the ones it is charged for, so a holiday or weekly off inside it that its type's
    // sandwich rule leaves out stays a holiday / weekly off in the attendance grid and in payroll.
    const stampDates =
      decision === 'APPROVED'
        ? await this.datesToStamp(leave, leaveType, organizationId)
        : undefined;
    await this.scopedPrisma.$transaction(async (tx) => {
      // status: PENDING re-asserted here (not just in whatever check the
      // caller already ran) so a second concurrent call — double-click, a
      // retried request, or this same leave's own auto-approve deadline
      // firing mid-review — can't slip past and re-apply the balance/
      // attendance/comp-off side effects below a second time. count === 0
      // means another decision already won the race; bail out instead of
      // double-crediting or double-debiting.
      const { count } = await tx.leave.updateMany({
        where: { id: leave.id, organizationId, status: LeaveStatus.PENDING },
        data: {
          status: decision,
          reviewedById,
          reviewedAt: new Date(),
          reviewComments: comments,
        },
      });
      if (count === 0) {
        throw new ConflictException('This leave request was already reviewed.');
      }

      if (decision === 'APPROVED') {
        await this.attendanceService.writeAttendanceForApprovedLeave(
          tx,
          leave,
          organizationId,
          stampDates,
          keepWorkedDays,
        );
        await markPayrollInputsChanged(
          tx,
          organizationId,
          leave.employeeId,
          leaveMonths,
        );
        if (isCompOffType(leaveType)) {
          await this.compOffService.consumeForLeave(
            tx,
            leave.employeeId,
            leave.totalDays,
            organizationId,
          );
        } else if (!isUnbalancedType(leaveType)) {
          for (const part of yearPartsOf(
            leave,
            await getLeaveYearConfig(tx, organizationId),
          )) {
            const row = await this.leaveBalanceService.ensureBalanceRow(
              tx,
              leave.employeeId,
              leave.leaveTypeId,
              part.year,
              organizationId,
            );
            // Atomic increment/decrement — see the comment on the apply()
            // pending update above for why a JS-computed `row.field ± delta`
            // here would lose an update under concurrent review calls.
            await tx.leaveBalance.updateMany({
              where: { id: row.id, organizationId },
              data: {
                pending: { decrement: part.days },
                availed: { increment: part.days },
              },
            });
            await this.leaveBalanceService.recalculate(
              tx,
              row.id,
              organizationId,
            );
          }
        }
      } else if (!isCompOffType(leaveType) && !isUnbalancedType(leaveType)) {
        // REJECTED/RETURNED — release the pending hold, nothing was ever
        // deducted from availed.
        for (const part of yearPartsOf(
          leave,
          await getLeaveYearConfig(tx, organizationId),
        )) {
          const row = await this.leaveBalanceService.ensureBalanceRow(
            tx,
            leave.employeeId,
            leave.leaveTypeId,
            part.year,
            organizationId,
          );
          await tx.leaveBalance.updateMany({
            where: { id: row.id, organizationId },
            data: { pending: { decrement: part.days } },
          });
          await this.leaveBalanceService.recalculate(
            tx,
            row.id,
            organizationId,
          );
        }
      }
      if (decision !== 'APPROVED') {
        await this.releaseSandwichDays(tx, leave, organizationId);
      }
    });

    if (!quiet) {
      await this.notifyLeaveDecision(
        leave,
        { decision, comments },
        organizationId,
      );
    }
    return this.findByIdOrThrow(leave.id, organizationId);
  }

  // Sweeps every org for PENDING leave requests whose LeaveType has
  // autoApproveIfNoAction on and have sat past their own createdAt +
  // autoApproveHours deadline with no reviewer decision — gives HR a
  // configurable SLA instead of a request waiting forever. Runs every 15
  // minutes; applyDecision's own status:PENDING compare-and-swap means a
  // human reviewing the same leave at the same moment can't race this into
  // a double-decision either way.
  @Cron('*/15 * * * *')
  async autoApprovePendingLeaves() {
    const allOrganizations = await this.scopedPrisma.organization.findMany({
      where: { isActive: true },
      select: { id: true },
    });
    // Skip companies whose Super Admin switched this module off.
    const organizations = await keepModuleEnabled(allOrganizations, 'module.leave');
    for (const org of organizations) {
      try {
        await this.autoApprovePendingLeavesForOrg(org.id);
      } catch (err) {
        this.logger.error(
          `autoApprovePendingLeaves failed for org ${org.id}`,
          err instanceof Error ? err.stack : String(err),
        );
      }
    }
  }

  private async autoApprovePendingLeavesForOrg(organizationId: string) {
    const now = new Date();
    const candidates = await this.scopedPrisma.leave.findMany({
      where: {
        organizationId,
        status: LeaveStatus.PENDING,
        leaveType: { autoApproveIfNoAction: true, autoApproveHours: { gt: 0 } },
      },
      include: { leaveType: true },
    });
    // The audit log needs a user as its actor, and a sweep has none: the organisation's oldest active Admin stands in, and
    // every entry is marked details.source = 'SCHEDULED' so it is never mistaken for something they did.
    const systemActor = await this.scopedPrisma.user.findFirst({
      where: { organizationId, isActive: true, role: Role.ADMIN },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    for (const leave of candidates) {
      const deadline = new Date(
        leave.createdAt.getTime() +
          leave.leaveType.autoApproveHours * 60 * 60000,
      );
      if (now < deadline) continue;
      try {
        // The sweep stands in for the final approver, and a final approver cannot skip level 1: on a two-level type the
        // reporting manager's sign-off must be on record first, unless there is nobody who could give it (the same rule
        // review() applies). Otherwise the request stays pending for the manager instead of being approved around them.
        if (
          leave.leaveType.approvalLevels === 2 &&
          leave.level1ApprovedById === null &&
          (await this.levelOneApproverExists(leave, organizationId))
        ) {
          continue;
        }
        await this.applyDecision(
          leave,
          leave.leaveType,
          'APPROVED',
          'Auto-approved: no reviewer action within the configured window.',
          null,
          organizationId,
        );
        if (systemActor) {
          await this.auditLogService.log({
            actorId: systemActor.id,
            action: 'LEAVE_AUTO_APPROVED',
            module: 'LEAVE',
            organizationId,
            targetId: leave.id,
            details: {
              source: 'SCHEDULED',
              autoApproved: true,
              employeeId: leave.employeeId,
              leaveType: leave.leaveType.name,
              startDate: leave.startDate,
              endDate: leave.endDate,
              totalDays: leave.totalDays,
            },
          });
        }
      } catch (err) {
        // A leave that cannot be approved yet (its payroll month is locked or paid) stays pending and is tried again on
        // the next run; that is expected, not an error.
        if (err instanceof BadRequestException) {
          this.logger.warn(
            `Auto-approve skipped for leave ${leave.id}: ${err.message}`,
          );
          continue;
        }
        this.logger.error(
          `Auto-approve failed for leave ${leave.id}`,
          err instanceof Error ? err.stack : String(err),
        );
      }
    }
  }

  // True when someone could actually give this leave's level-1 sign-off: an active MANAGER who is the employee's
  // reporting manager or sits in the employee's department. Only employees and managers have a level 1; an HR or Admin
  // applicant goes straight to final approval.
  private async levelOneApproverExists(
    leave: Leave,
    organizationId: string,
  ): Promise<boolean> {
    const applicant = await this.scopedPrisma.user.findFirst({
      where: { id: leave.employeeId, organizationId },
      select: { role: true, reportingManagerId: true, additionalReportingManagerIds: true, departmentId: true },
    });
    if (!applicant) return false;
    if (applicant.role === Role.ADMIN || applicant.role === Role.HR) {
      return false;
    }
    const scope: Prisma.UserWhereInput[] = [];
    for (const managerId of managerIdsOf(applicant)) scope.push({ id: managerId });
    if (applicant.departmentId) {
      scope.push({ departmentId: applicant.departmentId });
    }
    if (scope.length === 0) return false;
    const count = await this.scopedPrisma.user.count({
      where: {
        organizationId,
        isActive: true,
        role: Role.MANAGER,
        id: { not: leave.employeeId },
        OR: scope,
      },
    });
    return count > 0;
  }

  private async notifyLevel1Approved(leave: Leave, organizationId: string) {
    // Final approval is HR's: the HR assigned to the employee (see NotificationsService.reviewersFor).
    const [hrUsers, { dateFormat, timeZone }] = await Promise.all([
      this.notificationsService.reviewersFor(
        organizationId,
        { id: leave.employeeId, reportingManagerId: null },
        false,
      ),
      resolveOrgDateTimeFormat(this.scopedPrisma, organizationId),
    ]);
    await this.notificationsService.createMany(
      hrUsers.map((userId) => ({
        organizationId,
        userId,
        title: 'Leave Application Pending Final Approval',
        message: `A leave request (${formatDateDisplay(leave.startDate, '', dateFormat, timeZone)} to ${formatDateDisplay(leave.endDate, '', dateFormat, timeZone)}) has been level-1 approved and needs your final decision.`,
        category: NotificationCategory.LEAVE,
      })),
    );
  }

  private async notifyLeaveDecision(
    leave: Leave,
    dto: ReviewLeaveDto,
    organizationId: string,
  ) {
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: leave.employeeId, organizationId },
    });
    if (!employee) return;

    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    const title = `Leave Request ${dto.decision}`;
    const message = `Your leave request from ${formatDateDisplay(leave.startDate, '', dateFormat, timeZone)} to ${formatDateDisplay(leave.endDate, '', dateFormat, timeZone)} has been ${dto.decision.toLowerCase()}.${dto.comments ? ` Comments: ${dto.comments}` : ''}`;

    await this.notificationsService.create({
      organizationId,
      userId: employee.id,
      title,
      message,
      category: NotificationCategory.LEAVE,
    });

    const rendered = await this.emailTemplatesService.renderOccasion(
      organizationId,
      'LEAVE_DECISION',
      {
        employeeName: employee.name,
        decision: dto.decision,
        startDate: formatDateDisplay(leave.startDate, '', dateFormat, timeZone),
        endDate: formatDateDisplay(leave.endDate, '', dateFormat, timeZone),
        comments: dto.comments ?? '',
      },
      { subject: title, html: message },
    );
    // Fire-and-forget — the decision has already committed, so the
    // approver's click shouldn't wait on an SMTP/API round trip.
    void this.emailService.send({
      organizationId,
      to: employee.email,
      subject: rendered.subject,
      html: rendered.html,
    });
  }

  async cancel(id: string, actor: Actor, organizationId: string, reason?: string) {
    const leave = await this.findByIdOrThrow(id, organizationId);
    await this.assertLeaveNotFrozen(actor, organizationId, String(leave.startDate));
    const isSelf = leave.employeeId === actor.id;
    const isOverride = CANCEL_OVERRIDE_ROLES.includes(actor.role);
    // The reason is optional only for the employee cancelling their own request that nobody has approved yet; undoing an
    // approved leave, or cancelling someone else's, needs one (it is recorded and the employee / approvers are told).
    const cancelReason = (reason ?? '').trim();
    if (!cancelReason && cancelReasonRequired(isSelf, leave.status)) {
      throw new BadRequestException('Add a reason for cancelling this leave.');
    }
    if (!isSelf && !isOverride && actor.role !== Role.MANAGER) {
      throw new ForbiddenException(
        "You cannot cancel another employee's leave request.",
      );
    }
    // A manager cancels a reportee's leave (their own team, or one they cover as a delegate), and only before it has started.
    if (!isSelf && !isOverride && actor.role === Role.MANAGER) {
      await assertManagerScopeOrDelegate(this.scopedPrisma, this.delegationService, actor, organizationId, leave.employeeId);
      const org = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } });
      if (!adminCanCancelOthers(leave, todayInOrgTz(org?.timezone ?? 'Asia/Kolkata'))) {
        throw new BadRequestException(
          'A manager can cancel a team member\'s leave only before it starts. After that, the employee sends a cancellation request.',
        );
      }
    }
    const cancellableStatuses: LeaveStatus[] = [
      LeaveStatus.PENDING,
      LeaveStatus.RETURNED,
      LeaveStatus.APPROVED,
    ];
    if (!cancellableStatuses.includes(leave.status)) {
      throw new BadRequestException(
        'Only pending, returned, or approved leave requests can be cancelled.',
      );
    }

    // The owner cancels an approved leave directly only until it starts (plus the company's grace days); after that
    // they send a cancellation request instead; the company can also limit it to N days after approval. Only an Admin
    // cancels their own leave at any time (HR follows the same rules as everyone else for their own leave).
    if (isSelf && leave.status === LeaveStatus.APPROVED) {
      const tzOrg = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } });
      if (leaveTaken(leave, todayInOrgTz(tzOrg?.timezone ?? 'Asia/Kolkata'))) {
        throw new BadRequestException('This leave has already been taken in full, so it can no longer be cancelled.');
      }
    }
    if (isSelf && actor.role !== Role.ADMIN && leave.status === LeaveStatus.APPROVED) {
      const org = await this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { timezone: true, policies: true },
      });
      const tz = org?.timezone ?? 'Asia/Kolkata';
      const today = todayInOrgTz(tz);
      const { windowDays, afterApprovalDays } = cancelPolicyOf(org?.policies);
      if (!ownerCanCancel({ ...leave, approvedOn: approvedOnOf(leave, tz) }, today, windowDays, afterApprovalDays)) {
        throw new BadRequestException(
          'An approved leave is cancelled by sending a cancellation request; your manager or HR decides it. Send a cancellation request instead.',
        );
      }
    }
    const result = await this.performCancel(id, leave, actor, organizationId, !isSelf, cancelReason);
    // Someone else cancelled it: the employee is told, with the dates, so a booked leave does not just vanish.
    if (!isSelf) {
      await this.notifyLeaveCancelledForEmployee(leave, actor, organizationId, cancelReason).catch(() => undefined);
    }
    // Cancelling an approved leave undoes something an approver signed off, so they are told (a pending leave was never
    // approved, and a request an approver decides themselves needs no extra alert).
    if (isSelf && leave.status === LeaveStatus.APPROVED) {
      await this.notifyApprovedLeaveCancelled(leave, actor, organizationId, cancelReason).catch(
        () => undefined,
      );
    }
    return result;
  }

  // Tells the employee that an Admin / HR cancelled their leave.
  private async notifyLeaveCancelledForEmployee(leave: Leave, actor: Actor, organizationId: string, reason = '') {
    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(this.scopedPrisma, organizationId);
    await this.notificationsService.create({
      organizationId,
      userId: leave.employeeId,
      title: 'Leave Cancelled',
      message: `${actor.name} cancelled your leave from ${formatDateDisplay(leave.startDate, '', dateFormat, timeZone)} to ${formatDateDisplay(leave.endDate, '', dateFormat, timeZone)}.${reason ? ` Reason: ${reason}.` : ''} Your leave balance was restored.`,
      category: NotificationCategory.LEAVE,
    });
  }

  // Tells the employee's reporting manager(s) and every HR/Admin that an approved leave was cancelled by its owner.
  private async notifyApprovedLeaveCancelled(
    leave: Leave,
    actor: Actor,
    organizationId: string,
    reason = '',
  ) {
    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    // The HR assigned to the employee (see NotificationsService.reviewersFor), not every HR user.
    const hrAdmins = await this.notificationsService.reviewersFor(organizationId, actor, false);
    const recipients = [
      ...new Set([...managerIdsOf(actor), ...hrAdmins]),
    ].filter((id) => id !== actor.id);
    if (recipients.length === 0) return;
    const message = `${actor.name} cancelled their approved leave from ${formatDateDisplay(leave.startDate, '', dateFormat, timeZone)} to ${formatDateDisplay(leave.endDate, '', dateFormat, timeZone)}.${reason ? ` Reason: ${reason}` : ''}`;
    await this.notificationsService.createMany(
      recipients.map((userId) => ({
        organizationId,
        userId,
        title: 'Approved Leave Cancelled',
        message,
        category: NotificationCategory.LEAVE,
      })),
    );
  }

  // The cancellation itself, after whoever asked has been checked: reverses balance/attendance, writes the audit entry.
  // `onBehalf` is true when someone other than the owner cancels (HR/Admin, or an approver deciding a request).
  private async performCancel(
    id: string,
    leave: Leave,
    actor: Actor,
    organizationId: string,
    onBehalf: boolean,
    reason = '',
    // True when an approver is accepting a cancellation request: the leave is then cancelled only while that request is
    // still waiting, so a request that was declined (or already accepted) moments earlier cannot be acted on again.
    fromRequest = false,
  ) {
    const cancellableStatuses: LeaveStatus[] = [
      LeaveStatus.PENDING,
      LeaveStatus.RETURNED,
      LeaveStatus.APPROVED,
    ];
    // An APPROVED leave has already been folded into attendance (and
    // possibly a since-locked/paid payroll run's LOP calculation) —
    // cancelling it out from under an already-LOCKED/PAID run would
    // silently invalidate that run's basis with no record of why net pay
    // no longer matches. The flow instead is: an Admin unlocks the
    // relevant payroll run first (which also reverses whatever that run
    // charged — see PayrollService.undoAfterLock), then this cancellation
    // can proceed, then payroll gets recalculated with the leave gone.
    if (leave.status === LeaveStatus.APPROVED) {
      const months = monthsInRange(leave.startDate, leave.endDate);
      const lockedRun = await this.scopedPrisma.payrollRun.findFirst({
        where: {
          organizationId,
          employeeId: leave.employeeId,
          status: { in: [PayrollRunStatus.LOCKED, PayrollRunStatus.PAID] },
          OR: months,
        },
      });
      if (lockedRun) {
        throw new BadRequestException(
          `This leave falls within the ${lockedRun.month}/${lockedRun.year} payroll period, which is already ${lockedRun.status.toLowerCase()}. Ask an Admin to unlock that payroll run before cancelling this leave.`,
        );
      }
    }

    await this.scopedPrisma.$transaction(async (tx) => {
      // Guarded update runs FIRST and re-asserts the still-cancellable
      // status — only the caller that actually wins this compare-and-swap
      // proceeds to releaseHold() below. Without this, two concurrent
      // cancel() calls on the same APPROVED leave (double-click, or a
      // retried request) would both pass the pre-transaction check above
      // and both call releaseHold(), each reverting attendance and
      // decrementing `availed`/comp-off a second time for a single
      // cancellation.
      const { count } = await tx.leave.updateMany({
        where: {
          id,
          organizationId,
          status: { in: cancellableStatuses },
          ...(fromRequest ? { cancelRequestedAt: { not: null } } : {}),
        },
        data: {
          status: LeaveStatus.CANCELLED,
          cancelledById: actor.id,
          cancelledAt: new Date(),
          cancelReason: reason,
          // Any waiting cancellation request is settled by the cancellation itself.
          cancelRequestedAt: null,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          fromRequest
            ? 'This cancellation request was already decided.'
            : 'This leave request was already cancelled or reviewed.',
        );
      }
      // `leave` is the pre-transaction snapshot — releaseHold only needs
      // its *original* status (APPROVED vs PENDING/RETURNED) to know what
      // to reverse, which the guarded update above just confirmed is
      // still accurate (no other caller could have changed it first).
      await this.releaseHold(tx, leave, organizationId);
      // (a returned leave already gave these back when it was returned)
      if (leave.status === LeaveStatus.PENDING || leave.status === LeaveStatus.APPROVED) {
        await this.releaseSandwichDays(tx, leave, organizationId);
      }
      // The leave's days stop counting: a calculated payroll for those months is out of date.
      if (leave.status === LeaveStatus.APPROVED) {
        await markPayrollInputsChanged(
          tx,
          organizationId,
          leave.employeeId,
          monthsBetween(leave.startDate, leave.endDate),
        );
      }
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'LEAVE_CANCELLED',
      module: 'LEAVE',
      organizationId,
      targetId: id,
      details: {
        employeeId: leave.employeeId,
        previousStatus: leave.status,
        startDate: leave.startDate,
        endDate: leave.endDate,
        totalDays: leave.totalDays,
        onBehalf,
      },
    });
    return this.findByIdOrThrow(id, organizationId);
  }

  // HR marked a day of approved leave Absent by hand: that one day comes off the leave and goes back to the balance. The
  // days around it stay as leave (a middle day splits it in two); with nothing left, the leave is cancelled.
  async removeLeaveDay(id: string, date: string, actorId: string, organizationId: string, reason: string) {
    const leave = await this.scopedPrisma.leave.findFirst({ where: { id, organizationId } });
    if (!leave || leave.status !== LeaveStatus.APPROVED) return;
    const [leaveType, person, actor] = await Promise.all([
      this.scopedPrisma.leaveType.findFirstOrThrow({ where: { id: leave.leaveTypeId, organizationId } }),
      this.scopedPrisma.user.findFirstOrThrow({ where: { id: leave.employeeId, organizationId }, select: { departmentId: true, weeklyOffsOverride: true } }),
      this.scopedPrisma.user.findFirstOrThrow({ where: { id: actorId, organizationId } }),
    ]);
    const [holidays, org, dept] = await Promise.all([
      this.holidaysFor({ departmentId: person.departmentId }, organizationId),
      this.scopedPrisma.organization.findFirst({ where: { id: organizationId } }),
      person.departmentId ? this.scopedPrisma.department.findFirst({ where: { id: person.departmentId, organizationId } }) : Promise.resolve(null),
    ]);
    const { weeklyOffs } = resolveShiftConfigFor(dept, person, org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null);
    const holidayDates = new Set(holidays.map((h) => h.date));
    const countsEveryDay = effectiveLeaveRules(leaveType.rules as unknown as LeaveRules, leaveType).countCalendarDays;
    const charged = (from: string, to: string) =>
      from > to ? 0 : enumerateDateStrings(from, to).filter((d) => countsEveryDay || (!isWeeklyOff(d, weeklyOffs) && !holidayDates.has(d))).length;
    const segments = [
      { startDate: leave.startDate, endDate: addDaysStr(date, -1) },
      { startDate: addDaysStr(date, 1), endDate: leave.endDate },
    ]
      .map((s) => ({ ...s, totalDays: charged(s.startDate, s.endDate) }))
      .filter((s) => s.totalDays > 0);
    // A weekly off or holiday inside the leave was never charged, so there is nothing to give back.
    if (charged(date, date) === 0) return;
    if (segments.length === 0) {
      await this.performCancel(id, leave, actor, organizationId, true, reason);
      return;
    }
    const removed = Math.max(0, leave.totalDays - segments.reduce((sum, s) => sum + s.totalDays, 0));
    await this.scopedPrisma.$transaction(async (tx) => {
      await this.releaseHold(tx, { ...leave, startDate: date, endDate: date, totalDays: removed }, organizationId);
      const [first, second] = segments;
      await tx.leave.updateMany({ where: { id, organizationId }, data: first });
      if (second) {
        const copy = Object.fromEntries(
          Object.entries(leave).filter(([key, value]) => value !== null && !['id', 'createdAt', 'updatedAt'].includes(key)),
        );
        await tx.leave.create({ data: { ...copy, ...second } as unknown as Prisma.LeaveUncheckedCreateInput });
      }
      await markPayrollInputsChanged(tx, organizationId, leave.employeeId, monthsBetween(date, date));
    });
    await this.auditLogService.log({
      actorId,
      action: 'LEAVE_DAY_REMOVED',
      module: 'LEAVE',
      organizationId,
      targetId: id,
      details: { employeeId: leave.employeeId, date, daysReturned: removed, reason },
    });
  }

  // Reverses whatever balance/comp-off effect the leave's current status
  // implies — called from both update() (editing a pending request) and
  // cancel() (which can also reverse an already-approved one).
  private async releaseHold(
    tx: Prisma.TransactionClient,
    leave: Leave,
    organizationId: string,
  ) {
    if (leave.status === LeaveStatus.APPROVED) {
      await this.attendanceService.revertAttendanceForLeave(
        tx,
        leave,
        organizationId,
      );
    }

    const leaveType = await tx.leaveType.findFirstOrThrow({
      where: { id: leave.leaveTypeId, organizationId },
    });

    if (isCompOffType(leaveType)) {
      if (leave.status === LeaveStatus.APPROVED) {
        await this.compOffService.releaseForLeave(
          tx,
          leave.employeeId,
          leave.totalDays,
          organizationId,
        );
      }
      return;
    }
    if (isUnbalancedType(leaveType)) return;

    // Only PENDING still holds a `pending` reservation. review() already
    // releases it when it sets REJECTED/RETURNED, so decrementing again
    // here for those statuses double-releases: a RETURNED leave that the
    // employee then cancels (a legal transition — see cancel()'s
    // cancellableStatuses) drove `pending` negative, and since
    // checkAffordability computes available as `... - pending`, that
    // *inflated* the employee's usable balance by the leave's length,
    // repeatably and invisibly (LeaveBalance.closing ignores `pending`).
    if (
      leave.status !== LeaveStatus.APPROVED &&
      leave.status !== LeaveStatus.PENDING
    ) {
      return;
    }
    // Atomic decrement — see the comment on the apply() pending update
    // above for why `row.field - delta` here would lose an update under
    // concurrent cancellations/reversals. A leave that spans New Year gives back each year's own days.
    for (const part of yearPartsOf(
      leave,
      await getLeaveYearConfig(tx, organizationId),
    )) {
      const row = await this.leaveBalanceService.ensureBalanceRow(
        tx,
        leave.employeeId,
        leave.leaveTypeId,
        part.year,
        organizationId,
      );
      await tx.leaveBalance.updateMany({
        where: { id: row.id, organizationId },
        data:
          leave.status === LeaveStatus.APPROVED
            ? { availed: { decrement: part.days } }
            : { pending: { decrement: part.days } },
      });
      await this.leaveBalanceService.recalculate(tx, row.id, organizationId);
    }
  }

  // A later leave of the same type may have been charged the off days between it and this one (the sandwich rule). Once
  // this one is cancelled, rejected or returned those days are no longer between two leaves, so they are given back. A
  // month whose payroll is already locked is left as it was paid.
  private async releaseSandwichDays(
    tx: Prisma.TransactionClient,
    released: Leave,
    organizationId: string,
  ) {
    const leaveType = await tx.leaveType.findFirst({
      where: { id: released.leaveTypeId, organizationId },
    });
    if (!leaveType) return;
    const rules = effectiveLeaveRules(leaveType.rules as unknown as LeaveRules, leaveType);
    const kinds = chargedKindsOf(rules);
    if (rules.countCalendarDays || (!kinds.weeklyOffs && !kinds.holidays)) return;
    const same = {
      organizationId,
      employeeId: released.employeeId,
      leaveTypeId: released.leaveTypeId,
      id: { not: released.id },
      status: { in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] },
    };
    const later = await tx.leave.findFirst({
      where: {
        ...same,
        isHalfDay: false,
        startDate: { gt: released.endDate, lte: addDaysStr(released.endDate, 4) },
      },
      orderBy: { startDate: 'asc' },
    });
    if (!later) return;
    const person = await tx.user.findFirst({
      where: { id: released.employeeId, organizationId },
      select: { departmentId: true, weeklyOffsOverride: true },
    });
    const [holidays, org, dept, prior] = await Promise.all([
      this.holidaysFor({ departmentId: person?.departmentId ?? null }, organizationId),
      tx.organization.findFirst({ where: { id: organizationId } }),
      person?.departmentId
        ? tx.department.findFirst({ where: { id: person.departmentId, organizationId } })
        : Promise.resolve(null),
      tx.leave.findFirst({
        where: { ...same, endDate: { lt: later.startDate } },
        orderBy: { endDate: 'desc' },
      }),
    ]);
    const { weeklyOffs } = resolveShiftConfigFor(
      dept,
      person,
      org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
    );
    const holidayDates = new Set(holidays.map((h) => h.date));
    const gapFrom = (end: string | undefined) =>
      sandwichGapDays(later.startDate, end, holidayDates, weeklyOffs, kinds);
    const charged = gapFrom(released.endDate);
    const own = countChargedDaysInclusive(later.startDate, later.endDate, holidayDates, weeklyOffs, kinds);
    const back = charged - gapFrom(prior?.endDate);
    // Only days that really were added to the later leave.
    if (back <= 0 || later.totalDays - own < charged) return;
    try {
      await assertPayrollMonthsUnlocked(
        tx,
        organizationId,
        later.employeeId,
        monthsBetween(later.startDate, later.endDate),
        'leave',
        { startDate: later.startDate, endDate: later.endDate },
      );
    } catch {
      return;
    }
    const parts = yearPartsOf(later, await getLeaveYearConfig(tx, organizationId));
    let left = back;
    const split = parts.map((part) => {
      const days = Math.min(part.days, left);
      left -= days;
      return { year: part.year, days: part.days - days, given: days };
    });
    await tx.leave.updateMany({
      where: { id: later.id, organizationId },
      data: {
        totalDays: later.totalDays - back,
        ...(Array.isArray(later.yearSplit)
          ? { yearSplit: split.map(({ year, days }) => ({ year, days })) }
          : {}),
      },
    });
    if (isCompOffType(leaveType)) {
      if (later.status === LeaveStatus.APPROVED) {
        await this.compOffService.releaseForLeave(tx, later.employeeId, back, organizationId);
      }
    } else if (!isUnbalancedType(leaveType)) {
      for (const part of split) {
        if (part.given <= 0) continue;
        const row = await this.leaveBalanceService.ensureBalanceRow(
          tx,
          later.employeeId,
          later.leaveTypeId,
          part.year,
          organizationId,
        );
        await tx.leaveBalance.updateMany({
          where: { id: row.id, organizationId },
          data:
            later.status === LeaveStatus.APPROVED
              ? { availed: { decrement: part.given } }
              : { pending: { decrement: part.given } },
        });
        await this.leaveBalanceService.recalculate(tx, row.id, organizationId);
      }
    }
    if (later.status === LeaveStatus.APPROVED) {
      await markPayrollInputsChanged(
        tx,
        organizationId,
        later.employeeId,
        monthsBetween(later.startDate, later.endDate),
      );
    }
  }

  // The dates of an approved leave that are marked On Leave: every date when the type charges them all (or it is a half day),
  // otherwise only the charged ones. undefined = every date in the range.
  private async datesToStamp(
    leave: Leave,
    leaveType: LeaveType,
    organizationId: string,
  ): Promise<string[] | undefined> {
    if (leave.isHalfDay) return undefined;
    const kinds = chargedKindsOf(
      effectiveLeaveRules(leaveType.rules as unknown as LeaveRules, leaveType),
    );
    if (kinds.weeklyOffs && kinds.holidays) return undefined;
    const person = await this.scopedPrisma.user.findFirst({
      where: { id: leave.employeeId, organizationId },
      select: { departmentId: true, weeklyOffsOverride: true },
    });
    const [holidays, org, dept] = await Promise.all([
      this.holidaysFor({ departmentId: person?.departmentId ?? null }, organizationId),
      this.scopedPrisma.organization.findFirst({ where: { id: organizationId } }),
      person?.departmentId
        ? this.scopedPrisma.department.findFirst({
            where: { id: person.departmentId, organizationId },
          })
        : Promise.resolve(null),
    ]);
    const { weeklyOffs } = resolveShiftConfigFor(
      dept,
      person,
      org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
    );
    const charged = chargedDatesInclusive(
      leave.startDate,
      leave.endDate,
      new Set(holidays.map((h) => h.date)),
      weeklyOffs,
      kinds,
    );
    // Nothing charged (should not happen for an accepted application): stamp the whole range rather than leave it unmarked.
    return charged.length > 0 ? charged : undefined;
  }

  // The holidays this employee actually gets: company-wide and their own department's, optional ones excluded (an
  // optional holiday is a day the employee may choose to take, not a day off for everyone) - the same set attendance
  // and payroll use. One lookup shared by applying for leave and by the day-count preview, so they cannot disagree.
  private holidaysFor(
    actor: { departmentId: string | null },
    organizationId: string,
  ) {
    return this.scopedPrisma.holiday.findMany({
      where: {
        organizationId,
        isActive: true,
        isOptional: false,
        OR: actor.departmentId
          ? [{ departmentId: null }, { departmentId: actor.departmentId }]
          : [{ departmentId: null }],
      },
      select: { date: true },
    });
  }

  // How many days a leave of this type, between these dates, would cost the caller - computed by the same rules as
  // applying (weekly offs and holidays left out unless the type counts calendar days, half day = 0.5, the sandwich
  // adjustment), so the Apply form can show it before submitting. Nothing is written. `messages` carries the
  // date-related rule problems the application would hit (for example "falls entirely on weekly offs").
  async previewDays(
    query: PreviewLeaveDaysQueryDto,
    actor: Actor,
    organizationId: string,
  ) {
    const leaveType = await this.scopedPrisma.leaveType.findFirst({
      where: { id: query.leaveType, organizationId, isActive: true },
    });
    if (!leaveType) throw new NotFoundException('Leave type not found.');
    // Admin / HR recording a leave for someone: the days are that person's - their department's weekly offs and holidays - and the
    // rules are the relaxed ones recording uses, so the number shown is the number that will be charged.
    const forOther = !!query.employeeId && query.employeeId !== actor.id;
    if (forOther && actor.role !== Role.ADMIN && actor.role !== Role.HR) {
      throw new ForbiddenException(
        'Only Admin or HR can preview days for another employee.',
      );
    }
    const person = forOther
      ? await this.scopedPrisma.user.findFirst({
          where: { id: query.employeeId, organizationId },
          select: { id: true, departmentId: true, weeklyOffsOverride: true },
        })
      : actor;
    if (!person) throw new NotFoundException('Employee not found.');
    const [holidays, prior, employeeDept, org] = await Promise.all([
      this.holidaysFor(person, organizationId),
      this.scopedPrisma.leave.findFirst({
        where: {
          organizationId,
          employeeId: person.id,
          leaveTypeId: leaveType.id,
          status: { in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] },
          endDate: { lt: query.startDate },
          ...(query.excludeLeaveId ? { id: { not: query.excludeLeaveId } } : {}),
        },
        orderBy: { endDate: 'desc' },
      }),
      person.departmentId
        ? this.scopedPrisma.department.findFirst({
            where: { id: person.departmentId, organizationId },
          })
        : Promise.resolve(null),
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
      }),
    ]);
    const { weeklyOffs } = resolveShiftConfigFor(
      employeeDept,
      person,
      org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
    );
    const baseRules = effectiveLeaveRules(
      leaveType.rules as unknown as LeaveRules,
      leaveType,
    );
    const rules = forOther ? relaxedForImport(baseRules) : baseRules;
    const isHalfDay = query.isHalfDay ?? false;
    const result = checkLeaveRules(
      rules,
      {
        startDate: query.startDate,
        endDate: query.endDate,
        isHalfDay,
        halfDaySession: null,
        hasAttachment: true, // the document rule is not about the day count
      },
      {
        today: todayInOrgTz(org?.timezone ?? 'Asia/Kolkata'),
        holidayDates: new Set(holidays.map((h) => h.date)),
        weeklyOffs,
        priorLeaveEndDate: prior?.endDate ?? null,
        existingRanges: [],
        ...applicationDocumentRule(leaveType, { grantHasDocument: true }),
      },
    );
    const calendarDays =
      query.endDate >= query.startDate
        ? Math.round(
            (new Date(`${query.endDate}T00:00:00Z`).getTime() -
              new Date(`${query.startDate}T00:00:00Z`).getTime()) /
              86_400_000,
          ) + 1
        : 0;
    // The rule messages worth showing while typing dates (not "document required" or overlap, which the real
    // application reports).
    const messages = result.errors.filter(
      (m) => !/document|attachment|overlap|already/i.test(m),
    );
    return {
      totalDays: result.totalDays,
      calendarDays,
      // Days in the range that are not charged (weekly offs / holidays); 0 for a half day or a calendar-day type.
      excludedDays: isHalfDay
        ? 0
        : Math.max(
            0,
            Math.round((calendarDays - result.totalDays) * 100) / 100,
          ),
      messages,
    };
  }

  private async createLeaveInternal(
    dto: ApplyLeaveDto,
    actor: Actor,
    organizationId: string,
    // Set when this request replaces an existing PENDING or RETURNED one (an edit): that leave is left out of the overlap and gap
    // checks, and is cancelled - with its balance hold released - inside the same transaction that creates the new one.
    replacing?: Leave,
    // Set by the leave import (migration of past leave): the leave is recorded on the employee's behalf, so the
    // application-time rules (notice, backdating, limits, documents, eligibility, notice period) are not enforced,
    // nobody is notified, and `dryRun` only checks without writing. See importLeaves().
    opts?: ImportOptions,
  ) {
    const leaveType = await this.scopedPrisma.leaveType.findFirst({
      where: { id: dto.leaveType, organizationId, isActive: true },
    });
    if (!leaveType) throw new NotFoundException('Leave type not found.');
    if (isCompOffType(leaveType) && !(await compOffOn(organizationId))) {
      throw new BadRequestException('Comp-off is switched off for your company.');
    }

    // A leave type set to "only HR can record this" cannot be applied for by an employee. HR and Admin can (for anyone,
    // through Record leave, and for themselves), and so can the import.
    if (
      !opts?.importing &&
      (leaveType.rules as { hrOnly?: boolean } | null)?.hrOnly === true &&
      actor.role !== Role.ADMIN &&
      actor.role !== Role.HR
    ) {
      throw new ForbiddenException(`${leaveType.name} can only be recorded by HR. Please ask HR to add it for you.`);
    }

    // The applicableDepartments/applicableEmployeeTypes/applicableGenders/
    // service-tenure rules that drive GET /leave-types/eligible/me and the
    // balance list must also gate application itself — otherwise an
    // ineligible employee (e.g. wrong gender/department, or below
    // minServiceMonths) could apply directly by leaveType id and the
    // request would silently proceed.
    if (!opts?.importing && !isEligible(leaveType, { ...actor, department: actor.departmentId ? await this.scopedPrisma.department.findFirst({ where: { id: actor.departmentId, organizationId }, select: { workLocationId: true } }) : null })) {
      throw new ForbiddenException('You are not eligible for this leave type.');
    }

    // The supporting document must be a file that was really uploaded here, not any text typed into the request.
    if (!opts?.importing && dto.attachmentUrl && dto.attachmentUrl !== replacing?.attachmentUrl) {
      const key = dto.attachmentUrl;
      if (!key.startsWith(`${organizationId}/`) || key.includes('..') || !(await readStoredFile(key))) {
        throw new BadRequestException('The supporting document could not be found. Upload it again.');
      }
    }

    // Nobody is on leave before they have joined.
    if (dto.startDate < actor.joiningDate.toISOString().slice(0, 10)) {
      throw new BadRequestException(
        'Leave cannot start before your joining date.',
      );
    }

    // No new leave once notice period has started — derived entirely from
    // this employee's own real OffboardingCase.lastWorkingDay (never a
    // fixed day count), so it can never drift out of sync with whatever
    // last working day HR actually agreed with the employee. Any leave
    // that would start on or before that date is blocked; a request that
    // starts after it isn't reachable anyway since the account is
    // deactivated once offboarding completes.
    const openOffboarding = await this.scopedPrisma.offboardingCase.findFirst({
      where: {
        organizationId,
        employeeId: actor.id,
        status: {
          in: [OffboardingStatus.INITIATED, OffboardingStatus.IN_PROGRESS],
        },
      },
    });
    if (
      !opts?.importing &&
      openOffboarding &&
      dto.startDate <= openOffboarding.lastWorkingDay
    ) {
      throw new BadRequestException(
        `You're serving notice with a last working day of ${formatDateDisplay(openOffboarding.lastWorkingDay)} — new leave can't be applied for during the notice period.`,
      );
    }

    const [holidays, priorLeaveOfType, otherLeaves, employeeDept, org] =
      await Promise.all([
        // The holidays this employee actually gets: company-wide and their own department's, optional ones excluded
        // (an optional holiday is a day the employee may choose to take, not a day off for everyone) - the same set
        // attendance and payroll use. Counting every holiday of the organisation undercharged leave around other
        // departments' holidays.
        this.holidaysFor(actor, organizationId),
        this.scopedPrisma.leave.findFirst({
          where: {
            organizationId,
            employeeId: actor.id,
            leaveTypeId: leaveType.id,
            status: { in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] },
            endDate: { lt: dto.startDate },
            ...(replacing ? { id: { not: replacing.id } } : {}),
          },
          orderBy: { endDate: 'desc' },
        }),
        this.scopedPrisma.leave.findMany({
          where: {
            organizationId,
            employeeId: actor.id,
            status: { in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] },
            ...(replacing ? { id: { not: replacing.id } } : {}),
          },
          select: {
            startDate: true,
            endDate: true,
            isHalfDay: true,
            halfDaySession: true,
            leaveTypeId: true,
            totalDays: true,
          },
        }),
        actor.departmentId
          ? this.scopedPrisma.department.findFirst({
              where: { id: actor.departmentId, organizationId },
            })
          : Promise.resolve(null),
        this.scopedPrisma.organization.findFirst({
          where: { id: organizationId },
        }),
      ]);

    // Resolves the employee's actual weekly-off days (department shift
    // config, falling back to the org default) — same source AttendanceService
    // itself reads — instead of assuming every org's weekend is plain Sunday
    // (see the sandwich-leave gap check in leave-rules.ts).
    const { weeklyOffs } = resolveShiftConfigFor(
      employeeDept,
      actor,
      org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
    );
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');

    const baseRules = leaveType.rules as unknown as LeaveRules;
    // Event-based leave drops the rules that do not apply to it and, in calendar days, charges every date in the range
    // (weekends/holidays included) - see effectiveLeaveRules.
    const rules = opts?.importing
      ? relaxedForImport(effectiveLeaveRules(baseRules, leaveType))
      : effectiveLeaveRules(baseRules, leaveType);
    // Event-based leave: the document given with the grant request covers the application (see applicationDocumentRule).
    const grantHasDocument =
      leaveType.allocationType === AllocationType.EVENT_BASED &&
      leaveType.documentsRequired &&
      (await this.scopedPrisma.leaveGrant.count({
        where: {
          organizationId,
          employeeId: actor.id,
          leaveTypeId: leaveType.id,
          status: 'ACTIVE',
          documentRef: { not: null },
        },
      })) > 0;
    const ruleResult = checkLeaveRules(
      rules,
      {
        startDate: dto.startDate,
        endDate: dto.endDate,
        isHalfDay: dto.isHalfDay ?? false,
        halfDaySession: dto.halfDaySession ?? null,
        hasAttachment: !!dto.attachmentUrl,
      },
      {
        today,
        holidayDates: new Set(holidays.map((h) => h.date)),
        weeklyOffs,
        priorLeaveEndDate: priorLeaveOfType?.endDate ?? null,
        existingRanges: [
          ...otherLeaves.map((l) => ({
            start: l.startDate,
            end: l.endDate,
            isHalfDay: l.isHalfDay,
            halfDaySession: l.halfDaySession,
          })),
          // Earlier rows of the same import file (a check run writes nothing, so they are not in the database yet).
          ...(opts?.extraRanges ?? []),
        ],
        // A document is not asked for when past leave is migrated.
        ...(opts?.importing
          ? { documentsRequired: false, documentRequiredAfterDays: null }
          : applicationDocumentRule(leaveType, { grantHasDocument })),
      },
    );
    if (!ruleResult.ok) {
      throw new BadRequestException(ruleResult.errors.join(' '));
    }
    // Optional holiday quota: a type kept for optional holidays can be taken only on them (the employee's company-wide
    // or own-department optional holidays), one day each; its yearly quota is how many they may pick.
    if (!opts?.importing && (rules as { onlyOnOptionalHolidays?: boolean }).onlyOnOptionalHolidays) {
      const optional = await this.scopedPrisma.holiday.findMany({
        where: {
          organizationId,
          isActive: true,
          isOptional: true,
          date: { gte: dto.startDate, lte: dto.endDate },
          OR: actor.departmentId ? [{ departmentId: null }, { departmentId: actor.departmentId }] : [{ departmentId: null }],
        },
        select: { date: true },
      });
      const optionalDates = new Set(optional.map((h) => h.date));
      const notOptional: string[] = [];
      for (let d = dto.startDate; d <= dto.endDate; d = addDaysStr(d, 1)) if (!optionalDates.has(d)) notOptional.push(d);
      if (notOptional.length) {
        throw new BadRequestException(`${leaveType.name} can be taken only on optional holidays; ${notOptional.slice(0, 3).join(', ')} ${notOptional.length === 1 ? 'is' : 'are'} not one.`);
      }
    }
    // Company leave-policy limits on the employee's other leave (requests a year, days a month, no mixing of types in a
    // month). Leave imported from an old system is not held to them.
    if (!opts?.importing) {
      const mixingTypes = await this.scopedPrisma.leaveType.findMany({
        where: { organizationId, isActive: true },
        select: { id: true, rules: true },
      });
      const forbidMixing = new Set(
        mixingTypes.filter((t) => (t.rules as { noOtherLeaveSameMonth?: boolean } | null)?.noOtherLeaveSameMonth).map((t) => t.id),
      );
      const policyErrors = checkPolicyLimits(
        rules,
        { leaveTypeId: leaveType.id, leaveTypeName: leaveType.name, startDate: dto.startDate, endDate: dto.endDate, totalDays: ruleResult.totalDays },
        otherLeaves.map((l) => ({ leaveTypeId: l.leaveTypeId, startDate: l.startDate, endDate: l.endDate, totalDays: l.totalDays })),
        forbidMixing,
        await (async () => {
          const yc = await getLeaveYearConfig(this.scopedPrisma, organizationId);
          return { keyOf: (d: string) => leaveYearOf(d, yc), label: (k: number) => leaveYearLabel(k, yc) };
        })(),
      );
      if (policyErrors.length) throw new BadRequestException(policyErrors.join(' '));
    }
    // A day whose leave request was REJECTED cannot be asked for again (a rejected record is kept as it is; only a new request is refused).
    // Checked for every date of the range, so the message can name the date(s). Leave imported from an old system is not held to it.
    if (!opts?.importing) {
      const rejectedRows = await this.scopedPrisma.leave.findMany({
        where: { organizationId, employeeId: actor.id, status: LeaveStatus.REJECTED },
        select: { startDate: true, endDate: true, isHalfDay: true, halfDaySession: true },
      });
      this.assertNoRejectedDates(rejectedRows, dto);
    }
    const totalDays = ruleResult.totalDays;
    const holidayDates = new Set(holidays.map((h) => h.date));
    const leaveYearCfg: LeaveYearConfig = {
      startMonth: org?.leaveYearStartMonth ?? 1,
      anchorYear: org?.leaveYearAnchorYear ?? null,
    };
    const yearParts = splitDaysByYear(
      rules,
      dto.startDate,
      dto.endDate,
      totalDays,
      holidayDates,
      weeklyOffs,
      leaveYearCfg,
    );

    // A check run (import preview): the same balance test as below, counting the days earlier rows of the file would
    // use, but nothing is written.
    if (opts?.dryRun) {
      if (isCompOffType(leaveType)) {
        throw new BadRequestException(
          'Comp-off leave cannot be imported - it depends on comp-off the employee has earned.',
        );
      }
      if (!isUnbalancedType(leaveType)) {
        for (const part of yearParts) {
          const key = `${actor.id}:${leaveType.id}:${part.year}`;
          const verdict = await this.scopedPrisma.$transaction(async (tx) => {
            const row = await this.leaveBalanceService.ensureBalanceRow(
              tx,
              actor.id,
              leaveType.id,
              part.year,
              organizationId,
            );
            const forfeited = (
              await this.leaveBalanceService.forfeitedCarryIn(
                tx,
                [row],
                organizationId,
                today,
              )
            ).get(row.id);
            return checkAffordability(
              row,
              { allowed: false, maxNegativeDays: 0 },
              part.days + (opts.virtualDays?.get(key) ?? 0),
              today,
              forfeited ?? 0,
            );
          });
          if (!verdict.ok) {
            throw new ForbiddenException(
              leaveType.allocationType === AllocationType.EVENT_BASED
                ? NO_GRANT_MESSAGE
                : `Not enough ${leaveType.name} balance for ${part.days} day(s) (${Math.max(0, verdict.available)} available). Adjust the balance first, or import it as Leave Without Pay.`,
            );
          }
        }
        for (const part of yearParts) {
          const key = `${actor.id}:${leaveType.id}:${part.year}`;
          opts.virtualDays?.set(
            key,
            (opts.virtualDays.get(key) ?? 0) + part.days,
          );
        }
      }
      return {
        dryRun: true,
        totalDays,
        leaveTypeName: leaveType.name,
      } as never;
    }

    const created = await this.scopedPrisma.$transaction(async (tx) => {
      // Row-lock the applicant's own User row so two concurrent apply()
      // calls for the same employee serialize instead of both reading the
      // same pre-transaction `otherLeaves` snapshot and both passing the
      // overlap check above — reproduced live: firing the identical leave
      // request twice at once created two separate PENDING rows for the
      // same date range. Re-checking overlap here, after the lock, against
      // a freshly re-fetched range list closes that window; the second
      // concurrent caller waits for the first to commit, then sees its
      // just-inserted row and is correctly rejected.
      await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${actor.id} FOR UPDATE`;
      // An edit replaces the original here, inside the same transaction: the original is cancelled (only if still
      // PENDING - the guarded update below makes a concurrent review or cancel win cleanly) and its balance hold given
      // back. If anything below fails, the whole transaction rolls back and the original is still there.
      if (replacing) {
        const { count } = await tx.leave.updateMany({
          where: {
            id: replacing.id,
            organizationId,
            status: replacing.status,
          },
          data: { status: LeaveStatus.CANCELLED },
        });
        if (count === 0) {
          throw new ConflictException(
            'This leave request was already reviewed or cancelled.',
          );
        }
        await this.releaseHold(tx, replacing, organizationId);
      }
      const freshOtherLeaves = await tx.leave.findMany({
        where: {
          organizationId,
          employeeId: actor.id,
          status: { in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] },
        },
        select: {
          startDate: true,
          endDate: true,
          isHalfDay: true,
          halfDaySession: true,
        },
      });
      if (!opts?.importing) {
        // Same rule once the employee's row is locked, so a request sent at the same moment as another cannot slip past it.
        this.assertNoRejectedDates(
          await tx.leave.findMany({
            where: { organizationId, employeeId: actor.id, status: LeaveStatus.REJECTED },
            select: { startDate: true, endDate: true, isHalfDay: true, halfDaySession: true },
          }),
          dto,
        );
      }
      const stillOverlaps = freshOtherLeaves.some((range) =>
        rangesOverlap(
          {
            start: range.startDate,
            end: range.endDate,
            isHalfDay: range.isHalfDay,
            halfDaySession: range.halfDaySession,
          },
          {
            start: dto.startDate,
            end: dto.endDate,
            isHalfDay: dto.isHalfDay ?? false,
            halfDaySession: dto.halfDaySession ?? null,
          },
        ),
      );
      if (stillOverlaps) {
        throw new BadRequestException(
          'This leave request overlaps with an existing pending or approved leave.',
        );
      }

      // Comp-off leave: as many days as the employee has earned (and are still valid on the leave's start date) can be
      // taken, counting what other pending comp-off requests already hold. Checked here, after the row lock above, so
      // two requests submitted together cannot both be granted the same comp-off.
      if (isCompOffType(leaveType)) {
        const [validBalance, pendingHolds] = await Promise.all([
          this.compOffService.availableOn(
            actor.id,
            organizationId,
            dto.startDate,
          ),
          tx.leave.findMany({
            where: {
              organizationId,
              employeeId: actor.id,
              leaveTypeId: leaveType.id,
              status: LeaveStatus.PENDING,
            },
            select: { totalDays: true },
          }),
        ]);
        const held = round2(pendingHolds.reduce((sum, l) => sum + l.totalDays, 0));
        const free = Math.round((validBalance - held) * 100) / 100;
        if (free + 0.001 < totalDays) {
          throw new ForbiddenException(
            `Insufficient comp-off balance: ${Math.max(0, free)} day(s) available${held > 0 ? ` (${held} day(s) are held by your pending comp-off requests)` : ''}.`,
          );
        }
      }

      if (!isCompOffType(leaveType) && !isUnbalancedType(leaveType)) {
        // By default leave never goes negative: once the quota is used up the employee applies Leave Without Pay for
        // the extra days (pay is deducted for those). The company-wide Allow Negative Leave Balance switch changes
        // that - see negativeBalanceRuleFor: below zero without limit, or up to what the type still credits this year.
        // (Under "Mark as Loss of Pay" apply() has already cut the request, so what reaches here always fits.) A
        // setting on the leave type itself is ignored.
        const orgSwitches = readOrgLeaveSwitches(org?.policies);
        // A leave spanning New Year takes each year's days from that year's balance.
        for (const part of yearParts) {
          const row = await this.leaveBalanceService.ensureBalanceRow(
            tx,
            actor.id,
            leaveType.id,
            part.year,
            organizationId,
          );
          // Cheap fail-fast against the pre-hold snapshot — good enough to
          // reject an obviously-unaffordable request without touching the
          // row, but NOT the authoritative check: two concurrent apply()
          // calls for the same employee+leaveType+year can both read this
          // same snapshot before either commits its hold below, so both
          // would pass here even if only one can actually be afforded.
          const forfeited = (
            await this.leaveBalanceService.forfeitedCarryIn(
              tx,
              [row],
              organizationId,
              today,
            )
          ).get(row.id);
          const preflight = checkAffordability(
            row,
            negativeBalanceRuleFor(orgSwitches, leaveType, row),
            part.days,
            today,
            forfeited ?? 0,
          );
          if (!preflight.ok) {
            throw new ForbiddenException(
              leaveType.allocationType === AllocationType.EVENT_BASED
                ? NO_GRANT_MESSAGE
                : INSUFFICIENT_BALANCE_MESSAGE,
            );
          }
          // Atomic increment, not `row.pending + totalDays` — the latter is a
          // read-modify-write against the JS-side value captured before this
          // statement runs, so two concurrent apply() calls for the same
          // employee+leaveType+year (each starting from the same stale read)
          // would each overwrite rather than accumulate, losing one of the
          // two pending holds. Prisma's `increment` compiles to `SET pending
          // = pending + $1`, which Postgres applies against the row's
          // current value under the row lock the UPDATE itself takes, so the
          // second concurrent writer serializes behind the first instead of
          // clobbering it.
          await tx.leaveBalance.updateMany({
            where: { id: row.id, organizationId },
            data: { pending: { increment: part.days } },
          });
          // The authoritative check, re-read AFTER the hold above — by the
          // time this runs, a concurrent apply() that got here first has
          // already committed its own increment (this UPDATE serialized
          // behind its row lock), so `rowAfterHold.pending` reflects BOTH
          // holds, not the stale pre-hold snapshot the preflight check saw.
          // Passing requestedDays=0 here checks "is the balance still
          // affordable now that this request's own days are already held".
          const rowAfterHold = await tx.leaveBalance.findFirstOrThrow({
            where: { id: row.id, organizationId },
          });
          const affordability = checkAffordability(
            rowAfterHold,
            negativeBalanceRuleFor(orgSwitches, leaveType, rowAfterHold),
            0,
            today,
            forfeited ?? 0,
          );
          if (!affordability.ok) {
            throw new ForbiddenException(INSUFFICIENT_BALANCE_MESSAGE);
          }
        }
      }

      return tx.leave.create({
        data: {
          organizationId,
          employeeId: actor.id,
          // Point-in-time snapshot — see the schema comment on
          // Leave.departmentId. Set once, here, and never touched again
          // even if the employee is later transferred.
          departmentId: actor.departmentId,
          leaveTypeId: leaveType.id,
          startDate: dto.startDate,
          endDate: dto.endDate,
          isHalfDay: dto.isHalfDay ?? false,
          halfDaySession: dto.halfDaySession,
          totalDays,
          remarks: dto.remarks ?? '',
          attachmentUrl: dto.attachmentUrl,
          editedFromLeaveId: replacing?.id ?? null,
          // Stored when the leave spans a leave-year boundary, and always under a non-calendar leave year (so a later
          // change of the leave-year setting cannot move where this leave's days were charged).
          yearSplit:
            yearParts.length > 1 || leaveYearCfg.startMonth !== 1
              ? (yearParts as unknown as Prisma.InputJsonValue)
              : Prisma.JsonNull,
        },
      });
    });

    if (!opts?.importing) {
      await this.notifyNewLeaveApplication(created, actor, organizationId);
    }
    return created;
  }

  // An Admin / HR records a leave for employees who could not apply themselves (a phone call, a missed application): it is
  // approved straight away. It goes through the leave-import code for each person, so the balance is deducted, attendance
  // turns into On Leave / Half Day, payroll inputs are flagged, a locked payroll month is refused and overlapping leave is
  // caught - minus the application-time rules (notice, backdating limits, documents), which an HR override does not apply.
  // The reply lists each person's result; a refused one never stops the others. Only an Admin may do it for an HR/Admin.
  // Days in a leave's range that already have recorded or punched attendance: the leave import leaves them as they are and says so.
  private async keptWorkedDaysNote(organizationId: string, employeeId: string, startDate: string, endDate: string, tense: 'will be' | 'were', replaced = false): Promise<string> {
    const rows = await this.scopedPrisma.attendance.findMany({
      where: { organizationId, employeeId, date: { gte: startDate, lte: endDate } },
      select: { date: true, status: true, source: true },
      orderBy: { date: 'asc' },
    });
    const kept = rows.filter((r) => isWorkedByPerson(r)).map((r) => r.date);
    if (kept.length === 0) return '';
    return ` ${kept.length} day(s) already have attendance recorded (${kept.map(dmyText).join(', ')}) and ${tense} ${replaced ? 'replaced by this leave' : 'left as they are'}.`;
  }

  async manualLeave(
    dto: ManualLeaveDto,
    actor: Actor,
    organizationId: string,
  ): Promise<ImportLeavesResult> {
    if (dto.endDate < dto.startDate) {
      throw new BadRequestException('The end date cannot be before the start date.');
    }
    await this.assertNotTooFarAhead(dto.startDate, dto.endDate, organizationId);
    const leaveType = await this.scopedPrisma.leaveType.findFirst({
      where: { id: dto.leaveTypeId, organizationId, isActive: true },
    });
    if (!leaveType) throw new NotFoundException('Leave type not found.');
    const people = await this.scopedPrisma.user.findMany({
      where: { id: { in: dto.employeeIds }, organizationId },
      select: { id: true, employeeId: true },
    });
    const codeById = new Map(people.map((p) => [p.id, p.employeeId]));
    const rows = dto.employeeIds.map((id) => ({
      employeeId: codeById.get(id) ?? '',
      leaveType: leaveType.code,
      startDate: dto.startDate,
      endDate: dto.endDate,
      halfDay: dto.isHalfDay ? 'yes' : 'no',
      session: dto.halfDaySession === 'SECOND_HALF' ? 'second' : 'first',
      reason: dto.remarks ?? '',
    }));
    return this.importLeaves({ rows, dryRun: false }, actor, organizationId, true);
  }

  // Leave import (migration): records leave that already happened - and was approved on the old system - for many
  // employees at once. Each row goes through the same code as a real application and approval (balance deducted,
  // attendance days turned into On Leave / Half Day, payroll inputs flagged), minus what only makes sense for a live
  // request: no application-time rules, no notifications, no balance for comp-off. With dryRun (the default) nothing is
  // saved and every row says what would happen; rows are checked in order, so two rows of one file for the same person
  // overlap-check and balance-check against each other.
  async importLeaves(
    dto: ImportLeavesDto,
    importer: Actor,
    organizationId: string,
    // True when an Admin/HR records a live leave on an employee's behalf (see manualLeave): the same code runs, but the
    // leave says who recorded it, the audit entry is its own, and the employee is told.
    manual = false,
  ): Promise<ImportLeavesResult> {
    const dryRun = dto.dryRun !== false;
    const str = (v: unknown) =>
      v === undefined || v === null ? '' : String(v).trim();
    const yes = (v: unknown) => /^(y|yes|true|1)$/i.test(str(v));

    const codes = [
      ...new Set(dto.rows.map((r) => str(r.employeeId).toLowerCase())),
    ].filter(Boolean);
    const employees = codes.length
      ? await this.scopedPrisma.user.findMany({
          where: { organizationId },
          omit: { password: true },
        })
      : [];
    const byCode = new Map(
      employees.map((e) => [e.employeeId.toLowerCase(), e]),
    );
    const leaveTypes = await this.scopedPrisma.leaveType.findMany({
      where: { organizationId, isActive: true },
    });
    // A leave type written any common way: its code or name in any case, with or without spaces, dots or the word
    // "leave" ("CL", "C.L.", "Casual", "casual leave" all find Casual Leave).
    const typeKey = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/leaves?$/, '') || v.toLowerCase();
    const typeByKey = new Map<string, LeaveType>();
    for (const t of leaveTypes) {
      typeByKey.set(t.code.toLowerCase(), t);
      typeByKey.set(t.name.toLowerCase(), t);
    }
    for (const t of leaveTypes) {
      for (const k of [typeKey(t.code), typeKey(t.name)]) if (!typeByKey.has(k)) typeByKey.set(k, t);
    }

    const results: ImportLeaveRowResult[] = [];
    const virtualDays = new Map<string, number>();
    const rangesByEmployee = new Map<
      string,
      NonNullable<ImportOptions['extraRanges']>
    >();

    const tick = trackProgress(dto.rows.length);
    for (const [i, row] of dto.rows.entries()) {
      tick();
      const out: ImportLeaveRowResult = {
        row: i + 1,
        employeeId: str(row.employeeId),
        leaveType: str(row.leaveType),
        startDate: str(row.startDate),
        endDate: str(row.endDate),
        status: 'ERROR',
      };
      results.push(out);
      try {
        const employee = byCode.get(str(row.employeeId).toLowerCase());
        if (!employee) throw new BadRequestException('Unknown employee ID.');
        out.employeeName = employee.name;
        // Same boundary as editing someone's personal data: only an Admin touches an HR or Admin employee's record.
        if (
          importer.role !== Role.ADMIN &&
          (employee.role === Role.ADMIN || employee.role === Role.HR)
        ) {
          throw new ForbiddenException(
            'Only an Admin can record leave for an HR or Admin employee.',
          );
        }
        const leaveType = typeByKey.get(str(row.leaveType).toLowerCase()) ?? typeByKey.get(typeKey(str(row.leaveType)));
        if (!leaveType) {
          throw new BadRequestException(
            'Unknown leave type (use the leave type code or name).',
          );
        }
        if (
          !isValidCalendarDateString(out.startDate) ||
          !isValidCalendarDateString(out.endDate)
        ) {
          throw new BadRequestException(
            'Start and end dates must be real dates (DD-MM-YYYY).',
          );
        }
        const isHalfDay = yes(row.halfDay);
        let halfDaySession: HalfDaySession | undefined;
        if (isHalfDay) {
          if (out.startDate !== out.endDate) {
            throw new BadRequestException(
              'A half day must start and end on the same date.',
            );
          }
          const sessionText = str(row.session).toLowerCase();
          halfDaySession = sessionText.startsWith('s')
            ? HalfDaySession.SECOND_HALF
            : HalfDaySession.FIRST_HALF;
        }
        // The payroll month must still be open: approved leave rewrites that month's attendance and pay inputs.
        await assertPayrollMonthsUnlocked(
          this.scopedPrisma,
          organizationId,
          employee.id,
          monthsBetween(out.startDate, out.endDate),
          'leave',
          { startDate: out.startDate, endDate: out.endDate },
        );

        const leaveDto: ApplyLeaveDto = {
          leaveType: leaveType.id,
          startDate: out.startDate,
          endDate: out.endDate,
          isHalfDay,
          halfDaySession,
          remarks: manual
            ? `Recorded by ${importer.name} on behalf of the employee${str(row.reason) ? `: ${str(row.reason)}` : ''}`
            : `Imported leave${str(row.reason) ? `: ${str(row.reason)}` : ''}`,
        };
        const extraRanges = rangesByEmployee.get(employee.id) ?? [];
        if (dryRun) {
          const checked = (await this.createLeaveInternal(
            leaveDto,
            employee,
            organizationId,
            undefined,
            { importing: true, dryRun: true, extraRanges, virtualDays },
          )) as unknown as { totalDays: number };
          out.totalDays = checked.totalDays;
          out.status = 'OK';
          out.message = `Would record ${checked.totalDays} day(s) of ${leaveType.name}.${await this.keptWorkedDaysNote(organizationId, employee.id, out.startDate, out.endDate, 'will be', dto.replaceWorked)}`;
          extraRanges.push({
            start: out.startDate,
            end: out.endDate,
            isHalfDay,
            halfDaySession: halfDaySession ?? null,
          });
          rangesByEmployee.set(employee.id, extraRanges);
        } else {
          // Read before approving: afterwards the days no longer look worked.
          const workedNote = await this.keptWorkedDaysNote(organizationId, employee.id, out.startDate, out.endDate, 'were', dto.replaceWorked);
          const created = await this.createLeaveInternal(
            leaveDto,
            employee,
            organizationId,
            undefined,
            { importing: true },
          );
          try {
            await this.applyDecision(
              created,
              leaveType,
              'APPROVED',
              manual
                ? `Recorded and approved by ${importer.name} on behalf of the employee.`
                : 'Imported from the previous system.',
              importer.id,
              organizationId,
              true,
              !dto.replaceWorked,
            );
          } catch (err) {
            // Approval failed after the request was saved: take the request (and its balance hold) back out so a
            // half-imported row never lingers as a pending leave.
            await this.scopedPrisma.$transaction(async (tx) => {
              await tx.leave.updateMany({
                where: { id: created.id, organizationId },
                data: { status: LeaveStatus.CANCELLED },
              });
              await this.releaseHold(tx, created, organizationId);
            });
            throw err;
          }
          out.totalDays = created.totalDays;
          out.status = 'IMPORTED';
          out.message = `Recorded ${created.totalDays} day(s) of ${leaveType.name}.${workedNote}`;
          if (manual) {
            await this.notificationsService
              .create({
                organizationId,
                userId: employee.id,
                title: 'Leave Recorded for You',
                message: `${importer.name} recorded and approved ${created.totalDays} day(s) of ${leaveType.name} for you, from ${dmyText(out.startDate)} to ${dmyText(out.endDate)}.`,
                category: NotificationCategory.LEAVE,
              })
              .catch(() => undefined);
          }
          await this.auditLogService.log({
            actorId: importer.id,
            action: manual ? 'LEAVE_RECORDED_ON_BEHALF' : 'LEAVE_IMPORTED',
            module: 'LEAVE',
            organizationId,
            targetId: created.id,
            details: {
              employeeId: employee.id,
              leaveType: leaveType.code,
              startDate: out.startDate,
              endDate: out.endDate,
              totalDays: created.totalDays,
            },
          });
        }
      } catch (err) {
        out.status = 'ERROR';
        out.message =
          err instanceof Error
            ? err.message
            : 'The row could not be processed.';
      }
    }

    const imported = results.filter((r) => r.status === 'IMPORTED').length;
    const ok = results.filter((r) => r.status === 'OK').length;
    const failed = results.filter((r) => r.status === 'ERROR').length;
    if (!dryRun && !manual) {
      await this.auditLogService.log({
        actorId: importer.id,
        action: 'LEAVE_IMPORT_RUN',
        module: 'LEAVE',
        organizationId,
        details: { rows: results.length, imported, failed },
      });
    }
    return {
      dryRun,
      total: results.length,
      ok,
      imported,
      failed,
      rows: results,
    };
  }

  // The original release notifies the employee's department head, or (if there is
  // none, or the applicant IS the department head) all HR — ported here
  // against reportingManagerId rather than Department.departmentHeadId,
  // since that's the field the review() approval check actually uses in
  // this system.
  // The employee asks for an approved leave that has already started to be cancelled. Nothing changes until an
  // approver decides (decideCancelRequest); the leave stays approved and keeps counting until then.
  async requestCancel(
    id: string,
    dto: RequestLeaveCancelDto,
    actor: Actor,
    organizationId: string,
  ) {
    const leave = await this.findByIdOrThrow(id, organizationId);
    if (leave.employeeId !== actor.id) {
      throw new ForbiddenException(
        "You cannot ask to cancel another employee's leave.",
      );
    }
    await this.assertLeaveNotFrozen(actor, organizationId, String(leave.startDate));
    if (leave.status !== LeaveStatus.APPROVED) {
      throw new BadRequestException(
        'Only an approved leave needs a cancellation request.',
      );
    }
    if (leave.cancelRequestedAt) {
      throw new BadRequestException(
        'A cancellation request for this leave is already waiting for a decision.',
      );
    }
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true, policies: true },
    });
    const tz = org?.timezone ?? 'Asia/Kolkata';
    const today = todayInOrgTz(tz);
    // An Admin cancels their own leave directly: a request would wait for an approver who is not there.
    if (actor.role === Role.ADMIN) {
      return this.performCancel(id, leave, actor, organizationId, false);
    }
    if (leaveTaken(leave, today)) {
      throw new BadRequestException(
        'This leave has already been taken, so it can no longer be cancelled. Ask HR if it needs correcting.',
      );
    }
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('Tell your approver why this leave should be cancelled.');
    }
    const { count } = await this.scopedPrisma.leave.updateMany({
      where: { id, organizationId, status: LeaveStatus.APPROVED, cancelRequestedAt: null },
      data: {
        cancelRequestedAt: new Date(),
        cancelRequestReason: reason,
        cancelRequestDeclinedComments: '',
      },
    });
    if (count === 0) {
      throw new ConflictException('This leave changed - refresh and try again.');
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'LEAVE_CANCEL_REQUESTED',
      module: 'LEAVE',
      organizationId,
      targetId: id,
      details: {
        employeeId: leave.employeeId,
        startDate: leave.startDate,
        endDate: leave.endDate,
        reason,
      },
    });
    await this.notifyCancelRequested(leave, actor, reason, organizationId);
    return this.findByIdOrThrow(id, organizationId);
  }

  // A manager (their department), HR or Admin approves or declines a cancellation request. Approving cancels the leave
  // exactly as a direct cancellation would (balance returned, attendance reverted, locked payroll months refuse).
  async decideCancelRequest(
    id: string,
    dto: DecideLeaveCancelDto,
    actor: Actor,
    organizationId: string,
  ) {
    const leave = await this.findByIdOrThrow(id, organizationId);
    await this.assertLeaveNotFrozen(actor, organizationId, String(leave.startDate));
    if (leave.status !== LeaveStatus.APPROVED || !leave.cancelRequestedAt) {
      throw new BadRequestException(
        'There is no cancellation request waiting on this leave.',
      );
    }
    const comments = dto.comments?.trim() ?? '';
    if (dto.decision === 'REJECTED' && !comments) {
      throw new BadRequestException(
        'A comment is required when declining a cancellation request.',
      );
    }
    await assertManagerScopeOrDelegate(
      this.scopedPrisma,
      this.delegationService,
      actor,
      organizationId,
      leave.employeeId,
    );
    if (dto.decision === 'APPROVED') {
      const cancelled = await this.performCancel(
        id,
        leave,
        actor,
        organizationId,
        true,
        leave.cancelRequestReason ?? '',
        true,
      );
      await this.notifyCancelDecision(leave, 'APPROVED', comments, organizationId);
      return cancelled;
    }
    // Only the decision that finds the request still waiting counts: a second approver (or a stale screen) after the
    // request was already cancelled or declined is told so, and nothing is recorded or sent twice.
    const declined = await this.scopedPrisma.leave.updateMany({
      where: {
        id,
        organizationId,
        status: LeaveStatus.APPROVED,
        cancelRequestedAt: { not: null },
      },
      data: { cancelRequestedAt: null, cancelRequestDeclinedComments: comments },
    });
    if (declined.count === 0) {
      throw new ConflictException('This cancellation request was already decided.');
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'LEAVE_CANCEL_DECLINED',
      module: 'LEAVE',
      organizationId,
      targetId: id,
      details: {
        employeeId: leave.employeeId,
        startDate: leave.startDate,
        endDate: leave.endDate,
        comments,
      },
    });
    await this.notifyCancelDecision(leave, 'REJECTED', comments, organizationId);
    return this.findByIdOrThrow(id, organizationId);
  }

  // Tells whoever approves this employee's leave (their reporting manager, else HR/Admin) that a cancellation is asked.
  private async notifyCancelRequested(
    leave: Leave,
    actor: Actor,
    reason: string,
    organizationId: string,
  ) {
    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    const title = 'Leave Cancellation Request';
    const message = `${actor.name} asked to cancel the approved leave from ${formatDateDisplay(leave.startDate, '', dateFormat, timeZone)} to ${formatDateDisplay(leave.endDate, '', dateFormat, timeZone)}. Reason: ${reason}`;
    const recipients = await this.notificationsService.reviewersFor(organizationId, actor, true);
    await this.notificationsService.createMany(
      recipients.map((userId) => ({
        organizationId,
        userId,
        title,
        message,
        category: NotificationCategory.LEAVE,
        pushKind: 'APPROVAL' as const,
      })),
    );
  }

  private async notifyCancelDecision(
    leave: Leave,
    decision: 'APPROVED' | 'REJECTED',
    comments: string,
    organizationId: string,
  ) {
    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    await this.notificationsService.create({
      organizationId,
      userId: leave.employeeId,
      title: `Leave Cancellation ${decision === 'APPROVED' ? 'Approved' : 'Declined'}`,
      message: `Your request to cancel the leave from ${formatDateDisplay(leave.startDate, '', dateFormat, timeZone)} to ${formatDateDisplay(leave.endDate, '', dateFormat, timeZone)} was ${decision === 'APPROVED' ? 'approved - the leave is cancelled' : 'declined'}.${comments ? ` Comments: ${comments}` : ''}`,
      category: NotificationCategory.LEAVE,
    });
  }

  private async notifyNewLeaveApplication(
    leave: Leave,
    actor: Actor,
    organizationId: string,
  ) {
    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    const title = 'New Leave Application';
    const message = `${actor.name} applied for leave from ${formatDateDisplay(leave.startDate, '', dateFormat, timeZone)} to ${formatDateDisplay(leave.endDate, '', dateFormat, timeZone)}.`;

    // The reporting managers and the department head; with none, the HR assigned to the employee (see
    // NotificationsService.reviewersFor).
    const recipients = await this.notificationsService.reviewersFor(organizationId, actor, true);
    await this.notificationsService.createMany(
      recipients.map((userId) => ({
        organizationId,
        userId,
        title,
        message,
        category: NotificationCategory.LEAVE,
        pushKind: 'APPROVAL' as const,
      })),
    );
  }

  private async resolveViewTarget(
    employeeIdParam: string | undefined,
    actor: Actor,
    organizationId: string,
  ): Promise<string> {
    if (!employeeIdParam || employeeIdParam === actor.id) return actor.id;
    if (!APPROVE_ROLES.includes(actor.role)) {
      throw new ForbiddenException(
        "You cannot view another employee's leave balance.",
      );
    }
    // An id that is not an employee of this organisation (another company's, or none at all) is "not found" - the same
    // answer every other employee endpoint gives, instead of an empty result that looks like a real employee.
    const exists = await this.scopedPrisma.user.findFirst({
      where: { id: employeeIdParam, organizationId },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException('Employee not found.');
    await assertManagerDeptScope(
      this.scopedPrisma,
      actor,
      organizationId,
      employeeIdParam,
    );
    return employeeIdParam;
  }

  private async findByIdOrThrow(
    id: string,
    organizationId: string,
  ): Promise<Leave> {
    const leave = await this.scopedPrisma.leave.findFirst({
      where: { id, organizationId },
    });
    if (!leave) throw new NotFoundException('Leave request not found.');
    return leave;
  }
}
