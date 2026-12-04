// Purpose: Employee-logged overtime records and manager/HR single-level review.
// Responsibilities: Owns rateMultiplier derivation from `type` (REGULAR/HOLIDAY/WEEKEND/NIGHT) at log time —
// always server-computed, never client-supplied — and department-scoped review authorization via
// assertManagerDeptScope.
// Important: rateMultiplier is fixed per type at creation and not recalculated later, so a later change to
// RATE_MULTIPLIERS only affects new records, not historical ones.
import { compOffOn } from '../module-access/module-gate';
import { round2 } from '../common/round';
import {
  AUTO_APPROVAL_NOTE,
  findAutoApprover,
  loadAutoApproval,
  overtimeQualifies,
} from '../common/auto-approval';
import { holidayInEffect } from '../holidays/holiday-in-effect';
import {
  assertPayrollMonthsUnlocked,
  markPayrollInputsChanged,
} from '../payroll/payroll-period-guard';
import { EMPLOYEE_RELATION_ORDER_BY, compareEmployees } from '../common/employee-order';
import {
  OVERTIME_PAY_CODE,
  OVERTIME_PAY_OFF_MESSAGE,
  isOvertimePayEnabled,
  isOvertimeSwitchOn,
} from './overtime-pay';
import { estimateOvertimeAmount, loadMonthlyBasics, loadOvertimeRateSettings } from './overtime-basics';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AttendanceStatus,
  CompOffStatus,
  NotificationCategory,
  OvertimeStatus,
  PayrollRunStatus,
  OvertimeType,
  Prisma,
  Role,
  User,
} from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { LogOvertimeDto } from './dto/log-overtime.dto';
import {
  pickWorkCompensation,
  resolveWorkCompensation,
  selectableWorkCompensation,
} from './work-compensation';
import {
  daysSince,
  getOvertimePolicy,
  overtimeCapProblem,
  approverDayLimit,
  inNightWindow,
  quarterRange,
  roundOvertimeHours,
  thresholdsFor,
  type OvertimeCompensationMode,
  type OvertimePolicy,
} from './overtime-policy';
import { overtimeDayProblem, overtimeTypesFor, FUTURE_DATE_MESSAGE, NO_PUNCH_MESSAGE, type DayKind } from './overtime-day-rules';
import { shiftDepartmentFor } from '../attendance/shift-rules';
import { startOfDayInOrgTzUtc } from '../common/org-date';
import { addDaysStr } from '../leaves/leave-rules';
import {
  isWeeklyOff,
  resolveShiftConfig,
  resolveShiftConfigFor,
} from '../attendance/attendance-shift-config';
import { ReviewOvertimeDto } from './dto/review-overtime.dto';
import { QueryOvertimeDto } from './dto/query-overtime.dto';
import { paginate, skip } from '../common/pagination';
import {
  assertManagerScopeOrDelegate,
  deptScopedEmployeeIds,
  isScopedReviewer,
} from '../common/dept-scope';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { ApprovalDelegationService } from '../approval-delegation/approval-delegation.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import {
  applyRuleSetPolicy,
  applyRuleSetRates,
  fixedHourlyAmountOf,
  fixedOvertimeRateOf,
  pickRuleSet,
  type RuleSetPerson,
} from './overtime-rule-sets';
import {
  formatDateDisplay,
  resolveOrgDateTimeFormat,
} from '../payroll/format-date';

import { requireReason } from '../common/require-reason';
import { signProfilePhotoLink } from '../files/file-token';
import { orgToday } from '../common/org-today';
import { formatHours } from '../common/format-hours';
type Actor = Omit<User, 'password'>;

// Fallback multipliers, used only when the org has no PayrollSettings row yet
// — same values as that table's column defaults.
// Overtime is paid at not less than twice the normal rate of wages (Code on Wages, 2019, section 14, in force from
// 21-Nov-2025), so no multiplier below this is ever used or saved.
export const MIN_OVERTIME_MULTIPLIER = 2;

export const RATE_MULTIPLIERS: Record<OvertimeType, number> = {
  [OvertimeType.REGULAR]: 2,
  [OvertimeType.HOLIDAY]: 2,
  [OvertimeType.WEEKEND]: 2,
  [OvertimeType.NIGHT]: 2,
};

// The org's overtime multipliers from Payroll Settings. Derived server-side
// from `type`, never client-supplied. Exported so AttendanceService's
// punch-out auto-suggestion uses the same rates without injecting the whole
// OvertimeService.
export async function getOvertimeRates(
  db: Pick<Prisma.TransactionClient, 'payrollSettings'>,
  organizationId: string,
): Promise<Record<OvertimeType, number>> {
  const s = await db.payrollSettings.findFirst({
    where: { organizationId },
    select: {
      otRegularRate: true,
      otHolidayRate: true,
      otWeekendRate: true,
      otNightRate: true,
    },
  });
  if (!s) return RATE_MULTIPLIERS;
  // A rate saved before the legal minimum applied is still raised to it.
  const atLeastMinimum = (rate: number) =>
    Math.max(rate, MIN_OVERTIME_MULTIPLIER);
  return {
    [OvertimeType.REGULAR]: atLeastMinimum(s.otRegularRate),
    [OvertimeType.HOLIDAY]: atLeastMinimum(s.otHolidayRate),
    [OvertimeType.WEEKEND]: atLeastMinimum(s.otWeekendRate),
    [OvertimeType.NIGHT]: atLeastMinimum(s.otNightRate),
  };
}

// The overtime policy and pay multipliers that apply to one person on one date: the company's, with the person's rule set
// (Organization Settings > Overtime rule sets) laid over them. Exported so the punch-out auto-suggestion in
// AttendanceService uses exactly the same rules.
export async function getEffectiveOvertime(
  db: Pick<
    Prisma.TransactionClient,
    'organization' | 'payrollSettings' | 'overtimeRuleSet' | 'user'
  >,
  organizationId: string,
  person: RuleSetPerson,
  date: string,
) {
  const [companyPolicy, companyRates, sets, own] = await Promise.all([
    getOvertimePolicy(db, organizationId),
    getOvertimeRates(db, organizationId),
    db.overtimeRuleSet.findMany({ where: { organizationId, isActive: true } }),
    db.user.findFirst({
      where: { id: person.id, organizationId },
      select: { overtimeEligibility: true },
    }),
  ]);
  const set = pickRuleSet(sets, person, date);
  const policy = applyRuleSetPolicy(companyPolicy, set);
  // The employee's own setting (Employee Directory) beats the rule set and the company policy.
  if (own?.overtimeEligibility)
    policy.eligible = own.overtimeEligibility === 'ELIGIBLE';
  return {
    ruleSet: set ? { id: set.id, name: set.name } : null,
    policy,
    rates: applyRuleSetRates(companyRates, set, MIN_OVERTIME_MULTIPLIER),
  };
}

