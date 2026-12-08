// Purpose: CRUD for LeaveType policy definitions, plus balance recalculation and year-end carry-forward runs.
// Responsibilities: Owns leave-type name/code uniqueness and registration-time default seeding
// (seedDefaults, called from AuthService.register()); delegates actual balance math to
// LeaveBalanceService.reconcileUpfrontCredit/runYearEndCarryForward and audits both runs via AuditLogService.
// Important: rules/carryForward/negativeBalance/encashment are opaque JSON columns validated only by the
// DTO shape, not by a DB schema — keep leave-type-defaults.ts's shapes in sync with what the engine expects.
import { withSandwichFlags } from '../leaves/leave-rules';
import { compOffOn, keepModuleEnabled } from '../module-access/module-gate';
import { LEAVE_TYPE_CODES } from '../common/reserved-codes';
import {
  currentLeaveYear,
  leaveYearBounds,
} from '../leave-balances/leave-year';
import { todayInOrgTz } from '../common/org-date';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  AccrualFrequency,
  AllocationType,
  LeaveAccrualMode,
  LeaveAccrualSource,
  LeaveType,
  Prisma,
  Role,
} from '@prisma/client';
import { LeaveAccrualService } from '../leave-balances/leave-accrual.service';
import { getLeaveYearConfig } from '../leave-balances/leave-year-config';
import { notEligibleReason } from '../leave-balances/leave-eligibility';
import { computeUpfrontCreditInYear } from '../leave-balances/leave-balance-math';
import type { CheckLeaveTypeEmployeeDto } from './dto/check-leave-type-employee.dto';
import { RunAccrualDto } from './dto/run-accrual.dto';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { LeaveBalanceService } from '../leave-balances/leave-balance.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { CreateLeaveTypeDto } from './dto/create-leave-type.dto';
import { UpdateLeaveTypeDto } from './dto/update-leave-type.dto';
import { RunCarryForwardDto } from './dto/run-carry-forward.dto';
import { wrapAll } from '../common/pagination';
import { DEFAULT_RULES, LEAVE_TYPE_DEFAULTS } from './leave-type-defaults';

// The only negative-balance setting a leave type can have now (see create/update below).
const NO_NEGATIVE_BALANCE = { allowed: false, maxNegativeDays: 0 };

// The shortest leave a request may be must not exceed the longest ("0.5 to 0.25 days" can never be satisfied).
function assertDurationRange(rules?: { minDurationDays?: number | null; maxDurationDays?: number | null }): void {
  const min = rules?.minDurationDays;
  const max = rules?.maxDurationDays;
  if (min != null && max != null && min > max) {
    throw new BadRequestException(
      'The minimum leave duration cannot be more than the maximum leave duration.',
    );
  }
}

// The rules that decide who a leave type applies to (see leave-eligibility.ts).
const ELIGIBILITY_FIELDS = [
  'applicableDepartments',
  'applicableEmployeeTypes',
  'applicableGenders',
  'applicableWorkLocations',
  'applicableGrades',
  'minServiceMonths',
  'maxServiceMonths',
] as const;
const creditOnConfirmation = (t: LeaveType) => !!(t.rules as { creditOnConfirmation?: boolean } | null)?.creditOnConfirmation;
const eligibilityChanged = (a: LeaveType, b: LeaveType) =>
  ELIGIBILITY_FIELDS.some((f) => JSON.stringify(a[f]) !== JSON.stringify(b[f])) ||
  creditOnConfirmation(a) !== creditOnConfirmation(b) ||
  (!a.isActive && b.isActive);

@Injectable()
export class LeaveTypesService {
  private readonly logger = new Logger(LeaveTypesService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly leaveBalanceService: LeaveBalanceService,
    private readonly auditLogService: AuditLogService,
    private readonly leaveAccrualService: LeaveAccrualService,
  ) {}

