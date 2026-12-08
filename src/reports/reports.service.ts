// Purpose: General-purpose exportable reports — attendance, leave register/balance/history, department
// leave summary, payroll, employee, department, headcount trend, and attrition.
// Responsibilities: Owns per-report row/column shaping and MANAGER dept-scoping (always forced to the
// caller's own department, never a caller-chosen one); delegates headcount/attrition math to
// DashboardService.computeHeadcountTrend so the numbers stay consistent with the Executive Dashboard.
import { getLeaveYearConfig } from '../leave-balances/leave-year-config';
import { currentLeaveYear } from '../leave-balances/leave-year';
import {
  EMPLOYEE_ORDER_BY,
  EMPLOYEE_RELATION_ORDER_BY,
} from '../common/employee-order';
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { LeaveStatus, Prisma, Role, User } from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import {
  deptScopedEmployeeIds,
  inReviewerScope,
  isScopedReviewer,
  reviewerScope,
} from '../common/dept-scope';
import {
  formatDateDisplay,
  formatTimeInZone,
  resolveOrgTimeContext,
} from '../payroll/format-date';
import { dateStrInOrgTz, todayInOrgTz } from '../common/org-date';
import { employedOnWhere, isEmployedOn } from '../common/managers';
import { DashboardService } from '../dashboard/dashboard.service';
import { LeaveTrackerService } from '../leave-tracker/leave-tracker.service';
import { AttendanceService } from '../attendance/attendance.service';
import { unrecordedDays } from './unrecorded-days';
import { ReportColumn } from './report-export';
import { featureEnabledFor } from '../module-access/module-gate';
import {
  AttendanceReportQueryDto,
  DepartmentLeaveSummaryReportQueryDto,
  EmployeeLeaveHistoryReportQueryDto,
  HeadcountReportQueryDto,
  LeaveBalanceReportQueryDto,
  LeaveReportQueryDto,
  PayrollReportQueryDto,
} from './dto/report-queries.dto';
import { leaveDaysInRange } from '../leaves/leave-days-in-range';
import {
  REPORT_ROW_LIMIT,
  assertValidDateRange,
  assertWithinReportLimit,
} from './report-limits';

type Actor = Omit<User, 'password'>;

export interface ReportPayload {
  title: string;
  // Printed under the title (Excel: a merged row above the column
  // headers; PDF: a line under the title). Used by the statutory
  // compliance reports (PF/ESI/PT/Form 16) to carry the org's own
  // establishment/employer/registration number — the government needs to
  // know which establishment a filing belongs to, so these can't just be
  // a bare table of employee rows. Omitted entirely for reports that
  // don't need it.
  subtitle?: string;
  columns: ReportColumn[];
  rows: Record<string, unknown>[];
  filename: string;
}