// Waiting overtime of people who are not eligible any more (their own setting, else their rule set, else the company
// policy), or shorter than the minimum now in force for that date. It stays on record but is not offered for approval,
// counted or chased; it returns if they become eligible or the minimum is lowered.
export async function notEligibleOvertimeIds(
  db: Pick<
    Prisma.TransactionClient,
    'organization' | 'payrollSettings' | 'overtimeRuleSet' | 'user' | 'overtimeRecord'
  >,
  organizationId: string,
): Promise<string[]> {
  const pending =
    (await db.overtimeRecord.findMany({
      where: { organizationId, status: OvertimeStatus.PENDING },
      select: { id: true, employeeId: true, date: true, hours: true, type: true },
    })) ?? [];
  if (pending.length === 0) return [];
  const [companyPolicy, sets, owners] = await Promise.all([
    getOvertimePolicy(db, organizationId),
    db.overtimeRuleSet.findMany({ where: { organizationId, isActive: true } }),
    db.user.findMany({
      where: { organizationId, id: { in: [...new Set(pending.map((r) => r.employeeId))] } },
      select: { id: true, departmentId: true, employeeType: true, designation: true, overtimeEligibility: true },
    }),
  ]);
  const ownerById = new Map(owners.map((o) => [o.id, o]));
  return pending
    .filter((r) => {
      const owner = ownerById.get(r.employeeId);
      if (!owner) return false;
      const policy = applyRuleSetPolicy(companyPolicy, pickRuleSet(sets, owner, r.date));
      const eligible = owner.overtimeEligibility ? owner.overtimeEligibility === 'ELIGIBLE' : policy.eligible;
      return !eligible || r.hours * 60 < thresholdsFor(policy, r.type).minMinutes - 0.01;
    })
    .map((r) => r.id);
}

function monthRange(month: number, year: number): { from: string; to: string } {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    from: `${year}-${pad(month)}-01`,
    to: `${year}-${pad(month)}-${pad(lastDay)}`,
  };
}

const NOT_ELIGIBLE_MESSAGE = 'Overtime does not apply to your role. Please speak to HR if you think this is wrong.';
const AUTO_ONLY_MESSAGE = 'Overtime is recorded automatically from your punches, so it cannot be logged by hand.';
const claimWindowMessage = (days: number) => `Overtime can be requested within ${days} day(s) of the date. Please speak to HR.`;
const existingRecordMessage = (date: string, status: string) =>
  `An overtime record already exists for ${formatDateDisplay(date)} (status: ${status.toLowerCase()}). Edit or cancel it instead of logging a new one.`;
const compOffClaimedMessage = (date: string) =>
  `A comp-off was already claimed for ${formatDateDisplay(date)}. The same work cannot also be logged as overtime.`;
// Extra hours on a working day need that day to have been worked: not absent, on leave, or missing a punch-out.
const attendanceStatusProblem = (type: OvertimeType, date: string, status: AttendanceStatus | undefined) =>
  status === AttendanceStatus.ABSENT || status === AttendanceStatus.ON_LEAVE || status === AttendanceStatus.INCOMPLETE
    ? `Cannot log ${type.toLowerCase()} overtime for ${formatDateDisplay(date)} — attendance for that day is marked ${status.toLowerCase().replace('_', ' ')}.`
    : null;

