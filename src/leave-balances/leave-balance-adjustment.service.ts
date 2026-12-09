// Purpose: HR/Admin manual correction of one employee's leave balance (a carried-over figure from another system, a
//   wrongly credited day, a goodwill day) - the only way to change LeaveBalance.adjusted.
// Responsibilities: validates the target, applies the change to the balance row under a transaction, and writes an audit
//   entry with the reason and the before/after figures.
// Important: never takes the balance below what is already taken or held by pending requests, and nobody can adjust their
//   own balance.
import { trackProgress } from '../common/bulk-progress';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AllocationType, Role, User } from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { AuditLogService } from '../audit-log/audit-log.service';
import { LeaveBalanceService } from './leave-balance.service';
import { getLeaveYearConfig } from './leave-year-config';
import { currentLeaveYear } from './leave-year';
import { notEligibleReason } from './leave-eligibility';
import { todayInOrgTz } from '../common/org-date';
import { AdjustLeaveBalanceDto } from './dto/adjust-leave-balance.dto';
import { BulkSetLeaveBalancesDto } from './dto/bulk-set-leave-balances.dto';

type Actor = Omit<User, 'password'>;

const ADJUSTABLE: AllocationType[] = [
  AllocationType.FIXED_ANNUAL,
  AllocationType.PRORATED_ON_JOINING,
  AllocationType.EARNED_MONTHLY,
];
const round2 = (n: number) => Math.round(n * 100) / 100;

// Thrown to undo a check-only run: the figures are worked out exactly as for real, then nothing is kept.
class CheckOnly {
  constructor(readonly result: { before: number; after: number }) {}
}

