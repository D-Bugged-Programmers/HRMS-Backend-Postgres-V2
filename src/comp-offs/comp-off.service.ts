// Purpose: Manages comp-off (compensatory time off) earning, review, expiry, and consumption.
// Responsibilities: Owns comp-off CRUD, balance calculation and expiry sweeping; exposes
// consumeForLeave()/releaseForLeave() for LeavesService to debit/credit balance transactionally when a
// COMPOFF-type Leave is approved or cancelled, rather than duplicating comp-off math there.
// Important: consumeForLeave() throws on insufficient balance rather than partially consuming — callers
// must check availability before approving. sweepExpired() runs inline before reads, not on a cron.
import { round2 } from '../common/round';
import {
  AUTO_APPROVAL_NOTE,
  findAutoApprover,
  loadAutoApproval,
  compOffQualifies,
} from '../common/auto-approval';
import { isEmployedOn } from '../common/managers';
import { todayInOrgTz } from '../common/org-date';
import { holidayInEffect } from '../holidays/holiday-in-effect';
import {
  isWeeklyOff,
    resolveShiftConfigFor,
  type OrganizationAttendancePrefs
} from '../attendance/attendance-shift-config';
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
  CompOff,
  CompOffStatus,
  Department,
  NotificationCategory,
  Prisma,
  Role,
  User,
} from '@prisma/client';
import { LEAVE_TYPE_CODES } from '../common/reserved-codes';
import { isEligible } from '../leave-balances/leave-eligibility';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { CreateCompOffDto } from './dto/create-comp-off.dto';
import { CreateCompOffsDto, PreviewCompOffDto } from './dto/comp-off-dates.dto';
import { ReviewCompOffDto } from './dto/review-comp-off.dto';
import { CancelCompOffDto, WithdrawCompOffDto } from './dto/cancel-comp-off.dto';
import {
  consumeCompOff,
  releaseCompOff,
  sumAvailable,
  sumAvailableOn,
} from './comp-off-consumption';
import { PayrollSettingsService } from '../payroll-settings/payroll-settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { ListCompOffsQueryDto } from './dto/list-comp-offs-query.dto';
import { paginate, skip } from '../common/pagination';
import {
  assertManagerDeptScope,
  assertManagerScopeOrDelegate,
  assertNotSelfApproval,
  deptScopedEmployeeIds,
  isScopedReviewer,
} from '../common/dept-scope';
import { ApprovalDelegationService } from '../approval-delegation/approval-delegation.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import {
  formatDateDisplay,
  resolveOrgDateTimeFormat,
  dmyText,
} from '../payroll/format-date';

import { requireReason } from '../common/require-reason';
import { orgToday } from '../common/org-today';
type Actor = Omit<User, 'password'>;

// The original release's LEAVE_APPROVE_ROLES — may raise/view comp-off on someone
// else's behalf.
const APPROVE_ROLES: Role[] = [Role.ADMIN, Role.HR, Role.MANAGER];

const CONSUMABLE_STATUSES: CompOffStatus[] = [
  CompOffStatus.APPROVED,
  CompOffStatus.PARTIALLY_AVAILED,
];

const DUPLICATE_CLAIM_MESSAGE =
  'A comp-off request for this date already exists. If your previous request for this date was rejected, you may resubmit it.';