@Injectable()
export class OvertimeService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly delegationService: ApprovalDelegationService,
    private readonly auditLogService: AuditLogService,
    private readonly timelineService: EmployeeTimelineService,
    private readonly emailTemplatesService: EmailTemplatesService,
  ) {}

  async log(dto: LogOvertimeDto, actor: Actor, organizationId: string) {
    // With Overtime Pay off, nothing logged here could ever be paid.
    if (!(await isOvertimePayEnabled(this.scopedPrisma, organizationId))) {
      throw new BadRequestException(OVERTIME_PAY_OFF_MESSAGE);
    }
    let type = dto.type ?? OvertimeType.REGULAR;

    // The Admin's overtime policy (Org Settings > General Settings > Overtime): who may log, how late, how much.
    const { policy, rates } = await getEffectiveOvertime(
      this.scopedPrisma,
      organizationId,
      actor,
      dto.date,
    );
    // Ordinary overtime that ends inside the company's night window is night overtime, however it was entered.
    if (type === OvertimeType.REGULAR && policy.nightStart && policy.nightEnd) {
      const day = await this.scopedPrisma.attendance.findFirst({
        where: { organizationId, employeeId: actor.id, date: dto.date },
        select: { outTime: true },
      });
      if (day?.outTime) {
        const { timeZone: zone } = await resolveOrgDateTimeFormat(
          this.scopedPrisma,
          organizationId,
        );
        const leftAt = new Intl.DateTimeFormat('en-GB', {
          timeZone: zone,
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(day.outTime);
        if (inNightWindow(policy, leftAt)) type = OvertimeType.NIGHT;
      }
    }
    if (!policy.eligible) {
      throw new BadRequestException(NOT_ELIGIBLE_MESSAGE);
    }
    if (policy.creationMode === 'AUTO') {
      throw new BadRequestException(AUTO_ONLY_MESSAGE);
    }
    if (policy.claimWithinDays !== null) {
      const { timeZone } = await resolveOrgDateTimeFormat(
        this.scopedPrisma,
        organizationId,
      );
      const today = new Intl.DateTimeFormat('en-CA', { timeZone }).format(
        new Date(),
      );
      if (daysSince(dto.date, today) > policy.claimWithinDays) {
        throw new BadRequestException(claimWindowMessage(policy.claimWithinDays));
      }
    }
    const hours = roundOvertimeHours(dto.hours, policy);
    const threshold = thresholdsFor(policy, type);
    if (hours * 60 < threshold.minMinutes) {
      throw new BadRequestException(
        `Overtime under ${threshold.minMinutes} minute(s) is not counted.`,
      );
    }
    // Not enough of the day worked: the Admin's "minimum hours worked to qualify" (company or rule set).
    if (threshold.minWorkedHours !== null) {
      const day = await this.scopedPrisma.attendance.findFirst({
        where: { organizationId, employeeId: actor.id, date: dto.date },
        select: { workDurationMinutes: true },
      });
      const workedHours = (day?.workDurationMinutes ?? 0) / 60;
      if (workedHours + 1e-9 < threshold.minWorkedHours) {
        throw new BadRequestException(
          `Overtime counts only on days with at least ${threshold.minWorkedHours} hour(s) worked (${Math.round(workedHours * 100) / 100} on that day).`,
        );
      }
    }
    const { usedThisMonth, usedThisQuarter } = await this.usageFor(
      actor.id,
      dto.date,
      organizationId,
    );
    const capProblem = overtimeCapProblem(
      policy,
      hours,
      0,
      usedThisMonth,
      usedThisQuarter,
    );
    if (capProblem.block) throw new BadRequestException(capProblem.block);

    // REGULAR/NIGHT overtime means "extra hours on top of a normal working
    // day" — logging it for a day the employee was ABSENT, ON_LEAVE, or
    // INCOMPLETE (punch-out missing, so there's no confirmed base shift
    // either) makes no sense and was previously allowed with no check at
    // all. HOLIDAY/WEEKEND types are deliberately exempt from this check:
    // those exist specifically for days that are *expected* to show a
    // non-PRESENT attendance status (HOLIDAY/WEEKLY_OFF), so the same guard
    // would block the exact case those types exist for. A day with no
    // Attendance row at all (not yet processed) isn't blocked either — only
    // an explicit ABSENT/ON_LEAVE/INCOMPLETE status does.
    if (type === OvertimeType.REGULAR || type === OvertimeType.NIGHT) {
      const attendance = await this.scopedPrisma.attendance.findFirst({
        where: { organizationId, employeeId: actor.id, date: dto.date },
      });
      const statusProblem = attendanceStatusProblem(type, dto.date, attendance?.status);
      if (statusProblem) throw new BadRequestException(statusProblem);
    }

    await this.assertDayAllowsOvertime(
      dto,
      type,
      actor,
      organizationId,
      policy.startAfterMinutes,
    );

    // One day, one benefit: weekend/holiday work already claimed as comp-off is not also logged as overtime.
    if (type === OvertimeType.WEEKEND || type === OvertimeType.HOLIDAY) {
      const claimedCompOff = await this.scopedPrisma.compOff.findFirst({
        where: {
          organizationId,
          employeeId: actor.id,
          earnedForDate: dto.date,
          status: { not: CompOffStatus.REJECTED },
        },
      });
      if (claimedCompOff) {
        throw new ConflictException(compOffClaimedMessage(dto.date));
      }
    }

    // One overtime record per employee/day, regardless of source — without
    // this, a manual log here and AttendanceService's own auto-suggestion
    // (source=AUTO_PUNCH, created when a punch-out overshoots shift end)
    // could both exist for the same day, both get approved independently,
    // and double-pay the same overshoot in payroll's monthly OT sum.
    const existing = await this.scopedPrisma.overtimeRecord.findFirst({
      where: { organizationId, employeeId: actor.id, date: dto.date },
    });
    if (existing) {
      throw new ConflictException(existingRecordMessage(dto.date, existing.status));
    }

    const record = await this.scopedPrisma.overtimeRecord.create({
      data: {
        organizationId,
        employeeId: actor.id,
        date: dto.date,
        hours,
        type,
        rateMultiplier: rates[type],
      },
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'OVERTIME_LOGGED',
      module: 'ATTENDANCE',
      organizationId,
      targetId: record.id,
      details: { employeeId: actor.id, date: dto.date, hours, type },
    });
    const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    await this.timelineService.logEvent({
      organizationId,
      employeeId: actor.id,
      eventKey: 'OVERTIME_LOGGED',
      performedById: actor.id,
      description: `Logged ${formatHours(hours)} of ${type.toLowerCase()} overtime on ${formatDateDisplay(dto.date, '', dateFormat, timeZone)}.`,
    });
    // Companies that turned on automatic approval: regular/night overtime within the monthly cap is approved right away
    // through the normal review path (weekend/holiday work needs a compensation choice, so it always waits for a person).
    const autoApproved = await this.tryAutoApprove(
      record.id,
      type,
      hours,
      usedThisMonth,
      actor,
      organizationId,
      policy,
    );
    if (autoApproved) return autoApproved;
    await this.warnNearingCaps(
      policy,
      hours,
      usedThisMonth,
      usedThisQuarter,
      actor,
      organizationId,
    );
    await this.notificationsService.notifyReviewers({
      organizationId,
      requester: actor,
      title: 'Overtime Requested',
      message: `${actor.name} logged ${formatHours(hours)} of overtime for ${formatDateDisplay(dto.date, '', dateFormat, timeZone)}, pending your approval.`,
      category: NotificationCategory.ATTENDANCE,
      managerFirst: policy.approvalLevel === 'MANAGER',
    });

    // WARN mode: saved, but the person is told the cap was passed.
    return capProblem.warn ? { ...record, warning: capProblem.warn } : record;
  }

  // Which overtime types the caller can claim for one date, and if none, why: the claim form offers only these. It applies
  // the same checks as log() that do not depend on the number of hours; log() still checks everything again when saving
  // (hours against the time worked, minimums and caps included).
  async eligibility(date: string, actor: Actor, organizationId: string) {
    const none = (blocker: string, dayKind: DayKind | null = null) => ({ date, dayKind, types: [] as { type: OvertimeType; rate: number }[], blocker, nightFromPunch: false });
    if (!(await isOvertimePayEnabled(this.scopedPrisma, organizationId))) return none(OVERTIME_PAY_OFF_MESSAGE);
    const { policy, rates } = await getEffectiveOvertime(this.scopedPrisma, organizationId, actor, date);
    if (!policy.eligible) return none(NOT_ELIGIBLE_MESSAGE);
    if (policy.creationMode === 'AUTO') return none(AUTO_ONLY_MESSAGE);

    const { timeZone, attendance, dayKind, today } = await this.dayFacts(date, actor.id, organizationId);
    if (date > today) return none(FUTURE_DATE_MESSAGE, dayKind);
    if (policy.claimWithinDays !== null && daysSince(date, today) > policy.claimWithinDays) {
      return none(claimWindowMessage(policy.claimWithinDays), dayKind);
    }
    const existing = await this.scopedPrisma.overtimeRecord.findFirst({
      where: { organizationId, employeeId: actor.id, date },
      select: { status: true },
    });
    if (existing) return none(existingRecordMessage(date, existing.status), dayKind);
    if ((attendance?.workDurationMinutes ?? 0) <= 0) return none(NO_PUNCH_MESSAGE, dayKind);

    const compOff = await this.scopedPrisma.compOff.findFirst({
      where: { organizationId, employeeId: actor.id, earnedForDate: date, status: { not: CompOffStatus.REJECTED } },
      select: { id: true },
    });
    const refusals: string[] = [];
    const types = overtimeTypesFor(dayKind).filter((type) => {
      const refusal =
        type === OvertimeType.REGULAR || type === OvertimeType.NIGHT
          ? attendanceStatusProblem(type, date, attendance?.status)
          : compOff ? compOffClaimedMessage(date) : null;
      if (refusal) refusals.push(refusal);
      return !refusal;
    });
    if (types.length === 0) return none(refusals[0] ?? 'No overtime type applies to that date.', dayKind);

    // log() records "Regular" as night overtime when the punch-out falls in the company's night window: say so up front.
    let nightFromPunch = false;
    if (types.includes(OvertimeType.REGULAR) && policy.nightStart && policy.nightEnd && attendance?.outTime) {
      const leftAt = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(attendance.outTime);
      nightFromPunch = inNightWindow(policy, leftAt);
    }
    return { date, dayKind, types: types.map((type) => ({ type, rate: rates[type] })), blocker: null as string | null, nightFromPunch };
  }

  // Returns the approved record, or null when the request does not qualify (or anything goes wrong: it then stays pending).
  private async tryAutoApprove(
    id: string,
    type: OvertimeType,
    hours: number,
    usedThisMonth: number,
    requester: Actor,
    organizationId: string,
    policy: OvertimePolicy,
  ) {
    try {
      if (type !== OvertimeType.REGULAR && type !== OvertimeType.NIGHT)
        return null;
      // A rule set can switch automatic approval off for its people, or on with its own monthly limit; otherwise the
      // company's rule decides.
      if (policy.autoApprove === 'OFF') return null;
      const company = await loadAutoApproval(this.scopedPrisma, organizationId);
      const overtimeRule =
        policy.autoApprove === 'ON'
          ? {
              on: true,
              monthlyCapHours:
                policy.autoApproveMonthlyCapHours ??
                company.overtime.monthlyCapHours,
            }
          : company.overtime;
      if (!overtimeQualifies(overtimeRule, hours, usedThisMonth)) return null;
      const approver = await findAutoApprover(
        this.scopedPrisma,
        organizationId,
        requester.id,
      );
      if (!approver) return null;
      return await this.review(
        id,
        {
          status: OvertimeStatus.APPROVED,
          comments: AUTO_APPROVAL_NOTE,
        } as never,
        approver as never,
        organizationId,
      );
    } catch {
      return null;
    }
  }

  // Overtime already logged (pending or approved) in the month of `date`, and on that day.
  async usageFor(employeeId: string, date: string, organizationId: string) {
    const [y, m] = date.split('-').map(Number);
    const { from, to } = monthRange(m, y);
    const quarter = quarterRange(date);
    const quarterRows = await this.scopedPrisma.overtimeRecord.findMany({
      where: {
        organizationId,
        employeeId,
        date: { gte: quarter.from, lte: quarter.to },
        status: { not: OvertimeStatus.REJECTED },
      },
      select: { hours: true },
    });
    const rows = await this.scopedPrisma.overtimeRecord.findMany({
      where: {
        organizationId,
        employeeId,
        date: { gte: from, lte: to },
        status: { not: OvertimeStatus.REJECTED },
      },
      select: { date: true, hours: true },
    });
    return {
      usedThisQuarter: round2(quarterRows.reduce((a, r) => a + r.hours, 0)),
      usedThisMonth: round2(rows.reduce((a, r) => a + r.hours, 0)),
      usedToday: round2(
        rows.filter((r) => r.date === date).reduce((a, r) => a + r.hours, 0),
      ),
    };
  }

  // The policy plus the caller's own usage this month, so the log form can show "x of y hours used" and hide itself
  // for someone who is not eligible.
  async myPolicy(actor: Actor, organizationId: string) {
    const { timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    const today = new Intl.DateTimeFormat('en-CA', { timeZone }).format(
      new Date(),
    );
    const { policy, ruleSet } = await getEffectiveOvertime(
      this.scopedPrisma,
      organizationId,
      actor,
      today,
    );
    const { usedThisMonth, usedThisQuarter } = await this.usageFor(
      actor.id,
      today,
      organizationId,
    );
    return {
      ruleSetName: ruleSet?.name ?? null,
      eligible: policy.eligible,
      startAfterMinutes: policy.startAfterMinutes,
      maxHoursPerQuarter: policy.maxHoursPerQuarter,
      usedThisQuarter: Math.round(usedThisQuarter * 100) / 100,
      compensationMode: policy.compensationMode,
      nightStart: policy.nightStart,
      nightEnd: policy.nightEnd,
      dayRules: policy.dayRules,
      creationMode: policy.creationMode,
      minMinutes: policy.minMinutes,
      minWorkedHours: policy.minWorkedHours,
      roundingMinutes: policy.roundingMinutes,
      maxHoursPerDay: policy.maxHoursPerDay,
      maxHoursPerMonth: policy.maxHoursPerMonth,
      capMode: policy.capMode,
      claimWithinDays: policy.claimWithinDays,
      usedThisMonth: Math.round(usedThisMonth * 100) / 100,
    };
  }

  // What the server knows about one person's day: their shift and weekly offs, the holiday calendar that applies to them,
  // the attendance, and today's date in the company's time zone. Saving and the eligibility answer both go by this.
  private async dayFacts(date: string, actorId: string, organizationId: string) {
    const [org, employee, attendance] = await Promise.all([
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { attendancePayrollPrefs: true, timezone: true },
      }),
      this.scopedPrisma.user.findFirst({
        where: { id: actorId, organizationId },
        include: { department: true, workSchedule: true },
      }),
      this.scopedPrisma.attendance.findFirst({
        where: { organizationId, employeeId: actorId, date: date },
      }),
    ]);
    const timeZone = org?.timezone || 'Asia/Kolkata';
    const shiftConfig = resolveShiftConfigFor(
      employee
        ? (shiftDepartmentFor(
            employee.department,
            employee,
            await this.scopedPrisma.shiftRule.findMany({
              where: { organizationId, isActive: true },
            }),
          ) ?? null)
        : null,
      employee,
      org?.attendancePayrollPrefs as never,
      timeZone,
    );
    const holiday = await this.scopedPrisma.holiday.findFirst({
      where: {
        organizationId,
        AND: [holidayInEffect],
        date: date,
        OR: employee?.departmentId
          ? [{ departmentId: null }, { departmentId: employee.departmentId }]
          : [{ departmentId: null }],
      },
    });
    // A holiday wins over a weekly off, same as the attendance engine.
    const dayKind: DayKind = holiday
      ? 'HOLIDAY'
      : isWeeklyOff(date, shiftConfig.weeklyOffs)
        ? 'WEEKLY_OFF'
        : 'WORKING';
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    return { timeZone, shiftConfig, attendance, dayKind, today };
  }

  // The type picks the pay rate, so it has to match the calendar (weekly off -> weekend, holiday -> holiday, else
  // regular/night), the date cannot be in the future, and the hours have to fit inside the time actually punched.
  private async assertDayAllowsOvertime(
    dto: LogOvertimeDto,
    type: OvertimeType,
    actor: Actor,
    organizationId: string,
    startAfterMinutes = 0,
  ) {
    const { timeZone, shiftConfig, attendance, dayKind, today } = await this.dayFacts(dto.date, actor.id, organizationId);
    // For a delayed start: how long after the shift end the last punch-out was.
    let minutesPastShiftEnd: number | null = null;
    if (startAfterMinutes > 0 && attendance?.outTime) {
      const shiftDay = shiftConfig.crossesMidnight
        ? addDaysStr(dto.date, 1)
        : dto.date;
      const [eh, em] = shiftConfig.shiftEndTime.split(':').map(Number);
      const shiftEnd = new Date(
        startOfDayInOrgTzUtc(shiftDay, timeZone).getTime() +
          ((eh || 0) * 60 + (em || 0)) * 60000,
      );
      minutesPastShiftEnd = Math.round(
        (attendance.outTime.getTime() - shiftEnd.getTime()) / 60000,
      );
    }
    const problem = overtimeDayProblem({
      type,
      date: dto.date,
      today,
      dayKind,
      workedMinutes: attendance?.workDurationMinutes ?? 0,
      hours: dto.hours,
      breakMinutes: shiftConfig.breakMinutes ?? 0,
      startAfterMinutes,
      minutesPastShiftEnd,
    });
    if (problem) throw new BadRequestException(problem);
  }

  // The compensation options for weekend/holiday work and which one is the default.
  async compensationOptions(
    organizationId: string,
    mode: OvertimeCompensationMode = 'ANY',
  ) {
    const settings = await this.scopedPrisma.payrollSettings.findFirst({
      where: { organizationId },
      select: { workCompensation: true },
    });
    // Only the options that grant something: 0 / 0 placeholders are not offered, and not accepted on approval.
    const all = selectableWorkCompensation(
      resolveWorkCompensation(settings?.workCompensation),
    );
    // Comp-off switched off: no option may grant it. A comp-off-only rule then falls back to the hourly rate.
    if (!(await compOffOn(organizationId))) {
      const payOnly = mode === 'COMP_OFF' ? [] : all.options.filter((o) => !(o.compOffDays > 0));
      return { options: payOnly, defaultKey: payOnly.some((o) => o.key === all.defaultKey) ? all.defaultKey : null };
    }
    // A rule set can allow pay only (no comp-off) or comp-off only.
    if (mode === 'ANY') return all;
    const options = all.options.filter((o) =>
      mode === 'COMP_OFF' ? o.compOffDays > 0 : o.compOffDays === 0,
    );
    return {
      options,
      defaultKey: options.some((o) => o.key === all.defaultKey)
        ? all.defaultKey
        : null,
    };
  }

  // The options an approver may pick for one person's overtime (their rule set's compensation mode applied).
  async compensationOptionsFor(
    organizationId: string,
    employeeId?: string,
    date?: string,
  ) {
    if (!employeeId) return this.compensationOptions(organizationId);
    const person = await this.scopedPrisma.user.findFirst({
      where: { id: employeeId, organizationId },
      select: {
        id: true,
        departmentId: true,
        employeeType: true,
        designation: true,
      },
    });
    const { policy } = await getEffectiveOvertime(
      this.scopedPrisma,
      organizationId,
      person ?? { id: employeeId },
      date ?? (await orgToday(this.scopedPrisma, organizationId)),
    );
    return {
      ...(await this.compensationOptions(
        organizationId,
        policy.compensationMode,
      )),
      // A comp-off-only rule must not force a comp-off choice while comp-off is switched off.
      mode: policy.compensationMode === 'COMP_OFF' && !(await compOffOn(organizationId)) ? 'ANY' : policy.compensationMode,
    };
  }

  // Tells the person (and their reporting manager) when a request takes them past 80% of a monthly or quarterly limit.
  private async warnNearingCaps(
    policy: OvertimePolicy,
    hours: number,
    usedThisMonth: number,
    usedThisQuarter: number,
    person: Actor,
    organizationId: string,
  ) {
    const checks: [string, number | null, number][] = [
      ['month', policy.maxHoursPerMonth, usedThisMonth],
      ['quarter', policy.maxHoursPerQuarter, usedThisQuarter],
    ];
    for (const [label, limit, used] of checks) {
      if (limit === null) continue;
      // Only when this request is the one that crosses 80%, so it is said once.
      if (used >= limit * 0.8 || used + hours < limit * 0.8) continue;
      const message = `${person.name} has used ${Math.round((used + hours) * 100) / 100} of ${limit} overtime hours allowed this ${label}.`;
      const targets = [
        person.id,
        (person as { reportingManagerId?: string | null }).reportingManagerId,
      ].filter(Boolean) as string[];
      for (const userId of targets) {
        try {
          const forManager = userId !== person.id;
          await this.notificationsService.create({
            organizationId,
            userId,
            // Directional: the manager's notice names the person and opens the approvals page.
            title: forManager
              ? `Overtime limit nearly reached for ${person.name}`
              : 'Overtime limit nearly reached',
            message,
            category: NotificationCategory.ATTENDANCE,
          });
        } catch {
          /* a failed notice must not fail the request */
        }
      }
    }
  }

  // Current multipliers for each overtime type, so the log form can show
  // them (e.g. "Holiday (2x)") instead of hardcoding them client-side.
  async getRates(organizationId: string, person?: Actor) {
    if (!person) return getOvertimeRates(this.scopedPrisma, organizationId);
    const today = await orgToday(this.scopedPrisma, organizationId);
    return (
      await getEffectiveOvertime(
        this.scopedPrisma,
        organizationId,
        person,
        today,
      )
    ).rates;
  }

  // Whether overtime is currently paid (the Overtime Pay salary component is active). The web and mobile apps use it
  // to show or hide "log overtime" instead of letting the employee fill a form the server will refuse.
  async status(organizationId: string) {
    return {
      payEnabled: await isOvertimePayEnabled(this.scopedPrisma, organizationId),
      switchOn: await isOvertimeSwitchOn(this.scopedPrisma, organizationId),
    };
  }

  async findAll(query: QueryOvertimeDto, actor: Actor, organizationId: string) {
    // Overtime switched off: nothing to list.
    if (!(await isOvertimePayEnabled(this.scopedPrisma, organizationId))) {
      return { data: [], total: 0, page: query.page, limit: query.limit };
    }
    const where: Prisma.OvertimeRecordWhereInput = { organizationId };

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
        // "My Attendance"'s overtime section) instead of the whole
        // department — never widens it: the requested id must already be
        // within the manager's own dept scope, same boundary the
        // unfiltered branch below enforces.
        if (!deptIds.includes(query.employeeId)) {
          throw new ForbiddenException(
            "Not authorized to view this employee's overtime records.",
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
    if (query.month && query.year) {
      const { from, to } = monthRange(query.month, query.year);
      where.date = { gte: from, lte: to };
    }
    // An approver is not shown waiting overtime of someone who is not eligible; the person still sees their own.
    if (actor.role !== Role.EMPLOYEE) {
      const hidden = await notEligibleOvertimeIds(this.scopedPrisma, organizationId);
      if (hidden.length) where.NOT = { id: { in: hidden }, employeeId: { not: actor.id } };
    }

    const page = await paginate(
      () =>
        this.scopedPrisma.overtimeRecord.findMany({
          where,
          include: {
            // profileImage: the photo's storage key, signed below for the Employee column (initials when there is none).
            employee: { select: { id: true, name: true, employeeId: true, profileImage: true } },
            // Who decided it, so the employee's list can say "Approved by ...".
            approvedBy: { select: { id: true, name: true } },
          },
          orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { date: 'desc' }],
          skip: skip(query.page, query.limit),
          take: query.limit,
        }),
      () => this.scopedPrisma.overtimeRecord.count({ where }),
      query.page,
      query.limit,
    );
    // Estimated pay per record: only for Admin / HR and for the person's own records (a manager sees hours, not pay).
    const canSeePay = (empId: string) =>
      actor.role === Role.ADMIN || actor.role === Role.HR || actor.id === empId;
    const payIds = [
      ...new Set(
        page.data
          .filter(
            (r) =>
              r.status !== OvertimeStatus.REJECTED && canSeePay(r.employeeId),
          )
          .map((r) => r.employeeId),
      ),
    ];
    const asOf = page.data[0]?.date ?? (await orgToday(this.scopedPrisma, organizationId));
    const rate = await loadOvertimeRateSettings(this.scopedPrisma, organizationId);
    const basics = await loadMonthlyBasics(
      this.scopedPrisma,
      payIds,
      asOf,
      organizationId,
      rate.components,
    );
    // The day's first punch-in and last punch-out, so the approver sees when the person was at work, and for a request
    // still waiting, the most hours the approver may approve for that day (see review()).
    const attendance = page.data.length
      ? await this.scopedPrisma.attendance.findMany({
          where: {
            organizationId,
            OR: page.data.map((r) => ({ employeeId: r.employeeId, date: r.date })),
          },
          select: { employeeId: true, date: true, inTime: true, outTime: true },
        })
      : [];
    const punchesOf = new Map(attendance.map((a) => [`${a.employeeId}|${a.date}`, a]));
    const limitOf = new Map<string, number | null>();
    if (actor.role !== Role.EMPLOYEE) {
      const pending = page.data.filter((r) => r.status === OvertimeStatus.PENDING);
      const owners = await this.scopedPrisma.user.findMany({
        where: { organizationId, id: { in: [...new Set(pending.map((r) => r.employeeId))] } },
        select: { id: true, departmentId: true, employeeType: true, designation: true },
      });
      const ownerById = new Map(owners.map((o) => [o.id, o]));
      for (const r of pending) {
        const { policy } = await getEffectiveOvertime(
          this.scopedPrisma,
          organizationId,
          ownerById.get(r.employeeId) ?? { id: r.employeeId },
          r.date,
        );
        limitOf.set(r.id, approverDayLimit(policy));
      }
    }
    const fixedOf = await this.fixedRatesFor(organizationId, page.data);
    return {
      ...page,
      data: page.data.map((r) => {
        const basic = basics.get(r.employeeId);
        const fixed = fixedOf.get(r.id) ?? null;
        const fixedHourlyAmount = fixed?.amount ?? null;
        const punches = punchesOf.get(`${r.employeeId}|${r.date}`);
        return {
          ...r,
          punchIn: punches?.inTime ?? null,
          punchOut: punches?.outTime ?? null,
          ...(limitOf.has(r.id) && { approverMaxHours: limitOf.get(r.id) }),
          // The rule set's amount per hour, when this record is not paid from salary (null otherwise).
          fixedRate: canSeePay(r.employeeId) ? fixed : null,
          employee: {
            ...r.employee,
            profileImage: r.employee.profileImage ? signProfilePhotoLink(r.organizationId, r.employee.profileImage) : null,
          },
          estimatedAmount:
            r.status !== OvertimeStatus.REJECTED &&
            canSeePay(r.employeeId) &&
            (basic !== undefined || (fixedHourlyAmount !== null && !r.payDays))
              ? estimateOvertimeAmount({ ...r, fixedHourlyAmount, fixedIsFlat: fixed?.flat ?? false }, basic ?? 0, rate)
              : null,
        };
      }),
    };
  }

  // Each record's fixed amount per hour from the person's overtime rule set on that date (null = paid from salary).
  private async fixedRatesFor(organizationId: string, records: { id: string; employeeId: string; date: string; type: string }[]) {
    const out = new Map<string, { amount: number; flat: boolean } | null>();
    if (!records.length) return out;
    const sets = await this.scopedPrisma.overtimeRuleSet.findMany({ where: { organizationId, isActive: true } });
    if (!sets.some((s) => fixedHourlyAmountOf(s) !== null)) return out;
    const people = await this.scopedPrisma.user.findMany({
      where: { organizationId, id: { in: [...new Set(records.map((r) => r.employeeId))] } },
      select: { id: true, departmentId: true, employeeType: true, designation: true },
    });
    const byId = new Map(people.map((p) => [p.id, p]));
    for (const r of records) out.set(r.id, fixedOvertimeRateOf(pickRuleSet(sets, byId.get(r.employeeId) ?? { id: r.employeeId }, r.date), r.type));
    return out;
  }

  // One month's overtime pay per person (Admin / HR): what the approved records come to, and what is actually on the
  // payslip once payroll has run for the month. Both are shown so a difference (rounding, a Basic change) is visible.
  async paySummary(month: number, year: number, organizationId: string) {
    const { from, to } = monthRange(month, year);
    const records = await this.scopedPrisma.overtimeRecord.findMany({
      where: {
        organizationId,
        date: { gte: from, lte: to },
        status: OvertimeStatus.APPROVED,
      },
      include: {
        employee: { select: { id: true, name: true, employeeId: true, companyRank: true } },
      },
    });
    const ids = [...new Set(records.map((r) => r.employeeId))];
    const rate = await loadOvertimeRateSettings(this.scopedPrisma, organizationId);
    const [basics, runs] = await Promise.all([
      loadMonthlyBasics(this.scopedPrisma, ids, to, organizationId, rate.components),
      this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId,
          month,
          year,
          employeeId: { in: ids },
          isFinalSettlement: false,
          status: { not: PayrollRunStatus.DRAFT },
        },
        select: { employeeId: true, earnings: true, runSequence: true },
        orderBy: { runSequence: 'desc' },
      }),
    ]);
    const onPayslip = new Map<string, number>();
    for (const run of runs) {
      if (onPayslip.has(run.employeeId)) continue;
      const line = (
        (run.earnings ?? []) as unknown as { code: string; amount: number }[]
      ).find((e) => e.code === OVERTIME_PAY_CODE);
      onPayslip.set(run.employeeId, Number(line?.amount) || 0);
    }
    const fixedOf = await this.fixedRatesFor(organizationId, records);
    const rows = ids.map((id) => {
      const mine = records.filter((r) => r.employeeId === id).map((r) => ({ ...r, fixedHourlyAmount: fixedOf.get(r.id)?.amount ?? null, fixedIsFlat: fixedOf.get(r.id)?.flat ?? false }));
      const basic = basics.get(id);
      return {
        employee: mine[0].employee,
        approvedHours:
          Math.round(mine.reduce((a, r) => a + r.hours, 0) * 100) / 100,
        estimatedAmount:
          basic === undefined && !mine.every((r) => r.fixedHourlyAmount && !r.payDays)
            ? null
            : Math.round(
                mine.reduce((a, r) => a + estimateOvertimeAmount(r, basic ?? 0, rate), 0) *
                  100,
              ) / 100,
        onPayslip: onPayslip.has(id) ? (onPayslip.get(id) as number) : null,
      };
    });
    return {
      month,
      year,
      rows: rows.sort((a, b) => compareEmployees(a.employee, b.employee)),
    };
  }

  async review(
    id: string,
    dto: ReviewOvertimeDto,
    actor: Actor,
    organizationId: string,
  ) {
    if (dto.status === 'REJECTED')
      requireReason(dto.comments, 'rejecting an overtime request');
    const record = await this.scopedPrisma.overtimeRecord.findFirst({
      where: { id, organizationId },
    });
    if (!record) throw new NotFoundException('Overtime record not found.');
    // The person's rule set decides who may review (HR only) and how off-day work may be compensated.
    const owner = await this.scopedPrisma.user.findFirst({
      where: { id: record.employeeId, organizationId },
      select: {
        id: true,
        departmentId: true,
        employeeType: true,
        designation: true,
      },
    });
    const { policy: ownerPolicy } = await getEffectiveOvertime(
      this.scopedPrisma,
      organizationId,
      owner ?? { id: record.employeeId },
      record.date,
    );
    if (dto.status === 'APPROVED' && !ownerPolicy.eligible) {
      throw new BadRequestException(
        'This employee is not eligible for overtime, so it cannot be approved.',
      );
    }
    if (ownerPolicy.approvalLevel === 'HR' && actor.role === Role.MANAGER) {
      throw new ForbiddenException(
        'Overtime for this employee is approved by HR or an Admin.',
      );
    }
    await assertManagerScopeOrDelegate(
      this.scopedPrisma,
      this.delegationService,
      actor,
      organizationId,
      record.employeeId,
    );
    await this.auditLogService.logSelfApproval(actor, {
      module: 'ATTENDANCE',
      targetId: id,
      employeeId: record.employeeId,
      request: 'Overtime',
    });
    if (record.status !== OvertimeStatus.PENDING) {
      throw new BadRequestException(
        'This overtime record has already been reviewed.',
      );
    }
    // Approved overtime is paid through payroll for its month: reviewing it after that month is locked/paid would
    // never reach the payslip, and a signed-off run must be recalculated to pick it up.
    const overtimeMonth = [
      {
        month: Number(record.date.slice(5, 7)),
        year: Number(record.date.slice(0, 4)),
      },
    ];
    await assertPayrollMonthsUnlocked(
      this.scopedPrisma,
      organizationId,
      record.employeeId,
      overtimeMonth,
      'overtime',
    );

    // The approver may change the hours after seeing the punches: never on a rejection, and the day's approved total
    // (this one plus any other overtime already approved that day) stays within the approver limit (else the daily cap).
    let approvedHours: number | undefined;
    if (dto.hours !== undefined) {
      if (dto.status !== OvertimeStatus.APPROVED) {
        throw new BadRequestException('Hours can only be changed when approving.');
      }
      const hours = Math.round(dto.hours * 100) / 100;
      const limit = approverDayLimit(ownerPolicy);
      if (limit !== null) {
        const others = await this.scopedPrisma.overtimeRecord.aggregate({
          where: {
            organizationId,
            employeeId: record.employeeId,
            date: record.date,
            status: OvertimeStatus.APPROVED,
            id: { not: record.id },
          },
          _sum: { hours: true },
        });
        const used = others._sum.hours ?? 0;
        if (used + hours > limit + 1e-9) {
          throw new BadRequestException(
            `At most ${limit} hour(s) of overtime can be approved for one day${used > 0 ? ` (${Math.round(used * 100) / 100} already approved)` : ''}.`,
          );
        }
      }
      if (hours !== record.hours) approvedHours = hours;
    }

    // Weekend/holiday work can be compensated in comp-off and/or whole days of pay instead of hours x multiplier. The
    // approver's choice (or the organisation's default) is stored on the record; payroll and the comp-off balance
    // follow from it. Ordinary-day overtime stays on the hourly rate.
    const isOffDayWork =
      record.type === OvertimeType.WEEKEND ||
      record.type === OvertimeType.HOLIDAY;
    if (dto.status === OvertimeStatus.REJECTED && dto.compensationKey) {
      throw new BadRequestException(
        'A compensation option can only be chosen when approving.',
      );
    }
    if (dto.compensationKey && !isOffDayWork) {
      throw new BadRequestException(
        'Compensation options apply only to weekend and holiday work.',
      );
    }
    const option =
      dto.status === OvertimeStatus.APPROVED && isOffDayWork
        ? pickWorkCompensation(
            await this.compensationOptions(
              organizationId,
              ownerPolicy.compensationMode,
            ),
            dto.compensationKey,
          )
        : null;
    if (
      dto.status === OvertimeStatus.APPROVED &&
      isOffDayWork &&
      ownerPolicy.compensationMode === 'COMP_OFF' &&
      !option &&
      (await compOffOn(organizationId))
    ) {
      throw new BadRequestException(
        'This employee gets comp-off for weekend and holiday work. Choose a comp-off option.',
      );
    }

    // One day, one benefit: a comp-off already claimed for the same day (or granted by an approved record) stops a
    // second reward for the same work.
    if (dto.status === OvertimeStatus.APPROVED && isOffDayWork) {
      const claimed = await this.scopedPrisma.compOff.findFirst({
        where: {
          organizationId,
          employeeId: record.employeeId,
          earnedForDate: record.date,
          status: { not: CompOffStatus.REJECTED },
        },
      });
      if (claimed) {
        throw new ConflictException(
          'A comp-off was already claimed for this day. Reject one of the two, so the same work is not rewarded twice.',
        );
      }
    }

    // Guarded compare-and-swap — see LoansService.approve()'s comment for
    // the general reasoning. The comp-off (when the option grants one) is created in the same transaction.
    const settings =
      option && option.compOffDays > 0
        ? await this.scopedPrisma.payrollSettings.findFirst({
            where: { organizationId },
            select: { compOffExpiryDays: true },
          })
        : null;
    // A comp-off for this day may have been claimed at the same moment: the database's one-active-claim-per-day rule then refuses the
    // second one, and the whole review is rolled back with the same answer as the check above.
    const reviewed = await this.scopedPrisma.$transaction(async (tx) => {
      const { count } = await tx.overtimeRecord.updateMany({
        where: { id, organizationId, status: OvertimeStatus.PENDING },
        data: {
          status: dto.status,
          approvedById: actor.id,
          decisionNote: dto.comments?.trim() || null,
          ...(approvedHours !== undefined && { hours: approvedHours }),
          ...(option && {
            compensationKey: option.key,
            payDays: option.payDays,
            compOffDays: option.compOffDays,
          }),
        },
      });
      if (count === 0) return false;
      if (option && option.compOffDays > 0) {
        let expiryDate: string | null = null;
        const expiryDays = settings?.compOffExpiryDays ?? 90;
        if (expiryDays > 0) {
          const expiry = new Date(`${record.date}T00:00:00.000Z`);
          expiry.setUTCDate(expiry.getUTCDate() + expiryDays);
          expiryDate = expiry.toISOString().slice(0, 10);
        }
        const compOff = await tx.compOff.create({
          data: {
            organizationId,
            employeeId: record.employeeId,
            earnedForDate: record.date,
            reason: `Weekend/holiday work (overtime approved): ${option.label}`,
            daysEarned: option.compOffDays,
            expiryDate,
            status: CompOffStatus.APPROVED,
            approvedById: actor.id,
            approvedAt: new Date(),
          },
        });
        await tx.overtimeRecord.updateMany({
          where: { id, organizationId },
          data: { compOffId: compOff.id },
        });
      }
      return true;
    }).catch((err: unknown) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('A comp-off was already claimed for this day. Reject one of the two, so the same work is not rewarded twice.');
      }
      throw err;
    });
    if (!reviewed) {
      throw new ConflictException('This overtime record was already reviewed.');
    }

    if (dto.status === OvertimeStatus.APPROVED) {
      await markPayrollInputsChanged(
        this.scopedPrisma,
        organizationId,
        record.employeeId,
        overtimeMonth,
      );
    }

    const updated = await this.scopedPrisma.overtimeRecord.findFirstOrThrow({
      where: { id, organizationId },
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'OVERTIME_REVIEWED',
      module: 'ATTENDANCE',
      organizationId,
      targetId: id,
      details: {
        employeeId: record.employeeId,
        status: dto.status,
        ...(approvedHours !== undefined && { requestedHours: record.hours, approvedHours }),
        ...(dto.comments?.trim() && { comments: dto.comments.trim() }),
        ...(option && {
          compensation: option.key,
          compOffDays: option.compOffDays,
          payDays: option.payDays,
        }),
      },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: record.employeeId,
      eventKey: 'OVERTIME_REVIEWED',
      performedById: actor.id,
      description: `Overtime record ${dto.status.toLowerCase()}.`,
    });

    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: record.employeeId, organizationId },
    });
    if (employee) {
      const { dateFormat, timeZone } = await resolveOrgDateTimeFormat(
        this.scopedPrisma,
        organizationId,
      );
      const title = `Overtime Request ${dto.status}`;
      const message = `Your overtime of ${formatHours(Number(record.hours))} on ${formatDateDisplay(record.date, '', dateFormat, timeZone)} has been ${dto.status.toLowerCase()}.${dto.comments?.trim() ? ` Comments: ${dto.comments.trim()}` : ''}`;
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        message,
        category: NotificationCategory.ATTENDANCE,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'OVERTIME_STATUS',
        {
          employeeName: employee.name,
          hours: String(record.hours),
          duration: formatHours(Number(record.hours)),
          date: formatDateDisplay(record.date, '', dateFormat, timeZone),
          status: dto.status,
          comments: dto.comments?.trim() ?? '',
        },
        { subject: title, html: message },
      );
      // Fire-and-forget — the review decision has already committed.
      void this.emailService.send({
        organizationId,
        to: employee.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    }

    return updated;
  }
}
