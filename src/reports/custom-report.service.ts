// Purpose: Generic ad-hoc report builder — pick a data source, pick columns, get rows — driving the
// frontend's custom report screen.
// Responsibilities: Owns column/source validation and MANAGER-role scoping (limited to their reporting line,
// blocked from restricted sources); delegates actual data fetching per source to CUSTOM_REPORT_SOURCES'
// fetch functions.
// Important: MANAGER_BLOCKED_SOURCES exists so this generic builder can't become a side door around the
// ADMIN/HR-only restriction the dedicated /reports/payroll route already enforces; a MANAGER with no
// department assigned is denied outright rather than silently falling through to an unfiltered (org-wide) view.
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import {
  AttendanceStatus,
  FieldVisitStatus,
  LeaveStatus,
  PayrollRunStatus,
  Role,
  User,
} from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { CUSTOM_REPORT_SOURCES } from './custom-report-sources';
import { resolveOrgTimeContext } from '../payroll/format-date';
import { CustomReportQueryDto } from './dto/custom-report-query.dto';
import { ReportColumn } from './report-export';
import { assertValidDateRange, assertWithinReportLimit } from './report-limits';
import { AttendanceService } from '../attendance/attendance.service';
import { unrecordedDays } from './unrecorded-days';
import { dateStrInOrgTz } from '../common/org-date';
import { featureEnabledFor } from '../module-access/module-gate';
import { reviewerScope } from '../common/dept-scope';
import { componentAmount, enabledComponents } from './component-columns';

type Actor = Omit<User, 'password'>;

// Sources a MANAGER may never run — matches the ADMIN/HR-only restriction
// the dedicated /reports/payroll route already enforces; the generic
// report builder must not become a side door around it.
const MANAGER_BLOCKED_SOURCES = new Set(['payroll']);

// What the `status` filter means for each source. Anything else is rejected with a 400 (it used to reach the database
// and fail as a 500, and for Employees any value other than 'active' silently meant inactive).
const STATUS_VALUES: Record<string, readonly string[]> = {
  employees: ['active', 'inactive'],
  attendance: [
    'LATE',
    'EARLY_OUT',
    'LATE_OR_EARLY',
    ...Object.values(AttendanceStatus),
  ],
  leaves: Object.values(LeaveStatus),
  payroll: Object.values(PayrollRunStatus),
  probation: ['overdue', 'due_30', 'extended'],
  fieldVisits: Object.values(FieldVisitStatus),
};

@Injectable()
export class CustomReportService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly attendanceService?: AttendanceService,
  ) {}

  // Attendance with a From date also lists the days nobody punched, as the Attendance page and report do. A
  // "late" / "early exit" view is about punches, so it has none to add.
  private async withUnrecordedDays(
    records: any[],
    query: CustomReportQueryDto,
    actor: Actor,
    organizationId: string,
    timezone: string,
  ) {
    const status = query.status as AttendanceStatus | undefined;
    if (!query.from || (status && !Object.values(AttendanceStatus).includes(status))) return records;
    const filled = await unrecordedDays(
      this.attendanceService,
      { from: query.from, to: query.to ?? dateStrInOrgTz(timezone), department: query.department, status },
      actor,
      organizationId,
    );
    return [...records, ...filled].sort(
      (a, b) =>
        (a.employee.companyRank ?? 0) - (b.employee.companyRank ?? 0) ||
        a.employee.employeeId.localeCompare(b.employee.employeeId) ||
        b.date.localeCompare(a.date),
    );
  }

  // Sources that need a company feature are listed only for companies that have it.
  async listSources(organizationId: string) {
    const entries: [string, (typeof CUSTOM_REPORT_SOURCES)[string]][] = [];
    for (const e of Object.entries(CUSTOM_REPORT_SOURCES)) {
      if (
        !e[1].feature ||
        (await featureEnabledFor(organizationId, e[1].feature))
      )
        entries.push(e);
    }
    const components = await enabledComponents(this.scopedPrisma, organizationId);
    return entries.map(([key, s]) => ({
      key,
      label: s.label,
      statuses: s.statuses ?? [],
      columns: [
        ...Object.entries(s.columns).map(([ckey, c]) => ({ key: ckey, label: c.header })),
        // Payroll runs also offer each switched-on salary component.
        ...(key === 'payroll' ? components.map((c) => ({ key: `c_${c.code}`, label: c.name ?? c.code })) : []),
      ],
    }));
  }

  async run(query: CustomReportQueryDto, actor: Actor, organizationId: string) {
    const src = CUSTOM_REPORT_SOURCES[query.source];
    if (!src) {
      throw new BadRequestException(
        `source must be one of: ${Object.keys(CUSTOM_REPORT_SOURCES).join(', ')}.`,
      );
    }
    if (
      src.feature &&
      !(await featureEnabledFor(organizationId, src.feature))
    ) {
      throw new ForbiddenException(
        'This report source is not switched on for your company.',
      );
    }
    assertValidDateRange(query.from, query.to);
    const allowedStatuses = STATUS_VALUES[query.source];
    if (
      query.status &&
      allowedStatuses &&
      !allowedStatuses.includes(query.status)
    ) {
      throw new BadRequestException(
        `status for the "${query.source}" source must be one of: ${allowedStatuses.join(', ')}.`,
      );
    }
    if (actor.role === Role.MANAGER) {
      if (MANAGER_BLOCKED_SOURCES.has(query.source)) {
        throw new ForbiddenException(
          `The "${query.source}" report source is restricted to Admin/HR.`,
        );
      }
    }
    // A manager's reports cover themself and their reporting line only (never the whole company or a whole department).
    const managerScope =
      actor.role === Role.MANAGER
        ? await reviewerScope(this.scopedPrisma, actor, organizationId)
        : null;
    const available: typeof src.columns = { ...src.columns };
    if (query.source === 'payroll') {
      for (const c of await enabledComponents(this.scopedPrisma, organizationId)) {
        available[`c_${c.code}`] = { header: c.name ?? c.code, get: (r) => componentAmount(r, c.code) };
      }
    }
    const requestedColumns = (
      query.columns ? query.columns.split(',') : Object.keys(available)
    ).filter((c) => available[c]);
    if (requestedColumns.length === 0) {
      throw new BadRequestException('At least one valid column is required.');
    }

    const stored = await src.fetch(
      {
        department: query.department,
        // MANAGER is limited to their reporting line, whatever department filter they pick.
        employeeIds: managerScope ?? undefined,
        from: query.from,
        to: query.to,
        status: query.status,
      },
      organizationId,
      this.scopedPrisma,
    );
    const timeCtx = await resolveOrgTimeContext(
      this.scopedPrisma,
      organizationId,
    );
    const records =
      query.source === 'attendance'
        ? await this.withUnrecordedDays(stored, query, actor, organizationId, timeCtx.timezone)
        : stored;
    assertWithinReportLimit(records);
    const rows = records.map((record) => {
      const row: Record<string, unknown> = {};
      requestedColumns.forEach((c) => {
        row[c] = available[c].get(record as never, timeCtx);
      });
      return row;
    });

    const columns: ReportColumn[] = requestedColumns.map((c) => ({
      header: available[c].header,
      key: c,
      width: 20,
    }));

    return {
      title: `Custom Report — ${src.label}`,
      columns: columns.map((c) => ({ key: c.key, label: c.header })),
      exportColumns: columns,
      rows,
      filename: `custom-report-${query.source}`,
    };
  }
}
