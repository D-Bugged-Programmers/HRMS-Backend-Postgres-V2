// Purpose: CRUD for Department records, department-head assignment, and employee-to-department mapping.
// Responsibilities: Owns department lifecycle including deletion guard (blocks delete while employees are
// mapped); assignHead() folds a role promotion (to MANAGER) into the same call as head assignment.
// Important: the department head is who looks after that department's people and requests (common/dept-scope.ts).
// An HR user can head departments and keeps the HR role; an ADMIN cannot (an Admin already sees everyone).
import { shiftConsistencyError } from '../attendance/shift-hours';
import { orgAttendanceDefaults } from './org-attendance-sync';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { LeaveBalanceService } from '../leave-balances/leave-balance.service';
import { Prisma, Role } from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { CreateDepartmentDto } from './dto/create-department.dto';
import { UpdateDepartmentDto } from './dto/update-department.dto';
import { MapEmployeesDto } from './dto/map-employees.dto';
import { wrapAll } from '../common/pagination';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AttendanceService } from '../attendance/attendance.service';
import { computeWeeklyOffs } from '../work-schedules/work-schedules.service';
import {
  resolveShiftConfig,
  type OrganizationAttendancePrefs,
} from '../attendance/attendance-shift-config';
import type { AlternateWeeklyOffDto } from '../work-schedules/dto/create-work-schedule.dto';

// Assigning a department head never overwrites these roles with MANAGER (that would silently demote them). Only a
// plain employee gets promoted.
const NON_DEMOTABLE_ROLES: Role[] = [Role.ADMIN, Role.HR];

const DEPARTMENT_INCLUDE = {
  departmentHead: {
    select: { id: true, name: true, employeeId: true, email: true },
  },
  workLocation: true,
  workSchedule: { select: { id: true, name: true } },
} satisfies Prisma.DepartmentInclude;