@Injectable()
export class LeaveBalanceAdjustmentService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly leaveBalanceService: LeaveBalanceService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async adjust(
    dto: AdjustLeaveBalanceDto,
    actor: Actor,
    organizationId: string,
    // setTo: make the balance this number (days is worked out from it). dryRun: check only.
    options: { setTo?: number; dryRun?: boolean } = {},
  ) {
    const { setTo, dryRun } = options;
    if (setTo === undefined && dto.days === 0) {
      throw new BadRequestException(
        'Enter the number of days to add or take off.',
      );
    }
    // Only an Admin may adjust their own balance (HR and everyone else need someone else); it is audited.
    if (dto.employeeId === actor.id && actor.role !== Role.ADMIN) {
      throw new ForbiddenException(
        'You cannot adjust your own leave balance. An Admin must do it.',
      );
    }
    const [employee, leaveType, org] = await Promise.all([
      this.scopedPrisma.user.findFirst({
        where: { id: dto.employeeId, organizationId },
        select: { id: true, name: true, employeeId: true, isActive: true },
      }),
      this.scopedPrisma.leaveType.findFirst({
        where: { id: dto.leaveTypeId, organizationId },
      }),
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { timezone: true },
      }),
    ]);
    if (!employee) throw new NotFoundException('Employee not found.');
    // A balance is adjusted for someone who works here; an inactive employee is not offered in the picker either.
    if (!employee.isActive) {
      throw new BadRequestException('This employee is inactive, so their leave balance cannot be adjusted.');
    }
    if (!leaveType) throw new NotFoundException('Leave type not found.');
    if (!ADJUSTABLE.includes(leaveType.allocationType)) {
      throw new BadRequestException(
        'Only yearly-quota leave types have a balance that can be adjusted (event leave is granted from Grant Event Leave).',
      );
    }
    const cfg = await getLeaveYearConfig(this.scopedPrisma, organizationId);
    const year =
      dto.year ??
      currentLeaveYear(todayInOrgTz(org?.timezone ?? 'Asia/Kolkata'), cfg);

    const change = this.scopedPrisma.$transaction(async (tx) => {
      const row = await this.leaveBalanceService.ensureBalanceRow(
        tx,
        employee.id,
        leaveType.id,
        year,
        organizationId,
      );
      const before = row.closing;
      const days = setTo === undefined ? dto.days : round2(setTo - before);
      const after = round2(before + days);
      if (days !== 0 && after - row.pending < 0) {
        throw new BadRequestException(
          `This would take the balance to ${after} day(s), below the ${round2(row.pending)} day(s) held by pending requests. Reduce the adjustment or resolve those requests first.`,
        );
      }
      // CheckOnly is a deliberate sentinel, thrown to roll the transaction back after a dry run.
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      if (dryRun) throw new CheckOnly({ before, after });
      if (days === 0) return { before, after };
      await tx.leaveBalance.updateMany({
        where: { id: row.id, organizationId },
        data: { adjusted: { increment: days } },
      });
      const updated = await this.leaveBalanceService.recalculate(
        tx,
        row.id,
        organizationId,
      );
      return { before, after: updated.closing };
    });
    const result = await change.catch((error: unknown) => {
      if (error instanceof CheckOnly) return error.result;
      throw error;
    });
    const days = round2(result.after - result.before);
    const unchanged = { employeeId: employee.id, leaveTypeId: leaveType.id, year, days, before: result.before, after: result.after };
    if (dryRun || (setTo !== undefined && days === 0)) return unchanged;

    await this.auditLogService.logSelfApproval(actor, {
      module: 'LEAVE',
      targetId: employee.id,
      employeeId: dto.employeeId,
      request: 'Leave balance adjustment',
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'LEAVE_BALANCE_ADJUSTED',
      module: 'LEAVE',
      organizationId,
      targetId: employee.id,
      details: {
        employee: `${employee.name} (${employee.employeeId})`,
        leaveType: leaveType.name,
        leaveTypeCode: leaveType.code,
        year,
        days,
        before: result.before,
        after: result.after,
        reason: dto.reason.trim(),
      },
    });
    return unchanged;
  }

  // Excel upload: each line makes one employee's balance of one leave type (current leave year) the given number. Every
  // line goes through adjust(), so the same rules and audit entry apply; a refused line does not stop the others.
  async bulkSet(dto: BulkSetLeaveBalancesDto, actor: Actor, organizationId: string) {
    const [people, types, cfg, org] = await Promise.all([
      this.scopedPrisma.user.findMany({
        where: { organizationId },
        select: {
          id: true, name: true, employeeId: true, joiningDate: true, departmentId: true, employeeType: true, gender: true,
          employmentStatus: true, confirmationDate: true, workLocationId: true, gradeLevel: true, department: { select: { workLocationId: true } },
        },
      }),
      this.scopedPrisma.leaveType.findMany({ where: { organizationId } }),
      getLeaveYearConfig(this.scopedPrisma, organizationId),
      this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } }),
    ]);
    const year = currentLeaveYear(todayInOrgTz(org?.timezone ?? 'Asia/Kolkata'), cfg);
    // Someone the type does not apply to is refused, unless they already hold a balance of it this year.
    const held = new Set(
      (await this.scopedPrisma.leaveBalance.findMany({ where: { organizationId, year }, select: { employeeId: true, leaveTypeId: true } }))
        .map((b) => `${b.employeeId}:${b.leaveTypeId}`),
    );
    const key = (value: unknown) => String(value ?? '').trim().toLowerCase();
    const personByCode = new Map(people.map((p) => [key(p.employeeId), p]));
    const typeByName = new Map(types.flatMap((t) => [[key(t.code), t], [key(t.name), t]] as const));
    const seen = new Set<string>();
    const dryRun = dto.dryRun === true;
    const rows: Record<string, unknown>[] = [];

    const tick = trackProgress(dto.rows.length);
    for (const [index, line] of dto.rows.entries()) {
      tick();
      const person = personByCode.get(key(line?.employeeId));
      const type = typeByName.get(key(line?.leaveType));
      const text = String(line?.balance ?? '').trim();
      const balance = Number(text);
      const shown = {
        row: index + 2,
        employeeId: String(line?.employeeId ?? '').trim(),
        employeeName: person?.name,
        leaveType: type?.name ?? String(line?.leaveType ?? '').trim(),
        balance: text,
      };
      try {
        if (!person) throw new BadRequestException(shown.employeeId ? `No employee with ID "${shown.employeeId}".` : 'Employee ID is missing.');
        if (!type) throw new BadRequestException(shown.leaveType ? `No leave type called "${shown.leaveType}".` : 'Leave type is missing.');
        if (!text || !Number.isFinite(balance) || balance < 0 || balance > 365 || round2(balance) !== balance) {
          throw new BadRequestException('Balance must be a number from 0 to 365, with at most 2 decimals.');
        }
        const pair = `${person.id}:${type.id}`;
        if (seen.has(pair)) throw new BadRequestException('This employee and leave type are already on an earlier line.');
        seen.add(pair);
        const reasonNotEligible = held.has(pair) ? null : notEligibleReason(type, person);
        if (reasonNotEligible) throw new BadRequestException(`Not eligible for ${type.name}: ${reasonNotEligible}.`);
        const reason = String(line?.reason ?? '').trim();
        const done = await this.adjust(
          { employeeId: person.id, leaveTypeId: type.id, days: 0, reason: reason.length >= 5 ? reason : `Bulk balance upload${reason ? `: ${reason}` : ''}` },
          actor,
          organizationId,
          { setTo: balance, dryRun },
        );
        const message = done.days === 0 ? `Already ${done.before}, no change.` : `${dryRun ? 'Will change' : 'Changed'} from ${done.before} to ${done.after}.`;
        rows.push({ ...shown, status: dryRun ? 'OK' : 'IMPORTED', message });
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        rows.push({ ...shown, status: 'ERROR', message: error.message });
      }
    }
    const count = (status: string) => rows.filter((r) => r.status === status).length;
    return { dryRun, total: rows.length, ok: count('OK'), imported: count('IMPORTED'), failed: count('ERROR'), rows };
  }
}