@Injectable()
export class CompOffService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly payrollSettingsService: PayrollSettingsService,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly delegationService: ApprovalDelegationService,
    private readonly auditLogService: AuditLogService,
    private readonly timelineService: EmployeeTimelineService,
    private readonly emailTemplatesService: EmailTemplatesService,
  ) {}

  // Who may claim at all: the company's Comp-Off leave type has to be on, and this person has to be eligible for it (the same eligibility the
  // type applies to leave: employee type, gender and so on). Earned credits and past claims are never touched by a later change here; only
  // new claims are refused.
  private async assertEligibleToClaim(
    employee: NonNullable<Awaited<ReturnType<CompOffService['loadEarner']>>>,
    organizationId: string,
  ) {
    const type = await this.scopedPrisma.leaveType.findFirst({
      where: { organizationId, code: LEAVE_TYPE_CODES.COMPOFF, isActive: true },
    });
    if (!type) throw new BadRequestException('Comp-off is not switched on for your company.');
    if (!isEligible(type, employee)) throw new BadRequestException('You are not eligible for comp-off. Please speak to HR.');
  }

  /** canClaim: may start a new claim now; claimBlockedReason: why not (null when they can). Read-only. */
  private async claimEligibility(
    employeeId: string,
    organizationId: string,
  ): Promise<{ canClaim: boolean; claimBlockedReason: string | null }> {
    const employee = await this.loadEarner(employeeId, organizationId);
    if (!employee) return { canClaim: false, claimBlockedReason: 'Employee not found.' };
    try {
      await this.assertEligibleToClaim(employee, organizationId);
      return { canClaim: true, claimBlockedReason: null };
    } catch (err) {
      if (err instanceof BadRequestException) return { canClaim: false, claimBlockedReason: err.message };
      throw err;
    }
  }

  // When may a worked day still be claimed? Two rules, both judged on the company's own calendar day: the company's claim window
  // (compOffClaimWithinDays: the worked day is at most that many days back, the boundary day included), and, always, that the credit
  // would not already be expired (a claim older than compOffExpiryDays would be created expired). Returns the reason, or null.
  private claimWindowProblem(
    date: string,
    today: string,
    settings: { compOffClaimWithinDays: number | null; compOffExpiryDays: number },
  ): string | null {
    const daysBack = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
    const within = settings.compOffClaimWithinDays;
    if (within !== null && daysBack > within) {
      return `Comp-off can be claimed within ${within} day${within === 1 ? '' : 's'} of the day worked. This date is outside that period; please speak to HR.`;
    }
    if (settings.compOffExpiryDays > 0 && daysBack > settings.compOffExpiryDays) {
      return `Comp-off expires ${settings.compOffExpiryDays} days after the day worked, so this date is too old to claim.`;
    }
    return null;
  }

  async earn(dto: CreateCompOffDto, actor: Actor, organizationId: string) {
    const targetEmployeeId =
      dto.employeeId && APPROVE_ROLES.includes(actor.role)
        ? dto.employeeId
        : actor.id;
    // A MANAGER may only earn comp-off on behalf of their own department's
    // employees — ADMIN/HR are unrestricted, EMPLOYEE never reaches this
    // branch since targetEmployeeId already collapses to actor.id above.
    if (dto.employeeId && actor.role === Role.MANAGER) {
      await assertManagerDeptScope(
        this.scopedPrisma,
        actor,
        organizationId,
        targetEmployeeId,
      );
    }

    // Today in the organisation's own time zone: the server's UTC date is still yesterday for the first hours of an Indian
    // morning, which refused a comp-off for the day just worked.
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    if (dto.earnedForDate > today) {
      throw new BadRequestException('earnedForDate cannot be in the future.');
    }

    const targetEmployee = await this.scopedPrisma.user.findFirst({
      where: { id: targetEmployeeId, organizationId },
      include: { department: true },
    });
    if (!targetEmployee) throw new NotFoundException('Employee not found.');
    if (!targetEmployee.isActive) {
      throw new BadRequestException(
        'Comp-off cannot be earned for a deactivated employee.',
      );
    }
    const settings =
      await this.payrollSettingsService.getOrCreate(organizationId);
    // Checked on the server whatever the app sent, before anything is created.
    const tooOld = this.claimWindowProblem(dto.earnedForDate, today, settings);
    if (tooOld) throw new BadRequestException(tooOld);
    await this.assertEligibleToClaim(targetEmployee, organizationId);
    await this.assertCanEarnOn(
      targetEmployee,
      targetEmployeeId,
      dto.earnedForDate,
      organizationId,
    );
    // Valid for the org's compOffExpiryDays after the date it was earned for; 0 means it never expires.
    let expiryDate: string | null = null;
    if (settings.compOffExpiryDays > 0) {
      const expiry = new Date(`${dto.earnedForDate}T00:00:00.000Z`);
      expiry.setUTCDate(expiry.getUTCDate() + settings.compOffExpiryDays);
      expiryDate = expiry.toISOString().slice(0, 10);
    }

    // The check above is only for a quick, clear answer: the database's own unique index (one non-rejected claim per person and day)
    // is what stops two requests sent together from both being created, and that refusal gets the same answer.
    let compOff: Awaited<ReturnType<typeof this.scopedPrisma.compOff.create>>;
    try {
      compOff = await this.scopedPrisma.compOff.create({
        data: {
          organizationId,
          employeeId: targetEmployeeId,
          earnedForDate: dto.earnedForDate,
          reason: dto.reason ?? '',
          daysEarned: dto.daysEarned ?? 1,
          expiryDate,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(DUPLICATE_CLAIM_MESSAGE);
      }
      throw err;
    }

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'COMP_OFF_EARNED',
      module: 'LEAVE',
      organizationId,
      targetId: compOff.id,
      details: {
        employeeId: targetEmployeeId,
        earnedForDate: dto.earnedForDate,
        daysEarned: compOff.daysEarned,
      },
    });
    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    await this.timelineService.logEvent({
      organizationId,
      employeeId: targetEmployeeId,
      eventKey: 'COMP_OFF_REQUESTED',
      performedById: actor.id,
      description: `Comp-off requested for ${formatDateDisplay(dto.earnedForDate, '', dateFormat, timeZone)}.`,
    });
    // Companies that turned on automatic approval: a self-raised request for a day off that the punches confirm was worked
    // (checked above), within the allowed days, is approved right away through the normal review path.
    if (
      targetEmployeeId === actor.id &&
      compOff.status === 'PENDING' &&
      (await this.punchesConfirm(targetEmployeeId, dto.earnedForDate, compOff.daysEarned, organizationId))
    ) {
      const approved = await this.tryAutoApprove(
        compOff.id,
        compOff.daysEarned,
        actor,
        organizationId,
      );
      if (approved) return approved;
    }
    // Only a request the employee raised for themselves is waiting on someone; one a reviewer logged on their behalf
    // is not.
    if (targetEmployeeId === actor.id && compOff.status === 'PENDING') {
      await this.notificationsService.notifyReviewers({
        organizationId,
        requester: actor,
        title: 'Comp-Off Requested',
        message: `${actor.name} requested comp-off for ${formatDateDisplay(dto.earnedForDate, '', dateFormat, timeZone)}, pending your approval.`,
        category: NotificationCategory.ATTENDANCE,
        managerFirst: true,
      });
    }

    return compOff;
  }

  async findAll(
    query: ListCompOffsQueryDto,
    actor: Actor,
    organizationId: string,
  ) {
    await this.sweepExpired(organizationId);

    const where: Prisma.CompOffWhereInput = { organizationId };
    if (actor.role === Role.EMPLOYEE) {
      where.employeeId = actor.id;
    } else if (
      await isScopedReviewer(this.scopedPrisma, actor, organizationId)
    ) {
      const deptIds = await deptScopedEmployeeIds(
        this.scopedPrisma,
        actor,
        organizationId,
      );
      if (query.employeeId) {
        // Narrows to one department member (or the manager themself, for
        // "My Comp-Off") instead of the whole department — never widens
        // it: the requested id must already be within the manager's own
        // dept scope, same boundary the unfiltered branch below enforces.
        if (!deptIds.includes(query.employeeId)) {
          throw new ForbiddenException(
            "Not authorized to view this employee's comp-offs.",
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

    return paginate(
      () =>
        this.scopedPrisma.compOff.findMany({
          where,
          include: {
            employee: { select: { id: true, name: true, employeeId: true, profileImage: true } },
            // Who decided it, so the approvals lists can show a Decided by column.
            approvedBy: { select: { id: true, name: true } },
          },
          // Requests still waiting for a decision come first (PENDING is the first value of the status enum), so a new
          // request is on the first page for the approver however many past records there are.
          orderBy: [
            { status: 'asc' },
            ...EMPLOYEE_RELATION_ORDER_BY,
            { createdAt: 'desc' },
          ],
          skip: skip(query.page, query.limit),
          take: query.limit,
        }),
      () => this.scopedPrisma.compOff.count({ where }),
      query.page,
      query.limit,
    );
  }

  async balance(
    employeeId: string | undefined,
    actor: Actor,
    organizationId: string,
  ) {
    const targetEmployeeId =
      employeeId && APPROVE_ROLES.includes(actor.role) ? employeeId : actor.id;
    // Same MANAGER-own-department restriction as earn() — a MANAGER must
    // not be able to read another department's employee's comp-off balance.
    if (employeeId && actor.role === Role.MANAGER) {
      await assertManagerDeptScope(
        this.scopedPrisma,
        actor,
        organizationId,
        targetEmployeeId,
      );
    }
    const pending = await this.pendingForEmployees(
      [targetEmployeeId],
      organizationId,
    );
    const claimWindow = await this.claimWindow(organizationId);
    return {
      claimWindow,
      // Whether this person may start a NEW claim now (the same check a claim goes through), so the app can say so instead
      // of offering a form that would be refused. Their earlier claims and balance are listed whatever this says.
      ...(await this.claimEligibility(targetEmployeeId, organizationId)),
      available: await this.available(targetEmployeeId, organizationId),
      // Waiting for a decision: comp-off earned but not yet approved, and comp-off leave applied for but not yet
      // approved (it is only taken off `available` once approved).
      pendingRequests: pending.get(targetEmployeeId)?.requests ?? 0,
      pendingLeave: pending.get(targetEmployeeId)?.leaveDays ?? 0,
    };
  }

  /** For the claim form: how far back a day worked can still be claimed (the earliest date; null = no limit) and why. */
  async claimWindow(organizationId: string) {
    const [org, settings] = await Promise.all([
      this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } }),
      this.payrollSettingsService.getOrCreate(organizationId),
    ]);
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    const limits = [settings.compOffClaimWithinDays, settings.compOffExpiryDays > 0 ? settings.compOffExpiryDays : null].filter((n): n is number => n !== null);
    const days = limits.length ? Math.min(...limits) : null;
    const earliest = days === null ? null : new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
    return { today, withinDays: settings.compOffClaimWithinDays, expiryDays: settings.compOffExpiryDays, earliestDate: earliest };
  }

  // Per employee: comp-off earned (approved, whether or not it has been used since) and days of it used, so a balance
  // can read "used / earned" like a leave type. Expired, rejected and still-pending comp-off is not counted.
  async ledgerForEmployees(
    employeeIds: string[],
    organizationId: string,
  ): Promise<Map<string, { earned: number; used: number }>> {
    const result = new Map<string, { earned: number; used: number }>();
    if (employeeIds.length === 0) return result;
    const rows = await this.scopedPrisma.compOff.groupBy({
      by: ['employeeId'],
      where: {
        organizationId,
        employeeId: { in: employeeIds },
        status: {
          in: [
            CompOffStatus.APPROVED,
            CompOffStatus.PARTIALLY_AVAILED,
            CompOffStatus.AVAILED,
          ],
        },
      },
      _sum: { daysEarned: true, daysAvailed: true },
    });
    const round = (n: number) => Math.round(n * 100) / 100;
    for (const r of rows) {
      result.set(r.employeeId, {
        earned: round(r._sum.daysEarned ?? 0),
        used: round(r._sum.daysAvailed ?? 0),
      });
    }
    return result;
  }

  // Per employee: days of comp-off earned and awaiting approval, and days of comp-off leave applied for and awaiting
  // approval. Neither is in `available` yet, so HR would otherwise not see that something is waiting.
  async pendingForEmployees(
    employeeIds: string[],
    organizationId: string,
  ): Promise<Map<string, { requests: number; leaveDays: number }>> {
    const result = new Map<string, { requests: number; leaveDays: number }>();
    if (employeeIds.length === 0) return result;
    const [earned, leaves] = await Promise.all([
      this.scopedPrisma.compOff.groupBy({
        by: ['employeeId'],
        where: {
          organizationId,
          employeeId: { in: employeeIds },
          status: 'PENDING',
        },
        _sum: { daysEarned: true },
      }),
      this.scopedPrisma.leave.groupBy({
        by: ['employeeId'],
        where: {
          organizationId,
          employeeId: { in: employeeIds },
          status: 'PENDING',
          leaveType: { code: LEAVE_TYPE_CODES.COMPOFF },
        },
        _sum: { totalDays: true },
      }),
    ]);
    const round = (n: number) => Math.round(n * 100) / 100;
    for (const row of earned) {
      result.set(row.employeeId, {
        requests: round(row._sum.daysEarned ?? 0),
        leaveDays: 0,
      });
    }
    for (const row of leaves) {
      const cur = result.get(row.employeeId) ?? { requests: 0, leaveDays: 0 };
      cur.leaveDays = round(row._sum.totalDays ?? 0);
      result.set(row.employeeId, cur);
    }
    return result;
  }

  // Unconsumed comp-off that is still valid on `asOf` (the date the leave would start): a credit that expires before
  // that date cannot cover it. Used by LeavesService when someone applies for comp-off leave.
  async availableOn(
    employeeId: string,
    organizationId: string,
    asOf: string,
  ): Promise<number> {
    await this.sweepExpired(organizationId);
    const rows = await this.scopedPrisma.compOff.findMany({
      where: {
        organizationId,
        employeeId,
        status: { in: CONSUMABLE_STATUSES },
      },
    });
    return sumAvailableOn(rows, asOf);
  }

  // Read-only sum of unconsumed comp-off — used here and by LeavesService
  // for COMPOFF-type leave affordability checks.
  async available(employeeId: string, organizationId: string): Promise<number> {
    await this.sweepExpired(organizationId);
    const rows = await this.scopedPrisma.compOff.findMany({
      where: {
        organizationId,
        employeeId,
        status: { in: CONSUMABLE_STATUSES },
      },
    });
    return sumAvailable(rows);
  }

  // Batched variant of available() for callers that need the figure for a
  // whole scoped list of employees at once (e.g. LeaveTrackerService's
  // balances grid) — sweeps once for the org instead of once per employee,
  // and fetches every employee's rows in a single findMany instead of N,
  // while returning exactly what N calls to available() would have.
  async availableForEmployees(
    employeeIds: string[],
    organizationId: string,
  ): Promise<Map<string, number>> {
    await this.sweepExpired(organizationId);
    const rows = await this.scopedPrisma.compOff.findMany({
      where: {
        organizationId,
        employeeId: { in: employeeIds },
        status: { in: CONSUMABLE_STATUSES },
      },
    });
    const rowsByEmployee = new Map<string, typeof rows>();
    for (const row of rows) {
      const existing = rowsByEmployee.get(row.employeeId);
      if (existing) {
        existing.push(row);
      } else {
        rowsByEmployee.set(row.employeeId, [row]);
      }
    }
    const result = new Map<string, number>();
    for (const employeeId of employeeIds) {
      result.set(
        employeeId,
        sumAvailable(rowsByEmployee.get(employeeId) ?? []),
      );
    }
    return result;
  }

  // Comp-off is time off for working on a day off. A regular working day is already paid through attendance, so it
  // earns none: only the employee's weekly off (their department's shift, else the organisation's default) or a
  // holiday that applies to them qualifies. A public holiday missing from the calendar is added there first.
  private async assertDayOffWorked(
    employee: { departmentId: string | null; department: Department | null; weeklyOffsOverride?: unknown },
    date: string,
    organizationId: string,
  ) {
    const [org, holiday] = await Promise.all([
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { timezone: true, attendancePayrollPrefs: true },
      }),
      this.scopedPrisma.holiday.findFirst({
        where: {
          organizationId,
          AND: [holidayInEffect],
          date,
          isOptional: false,
          OR: employee.departmentId
            ? [{ departmentId: null }, { departmentId: employee.departmentId }]
            : [{ departmentId: null }],
        },
        select: { id: true },
      }),
    ]);
    const { weeklyOffs } = resolveShiftConfigFor(
      employee.department,
      employee,
      org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
      org?.timezone ?? 'Asia/Kolkata',
    );
    if (!holiday && !isWeeklyOff(date, weeklyOffs)) {
      throw new BadRequestException(
        `${dmyText(date)} is a regular working day, so it does not earn a comp-off. Comp-off is only for work on a weekly off or a holiday - if this day was a public holiday, add it to the Holiday calendar first.`,
      );
    }
  }

  // True only when the recorded hours of that day earn at least the days claimed. A day with no punches is not
  // confirmed: it waits for an approver.
  private async punchesConfirm(
    employeeId: string,
    date: string,
    daysClaimed: number,
    organizationId: string,
  ): Promise<boolean> {
    const employee = await this.loadEarner(employeeId, organizationId);
    if (!employee) return false;
    try {
      const { days, hoursWorked } = await this.daysEarnedFor(employee, date, organizationId);
      return hoursWorked !== null && days >= daysClaimed;
    } catch {
      return false;
    }
  }

  // The days one worked weekly off / holiday earns, from the hours on that day's attendance: the department's "present"
  // hours earn a full day, its "half day" hours earn half. A day with no punches (a forgotten punch) is claimed as a
  // full day and left for the approver to check; a day worked for fewer than the half-day hours earns nothing.
  private async daysEarnedFor(
    employee: NonNullable<Awaited<ReturnType<CompOffService['loadEarner']>>>,
    date: string,
    organizationId: string,
  ): Promise<{ days: number; hoursWorked: number | null; note?: string }> {
    const [org, attendance] = await Promise.all([
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { timezone: true, attendancePayrollPrefs: true },
      }),
      this.scopedPrisma.attendance.findFirst({
        where: { organizationId, employeeId: employee.id, date },
        select: { workDurationMinutes: true },
      }),
    ]);
    const shift = resolveShiftConfigFor(
      employee.department,
      employee,
      org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
      org?.timezone ?? 'Asia/Kolkata',
    );
    const minutes = attendance?.workDurationMinutes ?? 0;
    if (minutes <= 0) {
      return {
        days: 1,
        hoursWorked: null,
        note: 'No attendance recorded for this day: claimed as a full day, your approver will check it.',
      };
    }
    const hoursWorked = Math.round((minutes / 60) * 100) / 100;
    if (minutes >= shift.minHoursForPresent * 60) return { days: 1, hoursWorked };
    if (minutes >= shift.minHoursForHalfDay * 60) return { days: 0.5, hoursWorked };
    throw new BadRequestException(
      `Only ${hoursWorked} hours were worked on ${dmyText(date)}; at least ${shift.minHoursForHalfDay} hours are needed for a comp-off.`,
    );
  }

  private async resolveEarner(
    employeeId: string | undefined,
    actor: Actor,
    organizationId: string,
  ) {
    const targetEmployeeId =
      employeeId && APPROVE_ROLES.includes(actor.role) ? employeeId : actor.id;
    if (employeeId && actor.role === Role.MANAGER) {
      await assertManagerDeptScope(
        this.scopedPrisma,
        actor,
        organizationId,
        targetEmployeeId,
      );
    }
    const employee = await this.loadEarner(targetEmployeeId, organizationId);
    if (!employee) throw new NotFoundException('Employee not found.');
    return employee;
  }

  /** For each date: the days it would earn, or why it cannot earn one (shown before the person submits). */
  async previewDays(dto: PreviewCompOffDto, actor: Actor, organizationId: string) {
    const employee = await this.resolveEarner(dto.employeeId, actor, organizationId);
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    const results: {
      date: string;
      ok: boolean;
      days: number;
      hoursWorked: number | null;
      note: string | null;
      error: string | null;
    }[] = [];
    const settings = await this.payrollSettingsService.getOrCreate(organizationId);
    for (const date of [...new Set(dto.dates)].sort()) {
      try {
        if (date > today) throw new BadRequestException('This date is in the future.');
        await this.assertEligibleToClaim(employee, organizationId);
        const tooOld = this.claimWindowProblem(date, today, settings);
        if (tooOld) throw new BadRequestException(tooOld);
        if (!employee.isActive) throw new BadRequestException('Comp-off cannot be earned for a deactivated employee.');
        await this.assertCanEarnOn(employee, employee.id, date, organizationId);
        const { days, hoursWorked, note } = await this.daysEarnedFor(employee, date, organizationId);
        results.push({ date, ok: true, days, hoursWorked, note: note ?? null, error: null });
      } catch (err) {
        if (!(err instanceof HttpException)) throw err;
        results.push({ date, ok: false, days: 0, hoursWorked: null, note: null, error: err.message });
      }
    }
    return { dates: results, totalDays: round2(results.reduce((n, r) => n + r.days, 0)) };
  }

  /** One comp-off request per date (days worked out from attendance); a date that cannot earn is reported, the rest go through. */
  async earnMany(dto: CreateCompOffsDto, actor: Actor, organizationId: string) {
    const employee = await this.resolveEarner(dto.employeeId, actor, organizationId);
    const created: Awaited<ReturnType<CompOffService['earn']>>[] = [];
    const failed: { date: string; message: string }[] = [];
    for (const date of [...new Set(dto.dates)].sort()) {
      try {
        const { days } = await this.daysEarnedFor(employee, date, organizationId);
        created.push(
          await this.earn(
            { earnedForDate: date, reason: dto.reason, daysEarned: days, employeeId: dto.employeeId },
            actor,
            organizationId,
          ),
        );
      } catch (err) {
        if (!(err instanceof HttpException)) throw err;
        failed.push({ date, message: err.message });
      }
    }
    if (created.length === 0 && failed.length > 0) {
      throw new BadRequestException(failed.map((f) => `${dmyText(f.date)}: ${f.message}`).join(' '));
    }
    return { created, failed };
  }

  private loadEarner(employeeId: string, organizationId: string) {
    return this.scopedPrisma.user.findFirst({
      where: { id: employeeId, organizationId },
      include: { department: true },
    });
  }

  // Everything that decides whether `date` can earn this person a comp-off (the caller has checked it is not in the future):
  // employed that day, a weekly off or holiday, no earlier claim, no overtime for the day. Throws a 400 / 409 with the reason.
  private async assertCanEarnOn(
    targetEmployee: NonNullable<Awaited<ReturnType<CompOffService['loadEarner']>>>,
    targetEmployeeId: string,
    date: string,
    organizationId: string,
  ) {
    // ...nor for a day after their last working day.
    if (!isEmployedOn(targetEmployee.exitDate, date)) {
      throw new BadRequestException(
        `Comp-off cannot be earned for a date after the last working day (${dmyText(targetEmployee.exitDate!)}).`,
      );
    }
    // Nobody earns comp-off before they have joined (the same rule as punches, regularization, WFH and leave).
    const joinedOn = targetEmployee.joiningDate.toISOString().slice(0, 10);
    if (date < joinedOn) {
      throw new BadRequestException(
        `Comp-off cannot be earned for a date before the joining date (${dmyText(joinedOn)}).`,
      );
    }

    // Duplicate-claim guard: block a new earn request when this employee
    // already has a non-REJECTED CompOff for the same earnedForDate
    // (PENDING/APPROVED/AVAILED/PARTIALLY_AVAILED/EXPIRED all count —
    // any of those means a claim for that date was already accepted into
    // the workflow at some point). REJECTED is deliberately excluded so a
    // manager rejecting a bad/duplicate submission doesn't permanently
    // block the employee from correctly resubmitting for that same date —
    // that's a real, legitimate flow (e.g. reason text was wrong, or the
    // first submission was itself the mistaken duplicate and got rejected
    // to clear the way for the correct one).
    //
    // A DB-level `@@unique([organizationId, employeeId, earnedForDate])`
    // (mirroring Attendance's own per-day uniqueness constraint) was
    // considered and is simpler/race-safe, but it would treat a REJECTED
    // row as a permanent lock on that date, which is the wrong business
    // rule here — Attendance has no "rejected, please resubmit" workflow,
    // so its constraint doesn't need to make this distinction. Hence an
    // application-level check instead. This has a small race window under
    // truly concurrent double-submits for the same date/employee, which is
    // an acceptable trade-off for the correct one being blocked by default.
    const duplicate = await this.scopedPrisma.compOff.findFirst({
      where: {
        organizationId,
        employeeId: targetEmployeeId,
        earnedForDate: date,
        status: { not: CompOffStatus.REJECTED },
      },
    });
    if (duplicate) {
      throw new ConflictException(DUPLICATE_CLAIM_MESSAGE);
    }

    // One day, one benefit: work already logged as overtime (waiting, or approved - possibly compensated with its own
    // comp-off) is not also claimed as comp-off. A rejected overtime record does not block it.
    const overtimeForDay = await this.scopedPrisma.overtimeRecord.findFirst({
      where: {
        organizationId,
        employeeId: targetEmployeeId,
        date: date,
        status: { not: 'REJECTED' },
      },
    });
    if (overtimeForDay) {
      throw new ConflictException(
        'This day is already logged as overtime. Overtime and comp-off cannot both be claimed for the same day; the approver chooses how to compensate it.',
      );
    }

    await this.assertDayOffWorked(
      targetEmployee,
      date,
      organizationId,
    );
  }

  // Returns the approved comp-off, or null when the request does not qualify (or anything goes wrong: it then stays pending).
  private async tryAutoApprove(
    id: string,
    daysEarned: number,
    requester: Actor,
    organizationId: string,
  ) {
    try {
      const rules = await loadAutoApproval(this.scopedPrisma, organizationId);
      if (!compOffQualifies(rules.compOff, Number(daysEarned))) return null;
      const approver = await findAutoApprover(
        this.scopedPrisma,
        organizationId,
        requester.id,
      );
      if (!approver) return null;
      return await this.review(
        id,
        {
          decision: CompOffStatus.APPROVED,
          comments: AUTO_APPROVAL_NOTE,
        },
        approver,
        organizationId,
      );
    } catch {
      return null;
    }
  }

  async review(
    id: string,
    dto: ReviewCompOffDto,
    actor: Actor,
    organizationId: string,
  ) {
    if (dto.decision === 'REJECTED') requireReason(dto.comments, 'rejecting a comp-off request');
    const compOff = await this.findByIdOrThrow(id, organizationId);
    // HR and managers never review their own request; an Admin may (it is written to the audit trail below).
    assertNotSelfApproval(actor, compOff.employeeId);
    await assertManagerScopeOrDelegate(
      this.scopedPrisma,
      this.delegationService,
      actor,
      organizationId,
      compOff.employeeId,
    );
    await this.auditLogService.logSelfApproval(actor, {
      module: 'LEAVE',
      targetId: id,
      employeeId: compOff.employeeId,
      request: 'Comp-off',
    });
    if (compOff.status !== CompOffStatus.PENDING) {
      throw new BadRequestException(
        'This comp-off request has already been reviewed.',
      );
    }
    // A request raised before the weekly-off / holiday rule existed can still be pending for a regular working day: it
    // cannot be approved now either (it can be rejected).
    if (dto.decision === CompOffStatus.APPROVED) {
      const requester = await this.scopedPrisma.user.findFirst({
        where: { id: compOff.employeeId, organizationId },
        include: { department: true },
      });
      if (requester) {
        await this.assertDayOffWorked(
          requester,
          compOff.earnedForDate,
          organizationId,
        );
      }
    }

    // Guarded compare-and-swap: PENDING re-asserted in the write's own
    // `where`, not just the pre-check above — two concurrent review()
    // calls on the same request (double-click, or a retried request)
    // can't both win.
    const { count } = await this.scopedPrisma.compOff.updateMany({
      where: { id, organizationId, status: CompOffStatus.PENDING },
      data: {
        status: dto.decision,
        approvedById: actor.id,
        approvedAt: new Date(),
        decisionNote: dto.comments?.trim() || null,
      },
    });
    if (count === 0) {
      throw new ConflictException(
        'This comp-off request was already reviewed.',
      );
    }

    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: compOff.employeeId, organizationId },
    });
    if (employee) {
      const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
        this.scopedPrisma,
        organizationId,
      );
      const title = `Comp-Off Request ${dto.decision}`;
      const message = `Your comp-off request for ${formatDateDisplay(compOff.earnedForDate, '', dateFormat, timeZone)} has been ${dto.decision.toLowerCase()}.${dto.comments?.trim() ? ` Comments: ${dto.comments.trim()}` : ''}`;
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        // Reuses the LEAVE category, not a separate COMPOFF one — matches
        // the original release exactly.
        message,
        category: NotificationCategory.LEAVE,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'COMP_OFF_DECISION',
        {
          employeeName: employee.name,
          decision: dto.decision,
          earnedForDate: formatDateDisplay(
            compOff.earnedForDate,
            '',
            dateFormat,
          ),
          comments: dto.comments?.trim() ?? '',
        },
        { subject: title, html: message },
      );
      // Fire-and-forget: send() never throws, and the review has already
      // committed — the HR/manager's approve/reject click shouldn't wait on
      // an SMTP/API round trip to feel instant.
      void this.emailService.send({
        organizationId,
        to: employee.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    }

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'COMP_OFF_REVIEWED',
      module: 'LEAVE',
      organizationId,
      targetId: id,
      details: {
        employeeId: compOff.employeeId,
        decision: dto.decision,
        ...(dto.comments?.trim() && { comments: dto.comments.trim() }),
      },
    });
    const display = await resolveOrgDateTimeFormat(this.scopedPrisma, organizationId);
    const note = dto.comments?.trim();
    await this.timelineService.logEvent({
      organizationId,
      employeeId: compOff.employeeId,
      eventKey: dto.decision === 'APPROVED' ? 'COMP_OFF_GRANTED' : 'COMP_OFF_REJECTED',
      performedById: actor.id,
      description: `Comp-off for ${formatDateDisplay(compOff.earnedForDate, '', display.dateFormat, display.timeZone)} ${dto.decision.toLowerCase()}.${note ? ` ${note}` : ''}`,
    });

    return this.findByIdOrThrow(id, organizationId);
  }

  // HR/Admin withdraw an approved comp-off that has not been used (none of it taken as leave) - for one approved by
  // mistake, such as for a regular working day before the weekly-off / holiday rule. It becomes REJECTED with the reason,
  // and the employee is told. A comp-off already (partly) taken cannot be withdrawn this way.
  async cancel(
    id: string,
    dto: CancelCompOffDto,
    actor: Actor,
    organizationId: string,
  ) {
    const compOff = await this.findByIdOrThrow(id, organizationId);
    assertNotSelfApproval(actor, compOff.employeeId);
    if (
      compOff.status !== CompOffStatus.APPROVED ||
      Number(compOff.daysAvailed) > 0
    ) {
      throw new BadRequestException(
        'Only an approved comp-off that has not been used can be withdrawn.',
      );
    }
    const reason = dto.reason.trim();
    // Guarded: still approved and still unused at the moment of writing (a leave could be approved meanwhile).
    const { count } = await this.scopedPrisma.compOff.updateMany({
      where: {
        id,
        organizationId,
        status: CompOffStatus.APPROVED,
        daysAvailed: 0,
      },
      data: {
        status: CompOffStatus.REJECTED,
        approvedById: actor.id,
        approvedAt: new Date(),
        decisionNote: `Withdrawn: ${reason}`,
      },
    });
    if (count === 0) {
      throw new ConflictException(
        'This comp-off was just used or changed - reload and try again.',
      );
    }
    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    await this.notificationsService.create({
      organizationId,
      userId: compOff.employeeId,
      title: 'Comp-Off Withdrawn',
      message: `Your approved comp-off for ${formatDateDisplay(compOff.earnedForDate, '', dateFormat, timeZone)} has been withdrawn. Reason: ${reason}`,
      category: NotificationCategory.LEAVE,
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'COMP_OFF_WITHDRAWN',
      module: 'LEAVE',
      organizationId,
      targetId: id,
      details: { earnedForDate: compOff.earnedForDate, reason },
    });
    return this.findByIdOrThrow(id, organizationId);
  }

  // The employee withdraws their own comp-off: while it is waiting, or once approved if no day of it has been used.
  // Reviewers are told. A comp-off already used (even partly) stays: leave has been taken against it.
  async withdraw(
    id: string,
    dto: WithdrawCompOffDto,
    actor: Actor,
    organizationId: string,
  ) {
    const compOff = await this.findByIdOrThrow(id, organizationId);
    if (compOff.employeeId !== actor.id) {
      throw new ForbiddenException('You can only withdraw your own comp-off.');
    }
    const wasApproved = compOff.status === CompOffStatus.APPROVED;
    if (
      (compOff.status !== CompOffStatus.PENDING && !wasApproved) ||
      Number(compOff.daysAvailed) > 0
    ) {
      throw new BadRequestException(
        'Only a waiting comp-off, or an approved one that has not been used, can be withdrawn.',
      );
    }
    const reason = (dto.reason ?? '').trim();
    if (wasApproved && !reason) {
      throw new BadRequestException('Add a reason for withdrawing this comp-off.');
    }
    const { count } = await this.scopedPrisma.compOff.updateMany({
      where: { id, organizationId, status: compOff.status, daysAvailed: 0 },
      data: {
        status: CompOffStatus.REJECTED,
        decisionNote: reason ? `Withdrawn by employee: ${reason}` : 'Withdrawn by employee',
      },
    });
    if (count === 0) {
      throw new ConflictException(
        'This comp-off was just used or changed - reload and try again.',
      );
    }
    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(this.scopedPrisma, organizationId);
    await this.notificationsService.notifyReviewers({
      organizationId,
      requester: actor,
      title: 'Comp-Off Withdrawn',
      message: `${actor.name} withdrew ${wasApproved ? 'the approved' : 'the requested'} comp-off for ${formatDateDisplay(compOff.earnedForDate, '', dateFormat, timeZone)}.${reason ? ` Reason: ${reason}` : ''}`,
      category: NotificationCategory.ATTENDANCE,
      managerFirst: true,
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'COMP_OFF_WITHDRAWN_BY_EMPLOYEE',
      module: 'LEAVE',
      organizationId,
      targetId: id,
      details: { earnedForDate: compOff.earnedForDate, reason, wasApproved },
    });
    return this.findByIdOrThrow(id, organizationId);
  }

  // Called by LeavesService within its own transaction when a COMPOFF-type
  // Leave is approved. Throws if the balance is insufficient rather than
  // partially consuming — caller is expected to have already checked
  // availability before approving.
  async consumeForLeave(
    tx: Prisma.TransactionClient,
    employeeId: string,
    days: number,
    organizationId: string,
  ): Promise<void> {
    const rows = await tx.compOff.findMany({
      where: {
        organizationId,
        employeeId,
        status: { in: CONSUMABLE_STATUSES },
        // Expiry is only swept lazily (sweepExpired runs on the read paths,
        // never on a schedule), so an expired credit can still be sitting
        // in a CONSUMABLE status at approval time — status alone is not
        // proof of validity. Without this, a comp-off leave applied for
        // while the credit was valid but approved after expiry consumed
        // the expired credit. Null expiryDate means "never expires".
        OR: [
          { expiryDate: null },
          { expiryDate: { gte: await orgToday(this.scopedPrisma, organizationId) } },
        ],
      },
    });
    const result = consumeCompOff(rows, days);
    if (result.shortfall > 0) {
      throw new ForbiddenException('Insufficient comp-off balance.');
    }
    // Guarded compare-and-swap, not a blind overwrite: each update's WHERE
    // re-asserts the exact daysAvailed this calculation was based on. Two
    // concurrent approvals reading the same starting balance would
    // otherwise both compute a "correct" absolute newAvailed and the
    // second write would silently clobber the first's — a real lost-update
    // reproduced under concurrent comp-off-leave approval. If the guard
    // misses (another transaction already changed this row), surface it as
    // a conflict rather than corrupt the ledger; the caller (LeavesService,
    // inside its own transaction) rolls back and the reviewer retries.
    const byId = new Map(rows.map((row) => [row.id, row.daysAvailed]));
    for (const update of result.updated) {
      const previousDaysAvailed = byId.get(update.id)!;
      const { count } = await tx.compOff.updateMany({
        where: {
          id: update.id,
          organizationId,
          daysAvailed: previousDaysAvailed,
        },
        data: { daysAvailed: update.daysAvailed, status: update.status },
      });
      if (count === 0) {
        throw new ConflictException(
          'This comp-off balance was just updated elsewhere — please retry.',
        );
      }
    }
  }

  // Called by LeavesService within its own transaction when a previously-
  // approved COMPOFF-type Leave is cancelled.
  async releaseForLeave(
    tx: Prisma.TransactionClient,
    employeeId: string,
    days: number,
    organizationId: string,
  ): Promise<void> {
    const rows = await tx.compOff.findMany({
      where: {
        organizationId,
        employeeId,
        status: { in: [...CONSUMABLE_STATUSES, CompOffStatus.AVAILED] },
      },
    });
    const updates = releaseCompOff(rows, days);
    // Same guarded compare-and-swap as consumeForLeave above — see its
    // comment for why a blind updateMany is unsafe here.
    const byId = new Map(rows.map((row) => [row.id, row.daysAvailed]));
    for (const update of updates) {
      const previousDaysAvailed = byId.get(update.id)!;
      const { count } = await tx.compOff.updateMany({
        where: {
          id: update.id,
          organizationId,
          daysAvailed: previousDaysAvailed,
        },
        data: { daysAvailed: update.daysAvailed, status: update.status },
      });
      if (count === 0) {
        throw new ConflictException(
          'This comp-off balance was just updated elsewhere — please retry.',
        );
      }
    }
  }

  private async sweepExpired(organizationId: string) {
    const today = await orgToday(this.scopedPrisma, organizationId);
    await this.scopedPrisma.compOff.updateMany({
      where: {
        organizationId,
        status: { in: CONSUMABLE_STATUSES },
        expiryDate: { lt: today },
      },
      data: { status: CompOffStatus.EXPIRED },
    });
  }

  private async findByIdOrThrow(
    id: string,
    organizationId: string,
  ): Promise<CompOff> {
    const compOff = await this.scopedPrisma.compOff.findFirst({
      where: { id, organizationId },
    });
    if (!compOff) throw new NotFoundException('Comp-off request not found.');
    return compOff;
  }
}