@Injectable()
export class DepartmentsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly auditLogService: AuditLogService,
    private readonly attendanceService: AttendanceService,
    @Optional() private readonly leaveBalanceService?: LeaveBalanceService,
  ) {}

  // People moved into a department: leave types set for particular departments now apply or stop applying to them.
  private async recheckLeaveFor(employeeIds: string[], organizationId: string) {
    if (!this.leaveBalanceService) return;
    for (const employeeId of employeeIds) {
      try {
        await this.leaveBalanceService.recheckEmployeeEligibility(employeeId, organizationId);
      } catch {
        // Best effort: the balance list re-creates what is missing on its next read.
      }
    }
  }

  async create(
    dto: CreateDepartmentDto,
    organizationId: string,
    actorId?: string,
  ) {
    const code = dto.code.toUpperCase();
    const existing = await this.scopedPrisma.department.findFirst({
      where: { organizationId, OR: [{ name: dto.name }, { code }] },
    });
    if (existing) {
      throw new ConflictException(
        'A department with this name or code already exists.',
      );
    }

    // A Work Schedule picked at creation time takes over shift/weekly-off/
    // break — same copy WorkSchedulesService.assign() does for an existing
    // department — and the raw shiftStartTime/shiftEndTime/weeklyOffs
    // fields above are ignored in favor of it.
    let scheduleFields:
      | Pick<
          Prisma.DepartmentUncheckedCreateInput,
          | 'workScheduleId'
          | 'shiftStartTime'
          | 'shiftEndTime'
          | 'weeklyOffs'
          | 'breakMinutes'
        >
      | undefined;
    if (dto.workScheduleId) {
      const schedule = await this.scopedPrisma.workSchedule.findFirst({
        where: { id: dto.workScheduleId, organizationId },
      });
      if (!schedule) {
        throw new BadRequestException('Work schedule not found.');
      }
      scheduleFields = {
        workScheduleId: schedule.id,
        shiftStartTime: schedule.startTime,
        shiftEndTime: schedule.endTime,
        weeklyOffs: computeWeeklyOffs(
          schedule.workingDays as number[],
          schedule.alternateWeeklyOffs as unknown as AlternateWeeklyOffDto[],
        ) as unknown as Prisma.InputJsonValue,
        breakMinutes: schedule.breakMinutes,
      };
    }

    // With no Work Schedule chosen, seed shift/threshold fields from the
    // org's own configured defaults (Organization.attendancePayrollPrefs)
    // instead of letting Prisma's column @default()s (09:30/18:30/15/15/
    // 8/4) silently apply — those are never actually "unset" once a row
    // exists (see resolveShiftConfig's comment), so a department created
    // this way would otherwise permanently diverge from whatever the org
    // configured in General Settings. dto fields, when explicitly passed,
    // still win over the org default.
    let orgDefaultFields:
      | Pick<
          Prisma.DepartmentUncheckedCreateInput,
          | 'shiftStartTime'
          | 'shiftEndTime'
          | 'lateInThresholdMinutes'
          | 'earlyOutThresholdMinutes'
          | 'minHoursForPresent'
          | 'minHoursForHalfDay'
          | 'weeklyOffs'
          | 'breakMinutes'
        >
      | undefined;
    if (!scheduleFields) {
      const org = await this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { attendancePayrollPrefs: true },
      });
      const orgDefaults = resolveShiftConfig(
        null,
        org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
      );
      orgDefaultFields = {
        shiftStartTime: dto.shiftStartTime || orgDefaults.shiftStartTime,
        shiftEndTime: dto.shiftEndTime || orgDefaults.shiftEndTime,
        lateInThresholdMinutes: orgDefaults.lateInThresholdMinutes,
        earlyOutThresholdMinutes: orgDefaults.earlyOutThresholdMinutes,
        minHoursForPresent: orgDefaults.minHoursForPresent,
        minHoursForHalfDay: orgDefaults.minHoursForHalfDay,
        weeklyOffs: (dto.weeklyOffs ??
          orgDefaults.weeklyOffs) as unknown as Prisma.InputJsonValue,
        breakMinutes: orgDefaults.breakMinutes,
      };
    }

    const department = await this.scopedPrisma.department.create({
      data: {
        organizationId,
        name: dto.name,
        code,
        description: dto.description ?? '',
        ...(scheduleFields ?? orgDefaultFields),
        ...(dto.crossesMidnight !== undefined && {
          crossesMidnight: dto.crossesMidnight,
        }),
      },
      include: DEPARTMENT_INCLUDE,
    });

    if (actorId) {
      await this.auditLogService.log({
        actorId,
        action: 'DEPARTMENT_CREATED',
        module: 'DEPARTMENT',
        organizationId,
        targetId: department.id,
        details: { name: department.name, code: department.code },
      });
    }

    return department;
  }

  async findAll(organizationId: string) {
    const [data, headcount] = await Promise.all([
      this.scopedPrisma.department.findMany({
        where: { organizationId, isActive: true },
        orderBy: { name: 'asc' },
        include: DEPARTMENT_INCLUDE,
      }),
      // Same people remove() counts, so the number on the list is what blocks a delete.
      this.scopedPrisma.user.groupBy({
        by: ['departmentId'],
        where: { organizationId, departmentId: { not: null } },
        _count: { _all: true },
      }),
    ]);
    return wrapAll(
      data.map((d) => ({
        ...d,
        employeeCount: headcount.find((h) => h.departmentId === d.id)?._count._all ?? 0,
      })),
    );
  }

  // The org-level defaults a department starts from; the Manage Department form shows them and can reset to them.
  async attendanceDefaults(organizationId: string) {
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { attendancePayrollPrefs: true },
    });
    return orgAttendanceDefaults(
      org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null,
    );
  }

  private async findOrThrow(id: string, organizationId: string) {
    const department = await this.scopedPrisma.department.findFirst({
      where: { id, organizationId },
    });
    if (!department) throw new NotFoundException('Department not found.');
    return department;
  }

  async update(
    id: string,
    dto: UpdateDepartmentDto,
    organizationId: string,
    actorId?: string,
  ) {
    const existing = await this.findOrThrow(id, organizationId);
    const { workScheduleId, ...rest } = dto;

    // Deactivating (isActive: false) hides the department from every picker
    // and list, so it gets the same guard as remove(): no employees may
    // still be mapped to it.
    if (rest.isActive === false && existing.isActive) {
      const employeeCount = await this.scopedPrisma.user.count({
        where: { departmentId: id, organizationId },
      });
      if (employeeCount > 0) {
        throw new BadRequestException(
          'Cannot deactivate a department with employees mapped to it.',
        );
      }
    }

    // workScheduleId rides separately from the raw spread below because
    // assigning one (unlike every other field here) also copies that
    // schedule's hours/working-days/off-pattern/break minutes onto this
    // department — same propagation WorkSchedulesService.assign() does,
    // just triggered from the Department side instead of the Work
    // Schedules page. Unassigning (null) only clears the link; it
    // deliberately leaves whatever shift fields the department already
    // has alone rather than resetting them.
    let scheduleFields: Prisma.DepartmentUncheckedUpdateManyInput = {};
    if (workScheduleId !== undefined) {
      if (workScheduleId === null) {
        scheduleFields = { workScheduleId: null };
      } else {
        const schedule = await this.scopedPrisma.workSchedule.findFirst({
          where: { id: workScheduleId, organizationId },
        });
        if (!schedule) {
          throw new NotFoundException('Work schedule not found.');
        }
        scheduleFields = {
          workScheduleId,
          shiftStartTime: schedule.startTime,
          shiftEndTime: schedule.endTime,
          weeklyOffs: computeWeeklyOffs(
            schedule.workingDays as number[],
            schedule.alternateWeeklyOffs as unknown as AlternateWeeklyOffDto[],
          ),
          breakMinutes: schedule.breakMinutes,
        };
      }
    }

    // Shift, break and Present/Half-Day minimums must agree with each other (break shorter than the shift, Present
    // hours within the working time left after the break). Only judged when one of them is being changed, so an
    // unrelated edit (name, description) is never blocked by a department that predates this check.
    const merged = { ...existing, ...rest, ...scheduleFields } as Record<
      string,
      unknown
    >;
    const SHIFT_FIELDS = [
      'shiftStartTime',
      'shiftEndTime',
      'breakMinutes',
      'minHoursForPresent',
      'minHoursForHalfDay',
      'crossesMidnight',
    ];
    const touched = { ...rest, ...scheduleFields } as Record<string, unknown>;
    if (
      SHIFT_FIELDS.some(
        (f) =>
          touched[f] !== undefined &&
          touched[f] !== (existing as unknown as Record<string, unknown>)[f],
      )
    ) {
      const problem = shiftConsistencyError({
        startTime: String(merged.shiftStartTime),
        endTime: String(merged.shiftEndTime),
        breakMinutes: Number(merged.breakMinutes),
        minHoursForPresent: Number(merged.minHoursForPresent),
        minHoursForHalfDay: Number(merged.minHoursForHalfDay),
        crossesMidnight: Boolean(merged.crossesMidnight),
      });
      if (problem) throw new BadRequestException(problem);
    }

    await this.scopedPrisma.department.updateMany({
      where: { id, organizationId },
      data: { ...rest, ...scheduleFields },
    });

    // The shift, weekly offs or Present / Half-Day rules changed: re-judge this month's saved attendance under them.
    const RULE_FIELDS = [
      'shiftStartTime',
      'shiftEndTime',
      'weeklyOffs',
      'breakMinutes',
      'minHoursForPresent',
      'minHoursForHalfDay',
      'lateInThresholdMinutes',
      'earlyOutThresholdMinutes',
      'crossesMidnight',
    ] as const;
    const changed = { ...rest, ...scheduleFields } as Record<string, unknown>;
    const before = existing as unknown as Record<string, unknown>;
    if (
      RULE_FIELDS.some(
        (f) =>
          changed[f] !== undefined &&
          JSON.stringify(changed[f]) !== JSON.stringify(before[f]),
      )
    ) {
      void this.attendanceService.rederiveCurrentMonth(
        organizationId,
        [id],
        actorId,
      );
    }

    if (actorId) {
      await this.auditLogService.log({
        actorId,
        action: 'DEPARTMENT_UPDATED',
        module: 'DEPARTMENT',
        organizationId,
        targetId: id,
      });
    }

    return this.scopedPrisma.department.findFirstOrThrow({
      where: { id, organizationId },
      include: DEPARTMENT_INCLUDE,
    });
  }

  // Promotes a plain employee to MANAGER and stamps them as this
  // department's head in one step — mirrors the original release's
  // assignDepartmentHead, which folds the role change into the same call
  // rather than requiring a separate PATCH /employees/:id afterwards.
  async assignHead(id: string, userId: string, organizationId: string) {
    await this.findOrThrow(id, organizationId);
    const user = await this.scopedPrisma.user.findFirst({
      where: { id: userId, organizationId },
    });
    if (!user) throw new NotFoundException('User not found.');
    if (user.role === Role.ADMIN) {
      throw new BadRequestException(
        `${user.name} is an Admin, who already sees every department — assign a manager, HR user or employee as department head instead.`,
      );
    }

    await this.scopedPrisma.$transaction([
      this.scopedPrisma.department.updateMany({
        where: { id, organizationId },
        data: { departmentHeadId: userId },
      }),
      // An HR user heads the department as HR: their role and their own department stay as they are.
      ...(NON_DEMOTABLE_ROLES.includes(user.role)
        ? []
        : [
            this.scopedPrisma.user.updateMany({
              where: { id: userId, organizationId },
              data: { role: Role.MANAGER, departmentId: id },
            }),
          ]),
    ]);
    if (!NON_DEMOTABLE_ROLES.includes(user.role) && user.departmentId !== id) await this.recheckLeaveFor([userId], organizationId);

    return this.scopedPrisma.department.findFirstOrThrow({
      where: { id, organizationId },
      include: DEPARTMENT_INCLUDE,
    });
  }

  async mapEmployees(id: string, dto: MapEmployeesDto, organizationId: string) {
    const department = await this.findOrThrow(id, organizationId);
    const { count } = await this.scopedPrisma.user.updateMany({
      where: { id: { in: dto.employeeIds }, organizationId },
      data: { departmentId: id },
    });
    await this.recheckLeaveFor(dto.employeeIds, organizationId);
    return { message: `${count} employee(s) mapped to ${department.name}` };
  }

  async remove(id: string, organizationId: string, actorId?: string) {
    const existing = await this.findOrThrow(id, organizationId);
    // Everything that points at the department: employees, department-specific holidays, company-performance entries
    // and attendance import batches. Deleting it while any exist would either fail on the database constraint (an
    // unexplained 500) or orphan that data, so say what is using it instead.
    const [employeeCount, holidayCount, performanceCount, importBatchCount] =
      await Promise.all([
        this.scopedPrisma.user.count({
          where: { departmentId: id, organizationId },
        }),
        this.scopedPrisma.holiday.count({
          where: { departmentId: id, organizationId },
        }),
        this.scopedPrisma.companyPerformance.count({
          where: { departmentId: id, organizationId },
        }),
        this.scopedPrisma.attendanceImportBatch.count({
          where: { departmentId: id, organizationId },
        }),
      ]);
    const usedBy = [
      employeeCount > 0 && `${employeeCount} employee(s)`,
      holidayCount > 0 && `${holidayCount} holiday(s)`,
      performanceCount > 0 &&
        `${performanceCount} company-performance entr${performanceCount === 1 ? 'y' : 'ies'}`,
      importBatchCount > 0 && `${importBatchCount} attendance import batch(es)`,
    ].filter(Boolean);
    if (usedBy.length > 0) {
      throw new BadRequestException(
        `Department is in use by ${usedBy.join(', ')}. Move or remove those first, or deactivate the department instead of deleting it.`,
      );
    }
    await this.scopedPrisma.department.deleteMany({
      where: { id, organizationId },
    });

    if (actorId) {
      await this.auditLogService.log({
        actorId,
        action: 'DEPARTMENT_DELETED',
        module: 'DEPARTMENT',
        organizationId,
        targetId: id,
        details: { name: existing.name, code: existing.code },
      });
    }

    return { message: 'Department deleted.' };
  }
}