  // The audit log needs a user as its actor, and a scheduled run has none. The organization's oldest active Admin
  // stands in; every scheduled entry is marked details.source = 'SCHEDULED' (and the history shows "scheduled run"
  // rather than that person's name), so it is never mistaken for something they did.
  private async systemActorId(organizationId: string): Promise<string | null> {
    const admin = await this.scopedPrisma.user.findFirst({
      where: { organizationId, isActive: true, role: Role.ADMIN },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    return admin?.id ?? null;
  }

  // Opt-in org-level automation (Organization Settings > General Settings > "Automatic Year-End Carry Forward") for
  // orgs that don't want to rely on someone remembering to click "Run Year-End Carry Forward" every January.
  // Leave-balance years are plain calendar years (see the `new Date().getFullYear()` uses in
  // leave-balance.service.ts), independent of the org's financialYearStartMonth, which only affects payroll/tax.
  //
  // It used to fire only if the server happened to be running on 1 January, so a restart, deploy or outage on that
  // one day skipped carry-forward for the whole year with nothing to say so. It now checks every day of January and
  // runs for each organization that has no scheduled carry-forward for the closing year on record (the history entry
  // it writes is the marker), so a missed 1 January is picked up the next day the server is up. Once recorded it does
  // not run again, so later edits to January data are not silently re-carried.
  @Cron('0 3 * * *')
  async autoRunCarryForwardDailyCheck() {
    const allOrganizations = await this.scopedPrisma.organization.findMany({
      where: { isActive: true },
      select: {
        id: true,
        timezone: true,
        leaveYearStartMonth: true,
        leaveYearAnchorYear: true,
      },
    });
    // Skip companies whose Super Admin switched this module off.
    const organizations = await keepModuleEnabled(allOrganizations, 'module.leave');
    for (const org of organizations) {
      try {
        // The closing year is the one before the leave year now in progress, and only during the first month of the new
        // one (a missed first day is picked up the next day the server is up). For the calendar year that is January,
        // as before; for an April year it is April; and the extended year of a transition is closed in April, not
        // January.
        const cfg = {
          startMonth: org.leaveYearStartMonth,
          anchorYear: org.leaveYearAnchorYear,
        };
        const today = todayInOrgTz(org.timezone ?? 'Asia/Kolkata');
        const key = currentLeaveYear(today, cfg);
        const sinceStart = Math.round(
          (Date.parse(`${today}T00:00:00Z`) -
            Date.parse(`${leaveYearBounds(key, cfg).start}T00:00:00Z`)) /
            86400000,
        );
        if (sinceStart > 30) continue;
        await this.autoRunCarryForwardForOrg(org.id, key - 1);
      } catch (err) {
        this.logger.error(
          `Auto carry-forward failed for org ${org.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  async autoRunCarryForwardForOrg(
    organizationId: string,
    previousYear: number,
  ) {
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { policies: true },
    });
    const policies = org?.policies as {
      autoCarryForwardEnabled?: boolean;
    } | null;
    if (!policies?.autoCarryForwardEnabled) return { ran: false as const };

    const alreadyDone = await this.scopedPrisma.auditLog.findFirst({
      where: {
        organizationId,
        action: 'LEAVE_CARRYFORWARD_RUN',
        AND: [
          { details: { path: ['source'], equals: 'SCHEDULED' } },
          { details: { path: ['year'], equals: previousYear } },
        ],
      },
      select: { id: true },
    });
    if (alreadyDone) return { ran: false as const };

    const { processed, disabledByOrg } =
      await this.leaveBalanceService.runYearEndCarryForward(
        previousYear,
        organizationId,
      );
    if (disabledByOrg) return { ran: false as const };

    const actorId = await this.systemActorId(organizationId);
    if (actorId) {
      await this.auditLogService.log({
        actorId,
        action: 'LEAVE_CARRYFORWARD_RUN',
        module: 'LEAVE',
        organizationId,
        details: { year: previousYear, processed, source: 'SCHEDULED' },
      });
    }
    return { ran: true as const, processed };
  }

  // Every new org starts with the standard leave-type set (Casual, Sick,
  // Earned, Maternity, etc.) instead of an empty Leave Types page — admin
  // can edit/disable/add to these from Leave Types afterward. Same
  // registration-time integration point as StatutoryConfigService.seedDefaults.
  async seedDefaults(
    tx: Prisma.TransactionClient,
    organizationId: string,
    createdById?: string,
  ): Promise<void> {
    for (const def of LEAVE_TYPE_DEFAULTS) {
      const { carryForward, encashment, rules, ...rest } = def;
      await tx.leaveType.create({
        data: {
          ...rest,
          // One-off, event-based leave stays out of the Leave Tracker and Leave Balances views unless HR ticks it.
          showInLeaveTracker: def.allocationType !== AllocationType.EVENT_BASED,
          organizationId,
          createdById,
          isSystemDefault: true,
          rules: { ...DEFAULT_RULES, ...rules },
          ...(carryForward !== undefined && {
            carryForward: carryForward,
          }),
          ...(encashment !== undefined && {
            encashment: encashment,
          }),
        },
      });
    }
  }

  // The accrual settings a create/update will store, validated as a whole (an edit may send only one of the fields).
  // Switching UPFRONT -> PERIODIC mid-year keeps this year's upfront credit as it is and starts accruing from the next
  // leave year (periodicFromYear); switching back clears that. Returns only the fields that were sent (or that the
  // switch implies), so an unrelated edit leaves them alone.
  private async resolveAccrual(
    existing: LeaveType | null,
    dto: Partial<CreateLeaveTypeDto>,
    organizationId: string,
  ) {
    const touched =
      dto.accrualMode !== undefined ||
      dto.accrualBasis !== undefined ||
      dto.accrualFrequency !== undefined ||
      dto.accrualAmountPerCycle !== undefined ||
      dto.accrueAt !== undefined ||
      dto.maxBalance !== undefined ||
      (existing !== null &&
        (dto.allocationType !== undefined || dto.annualQuota !== undefined));
    if (!touched) return {};

    const mode =
      dto.accrualMode ?? existing?.accrualMode ?? LeaveAccrualMode.UPFRONT;
    const allocationType = dto.allocationType ?? existing?.allocationType;
    const frequency =
      dto.accrualFrequency ??
      existing?.accrualFrequency ??
      AccrualFrequency.YEARLY;
    if (mode === LeaveAccrualMode.PERIODIC) {
      if (
        allocationType !== AllocationType.FIXED_ANNUAL &&
        allocationType !== AllocationType.PRORATED_ON_JOINING &&
        allocationType !== AllocationType.EARNED_MONTHLY
      ) {
        throw new BadRequestException(
          'Periodic accrual needs a yearly quota (fixed annual, prorated on joining or earned monthly).',
        );
      }
      if (frequency === AccrualFrequency.YEARLY) {
        throw new BadRequestException(
          'Choose how often leave accrues: monthly, every two months, quarterly or half-yearly.',
        );
      }
    }
    const data: Partial<
      Pick<
        LeaveType,
        | 'accrualMode'
        | 'accrualBasis'
        | 'accrualFrequency'
        | 'accrualAmountPerCycle'
        | 'accrueAt'
        | 'maxBalance'
        | 'periodicFromYear'
      >
    > = {};
    if (dto.accrualMode !== undefined) data.accrualMode = dto.accrualMode;
    if (dto.accrualBasis !== undefined) {
      if (existing && dto.accrualBasis !== existing.accrualBasis) {
        // The two bases cut the year into different periods, so credits already made would be paid again.
        const credited = await this.scopedPrisma.leaveAccrualEntry.count({
          where: { organizationId, leaveTypeId: existing.id },
        });
        if (credited > 0) {
          throw new BadRequestException(
            'This leave type has already accrued leave, so its cycle basis can no longer be changed.',
          );
        }
      }
      data.accrualBasis = dto.accrualBasis;
    }
    if (dto.accrualFrequency !== undefined)
      data.accrualFrequency = dto.accrualFrequency;
    if (dto.accrualAmountPerCycle !== undefined)
      data.accrualAmountPerCycle = dto.accrualAmountPerCycle;
    if (dto.accrueAt !== undefined) data.accrueAt = dto.accrueAt;
    if (dto.maxBalance !== undefined) data.maxBalance = dto.maxBalance;

    const wasPeriodic = existing?.accrualMode === LeaveAccrualMode.PERIODIC;
    if (mode === LeaveAccrualMode.PERIODIC && !wasPeriodic) {
      if (existing === null) {
        data.periodicFromYear = null; // a new type accrues from its first year
      } else {
        const cfg = await getLeaveYearConfig(this.scopedPrisma, organizationId);
        const org = await this.scopedPrisma.organization.findFirst({
          where: { id: organizationId },
          select: { timezone: true },
        });
        data.periodicFromYear =
          currentLeaveYear(todayInOrgTz(org?.timezone ?? 'Asia/Kolkata'), cfg) +
          1;
      }
    } else if (mode === LeaveAccrualMode.UPFRONT && wasPeriodic) {
      data.periodicFromYear = null;
    }
    return data;
  }

  // Credits whatever is already due on a periodic type right after it is saved, so the balances do not wait for the
  // night. Best effort: the nightly run picks up anything this misses.
  private async accrueAfterSave(
    type: LeaveType,
    actorId: string | undefined,
    organizationId: string,
  ) {
    if (type.accrualMode !== LeaveAccrualMode.PERIODIC || !type.isActive)
      return;
    try {
      await this.leaveAccrualService.run(organizationId, {
        leaveTypeId: type.id,
        source: LeaveAccrualSource.MANUAL,
        actorId,
      });
    } catch (err) {
      this.logger.warn(
        `Accrual after saving leave type ${type.id} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // HR/Admin "run accrual now" (with a dry-run preview).
  runAccrual(dto: RunAccrualDto, actorId: string, organizationId: string) {
    return this.leaveAccrualService.run(organizationId, {
      dryRun: dto.dryRun,
      leaveTypeId: dto.leaveTypeId,
      source: LeaveAccrualSource.MANUAL,
      actorId,
    });
  }

  async create(
    dto: CreateLeaveTypeDto,
    organizationId: string,
    createdById: string,
  ) {
    await this.assertNoDuplicate(organizationId, dto.name, dto.code);
    assertDurationRange(dto.rules);
    const accrual = await this.resolveAccrual(null, dto, organizationId);
    const created = await this.scopedPrisma.leaveType.create({
      data: {
        organizationId,
        name: dto.name,
        code: dto.code,
        description: dto.description ?? '',
        color: dto.color ?? '#3b82f6',
        isPaid: dto.isPaid ?? true,
        displayOrder: dto.displayOrder ?? 0,
        allocationType: dto.allocationType,
        annualQuota: dto.annualQuota ?? 0,
        ...accrual,
        prorateOnJoining: dto.prorateOnJoining ?? true,
        applicableDepartments: dto.applicableDepartments ?? [],
        applicableEmployeeTypes: dto.applicableEmployeeTypes ?? [],
        applicableGenders: dto.applicableGenders ?? [],
        applicableWorkLocations: dto.applicableWorkLocations ?? [],
        applicableGrades: dto.applicableGrades ?? [],
        minServiceMonths: dto.minServiceMonths ?? 0,
        maxServiceMonths: dto.maxServiceMonths,
        salaryImpactPercent: dto.salaryImpactPercent ?? 100,
        affectsLopCalculation: dto.affectsLopCalculation ?? true,
        // Event-based leave starts hidden from the tracker and balances; everything else starts shown.
        showInLeaveTracker:
          dto.showInLeaveTracker ??
          dto.allocationType !== AllocationType.EVENT_BASED,
        requiresApproval: dto.requiresApproval ?? true,
        approvalLevels: dto.approvalLevels ?? 2,
        autoApproveIfNoAction: dto.autoApproveIfNoAction ?? false,
        autoApproveHours: dto.autoApproveHours ?? 0,
        ...(dto.rules !== undefined && {
          rules: withSandwichFlags(dto.rules) as unknown as Prisma.InputJsonValue,
        }),
        documentsRequired: dto.documentsRequired ?? false,
        countInTotalBalance: dto.countInTotalBalance ?? true,
        documentRequiredAfterDays: dto.documentRequiredAfterDays,
        ...(dto.carryForward !== undefined && {
          carryForward: dto.carryForward as unknown as Prisma.InputJsonValue,
        }),
        // Leave never goes negative: whatever the request says, the type is stored with negative balance off. Days
        // beyond the quota are taken as Leave Without Pay (pay is deducted for them).
        negativeBalance: NO_NEGATIVE_BALANCE,
        ...(dto.encashment !== undefined && {
          encashment: dto.encashment as unknown as Prisma.InputJsonValue,
        }),
        ...(dto.eventGrant !== undefined && {
          eventGrant: dto.eventGrant as unknown as Prisma.InputJsonValue,
        }),
        createdById,
      },
    });
    await this.creditNewType(created, createdById, organizationId);
    await this.accrueAfterSave(created, createdById, organizationId);
    return created;
  }

  // A new leave type credits everyone who is eligible right away (see seedBalancesForNewType) and that credit goes into
  // the Accrual History like any other, so "who was given what, and when" is on record from day one. A failure here
  // never fails the creation: balances are still created on first use, exactly as before.
  private async creditNewType(
    leaveType: LeaveType,
    actorId: string,
    organizationId: string,
  ) {
    try {
      const { rows, totalDaysCredited } =
        await this.leaveBalanceService.seedBalancesForNewType(
          leaveType,
          organizationId,
        );
      if (rows === 0) return;
      await this.auditLogService.log({
        actorId,
        action: 'LEAVE_ACCRUAL_RUN',
        module: 'LEAVE',
        organizationId,
        targetId: leaveType.id,
        details: {
          leaveType: leaveType.code,
          matched: rows,
          credited: rows,
          alreadyAccrued: 0,
          behind: 0,
          totalDaysCredited,
          repaired: 0,
          repairedDays: 0,
          source: 'CREATED',
        },
      });
    } catch (err) {
      this.logger.error(
        `Crediting new leave type ${leaveType.code} failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  async findAll(organizationId: string, activeOnly?: boolean) {
    const data = await this.scopedPrisma.leaveType.findMany({
      where: { organizationId, ...(activeOnly && { isActive: true }) },
      orderBy: { displayOrder: 'asc' },
    });
    // While comp-off is switched off its leave type is not offered or shown (the row itself is kept).
    return wrapAll((await compOffOn(organizationId)) ? data : data.filter((t) => t.code !== LEAVE_TYPE_CODES.COMPOFF));
  }

  async findOne(id: string, organizationId: string) {
    return this.findByIdOrThrow(id, organizationId);
  }

  async update(
    id: string,
    dto: UpdateLeaveTypeDto,
    organizationId: string,
    actorId?: string,
  ) {
    assertDurationRange(dto.rules);
    const existing = await this.findByIdOrThrow(id, organizationId);

    // A built-in's name/code is what other modules key off of (see
    // reserved-codes.ts's LEAVE_TYPE_CODES.COMPOFF) — everything else about
    // it (quota, accrual, applicability...) still needs to stay editable
    // per-org, so only these two fields are locked.
    if (
      existing.isSystemDefault &&
      ((dto.name !== undefined && dto.name !== existing.name) ||
        (dto.code !== undefined && dto.code !== existing.code))
    ) {
      throw new ConflictException(
        'This is a built-in leave type — its name and code cannot be changed.',
      );
    }

    // Checked only when the name or code is being changed, so an older pair that differs by capitals can still be edited.
    if (
      (dto.name !== undefined && dto.name !== existing.name) ||
      (dto.code !== undefined && dto.code !== existing.code)
    ) {
      await this.assertNoDuplicate(
        organizationId,
        dto.name ?? existing.name,
        dto.code ?? existing.code,
        id,
      );
    }

    // Quota-affecting edits must reach existing balance rows too (they're
    // only computed at row-creation time) — done in the same transaction so
    // the quota change and the balance reconciliation are atomic.
    const upfrontFieldsChanged =
      (dto.annualQuota !== undefined &&
        dto.annualQuota !== existing.annualQuota) ||
      (dto.allocationType !== undefined &&
        dto.allocationType !== existing.allocationType) ||
      (dto.prorateOnJoining !== undefined &&
        dto.prorateOnJoining !== existing.prorateOnJoining);

    const accrual = await this.resolveAccrual(existing, dto, organizationId);

    let rowsReconciled = 0;
    await this.scopedPrisma.$transaction(async (tx) => {
      await tx.leaveType.updateMany({
        where: { id, organizationId },
        data: {
          ...accrual,
          ...(dto.name !== undefined && { name: dto.name }),
          ...(dto.code !== undefined && { code: dto.code }),
          ...(dto.description !== undefined && {
            description: dto.description,
          }),
          ...(dto.color !== undefined && { color: dto.color }),
          ...(dto.isActive !== undefined && { isActive: dto.isActive }),
          ...(dto.isPaid !== undefined && { isPaid: dto.isPaid }),
          ...(dto.displayOrder !== undefined && {
            displayOrder: dto.displayOrder,
          }),
          ...(dto.allocationType !== undefined && {
            allocationType: dto.allocationType,
          }),
          ...(dto.annualQuota !== undefined && {
            annualQuota: dto.annualQuota,
          }),
          ...(dto.prorateOnJoining !== undefined && {
            prorateOnJoining: dto.prorateOnJoining,
          }),
          ...(dto.applicableDepartments !== undefined && {
            applicableDepartments: dto.applicableDepartments,
          }),
          ...(dto.applicableEmployeeTypes !== undefined && {
            applicableEmployeeTypes: dto.applicableEmployeeTypes,
          }),
          ...(dto.applicableGenders !== undefined && {
            applicableGenders: dto.applicableGenders,
          }),
          ...(dto.applicableWorkLocations !== undefined && { applicableWorkLocations: dto.applicableWorkLocations }),
          ...(dto.applicableGrades !== undefined && { applicableGrades: dto.applicableGrades }),
          ...(dto.minServiceMonths !== undefined && {
            minServiceMonths: dto.minServiceMonths,
          }),
          ...(dto.maxServiceMonths !== undefined && {
            maxServiceMonths: dto.maxServiceMonths,
          }),
          ...(dto.salaryImpactPercent !== undefined && {
            salaryImpactPercent: dto.salaryImpactPercent,
          }),
          ...(dto.showInLeaveTracker !== undefined && {
            showInLeaveTracker: dto.showInLeaveTracker,
          }),
          ...(dto.affectsLopCalculation !== undefined && {
            affectsLopCalculation: dto.affectsLopCalculation,
          }),
          ...(dto.requiresApproval !== undefined && {
            requiresApproval: dto.requiresApproval,
          }),
          ...(dto.approvalLevels !== undefined && {
            approvalLevels: dto.approvalLevels,
          }),
          ...(dto.autoApproveIfNoAction !== undefined && {
            autoApproveIfNoAction: dto.autoApproveIfNoAction,
          }),
          ...(dto.autoApproveHours !== undefined && {
            autoApproveHours: dto.autoApproveHours,
          }),
          ...(dto.rules !== undefined && {
            rules: withSandwichFlags(dto.rules) as unknown as Prisma.InputJsonValue,
          }),
          ...(dto.documentsRequired !== undefined && {
            documentsRequired: dto.documentsRequired,
          }),
          ...(dto.countInTotalBalance !== undefined && {
            countInTotalBalance: dto.countInTotalBalance,
          }),
          ...(dto.documentRequiredAfterDays !== undefined && {
            documentRequiredAfterDays: dto.documentRequiredAfterDays,
          }),
          ...(dto.carryForward !== undefined && {
            carryForward: dto.carryForward as unknown as Prisma.InputJsonValue,
          }),
          ...(dto.negativeBalance !== undefined && {
            negativeBalance: NO_NEGATIVE_BALANCE,
          }),
          ...(dto.encashment !== undefined && {
            encashment: dto.encashment as unknown as Prisma.InputJsonValue,
          }),
          ...(dto.eventGrant !== undefined && {
            eventGrant: dto.eventGrant as unknown as Prisma.InputJsonValue,
          }),
        },
      });

      if (upfrontFieldsChanged) {
        const updated = await tx.leaveType.findFirstOrThrow({
          where: { id, organizationId },
        });
        const reconciled =
          await this.leaveBalanceService.reconcileUpfrontCredit(
            tx,
            updated,
            organizationId,
          );
        rowsReconciled = reconciled.rowsUpdated;
      }
    });

    const updated = await this.findByIdOrThrow(id, organizationId);
    await this.accrueAfterSave(updated, actorId, organizationId);
    // Who the type applies to changed: this year's balances follow the new rules (see recheckEligibility).
    let eligibilityRecheck: { removed: number; keptInUse: number; added: number } | undefined;
    if (eligibilityChanged(existing, updated)) {
      try {
        eligibilityRecheck = await this.leaveBalanceService.recheckEligibility(updated, organizationId);
      } catch (err) {
        this.logger.error(`Rechecking balances for ${updated.code} failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    await this.auditPolicyChange(
      existing,
      updated,
      rowsReconciled,
      actorId,
      organizationId,
      eligibilityRecheck,
    );
    return updated;
  }

  // There are no effective dates on a leave type, so a policy edit applies from the moment it is saved: this year's
  // balances (upfront and per-cycle types alike) are recalculated to the new rule (reconcileUpfrontCredit). The
  // before/after of every rule that drives balances is recorded here, with how many balances were recalculated, so a
  // changed balance can be traced back to the edit that caused it.
  private async auditPolicyChange(
    before: LeaveType,
    after: LeaveType,
    rowsReconciled: number,
    actorId: string | undefined,
    organizationId: string,
    eligibilityRecheck?: { removed: number; keptInUse: number; added: number },
  ) {
    if (!actorId) return;
    const fields = [
      ...ELIGIBILITY_FIELDS,
      'allocationType',
      'annualQuota',
      'prorateOnJoining',
      'carryForward',
      'negativeBalance',
      'encashment',
      'eventGrant',
    ] as const;
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const f of fields) {
      if (JSON.stringify(before[f]) !== JSON.stringify(after[f])) {
        changes[f] = { from: before[f], to: after[f] };
      }
    }
    if (creditOnConfirmation(before) !== creditOnConfirmation(after)) {
      changes.creditOnConfirmation = { from: creditOnConfirmation(before), to: creditOnConfirmation(after) };
    }
    if (Object.keys(changes).length === 0) return;
    await this.auditLogService.log({
      actorId,
      action: 'LEAVE_TYPE_POLICY_CHANGED',
      module: 'LEAVE',
      organizationId,
      targetId: after.id,
      details: { leaveType: after.code, changes, rowsReconciled, ...(eligibilityRecheck && { eligibilityRecheck }) },
    });
  }

  async remove(id: string, organizationId: string) {
    const existing = await this.findByIdOrThrow(id, organizationId);
    if (existing.isSystemDefault) {
      throw new ConflictException(
        'This is a built-in leave type and cannot be deleted — deactivate it instead.',
      );
    }

    // Deleting a leave type that already has balances or requests against
    // it would otherwise hit the FK constraint (Leave/LeaveBalance both
    // reference leaveTypeId with no onDelete) as an unhandled 500 — this
    // turns that into a clear, actionable message instead.
    //
    // A new leave type gets a balance row for every eligible employee the moment it is created, so a row existing is
    // not "in use" by itself: only leave requests, encashments, or a balance that has actually moved (carried in,
    // taken, held, encashed or adjusted) block the delete. Untouched rows go with the type.
    const [movedBalances, leaveCount, encashmentCount] = await Promise.all([
      this.scopedPrisma.leaveBalance.count({
        where: {
          leaveTypeId: id,
          organizationId,
          OR: [
            { opening: { not: 0 } },
            { availed: { not: 0 } },
            { pending: { not: 0 } },
            { encashed: { not: 0 } },
            { adjusted: { not: 0 } },
          ],
        },
      }),
      this.scopedPrisma.leave.count({
        where: { leaveTypeId: id, organizationId },
      }),
      this.scopedPrisma.leaveEncashment.count({
        where: { leaveTypeId: id, organizationId },
      }),
    ]);
    if (movedBalances > 0 || leaveCount > 0 || encashmentCount > 0) {
      throw new BadRequestException(
        `This leave type is in use (${leaveCount} leave request(s), ${encashmentCount} encashment(s), ${movedBalances} balance(s) with activity) and cannot be deleted — deactivate it instead.`,
      );
    }

    // Accrual credits alone do not make a type "in use" (like its untouched balance rows they are only what the type
    // itself paid out), but the ledger references the type, so it has to go first - without this the delete hit the FK
    // and came back as a 500.
    await this.scopedPrisma.$transaction([
      this.scopedPrisma.leaveAccrualEntry.deleteMany({
        where: { leaveTypeId: id, organizationId },
      }),
      this.scopedPrisma.leaveBalance.deleteMany({
        where: { leaveTypeId: id, organizationId },
      }),
      this.scopedPrisma.leaveType.deleteMany({
        where: { id, organizationId },
      }),
    ]);
    return { message: 'Leave type deleted' };
  }

  // Does this person get the leave type as it is typed into the form (saved or not)? Same rules as the real thing
  // (notEligibleReason / computeUpfrontCreditInYear), so HR sees before saving who is covered and what they would get.
  async checkEmployee(dto: CheckLeaveTypeEmployeeDto, organizationId: string) {
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: dto.employeeId, organizationId },
      include: { department: { select: { workLocationId: true } } },
    });
    if (!employee) throw new NotFoundException('Employee not found.');
    const t = dto.leaveType;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
    const maxService = typeof t.maxServiceMonths === 'number' && Number.isFinite(t.maxServiceMonths) ? t.maxServiceMonths : null;
    const rules = t.rules && typeof t.rules === 'object' ? t.rules : {};
    const allocationType = String(t.allocationType ?? 'FIXED_ANNUAL') as AllocationType;
    const lt = {
      applicableDepartments: list(t.applicableDepartments),
      applicableEmployeeTypes: list(t.applicableEmployeeTypes),
      applicableGenders: list(t.applicableGenders),
      applicableWorkLocations: list(t.applicableWorkLocations),
      applicableGrades: list(t.applicableGrades),
      minServiceMonths: num(t.minServiceMonths, 0),
      maxServiceMonths: maxService,
      rules,
    };
    const reason = notEligibleReason(lt, employee);
    if (reason) return { eligible: false, reason, credit: null };

    const quota = num(t.annualQuota, 0);
    if (allocationType === 'EVENT_BASED') {
      return { eligible: true, reason: null, credit: { kind: 'EVENT', text: `Granted by HR when an event happens, up to ${quota} days each time.` } };
    }
    if (allocationType === 'UNLIMITED' || allocationType === 'NONE') {
      return { eligible: true, reason: null, credit: { kind: 'NONE', text: allocationType === 'UNLIMITED' ? 'No balance to track: unlimited.' : 'No balance of its own.' } };
    }
    if (t.accrualMode === 'PERIODIC') {
      return { eligible: true, reason: null, credit: { kind: 'PERIODIC', text: 'Days are added a little at a time through the year.' } };
    }
    const org = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } });
    const cfg = await getLeaveYearConfig(this.scopedPrisma, organizationId);
    const year = currentLeaveYear(todayInOrgTz(org?.timezone ?? 'Asia/Kolkata'), cfg);
    const days = computeUpfrontCreditInYear(
      { allocationType, annualQuota: quota, prorateOnJoining: t.prorateOnJoining !== false, rules },
      employee.joiningDate.toISOString().slice(0, 10),
      leaveYearBounds(year, cfg),
    );
    return { eligible: true, reason: null, credit: { kind: 'UPFRONT', days, text: `${days} ${days === 1 ? 'day' : 'days'} this leave year.` } };
  }

  getEligibleForMe(employeeId: string, organizationId: string) {
    return this.leaveBalanceService.getEligibleLeaveTypes(
      employeeId,
      organizationId,
    );
  }

  // Recalculates this year's balances for every quota-based leave type to its upfront rule: the whole Annual Quota,
  // prorated for anyone who joined this year (reconcileUpfrontCredit). Used once after the per-cycle accrual was
  // removed, and any time balances need bringing back in line. With dryRun it only reports what would change.
  async recalculateBalances(
    actorId: string,
    organizationId: string,
    dryRun: boolean,
  ) {
    const leaveTypes = await this.scopedPrisma.leaveType.findMany({
      where: {
        organizationId,
        isActive: true,
        allocationType: {
          in: [
            AllocationType.FIXED_ANNUAL,
            AllocationType.PRORATED_ON_JOINING,
            AllocationType.EARNED_MONTHLY,
          ],
        },
      },
      orderBy: { displayOrder: 'asc' },
    });
    const results: {
      leaveType: string;
      code: string;
      changes: {
        employeeId: string;
        employeeCode: string;
        name: string;
        from: number;
        to: number;
      }[];
    }[] = [];
    for (const lt of leaveTypes) {
      const { changes } = await this.scopedPrisma.$transaction((tx) =>
        this.leaveBalanceService.reconcileUpfrontCredit(
          tx,
          lt,
          organizationId,
          { dryRun },
        ),
      );
      if (changes.length > 0) {
        results.push({ leaveType: lt.name, code: lt.code, changes });
      }
    }
    const balancesChanged = results.reduce((n, r) => n + r.changes.length, 0);
    if (!dryRun && balancesChanged > 0) {
      await this.auditLogService.log({
        actorId,
        action: 'LEAVE_BALANCES_RECALCULATED',
        module: 'LEAVE',
        organizationId,
        details: {
          leaveTypes: results.map((r) => r.code),
          balancesChanged,
        },
      });
    }
    return { dryRun, balancesChanged, results };
  }

  async runCarryForward(
    dto: RunCarryForwardDto,
    actorId: string,
    organizationId: string,
  ) {
    const yearOrg = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: {
        timezone: true,
        leaveYearStartMonth: true,
        leaveYearAnchorYear: true,
      },
    });
    const year =
      dto.year ??
      currentLeaveYear(todayInOrgTz(yearOrg?.timezone ?? 'Asia/Kolkata'), {
        startMonth: yearOrg?.leaveYearStartMonth ?? 1,
        anchorYear: yearOrg?.leaveYearAnchorYear ?? null,
      });
    const { processed, disabledByOrg } =
      await this.leaveBalanceService.runYearEndCarryForward(
        year,
        organizationId,
      );
    if (disabledByOrg) {
      throw new BadRequestException(
        'Carry forward is turned off for the whole organization (Organization Settings → Leave).',
      );
    }
    await this.auditLogService.log({
      actorId,
      action: 'LEAVE_CARRYFORWARD_RUN',
      module: 'LEAVE',
      organizationId,
      details: { year, processed },
    });
    return {
      message: `Carried forward balances for ${processed} employee/leave-type combination(s)`,
      processed,
      year,
    };
  }

  private async assertNoDuplicate(
    organizationId: string,
    name: string,
    code: string,
    excludeId?: string,
  ) {
    const duplicate = await this.scopedPrisma.leaveType.findFirst({
      where: {
        organizationId,
        OR: [
          { name: { equals: name, mode: 'insensitive' } },
          { code: { equals: code, mode: 'insensitive' } },
        ],
        ...(excludeId && { id: { not: excludeId } }),
      },
    });
    if (duplicate) {
      throw new ConflictException(
        'A leave type with this name or code already exists.',
      );
    }
  }

  private async findByIdOrThrow(
    id: string,
    organizationId: string,
  ): Promise<LeaveType> {
    const leaveType = await this.scopedPrisma.leaveType.findFirst({
      where: { id, organizationId },
    });
    if (!leaveType) throw new NotFoundException('Leave type not found.');
    return leaveType;
  }
}