// Worked time as hours and minutes ("8h 30m"), exact to the minute, instead of a decimal ("8.50").
function formatWorkedMinutes(minutes: number): string {
  const total = Math.max(0, Math.round(minutes || 0));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

@Injectable()
export class ReportsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly dashboardService: DashboardService,
    private readonly attendanceService?: AttendanceService,
    private readonly leaveTracker?: LeaveTrackerService,
  ) {}

  async attendanceReport(
    query: AttendanceReportQueryDto,
    actor: Actor,
    organizationId: string,
  ): Promise<ReportPayload> {
    assertValidDateRange(query.from, query.to);
    const where: Prisma.AttendanceWhereInput = { organizationId };
    // No dates given used to mean every day anyone ever punched - thousands of rows and several seconds. It now means
    // the current month, the same period the screen opens on; a caller who wants more names a from/to.
    // The current month in the organisation's own time zone (not the server's UTC date, which is still last month for the
    // first hours of a month in India).
    const orgTodayStr = todayInOrgTz(
      (
        await this.scopedPrisma.organization.findFirst({
          where: { id: organizationId },
          select: { timezone: true },
        })
      )?.timezone ?? 'Asia/Kolkata',
    );
    const from = query.from ?? (query.to ? undefined : `${orgTodayStr.slice(0, 7)}-01`);
    if (from || query.to) {
      where.date = {};
      if (from) where.date.gte = from;
      if (query.to) where.date.lte = query.to;
    }
    if (await isScopedReviewer(this.scopedPrisma, actor, organizationId)) {
      // Ignore query.department for MANAGER — always their own, never a
      // caller-chosen one, so a MANAGER can't request another dept's report.
      // deptScopedEmployeeIds scopes a departmentless MANAGER to nobody —
      // `employee: { departmentId: null }` would match every unassigned
      // employee in the org.
      where.employeeId = {
        in: await deptScopedEmployeeIds(
          this.scopedPrisma,
          actor,
          organizationId,
        ),
      };
    } else if (query.department) {
      where.employee = { departmentId: query.department };
    }

    const fetched = await this.scopedPrisma.attendance.findMany({
      where,
      include: {
        employee: {
          select: { name: true, employeeId: true, companyRank: true, joiningDate: true, exitDate: true },
        },
      },
      take: REPORT_ROW_LIMIT + 1,
      orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { date: 'asc' }],
    });
    assertWithinReportLimit(fetched);
    // Nothing is reported for a day before the employee joined (an import or manual entry can carry one), the same
    // rule as the attendance tracker and the Attendance Records list.
    // ...nor after their last working day.
    const records = fetched.filter(
      (r) =>
        r.date >= r.employee.joiningDate.toISOString().slice(0, 10) &&
        isEmployedOn(r.employee.exitDate, r.date),
    );
    const filled = from
      ? await unrecordedDays(this.attendanceService, { from, to: query.to ?? orgTodayStr, department: query.department }, actor, organizationId)
      : [];
    const days = [...records, ...filled].sort(
      (a, b) =>
        ((a.employee as { companyRank?: number }).companyRank ?? 0) - ((b.employee as { companyRank?: number }).companyRank ?? 0) ||
        a.employee.employeeId.localeCompare(b.employee.employeeId) ||
        a.date.localeCompare(b.date),
    );
    assertWithinReportLimit(days);

    // Punch times are instants: print them as clock times in the ORG's timezone (the Date column already says which
    // day), not the server's. A check-out on a later calendar day than the check-in (night shift) keeps its date.
    const { timezone, timeFormat } = await resolveOrgTimeContext(
      this.scopedPrisma,
      organizationId,
    );
    const punch = (t: Date | null, since: Date | null) => {
      if (!t) return '';
      const time = formatTimeInZone(t, timezone, timeFormat);
      return since &&
        dateStrInOrgTz(timezone, t) !== dateStrInOrgTz(timezone, since)
        ? `${formatDateDisplay(dateStrInOrgTz(timezone, t))} ${time}`
        : time;
    };
    const rows = days.map((r) => ({
      employeeId: r.employee.employeeId,
      name: r.employee.name,
      date: formatDateDisplay(r.date),
      inTime: punch(r.inTime, r.inTime),
      outTime: punch(r.outTime, r.inTime),
      workHours: formatWorkedMinutes(r.workDurationMinutes),
      // Late / early-out are only meaningful for a day with a punch; a day without one shows a dash, not "No".
      late: r.inTime ? (r.isLate ? 'Yes' : 'No') : '-',
      earlyOut: r.outTime ? (r.isEarlyOut ? 'Yes' : 'No') : '-',
      status: r.status,
    }));

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 15 },
      { header: 'Name', key: 'name', width: 25 },
      { header: 'Date', key: 'date', width: 15 },
      { header: 'In Time', key: 'inTime', width: 25 },
      { header: 'Out Time', key: 'outTime', width: 25 },
      { header: 'Work Duration', key: 'workHours', width: 14 },
      { header: 'Late', key: 'late', width: 10 },
      { header: 'Early Out', key: 'earlyOut', width: 10 },
      { header: 'Status', key: 'status', width: 15 },
    ];

    return {
      title: 'Attendance Report',
      columns,
      rows,
      filename: `attendance_report_${from ?? 'start'}_${query.to ?? 'today'}`,
    };
  }

  async leaveReport(
    query: LeaveReportQueryDto,
    actor: Actor,
    organizationId: string,
  ): Promise<ReportPayload> {
    assertValidDateRange(query.from, query.to);
    const where: Prisma.LeaveWhereInput = { organizationId };
    if (query.status) where.status = query.status;
    // Leave that overlaps the window, same rule as the department summary.
    if (query.from) where.endDate = { gte: query.from };
    if (query.to) where.startDate = { lte: query.to };
    if (await isScopedReviewer(this.scopedPrisma, actor, organizationId)) {
      where.employeeId = {
        in: await deptScopedEmployeeIds(
          this.scopedPrisma,
          actor,
          organizationId,
        ),
      };
    }

    const leaves = await this.scopedPrisma.leave.findMany({
      where,
      include: {
        employee: { select: { name: true, employeeId: true } },
        leaveType: { select: { name: true } },
      },
      take: REPORT_ROW_LIMIT + 1,
      orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { createdAt: 'desc' }],
    });
    assertWithinReportLimit(leaves);

    const rows = leaves.map((l) => ({
      employeeId: l.employee.employeeId,
      name: l.employee.name,
      leaveType: l.leaveType.name,
      startDate: formatDateDisplay(l.startDate),
      endDate: formatDateDisplay(l.endDate),
      totalDays: l.totalDays,
      halfDay: l.isHalfDay ? 'Yes' : 'No',
      attachment: l.attachmentUrl ? 'Yes' : 'No',
      status: l.status,
    }));

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 15 },
      { header: 'Name', key: 'name', width: 25 },
      { header: 'Leave Type', key: 'leaveType', width: 16 },
      { header: 'Start Date', key: 'startDate', width: 15 },
      { header: 'End Date', key: 'endDate', width: 15 },
      { header: 'Total Days', key: 'totalDays', width: 12 },
      { header: 'Half Day', key: 'halfDay', width: 10 },
      { header: 'Attachment', key: 'attachment', width: 12 },
      { header: 'Status', key: 'status', width: 12 },
    ];

    return {
      title: 'Leave Register',
      columns,
      rows,
      filename: 'leave_register',
    };
  }

  async leaveBalanceReport(
    query: LeaveBalanceReportQueryDto,
    actor: Actor,
    organizationId: string,
  ): Promise<ReportPayload> {
    const yearCfg = await getLeaveYearConfig(this.scopedPrisma, organizationId);
    const { timezone: reportTz } = await resolveOrgTimeContext(
      this.scopedPrisma,
      organizationId,
    );
    const targetYear =
      query.year ?? currentLeaveYear(dateStrInOrgTz(reportTz), yearCfg);

    // The same figures and leave types as the app's leave balance page (eligibility, lapsed carry-forward and the
    // reviewer's own people are all decided there).
    const people = await this.leaveTracker!.balances({ year: targetYear, lite: true }, actor, organizationId);
    const rows = people.flatMap((p) =>
      p.leaveBalances.map((b) => ({
        employeeId: p.employeeCode,
        name: p.name,
        leaveType: b.leaveTypeName,
        opening: b.opening,
        credited: b.credited,
        availed: b.availed,
        pending: b.pending,
        encashed: b.encashed,
        // Manual corrections, carry forward and lapses: without it the row does not add up to Closing.
        adjusted: b.adjusted,
        closing: b.closing,
      })),
    );
    assertWithinReportLimit(rows);

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 15 },
      { header: 'Name', key: 'name', width: 25 },
      { header: 'Leave Type', key: 'leaveType', width: 16 },
      { header: 'Opening', key: 'opening', width: 10 },
      { header: 'Credited', key: 'credited', width: 10 },
      { header: 'Availed', key: 'availed', width: 10 },
      { header: 'Pending', key: 'pending', width: 10 },
      { header: 'Encashed', key: 'encashed', width: 10 },
      { header: 'Adjusted', key: 'adjusted', width: 10 },
      { header: 'Closing', key: 'closing', width: 10 },
    ];

    return {
      title: `Leave Balance Report ${targetYear}`,
      columns,
      rows,
      filename: 'leave_balance_report',
    };
  }

  async employeeLeaveHistoryReport(
    query: EmployeeLeaveHistoryReportQueryDto,
    actor: Actor,
    organizationId: string,
  ): Promise<ReportPayload> {
    assertValidDateRange(query.from, query.to);
    if (
      actor.role !== Role.ADMIN &&
      !(await inReviewerScope(this.scopedPrisma, actor, organizationId, query.employeeId))
    ) {
      throw new ForbiddenException(
        'You can only view employees who report to you.',
      );
    }

    const leaves = await this.scopedPrisma.leave.findMany({
      where: {
        organizationId,
        employeeId: query.employeeId,
        ...(query.from && { endDate: { gte: query.from } }),
        ...(query.to && { startDate: { lte: query.to } }),
      },
      include: { leaveType: { select: { name: true } } },
      orderBy: { startDate: 'desc' },
    });

    const rows = leaves.map((l) => ({
      leaveType: l.leaveType.name,
      startDate: formatDateDisplay(l.startDate),
      endDate: formatDateDisplay(l.endDate),
      totalDays: l.totalDays,
      status: l.status,
      remarks: l.remarks,
    }));

    const columns: ReportColumn[] = [
      { header: 'Leave Type', key: 'leaveType', width: 16 },
      { header: 'Start Date', key: 'startDate', width: 15 },
      { header: 'End Date', key: 'endDate', width: 15 },
      { header: 'Total Days', key: 'totalDays', width: 12 },
      { header: 'Status', key: 'status', width: 12 },
      { header: 'Remarks', key: 'remarks', width: 30 },
    ];

    return {
      title: 'Employee Leave History',
      columns,
      rows,
      filename: 'employee_leave_history',
    };
  }

  async departmentLeaveSummaryReport(
    query: DepartmentLeaveSummaryReportQueryDto,
    actor: Actor,
    organizationId: string,
  ): Promise<ReportPayload> {
    assertValidDateRange(query.from, query.to);
    const where: Prisma.LeaveWhereInput = {
      organizationId,
      status: LeaveStatus.APPROVED,
    };
    if (query.from) where.endDate = { gte: query.from };
    if (query.to) where.startDate = { lte: query.to };
    const scope =
      actor.role === Role.ADMIN ? null : await reviewerScope(this.scopedPrisma, actor, organizationId);
    if (scope) where.employeeId = { in: scope };

    // A department head sees the departments their people are in.
    const departmentWhere: Prisma.DepartmentWhereInput = scope
      ? {
          organizationId,
          id: {
            in: (
              await this.scopedPrisma.user.findMany({
                where: { organizationId, id: { in: scope }, departmentId: { not: null } },
                select: { departmentId: true },
              })
            ).map((u) => u.departmentId as string),
          },
        }
      : { organizationId };

    const [leaves, departments] = await Promise.all([
      this.scopedPrisma.leave.findMany({
        where,
        include: {
          employee: { select: { departmentId: true } },
          leaveType: { select: { name: true } },
        },
      }),
      this.scopedPrisma.department.findMany({
        where: departmentWhere,
        select: { id: true, name: true },
      }),
    ]);
    const deptNameById = new Map(departments.map((d) => [d.id, d.name]));

    // A leave is attributed to the department it was filed under (falling back to the employee's current one for old
    // rows), and only the days inside the requested range are counted - a leave spanning two months is split between
    // them, not counted in full in both.
    const rangeFrom = query.from ?? '0000-01-01';
    const rangeTo = query.to ?? '9999-12-31';
    const totals = new Map<string, number>();
    for (const l of leaves) {
      const days = leaveDaysInRange(l, rangeFrom, rangeTo);
      if (days <= 0) continue;
      const deptId = l.departmentId ?? l.employee.departmentId;
      const deptName = deptId
        ? (deptNameById.get(deptId) ?? 'Unassigned')
        : 'Unassigned';
      const key = `${deptName}::${l.leaveType.name}`;
      totals.set(key, (totals.get(key) ?? 0) + days);
    }

    const rows = [...totals.entries()].map(([key, days]) => {
      const [department, leaveType] = key.split('::');
      return { department, leaveType, days: Math.round(days * 100) / 100 };
    });

    const columns: ReportColumn[] = [
      { header: 'Department', key: 'department', width: 22 },
      { header: 'Leave Type', key: 'leaveType', width: 18 },
      { header: 'Total Days Taken', key: 'days', width: 16 },
    ];

    return {
      title: 'Department Leave Summary',
      columns,
      rows,
      filename: 'department_leave_summary',
    };
  }

  async payrollReport(
    query: PayrollReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    const where: Prisma.PayrollRunWhereInput = {
      organizationId,
      isFinalSettlement: false,
    };
    if (query.month) where.month = query.month;
    if (query.year) where.year = query.year;

    const runs = await this.scopedPrisma.payrollRun.findMany({
      where,
      include: { employee: { select: { name: true, employeeId: true } } },
      take: REPORT_ROW_LIMIT + 1,
      orderBy: [
        ...EMPLOYEE_RELATION_ORDER_BY,
        { year: 'desc' },
        { month: 'desc' },
      ],
    });
    assertWithinReportLimit(runs);

    const rows = runs.map((p) => {
      const attendanceSummary = p.attendanceSummary as { payableDays?: number };
      return {
        employeeId: p.employee.employeeId,
        name: p.employee.name,
        month: p.month,
        year: p.year,
        payableDays: attendanceSummary?.payableDays,
        grossEarnings: p.grossSalary,
        totalDeductions: p.totalDeductions,
        netPay: p.netPay,
        status: p.status,
      };
    });

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 15 },
      { header: 'Name', key: 'name', width: 25 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      { header: 'Payable Days', key: 'payableDays', width: 14 },
      { header: 'Gross Earnings', key: 'grossEarnings', width: 16 },
      { header: 'Total Deductions', key: 'totalDeductions', width: 16 },
      { header: 'Net Pay', key: 'netPay', width: 14 },
      { header: 'Status', key: 'status', width: 12 },
    ];

    return {
      title: 'Payroll Report',
      columns,
      rows,
      filename: 'payroll_report',
    };
  }

  async employeeReport(organizationId: string): Promise<ReportPayload> {
    // A Live tracking column, only for companies that have the feature on.
    const trackingOn = await featureEnabledFor(
      organizationId,
      'feature.field_tracking',
    );
    const employees = await this.scopedPrisma.user.findMany({
      where: { organizationId },
      include: {
        department: { select: { name: true } },
        workLocation: { select: { name: true } },
        workSchedule: { select: { name: true } },
        reportingManager: { select: { name: true } },
      },
      orderBy: EMPLOYEE_ORDER_BY,
    });

    const rows = employees.map((e) => ({
      contactNumber: e.contactNumber,
      gender: e.gender ?? '',
      employeeType: e.employeeType,
      employmentStatus: e.employmentStatus,
      gradeLevel: e.gradeLevel,
      employeeCategory: e.employeeCategory,
      workLocation: e.workLocation?.name ?? '',
      workSchedule: e.workSchedule?.name ?? '',
      reportingManager: e.reportingManager?.name ?? '',
      probationEndDate: e.probationEndDate ?? '',
      exitDate: e.exitDate ?? '',
      employeeId: e.employeeId,
      name: e.name,
      email: e.email,
      department: e.department?.name ?? '',
      designation: e.designation,
      role: e.role,
      joiningDate: formatDateDisplay(e.joiningDate),
      confirmationDate: e.confirmationDate ? formatDateDisplay(e.confirmationDate) : '',
      isActive: e.isActive ? 'Active' : 'Inactive',
      liveTracking: e.fieldTrackingEnabled ? 'Yes' : 'No',
    }));

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 15 },
      { header: 'Name', key: 'name', width: 25 },
      { header: 'Email', key: 'email', width: 28 },
      { header: 'Department', key: 'department', width: 18 },
      { header: 'Designation', key: 'designation', width: 18 },
      { header: 'Role', key: 'role', width: 16 },
      { header: 'Joining Date', key: 'joiningDate', width: 14 },
      { header: 'Confirmation Date', key: 'confirmationDate', width: 16 },
      { header: 'Status', key: 'isActive', width: 12 },
      ...(trackingOn
        ? [{ header: 'Live tracking', key: 'liveTracking', width: 14 }]
        : []),
      ...[
        { header: 'Phone', key: 'contactNumber', width: 16 },
        { header: 'Gender', key: 'gender', width: 10 },
        { header: 'Employee Type', key: 'employeeType', width: 16 },
        { header: 'Employment Status', key: 'employmentStatus', width: 18 },
        { header: 'Grade', key: 'gradeLevel', width: 10 },
        { header: 'Category', key: 'employeeCategory', width: 14 },
        { header: 'Work Location', key: 'workLocation', width: 18 },
        { header: 'Work Schedule', key: 'workSchedule', width: 18 },
        { header: 'Reporting Manager', key: 'reportingManager', width: 22 },
        { header: 'Probation End Date', key: 'probationEndDate', width: 18 },
        { header: 'Exit Date', key: 'exitDate', width: 14 },
      ].map((c) => ({ ...c, optional: true })),
    ];

    return {
      title: 'Employee Report',
      columns,
      rows,
      filename: 'employee_report',
    };
  }

  async departmentReport(organizationId: string): Promise<ReportPayload> {
    const [departments, counts] = await Promise.all([
      this.scopedPrisma.department.findMany({
        where: { organizationId },
        include: { departmentHead: { select: { name: true } } },
      }),
      // Single grouped count instead of one `user.count()` per department
      // (was an N+1 — a query per row of the report).
      this.scopedPrisma.user.groupBy({
        by: ['departmentId'],
        // People working there today: active, joined, and not past their last working day.
        where: {
          organizationId,
          departmentId: { not: null },
          isActive: true,
          ...employedOnWhere(
            todayInOrgTz(
              (await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } }))?.timezone ?? 'Asia/Kolkata',
            ),
          ),
        },
        _count: { _all: true },
      }),
    ]);
    const countByDept = new Map(
      counts.map((c) => [c.departmentId, c._count._all]),
    );

    const rows = departments.map((d) => ({
      code: d.code,
      name: d.name,
      head: d.departmentHead?.name ?? '-',
      employeeCount: countByDept.get(d.id) ?? 0,
      shift: d.isFlexibleShift ? (d.shiftStartTime === '00:00' && d.shiftEndTime === '23:59' ? 'Flexible' : `Flexible, ${d.shiftStartTime} - ${d.shiftEndTime}`) : `${d.shiftStartTime} - ${d.shiftEndTime}`,
    }));

    const columns: ReportColumn[] = [
      { header: 'Code', key: 'code', width: 10 },
      { header: 'Name', key: 'name', width: 25 },
      { header: 'Department Head', key: 'head', width: 25 },
      { header: 'Employee Count', key: 'employeeCount', width: 16 },
      { header: 'Shift', key: 'shift', width: 18 },
    ];

    return {
      title: 'Department Report',
      columns,
      rows,
      filename: 'department_report',
    };
  }

  async headcountTrendReport(
    query: HeadcountReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    const { rows } = await this.dashboardService.computeHeadcountTrend(
      query.months ?? 12,
      organizationId,
    );

    const columns: ReportColumn[] = [
      { header: 'Month', key: 'label', width: 16 },
      { header: 'Joiners', key: 'joiners', width: 10 },
      { header: 'Leavers', key: 'leavers', width: 10 },
      { header: 'Net Change', key: 'net', width: 12 },
    ];

    return {
      title: 'Headcount Trend Report',
      columns,
      rows,
      filename: 'headcount_trend_report',
    };
  }

  async attritionReport(
    query: HeadcountReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    const {
      rows: trend,
      currentActiveHeadcount,
      totalJoiners,
      totalLeavers,
      attritionRatePercent,
    } = await this.dashboardService.computeHeadcountTrend(
      query.months ?? 12,
      organizationId,
    );

    const rows: Record<string, unknown>[] = [
      ...trend,
      { label: '—', joiners: '', leavers: '', net: '' },
      {
        label: 'Total (window)',
        joiners: totalJoiners,
        leavers: totalLeavers,
        net: totalJoiners - totalLeavers,
      },
      {
        label: 'Current Active Headcount',
        joiners: currentActiveHeadcount,
        leavers: '',
        net: '',
      },
      {
        label: 'Attrition Rate (%)',
        joiners: attritionRatePercent,
        leavers: '',
        net: '',
      },
    ];

    const columns: ReportColumn[] = [
      { header: 'Month', key: 'label', width: 22 },
      { header: 'Joiners', key: 'joiners', width: 10 },
      { header: 'Leavers', key: 'leavers', width: 10 },
      { header: 'Net Change', key: 'net', width: 12 },
    ];

    return {
      title: 'Attrition and Turnover Report',
      columns,
      rows,
      filename: 'attrition_report',
    };
  }
}
