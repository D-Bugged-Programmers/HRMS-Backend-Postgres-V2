// Purpose: Aggregates read-only dashboard views for HR, department-head, employee and executive roles.
// Responsibilities: Owns all cross-model aggregation queries and derived stats (payroll cost summary,
// attendance/leave/reimbursement snapshots, headcount trend, upcoming birthdays/anniversaries); delegates
// payroll settings lookup to PayrollSettingsService and comp-off balance to CompOffService rather than
// recomputing them.
// Important: departmentHeadDashboard() intentionally ports a quirk from the original release — a manager with no
// department matches every other no-department user via departmentId: null, not zero rows.
// computeHeadcountTrend() is shared with the Reports module so headcount numbers stay consistent everywhere.
import { loanIneligibilityReason } from '../loans/loan-eligibility';
import { formatHours } from '../common/format-hours';
import { approverDayLimit } from '../overtime/overtime-policy';
import { getEffectiveOvertime, notEligibleOvertimeIds } from '../overtime/overtime.service';
import { withWfhMonthLimit, wfhLimitNote } from '../attendance/wfh-month-limit';
import { isOvertimePayEnabled } from '../overtime/overtime-pay';
import { shiftDepartmentFor } from '../attendance/shift-rules';
import { reviewerScope } from '../common/dept-scope';
import { employedOnWhere } from '../common/managers';
import { REQUEST_TYPE_MODULE, compOffOn, disabledModulesOf, gate } from '../module-access/module-gate';
import {
  pageRequest,
  slicePage,
  wanted,
  type PageRequest,
} from './pending-page';
import {
  formatTimeInZone,
  resolveOrgTimeContext,
} from '../payroll/format-date';
import { holidayInEffect } from '../holidays/holiday-in-effect';
import { getLeaveYearConfig } from '../leave-balances/leave-year-config';
import { currentLeaveYear } from '../leave-balances/leave-year';
import { Inject, Injectable } from '@nestjs/common';
import {
  Prisma,
  AllocationType,
  AttendanceStatus,
  CompOffStatus,
  EmployeeDocumentCategory,
  EmployeeDocumentStatus,
  EmploymentStatus,
  LeaveStatus,
  LoanStatus,
  OffboardingStatus,
  LeaveEncashmentStatus,
  OvertimeStatus,
  PayrollRunStatus,
  ReimbursementStatus,
  ResignationStatus,
  WithdrawalRequestStatus,
  Role,
  StatutoryModule,
  User,
  WfhApprovalStatus,
  WorkArrangement,
} from '@prisma/client';
import { leaveDaysInRange } from '../leaves/leave-days-in-range';
import { signFileToken } from '../files/file-token';
import { EXPORTABLE_RUN_STATUSES } from '../payroll/exportable-runs';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { PayrollSettingsService } from '../payroll-settings/payroll-settings.service';
import { CompOffService } from '../comp-offs/comp-off.service';
import { StatutoryConfigService } from '../statutory-config/statutory-config.service';
import {
  applyStatutoryOverrides,
  type EffectiveConfigsByModule,
} from '../payroll/statutory-overlay';
import { lastDayOfMonth } from '../payroll/payroll-date-math';
import { SALARY_COMPONENT_CODES } from '../common/reserved-codes';
import { getFinancialYear } from '../payroll-settings/financial-year';
import {
  DashboardRange,
  MONTH_LABELS,
  daysUntilNextOccurrence,
  leaversByMonth,
  monthsForRange,
} from './dashboard-date-math';
import {
  todayInOrgTz,
} from '../common/org-date';
import {
  enumerateDateStrings,
  isWeeklyOff,
    resolveShiftConfigFor,
  type OrganizationAttendancePrefs
} from '../attendance/attendance-shift-config';
import { EMPLOYEE_RELATION_ORDER_BY } from '../common/employee-order';

type Actor = Omit<User, 'password'>;

interface PayrollLine {
  code: string;
  amount: number;
}

const findDeductionAmount = (deductions: unknown, code: string): number => {
  const lines = (deductions ?? []) as PayrollLine[];
  return lines.find((d) => d.code === code)?.amount ?? 0;
};

@Injectable()
export class DashboardService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly payrollSettingsService: PayrollSettingsService,
    private readonly compOffService: CompOffService,
    private readonly statutoryConfigService: StatutoryConfigService,
  ) {}

  // Which statutory deductions apply in a month, resolved the way payroll resolves them: the dated version in force on
  // the month's last day (Statutory Configuration) wins over the plain on/off flag in Payroll Settings. Reading only
  // the flag left the dashboard blank for PF/ESI/PT/LWF when a company had enabled them through Statutory
  // Configuration while payroll was already deducting them.
  private async statutoryEnabledIn(
    settings: Parameters<typeof applyStatutoryOverrides>[0],
    organizationId: string,
    month: number,
    year: number,
  ) {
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
    const resolved = applyStatutoryOverrides(settings, effectiveConfigs);
    return {
      pf: resolved.pfEnabled,
      esi: resolved.esiEnabled,
      pt: resolved.ptEnabled,
      lwf: resolved.lwfEnabled,
    };
  }

  // The leave year now in progress (the key leave balance rows are filed under) - the calendar year unless the
  // organisation's leave year starts in another month.
  private async currentLeaveYearKey(organizationId: string): Promise<number> {
    const [cfg, tz] = await Promise.all([
      getLeaveYearConfig(this.scopedPrisma, organizationId),
      this.getOrgTimezone(organizationId),
    ]);
    return currentLeaveYear(todayInOrgTz(tz), cfg);
  }

  private async getOrgTimezone(organizationId: string): Promise<string> {
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    return org?.timezone ?? 'Asia/Kolkata';
  }

  // "Now" as the organization's own calendar day (a local-midnight Date for that day), so month/year boundaries
  // follow the org's time zone and not the server clock.
  private async orgNow(organizationId: string): Promise<Date> {
    const today = todayInOrgTz(await this.getOrgTimezone(organizationId));
    const [y, m, d] = today.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  // 11.4 Payroll Cost Summary chart: Net Pay / Taxes / Benefits / Deductions
  // per month for the requested range.
  async payrollCostSummary(range: DashboardRange, organizationId: string) {
    const [now, settings] = await Promise.all([
      this.orgNow(organizationId),
      this.payrollSettingsService.getOrCreate(organizationId),
    ]);
    const months = monthsForRange(range, now, settings.financialYearStartMonth);

    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        OR: months.map((m) => ({ month: m.month, year: m.year })),
        // Final payroll only (locked or paid), the same runs the Reports are built from: a run that is still
        // calculated / verified / approved can change, so it is not counted here yet.
        status: { in: EXPORTABLE_RUN_STATUSES },
        isFinalSettlement: false,
      },
    });

    const byKey = new Map<
      string,
      { netPay: number; taxes: number; benefits: number; deductions: number }
    >();
    for (const run of runs) {
      const key = `${run.year}-${run.month}`;
      const agg = byKey.get(key) ?? {
        netPay: 0,
        taxes: 0,
        benefits: 0,
        deductions: 0,
      };
      const taxAmount = findDeductionAmount(
        run.deductions,
        SALARY_COMPONENT_CODES.INCOME_TAX,
      );
      agg.netPay += run.netPay;
      agg.benefits += run.totalEmployerContributions;
      agg.taxes += taxAmount;
      agg.deductions += run.totalDeductions - taxAmount;
      byKey.set(key, agg);
    }

    const chart = months.map((m) => {
      const agg = byKey.get(`${m.year}-${m.month}`) ?? {
        netPay: 0,
        taxes: 0,
        benefits: 0,
        deductions: 0,
      };
      return {
        month: m.month,
        year: m.year,
        label: `${MONTH_LABELS[m.month - 1]} ${m.year}`,
        ...agg,
      };
    });

    return { range, chart };
  }

  // 11.1 HR Dashboard: total employees, attendance summary, pending
  // approvals, payroll status, leave stats.
  async hrDashboard(
    organizationId: string,
    viewer?: { id: string; role: Role },
  ) {
    const today = todayInOrgTz(await this.getOrgTimezone(organizationId));
    const now = new Date(`${today}T00:00:00`);
    const currentMonth = now.getMonth() + 1;
    const currentYear = now.getFullYear();
    const monthPrefix = `${currentYear}-${String(currentMonth).padStart(2, '0')}`;

    const off = await disabledModulesOf(organizationId);
    // On the books today - joined, and not past the last working day (the account stays open until the exit is
    // completed).
    const onBooksToday = { isActive: true, ...employedOnWhere(today) };
    const [
      totalEmployees,
      presentToday,
      checkedInToday,
      absentToday,
      incompleteToday,
      onLeaveToday,
      offToday,
      notPunchedInToday,
      pendingLeaves,
      pendingRegularizationCount,
      payrollThisMonth,
      currentMonthRuns,
      draftRuns,
      settings,
      reimbPending,
      reimbApproved,
      reimbRejected,
      reimbAmountPendingAgg,
      reimbAmountApprovedAgg,
      upcomingHolidays,
      leaveBalanceRows,
      deptLeaveSummaryRaw,
    ] = await Promise.all([
      this.scopedPrisma.user.count({
        where: { organizationId, ...onBooksToday },
      }),
      // Present = a finished punch pair (or a regularized day). Someone who has only punched in so far is counted
      // separately as Checked in until their punch-out arrives. Every count below is limited to the people in the
      // headcount, so the cards add up to Total Employees.
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          date: today,
          employee: onBooksToday,
          // A half day was punched in and out too; it is not left out of every card.
          status: { in: [AttendanceStatus.PRESENT, AttendanceStatus.HALF_DAY] },
          // Everything Present except a bare punch-in (a regularized or manually entered day with no punch pair still
          // counts as Present).
          NOT: { inTime: { not: null }, outTime: null },
        },
      }), 0),
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          date: today,
          employee: onBooksToday,
          status: AttendanceStatus.PRESENT,
          inTime: { not: null },
          outTime: null,
        },
      }), 0),
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: { organizationId, date: today, employee: onBooksToday, status: AttendanceStatus.ABSENT },
      }), 0),
      // Punched in, no punch-out, shift already ended — distinct from a
      // plain no-show so HR can see who still needs to regularize today.
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          date: today,
          employee: onBooksToday,
          status: AttendanceStatus.INCOMPLETE,
        },
      }), 0),
      gate(off, 'module.leave', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          date: today,
          employee: onBooksToday,
          status: AttendanceStatus.ON_LEAVE,
        },
      }), 0),
      // A weekly off or holiday today: nobody is expected in.
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          date: today,
          employee: onBooksToday,
          status: { in: [AttendanceStatus.WEEKLY_OFF, AttendanceStatus.HOLIDAY] },
        },
      }), 0),
      // Nothing recorded yet today: no punch, no leave. The nightly job marks them Absent after the day ends, so until
      // then they are shown on their own instead of falling out of every card.
      gate(off, 'module.attendance', async () => this.scopedPrisma.user.count({
        where: {
          ...onBooksToday,
          organizationId,
          attendances: { none: { organizationId, date: today } },
        },
      }), 0),
      gate(off, 'module.leave', async () => this.scopedPrisma.leave.count({
        where: { organizationId, status: LeaveStatus.PENDING },
      }), 0),
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          regularization: { path: ['status'], equals: 'pending' },
        },
      }), 0),
      gate(off, 'module.payroll', async () => this.scopedPrisma.payrollRun.count({
        where: {
          organizationId,
          month: currentMonth,
          year: currentYear,
          isFinalSettlement: false,
          runSequence: 0,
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
      }), 0),
      gate(off, 'module.payroll', async () => this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId,
          month: currentMonth,
          year: currentYear,
          // Final payroll only (locked or paid) - see payrollCostSummary.
          status: { in: EXPORTABLE_RUN_STATUSES },
          isFinalSettlement: false,
          runSequence: 0,
        },
      }), []),
      gate(off, 'module.payroll', async () => this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId,
          status: PayrollRunStatus.DRAFT,
          isFinalSettlement: false,
          runSequence: 0,
        },
        orderBy: [{ year: 'asc' }, { month: 'asc' }],
      }), []),
      gate(off, 'module.payroll', async () => this.payrollSettingsService.getOrCreate(organizationId), null as never),
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.reimbursement.count({
        where: { organizationId, status: ReimbursementStatus.PENDING },
      }), 0),
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.reimbursement.count({
        where: { organizationId, status: ReimbursementStatus.APPROVED },
      }), 0),
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.reimbursement.count({
        where: { organizationId, status: ReimbursementStatus.REJECTED },
      }), 0),
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.reimbursement.aggregate({
        where: { organizationId, status: ReimbursementStatus.PENDING },
        _sum: { amount: true },
      }), { _sum: { amount: 0 } }),
      // Approved but not yet paid: money still owed to employees (a claim leaves APPROVED only when it is marked PAID).
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.reimbursement.aggregate({
        where: { organizationId, status: ReimbursementStatus.APPROVED },
        _sum: { amount: true },
      }), { _sum: { amount: 0 } }),
      this.scopedPrisma.holiday.findMany({
        where: { organizationId, isActive: true, date: { gte: today } },
        orderBy: { date: 'asc' },
        take: 3,
      }),
      // Unfiltered — a single low-quota leave type (e.g. a 1-day "Birthday
      // Leave") would otherwise dominate this list every time regardless of
      // how much leave the employee actually has left overall. Grouped into
      // one total per employee below, same convention the mobile Dashboard
      // already uses for its own "Leave Balance" stat.
      gate(off, 'module.leave', async () => this.scopedPrisma.leaveBalance.findMany({
        where: {
          organizationId,
          year: await this.currentLeaveYearKey(organizationId),
          // Same rule as the total shown on the employee's own dashboard and profile: only types that count toward the
          // total (so not one-off event-based leave), and only people who still work here.
          leaveType: {
            countInTotalBalance: true,
            allocationType: { not: AllocationType.EVENT_BASED },
          },
          employee: { isActive: true, ...employedOnWhere(today) },
        },
        include: {
          employee: { select: { id: true, name: true, employeeId: true } },
        },
      }), []),
      gate(off, 'module.leave', async () => this.scopedPrisma.leave.findMany({
        where: {
          organizationId,
          status: LeaveStatus.APPROVED,
          startDate: { lte: `${monthPrefix}-31` },
          endDate: { gte: `${monthPrefix}-01` },
        },
        include: { employee: { select: { departmentId: true } } },
      }), []),
    ]);

    // Total remaining leave per employee across every leave type they have a
    // balance row for this year, not any single type's own closing figure —
    // an employee with 1 day of "Birthday Leave" left but 15 days of Earned
    // Leave isn't actually low on leave. Threshold (5 days) is a flat cutoff
    // across all leave types combined, not per-type.
    const LOW_TOTAL_BALANCE_THRESHOLD = 5;
    const balanceTotalsByEmployee = new Map<
      string,
      {
        employee: { id: string; name: string; employeeId: string };
        totalDays: number;
      }
    >();
    for (const b of leaveBalanceRows) {
      const entry = balanceTotalsByEmployee.get(b.employeeId) ?? {
        employee: b.employee,
        totalDays: 0,
      };
      entry.totalDays += b.closing;
      balanceTotalsByEmployee.set(b.employeeId, entry);
    }
    const lowBalanceEmployees = [...balanceTotalsByEmployee.entries()]
      .filter(([, v]) => v.totalDays < LOW_TOTAL_BALANCE_THRESHOLD)
      .sort((a, b) => a[1].totalDays - b[1].totalDays)
      .slice(0, 10)
      .map(([employeeId, v]) => ({
        id: employeeId,
        employee: v.employee,
        totalDays: Math.round(v.totalDays * 100) / 100,
      }));

    // Only the days that fall in this month count (a leave from 28 Sep to 6 Oct is split between the months), under the
    // department the leave was filed for (falling back to the employee's current one for old rows).
    const monthLastDay = new Date(
      Date.UTC(currentYear, currentMonth, 0),
    ).getUTCDate();
    const deptTotals = new Map<string, number>();
    for (const l of deptLeaveSummaryRaw) {
      const days = leaveDaysInRange(
        l,
        `${monthPrefix}-01`,
        `${monthPrefix}-${String(monthLastDay).padStart(2, '0')}`,
      );
      if (days <= 0) continue;
      const deptId = l.departmentId ?? l.employee.departmentId ?? 'unassigned';
      deptTotals.set(deptId, (deptTotals.get(deptId) ?? 0) + days);
    }
    const deptIds = [...deptTotals.keys()].filter((id) => id !== 'unassigned');
    const depts = deptIds.length
      ? await this.scopedPrisma.department.findMany({
          where: { organizationId, id: { in: deptIds } },
          select: { id: true, name: true },
        })
      : [];
    const deptNameById = new Map(depts.map((d) => [d.id, d.name]));
    const departmentLeaveSummary = [...deptTotals.entries()].map(
      ([deptId, days]) => ({
        department:
          deptId === 'unassigned'
            ? 'Unassigned'
            : (deptNameById.get(deptId) ?? 'Unknown'),
        days: Math.round(days * 100) / 100,
      }),
    );

    const sumDeductionCode = (runs: { deductions: unknown }[], code: string) =>
      runs.reduce(
        (total, r) => total + findDeductionAmount(r.deductions, code),
        0,
      );

    // With Payroll switched off there are no payroll settings or runs to read: nothing is shown as enabled.
    const statutoryOn = off.has('module.payroll')
      ? { pf: false, esi: false, pt: false, lwf: false }
      : await this.statutoryEnabledIn(
          settings,
          organizationId,
          currentMonth,
          currentYear,
        );
    const taxCompliance = {
      totalTDS: sumDeductionCode(
        currentMonthRuns,
        SALARY_COMPONENT_CODES.INCOME_TAX,
      ),
      totalPF: statutoryOn.pf
        ? sumDeductionCode(currentMonthRuns, SALARY_COMPONENT_CODES.PF)
        : null,
      totalESI: statutoryOn.esi
        ? sumDeductionCode(currentMonthRuns, SALARY_COMPONENT_CODES.ESI)
        : null,
      totalPT: statutoryOn.pt
        ? sumDeductionCode(currentMonthRuns, SALARY_COMPONENT_CODES.PT)
        : null,
      totalLWF: statutoryOn.lwf
        ? sumDeductionCode(currentMonthRuns, SALARY_COMPONENT_CODES.LWF)
        : null,
    };

    let upcomingPayrun: {
      month: number;
      year: number;
      label: string;
      employeeCount: number;
      netPay: number;
      paymentDate: string;
    } | null = null;
    if (draftRuns.length > 0) {
      const { month, year } = draftRuns[0];
      const monthRuns = draftRuns.filter(
        (r) => r.month === month && r.year === year,
      );
      upcomingPayrun = {
        month,
        year,
        label: `${MONTH_LABELS[month - 1]} ${year}`,
        employeeCount: monthRuns.length,
        netPay: monthRuns.reduce((sum, r) => sum + r.netPay, 0),
        paymentDate: new Date(Date.UTC(year, month, 0))
          .toISOString()
          .slice(0, 10),
      };
    }

    const extras = await this.hrOverviewExtras({
      organizationId,
      today,
      off,
      onBooksToday,
      totalEmployees,
      payrollMonth: { month: currentMonth, year: currentYear },
      statutoryOn,
    });

    return {
      ...extras,
      totalEmployees,
      attendanceSummary: {
        presentToday,
        checkedInToday,
        absentToday,
        incompleteToday,
        onLeaveToday,
        offToday,
        notPunchedInToday,
      },
      // An HR user who heads departments sees only their people's requests here (see reviewerScope).
      pendingItems: await this.pendingItems(
        organizationId,
        viewer ? await reviewerScope(this.scopedPrisma, viewer, organizationId) : null,
        true,
        viewer,
      ),
      pendingApprovals: {
        leaves: pendingLeaves,
        regularizations: pendingRegularizationCount,
      },
      payrollStatus: { processedThisMonth: payrollThisMonth, totalEmployees },
      taxCompliance,
      reimbursementsSummary: {
        pendingClaims: reimbPending,
        approvedClaims: reimbApproved,
        rejectedClaims: reimbRejected,
        // Money in claims still waiting for a decision, and money in approved claims still waiting to be paid.
        amountAwaitingApproval: reimbAmountPendingAgg._sum.amount ?? 0,
        amountAwaitingPayment: reimbAmountApprovedAgg._sum.amount ?? 0,
        // Kept for older clients: everything not yet paid or rejected.
        amountPending: (reimbAmountPendingAgg._sum.amount ?? 0) + (reimbAmountApprovedAgg._sum.amount ?? 0),
      },
      upcomingPayrun,
      upcomingHolidays,
      lowBalanceEmployees,
      departmentLeaveSummary,
    };
  }

  // A month's overtime for the dashboards: approved and waiting hours, and the hours that count for pay (approved hours x the
  // rate multiplier). null when overtime is switched off. `employeeIds` null = the whole company.
  private async overtimeMonth(organizationId: string, monthPrefix: string, employeeIds: string[] | null, viewerId: string | null) {
    if (!(await isOvertimePayEnabled(this.scopedPrisma, organizationId))) return null;
    const hidden = viewerId && employeeIds?.length === 1 && employeeIds[0] === viewerId ? [] : await notEligibleOvertimeIds(this.scopedPrisma, organizationId);
    const rows = await this.scopedPrisma.overtimeRecord.findMany({
      where: {
        organizationId,
        ...(employeeIds ? { employeeId: { in: employeeIds } } : {}),
        date: { startsWith: monthPrefix },
        status: { in: [OvertimeStatus.APPROVED, OvertimeStatus.PENDING] },
        ...(hidden.length ? { id: { notIn: hidden } } : {}),
      },
      select: { hours: true, status: true, rateMultiplier: true },
    });
    const r2 = (n: number) => Math.round(n * 100) / 100;
    let approvedHours = 0, pendingHours = 0, payableHours = 0, pendingCount = 0;
    for (const r of rows) {
      if (r.status === OvertimeStatus.APPROVED) { approvedHours += r.hours; payableHours += r.hours * (r.rateMultiplier || 1); }
      else { pendingHours += r.hours; pendingCount += 1; }
    }
    return { approvedHours: r2(approvedHours), pendingHours: r2(pendingHours), payableHours: r2(payableHours), pendingCount };
  }

  // 11.2 Department Head Dashboard: team attendance, pending approvals,
  // leave trends. Self-scoped to the caller's own department — ported
  // exactly from the original release's `where: { department: req.user.department }`,
  // including its quirk for a caller with no department: `departmentId: null`
  // matches every other no-department user, not zero rows. Harmless (no
  // dept-scoped data is more exposed than an ADMIN/HR caller already sees
  // elsewhere), but worth knowing before wiring a frontend "my team" widget
  // to this endpoint for a non-manager caller.
  async departmentHeadDashboard(actor: Actor, organizationId: string) {
    // The team is the departments they head and their reporting line (see reviewerScope); someone unscoped keeps the
    // documented own-department behaviour above.
    const scope = await reviewerScope(this.scopedPrisma, actor, organizationId);
    const deptEmployees = await this.scopedPrisma.user.findMany({
            // Active people only: a deactivated colleague is not part of the team any more (the manager still counts).
            where: {
              organizationId,
              ...(scope ? { id: { in: scope } } : { departmentId: actor.departmentId }),
              isActive: true,
              ...employedOnWhere(todayInOrgTz(await this.getOrgTimezone(organizationId))),
            },
            select: { id: true },
          });
    const ids = deptEmployees.map((e) => e.id);

    const off = await disabledModulesOf(organizationId);
    const [
      pendingLeaves,
      pendingRegularizations,
      leaveTrendsGrouped,
      leaveTypesForTrends,
      teamLeaveBalancesRaw,
    ] = await Promise.all([
      gate(off, 'module.leave', async () => this.scopedPrisma.leave.count({
        where: {
          organizationId,
          employeeId: { in: ids },
          status: LeaveStatus.PENDING,
        },
      }), 0),
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          employeeId: { in: ids },
          regularization: { path: ['status'], equals: 'pending' },
        },
      }), 0),
      gate(off, 'module.leave', async () => this.scopedPrisma.leave.groupBy({
        by: ['leaveTypeId'],
        where: { organizationId, employeeId: { in: ids } },
        _count: { _all: true },
      }), []),
      gate(off, 'module.leave', async () => this.scopedPrisma.leaveType.findMany({
        where: { organizationId },
        select: { id: true, name: true, code: true },
      }), []),
      gate(off, 'module.leave', async () => this.scopedPrisma.leaveBalance.findMany({
        where: {
          organizationId,
          employeeId: { in: ids },
          year: await this.currentLeaveYearKey(organizationId),
          // Leave types switched off for the Leave Tracker stay hidden here too.
          leaveType: { showInLeaveTracker: true },
        },
        include: {
          employee: { select: { name: true, employeeId: true } },
          leaveType: { select: { name: true, code: true, displayOrder: true } },
        },
        orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { closing: 'asc' }],
      }), []),
    ]);

    // Team today: attendance counts, who is out in the next 7 days, overtime and comp-off waiting.
    const today = todayInOrgTz(await this.getOrgTimezone(organizationId));
    const weekEnd = new Date(new Date(`${today}T00:00:00.000Z`).getTime() + 7 * 86400000).toISOString().slice(0, 10);
    const [teamRows, outLeaves, teamOvertime, pendingCompOffs] = await Promise.all([
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.findMany({
        where: { organizationId, employeeId: { in: ids }, date: today },
        select: { status: true, isLate: true, workArrangement: true, inTime: true, outTime: true },
      }), []),
      gate(off, 'module.leave', async () => this.scopedPrisma.leave.findMany({
        where: { organizationId, employeeId: { in: ids }, status: LeaveStatus.APPROVED, startDate: { lte: weekEnd }, endDate: { gte: today } },
        include: { employee: { select: { name: true, employeeId: true } }, leaveType: { select: { name: true } } },
        orderBy: { startDate: 'asc' },
        take: 50,
      }), []),
      this.overtimeMonth(organizationId, today.slice(0, 7), ids, null),
      (await compOffOn(organizationId)) ? this.scopedPrisma.compOff.count({ where: { organizationId, employeeId: { in: ids }, status: CompOffStatus.PENDING } }) : Promise.resolve(null),
    ]);
    const teamToday = off.has('module.attendance') ? null : {
      present: teamRows.filter((r) => (r.status === AttendanceStatus.PRESENT || r.status === AttendanceStatus.HALF_DAY) && !(r.inTime && !r.outTime)).length,
      checkedIn: teamRows.filter((r) => r.status === AttendanceStatus.PRESENT && r.inTime && !r.outTime).length,
      late: teamRows.filter((r) => r.isLate && (r.status === AttendanceStatus.PRESENT || r.status === AttendanceStatus.HALF_DAY)).length,
      absent: teamRows.filter((r) => r.status === AttendanceStatus.ABSENT).length,
      onLeave: teamRows.filter((r) => r.status === AttendanceStatus.ON_LEAVE).length,
      wfh: teamRows.filter((r) => r.workArrangement === WorkArrangement.WFH && r.status !== AttendanceStatus.ON_LEAVE).length,
    };
    const whosOut = outLeaves.map((l) => ({
      id: l.id,
      employee: l.employee.name,
      employeeId: l.employee.employeeId,
      leaveType: l.leaveType.name,
      startDate: l.startDate,
      endDate: l.endDate,
      today: l.startDate <= today,
    }));

    const leaveTypeByIdForTrends = new Map(
      leaveTypesForTrends.map((lt) => [lt.id, lt]),
    );
    const leaveTrendsByType = new Map<
      string,
      { name: string; code?: string; count: number }
    >();
    for (const g of leaveTrendsGrouped) {
      const leaveType = leaveTypeByIdForTrends.get(g.leaveTypeId);
      const key = leaveType?.name ?? g.leaveTypeId;
      const entry = leaveTrendsByType.get(key) ?? {
        name: key,
        code: leaveType?.code,
        count: 0,
      };
      entry.count += g._count._all;
      leaveTrendsByType.set(key, entry);
    }

    const teamLeaveBalances = teamLeaveBalancesRaw.map((b) => ({
      id: b.id,
      employee: b.employee.name,
      employeeId: b.employee.employeeId,
      leaveType: b.leaveType.name,
      leaveTypeCode: b.leaveType.code,
      leaveTypeOrder: b.leaveType.displayOrder,
      closing: b.closing,
    }));

    return {
      teamSize: ids.length,
      teamToday,
      whosOut,
      teamOvertime,
      pendingCompOffs,
      pendingApprovals: {
        leaves: pendingLeaves,
        regularizations: pendingRegularizations,
      },
      pendingItems: await this.pendingItems(organizationId, ids, false, {
        id: actor.id,
        role: actor.role,
      }),
      leaveTrends: [...leaveTrendsByType.values()],
      teamLeaveBalances,
    };
  }

  // Pending Work From Home rows -> requests: the days of one multi-day request (same wfhRequestId) are one entry, a
  // single day stands alone. Days are in date order within a request; requests keep the oldest-first order.
  // For overtime waiting for approval: the day's first punch-in / last punch-out and the most hours an approver may
  // approve for that day (the rule set's approver limit, else its daily cap; null = no limit).
  private async overtimeReviewFacts(
    organizationId: string,
    rows: { id: string; employeeId: string; date: string }[],
  ): Promise<Map<string, { punchIn: Date | null; punchOut: Date | null; approverMaxHours: number | null }>> {
    const out = new Map<string, { punchIn: Date | null; punchOut: Date | null; approverMaxHours: number | null }>();
    if (rows.length === 0) return out;
    const [attendance, owners] = await Promise.all([
      this.scopedPrisma.attendance.findMany({
        where: { organizationId, OR: rows.map((r) => ({ employeeId: r.employeeId, date: r.date })) },
        select: { employeeId: true, date: true, inTime: true, outTime: true },
      }),
      this.scopedPrisma.user.findMany({
        where: { organizationId, id: { in: [...new Set(rows.map((r) => r.employeeId))] } },
        select: { id: true, departmentId: true, employeeType: true, designation: true },
      }),
    ]);
    const punches = new Map(attendance.map((a) => [`${a.employeeId}|${a.date}`, a]));
    const ownerById = new Map(owners.map((o) => [o.id, o]));
    for (const r of rows) {
      const { policy } = await getEffectiveOvertime(this.scopedPrisma, organizationId, ownerById.get(r.employeeId) ?? { id: r.employeeId }, r.date);
      const p = punches.get(`${r.employeeId}|${r.date}`);
      out.set(r.id, { punchIn: p?.inTime ?? null, punchOut: p?.outTime ?? null, approverMaxHours: approverDayLimit(policy) });
    }
    return out;
  }

  private groupWfhRows<
    T extends { wfhRequestId: string | null; date: string; id: string },
  >(rows: T[]): { requestId: string | null; rows: T[] }[] {
    const groups: { requestId: string | null; rows: T[] }[] = [];
    const byRequest = new Map<
      string,
      { requestId: string | null; rows: T[] }
    >();
    for (const row of rows) {
      if (!row.wfhRequestId) {
        groups.push({ requestId: null, rows: [row] });
        continue;
      }
      let g = byRequest.get(row.wfhRequestId);
      if (!g) {
        g = { requestId: row.wfhRequestId, rows: [] };
        byRequest.set(row.wfhRequestId, g);
        groups.push(g);
      }
      g.rows.push(row);
    }
    for (const g of groups) g.rows.sort((a, b) => a.date.localeCompare(b.date));
    return groups;
  }

  // Who a pending queue is scoped to: employeeIds = null is the whole organization (HR/Admin).
  private pendingScope(organizationId: string, employeeIds: string[] | null) {
    return employeeIds
      ? { organizationId, employeeId: { in: employeeIds } }
      : { organizationId };
  }

  // The ONE definition of "waiting for a decision" for each request type. The Approvals list (pendingItems) and the
  // sidebar badge counts (pendingCounts) both use it, so a badge can never disagree with the list behind it.
  //
  // A request is not waiting for a person's decision when they are not allowed to decide it: only an Admin may decide
  // their own requests (assertNotSelfApproval), so HR's and a manager's own are left out of their count and list when
  // the viewer is known - the badge never promises an action the person cannot take. An Admin's own stay in.
  private async dropIneligibleOvertime(where: { overtime: object }, organizationId: string) {
    const hidden = await notEligibleOvertimeIds(this.scopedPrisma, organizationId);
    if (hidden.length) where.overtime = { ...where.overtime, id: { notIn: hidden } };
  }

  private pendingWhere(
    scope: {
      organizationId: string;
      employeeId?: { in?: string[]; not?: string };
    },
    viewer?: { id: string; role: Role },
  ) {
    // Requests from someone who has left are not waiting for anyone to decide (they were never closed when the exit completed), so they
    // stay out of every list and badge count for every viewer.
    const withoutOwn = () => {
      if (!viewer || viewer.role === Role.ADMIN) return { ...scope, employee: { isActive: true } };
      return {
        ...scope,
        employeeId: { ...(scope.employeeId ?? {}), not: viewer.id },
        employee: { isActive: true },
      };
    };
    return {
      // Pending leave requests, plus approved leaves the employee has asked to have cancelled (the approver decides
      // those too, from the same list).
      leaves: {
        ...withoutOwn(),
        OR: [
          { status: LeaveStatus.PENDING },
          {
            status: LeaveStatus.APPROVED,
            cancelRequestedAt: { not: null },
          },
        ],
      },
      regularizations: {
        ...withoutOwn(),
        regularization: { path: ['status'], equals: 'pending' },
      },
      wfh: {
        ...withoutOwn(),
        workArrangementStatus: WfhApprovalStatus.PENDING,
      },
      overtime: { ...withoutOwn(), status: OvertimeStatus.PENDING },
      compOffs: { ...withoutOwn(), status: CompOffStatus.PENDING },
      reimbursements: {
        ...withoutOwn(),
        status: ReimbursementStatus.PENDING,
      },
      loans: { ...withoutOwn(), status: LoanStatus.PENDING },
      encashments: {
        ...withoutOwn(),
        status: LeaveEncashmentStatus.PENDING,
      },
      // Pending resignations, plus approved ones whose employee asked to withdraw (HR/Admin answer those too).
      resignations: {
        ...withoutOwn(),
        OR: [
          { status: ResignationStatus.PENDING },
          {
            status: ResignationStatus.APPROVED,
            withdrawalStatus: WithdrawalRequestStatus.REQUESTED,
          },
        ],
      },
    };
  }

  // Pending Work From Home REQUESTS (not days): single days count one each, and all days of a multi-day request count
  // one together - the same unit the approver sees in the list.
  private async countPendingWfhRequests(
    where: Prisma.AttendanceWhereInput,
  ): Promise<number> {
    const [singles, groups] = await Promise.all([
      this.scopedPrisma.attendance.count({
        where: { ...where, wfhRequestId: null },
      }),
      this.scopedPrisma.attendance.groupBy({
        by: ['wfhRequestId'],
        where: { ...where, wfhRequestId: { not: null } },
      }),
    ]);
    return singles + groups.length;
  }

  // How many requests are waiting on THIS person, per type, for the sidebar badges. HR/Admin: the whole organization
  // and every queue; a manager: their department's team and the queues a manager reviews; anyone else: nothing.
  async pendingCounts(actor: Actor, organizationId: string) {
    const empty = {
      leaves: 0,
      regularizations: 0,
      wfh: 0,
      overtime: 0,
      compOffs: 0,
      reimbursements: 0,
      loans: 0,
      encashments: 0,
      resignations: 0,
      total: 0,
    };
    const isHr = actor.role === Role.ADMIN || actor.role === Role.HR;
    if (!isHr && actor.role !== Role.MANAGER) return empty;

    // Same team the department-head dashboard uses: a MANAGER, or an HR user who heads departments, counts only the
    // people they look after (see reviewerScope); Admin and an HR user heading no department count everyone.
    let employeeIds: string[] | null = null;
    const scope = await reviewerScope(this.scopedPrisma, actor, organizationId);
    if (scope) {
      const team = await this.scopedPrisma.user.findMany({
        where: { organizationId, id: { in: scope }, isActive: true },
        select: { id: true },
      });
      employeeIds = team.map((e) => e.id);
    }
    const where = this.pendingWhere(
      this.pendingScope(organizationId, employeeIds),
      { id: actor.id, role: actor.role },
    );
    const off = await this.offWithOvertime(await disabledModulesOf(organizationId), organizationId);
    await this.dropIneligibleOvertime(where, organizationId);
    const [leaves, regularizations, wfh, overtime, compOffs] =
      await Promise.all([
        gate(off, 'module.leave', async () => this.scopedPrisma.leave.count({ where: where.leaves }), 0),
        gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({ where: where.regularizations }), 0),
        gate(off, 'module.attendance', async () => this.countPendingWfhRequests(where.wfh), 0),
        gate(off, 'module.overtime', async () => this.scopedPrisma.overtimeRecord.count({ where: where.overtime }), 0),
        gate(off, 'module.feature_comp_off', async () => this.scopedPrisma.compOff.count({ where: where.compOffs }), 0),
      ]);
    // A manager sees the pending expense claims of their own team too (the Approvals tab lists them); only Admin / HR decide them.
    const reimbursements = await gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.reimbursement.count({ where: where.reimbursements }), 0);
    const [loans, encashments, resignations] = isHr
      ? await Promise.all([
          gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.loan.count({ where: where.loans }), 0),
          gate(off, 'module.leave', async () => this.scopedPrisma.leaveEncashment.count({ where: where.encashments }), 0),
          gate(off, 'module.offboarding', async () => this.scopedPrisma.resignation.count({ where: where.resignations }), 0),
        ])
      : [0, 0, 0];
    // A switched-off module has nothing to approve: its queries above were skipped, so its counts read 0 (and the
    // sidebar badges hide too).
    const counts = {
      leaves,
      regularizations,
      wfh,
      overtime,
      compOffs,
      reimbursements,
      loans,
      encashments,
      resignations,
    };
    return {
      ...counts,
      total: Object.values(counts).reduce((a, b) => a + b, 0),
    };
  }

  // The quick-check list of what is waiting for a decision, oldest first (at most 10).
  // Leave, attendance regularization, Work From Home, overtime and comp-off — the request types a manager can
  // review. Each row carries what the dashboard needs to show it and link to the page where it is actioned.
  // employeeIds = null means the whole organisation (HR/Admin); includeHrQueues adds the request types only HR/Admin
  // review (reimbursement, loan/advance, leave encashment, resignation).
  // The waiting requests of ONE type for the caller (a manager: their department; HR/Admin: everyone), newest first, up to
  // 50 - the mobile Approvals screen's per-type tabs, where the 10-newest mixed list would hide older ones.
  //
  // Without `paging` the answer is the plain list of the newest 50 (what every existing client reads). With it, the answer
  // is { items, hasMore, offset, limit }: one page of that newest-first list and whether more follow, so a backlog longer
  // than 50 can be read to the end ("Load more") instead of being cut off.
  async pendingItemsByType(
    actor: Actor,
    organizationId: string,
    type: string | undefined,
    paging?: { offset?: number; limit?: number },
  ) {
    const viewer = { id: actor.id, role: actor.role };
    const page = pageRequest(paging?.offset, paging?.limit);
    const options = { type, limit: 50, page: paging ? page : undefined };
    // Same team as the department-head dashboard (see reviewerScope).
    const scope = await reviewerScope(this.scopedPrisma, actor, organizationId);
    const team = scope
      ? (
          await this.scopedPrisma.user.findMany({
            where: { organizationId, id: { in: scope }, isActive: true },
            select: { id: true },
          })
        ).map((e) => e.id)
      : null;
    // HR keeps its own queues (reimbursements, loans, ...) for the people it looks after; a manager only the ones a
    // manager reviews.
    return this.pendingItems(organizationId, team, actor.role !== Role.MANAGER, viewer, options);
  }

  // The requests THIS person has already decided (approved or rejected), most recently decided first, for the mobile
  // Approvals "Completed" tab. Only the caller's own decisions are listed, so a manager never sees someone else's, and
  // every read is also limited to the caller's organization. Same item shape as the waiting list plus what was decided.
  // Leave, correction, Work From Home, overtime, comp-off and expense claims: the types the mobile app can review.
  async completedItems(
    actor: Actor,
    organizationId: string,
    query: { type?: string; decision?: string; offset?: number; limit?: number },
  ) {
    const page = pageRequest(query.offset, query.limit ?? 20);
    const want = wanted(page);
    const type = query.type && query.type !== 'ALL' ? query.type : null;
    const only = query.decision === 'APPROVED' || query.decision === 'REJECTED' ? query.decision : null;
    const off = await disabledModulesOf(organizationId);
    const employeeSelect = { select: { name: true, employeeId: true, profileImage: true } } as const;
    const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
    const base = { organizationId };
    const wants = (t: string, module: string) => (!type || type === t) && !off.has(module);
    // Enum filters narrowed to the chosen decision (reimbursement: approved includes PAID).
    const pick = <T extends string>(approved: T[], rejected: T[]): T[] =>
      only === 'APPROVED' ? approved : only === 'REJECTED' ? rejected : [...approved, ...rejected];
    const leaveWhere: Prisma.LeaveWhereInput = {
      ...base,
      reviewedById: actor.id,
      status: { in: pick([LeaveStatus.APPROVED], [LeaveStatus.REJECTED]) },
    };
    const regStatus = only === 'APPROVED' ? ['approved'] : only === 'REJECTED' ? ['rejected'] : ['approved', 'rejected'];
    const regWhere: Prisma.AttendanceWhereInput = {
      ...base,
      AND: [
        { regularization: { path: ['reviewedBy'], equals: actor.id } },
        { OR: regStatus.map((st) => ({ regularization: { path: ['status'], equals: st } })) },
      ],
    };
    const wfhWhere: Prisma.AttendanceWhereInput = {
      ...base,
      workArrangementReviewedById: actor.id,
      workArrangementStatus: { in: pick([WfhApprovalStatus.APPROVED], [WfhApprovalStatus.REJECTED]) },
    };
    const otWhere: Prisma.OvertimeRecordWhereInput = {
      ...base,
      approvedById: actor.id,
      status: { in: pick([OvertimeStatus.APPROVED], [OvertimeStatus.REJECTED]) },
    };
    const coWhere: Prisma.CompOffWhereInput = {
      ...base,
      approvedById: actor.id,
      status: {
        in: only === 'REJECTED'
          ? [CompOffStatus.REJECTED]
          : only === 'APPROVED'
            ? [CompOffStatus.APPROVED, CompOffStatus.AVAILED, CompOffStatus.PARTIALLY_AVAILED, CompOffStatus.EXPIRED]
            : [CompOffStatus.APPROVED, CompOffStatus.REJECTED, CompOffStatus.AVAILED, CompOffStatus.PARTIALLY_AVAILED, CompOffStatus.EXPIRED],
      },
    };
    const reWhere: Prisma.ReimbursementWhereInput = {
      ...base,
      approvedById: actor.id,
      status: {
        in: only === 'REJECTED'
          ? [ReimbursementStatus.REJECTED]
          : only === 'APPROVED'
            ? [ReimbursementStatus.APPROVED, ReimbursementStatus.PAID]
            : [ReimbursementStatus.APPROVED, ReimbursementStatus.PAID, ReimbursementStatus.REJECTED],
      },
    };

    const [leaves, regs, wfhRows, overtime, compOffs, reimbs] = await Promise.all([
      wants('LEAVE', 'module.leave')
        ? this.scopedPrisma.leave.findMany({ where: leaveWhere, include: { employee: employeeSelect, leaveType: { select: { name: true } } }, orderBy: { reviewedAt: 'desc' }, take: want })
        : [],
      wants('REGULARIZATION', 'module.attendance')
        ? this.scopedPrisma.attendance.findMany({ where: regWhere, include: { employee: employeeSelect }, orderBy: { updatedAt: 'desc' }, take: want })
        : [],
      wants('WFH', 'module.feature_wfh')
        ? this.scopedPrisma.attendance.findMany({ where: wfhWhere, include: { employee: employeeSelect }, orderBy: { workArrangementReviewedAt: 'desc' }, take: want * 4 })
        : [],
      wants('OVERTIME', 'module.attendance')
        ? this.scopedPrisma.overtimeRecord.findMany({ where: otWhere, include: { employee: employeeSelect }, orderBy: { updatedAt: 'desc' }, take: want })
        : [],
      wants('COMP_OFF', 'module.feature_comp_off')
        ? this.scopedPrisma.compOff.findMany({ where: coWhere, include: { employee: employeeSelect }, orderBy: { updatedAt: 'desc' }, take: want })
        : [],
      wants('REIMBURSEMENT', 'module.loans_reimbursements')
        ? this.scopedPrisma.reimbursement.findMany({ where: reWhere, include: { employee: employeeSelect }, orderBy: { updatedAt: 'desc' }, take: want })
        : [],
    ]);
    const [nLeave, nReg, nOt, nCo, nRe, wfhGroups, wfhSingles] = await Promise.all([
      wants('LEAVE', 'module.leave') ? this.scopedPrisma.leave.count({ where: leaveWhere }) : 0,
      wants('REGULARIZATION', 'module.attendance') ? this.scopedPrisma.attendance.count({ where: regWhere }) : 0,
      wants('OVERTIME', 'module.attendance') ? this.scopedPrisma.overtimeRecord.count({ where: otWhere }) : 0,
      wants('COMP_OFF', 'module.feature_comp_off') ? this.scopedPrisma.compOff.count({ where: coWhere }) : 0,
      wants('REIMBURSEMENT', 'module.loans_reimbursements') ? this.scopedPrisma.reimbursement.count({ where: reWhere }) : 0,
      wants('WFH', 'module.feature_wfh')
        ? this.scopedPrisma.attendance.groupBy({ by: ['wfhRequestId'], where: { ...wfhWhere, wfhRequestId: { not: null } } })
        : [],
      wants('WFH', 'module.feature_wfh') ? this.scopedPrisma.attendance.count({ where: { ...wfhWhere, wfhRequestId: null } }) : 0,
    ]);
    const total = nLeave + nReg + nOt + nCo + nRe + wfhGroups.length + wfhSingles;

    const decisionOf = (s: string): 'APPROVED' | 'REJECTED' => (/^(rejected)$/i.test(s) ? 'REJECTED' : 'APPROVED');
    type Row = {
      type: string; id: string; employee: string; employeeId: string; userId: string; profileImage: string | null; summary: string;
      date: string; endDate: string | null; requestedAt: Date; decision: 'APPROVED' | 'REJECTED'; status: string;
      decidedAt: Date; decisionComments: string | null; reason?: string | null; groupId?: string | null;
    };
    const rows: Row[] = [];
    for (const l of leaves) {
      rows.push({
        type: 'LEAVE', id: l.id, employee: l.employee.name, userId: l.employeeId, employeeId: l.employee.employeeId, profileImage: l.employee.profileImage ?? null,
        summary: `${l.leaveType.name} (${days(l.totalDays)})`, date: l.startDate, endDate: l.endDate === l.startDate ? null : l.endDate,
        requestedAt: l.createdAt, decision: decisionOf(l.status), status: l.status, decidedAt: l.reviewedAt ?? l.updatedAt,
        decisionComments: l.reviewComments?.trim() || null, reason: l.remarks?.trim() || null,
      });
    }
    for (const a of regs) {
      const reg = a.regularization as unknown as { status?: string; reason?: string | null; reviewedAt?: string | null; reviewComments?: string | null } | null;
      rows.push({
        type: 'REGULARIZATION', id: a.id, employee: a.employee.name, userId: a.employeeId, employeeId: a.employee.employeeId, profileImage: a.employee.profileImage ?? null,
        summary: 'Attendance regularization', date: a.date, endDate: null, requestedAt: a.updatedAt,
        decision: decisionOf(reg?.status ?? ''), status: String(reg?.status ?? '').toUpperCase(),
        decidedAt: reg?.reviewedAt ? new Date(reg.reviewedAt) : a.updatedAt,
        decisionComments: reg?.reviewComments?.trim() || null, reason: reg?.reason?.trim() || null,
      });
    }
    // A multi-day Work From Home request is several rows decided together: one item for all of them.
    const wfhSeen = new Map<string, typeof wfhRows>();
    for (const r of wfhRows) {
      const key = r.wfhRequestId ?? r.id;
      wfhSeen.set(key, [...(wfhSeen.get(key) ?? []), r]);
    }
    for (const [key, group] of wfhSeen) {
      const sorted = [...group].sort((x, y) => x.date.localeCompare(y.date));
      const first = sorted[0];
      rows.push({
        type: 'WFH', id: first.id, groupId: first.wfhRequestId ?? null, employee: first.employee.name, userId: first.employeeId, employeeId: first.employee.employeeId,
        profileImage: first.employee.profileImage ?? null, summary: sorted.length > 1 ? `Work From Home (${days(sorted.length)})` : 'Work From Home',
        date: first.date, endDate: sorted.length > 1 ? sorted[sorted.length - 1].date : null, requestedAt: first.updatedAt,
        decision: decisionOf(first.workArrangementStatus), status: first.workArrangementStatus,
        decidedAt: first.workArrangementReviewedAt ?? first.updatedAt, decisionComments: first.workArrangementReviewComments?.trim() || null,
        reason: first.workArrangementReason ?? null,
      });
      void key;
    }
    for (const o of overtime) {
      rows.push({
        type: 'OVERTIME', id: o.id, employee: o.employee.name, userId: o.employeeId, employeeId: o.employee.employeeId, profileImage: o.employee.profileImage ?? null,
        summary: `Overtime (${formatHours(o.hours)})`, date: o.date, endDate: null, requestedAt: o.createdAt,
        decision: decisionOf(o.status), status: o.status, decidedAt: o.updatedAt, decisionComments: o.decisionNote?.trim() || null,
      });
    }
    for (const c of compOffs) {
      rows.push({
        type: 'COMP_OFF', id: c.id, employee: c.employee.name, userId: c.employeeId, employeeId: c.employee.employeeId, profileImage: c.employee.profileImage ?? null,
        summary: `Comp-off (${days(c.daysEarned)})`, date: c.earnedForDate, endDate: null, requestedAt: c.createdAt,
        decision: decisionOf(c.status), status: c.status, decidedAt: c.approvedAt ?? c.updatedAt, decisionComments: null, reason: c.reason?.trim() || null,
      });
    }
    for (const r of reimbs) {
      rows.push({
        type: 'REIMBURSEMENT', id: r.id, employee: r.employee.name, userId: r.employeeId, employeeId: r.employee.employeeId, profileImage: r.employee.profileImage ?? null,
        summary: 'Expense claim', date: r.claimDate, endDate: null, requestedAt: r.createdAt,
        decision: decisionOf(r.status), status: r.status, decidedAt: r.updatedAt, decisionComments: r.reviewComments?.trim() || null,
      });
    }
    // Most recently decided first; the id breaks ties so a page never repeats or skips a row.
    rows.sort((a, b) => b.decidedAt.getTime() - a.decidedAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    return { ...slicePage(rows, page), total, ...page };
  }

  // The Work From Home rows of the waiting requests, newest request first: single days one row each, and a multi-day
  // request all of its rows together (so it is never cut in the middle). Reads `want` requests of each kind.
  private async wfhRowsForPending(
    where: Prisma.AttendanceWhereInput,
    include: { employee: { select: { name: true; employeeId: true } } },
    want: number,
  ) {
    const [singles, groups] = await Promise.all([
      this.scopedPrisma.attendance.findMany({
        where: { ...where, wfhRequestId: null },
        include,
        orderBy: { updatedAt: 'desc' },
        take: want,
      }),
      this.scopedPrisma.attendance.groupBy({
        by: ['wfhRequestId'],
        where: { ...where, wfhRequestId: { not: null } },
        _max: { updatedAt: true },
        orderBy: { _max: { updatedAt: 'desc' } },
        take: want,
      }),
    ]);
    const ids = groups.map((g) => g.wfhRequestId as string);
    const grouped = ids.length
      ? await this.scopedPrisma.attendance.findMany({
          where: { ...where, wfhRequestId: { in: ids } },
          include,
          orderBy: { updatedAt: 'desc' },
        })
      : [];
    return [...singles, ...grouped];
  }

  private async pendingItems(
    organizationId: string,
    employeeIds: string[] | null,
    includeHrQueues: boolean,
    viewer?: { id: string; role: Role },
    // `type`: only that kind of request, up to `limit` of them (default: all kinds mixed, the 10 newest). `page`: one
    // page of that list with a "more follow" flag instead of just the first `limit`.
    options?: { type?: string; limit?: number; page?: PageRequest },
  ) {
    const LIMIT = options?.limit ?? 10;
    // Rows read from each source: enough for the first LIMIT, or for the requested page plus one to know if more follow.
    const WANT = options?.page ? wanted(options.page) : LIMIT;
    const scope = this.pendingScope(organizationId, employeeIds);
    const where = this.pendingWhere(scope, viewer);
    await this.dropIneligibleOvertime(where, organizationId);
    const employeeSelect = { select: { name: true, employeeId: true, profileImage: true } } as const;
    const off = await disabledModulesOf(organizationId);
    const [leaves, regularizations, wfh, overtime, compOffs] =
      await Promise.all([
        gate(off, 'module.leave', async () => this.scopedPrisma.leave.findMany({
          where: where.leaves,
          include: {
            employee: employeeSelect,
            leaveType: { select: { name: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: WANT,
        }), [] as never),
        gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.findMany({
          where: where.regularizations,
          include: { employee: employeeSelect },
          orderBy: { updatedAt: 'desc' },
          take: WANT,
        }), [] as never),
        // A multi-day request is several rows shown as ONE item below, so the cap counts requests, not days.
        gate(off, 'module.attendance', async () => this.wfhRowsForPending(where.wfh, { employee: employeeSelect }, WANT), [] as never),
        gate(off, 'module.overtime', async () => this.scopedPrisma.overtimeRecord.findMany({
          where: where.overtime,
          include: { employee: employeeSelect },
          orderBy: { createdAt: 'desc' },
          take: WANT,
        }), [] as never),
        gate(off, 'module.feature_comp_off', async () => this.scopedPrisma.compOff.findMany({
          where: where.compOffs,
          include: { employee: employeeSelect },
          orderBy: { createdAt: 'desc' },
          take: WANT,
        }), [] as never),
      ]);
    const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
    const timeCtx = await resolveOrgTimeContext(
      this.scopedPrisma,
      organizationId,
    );
    const reimbursements = !off.has('module.loans_reimbursements')
      ? await this.scopedPrisma.reimbursement.findMany({
          where: where.reimbursements,
          include: { employee: employeeSelect },
          orderBy: { createdAt: 'desc' },
          take: WANT,
        })
      : [];
    const loans = includeHrQueues && !off.has('module.loans_reimbursements')
      ? await this.scopedPrisma.loan.findMany({
          where: where.loans,
          include: { employee: { select: { name: true, employeeId: true, profileImage: true, employmentStatus: true, employeeType: true } } },
          orderBy: { createdAt: 'desc' },
          take: WANT,
        })
      : [];
    const encashments = includeHrQueues && !off.has('module.leave')
      ? await this.scopedPrisma.leaveEncashment.findMany({
          where: where.encashments,
          include: { employee: employeeSelect },
          orderBy: { createdAt: 'desc' },
          take: WANT,
        })
      : [];
    const resignations = includeHrQueues && !off.has('module.offboarding')
      ? await this.scopedPrisma.resignation.findMany({
          // For one kind only, so the page is not filled by the other kind: a pending resignation, or an approved one
          // whose employee asked to withdraw it.
          where:
            options?.type === 'RESIGNATION'
              ? { ...where.resignations, OR: undefined, status: ResignationStatus.PENDING }
              : options?.type === 'RESIGNATION_WITHDRAWAL'
                ? {
                    ...where.resignations,
                    OR: undefined,
                    status: ResignationStatus.APPROVED,
                    withdrawalStatus: WithdrawalRequestStatus.REQUESTED,
                  }
                : where.resignations,
          include: { employee: employeeSelect },
          orderBy: { createdAt: 'desc' },
          take: WANT,
        })
      : [];
    const hrItems = [
      ...reimbursements.map((r) => ({
        type: 'REIMBURSEMENT' as const,
        id: r.id,
        employee: r.employee.name,
        employeeId: r.employee.employeeId,
        profileImage: r.employee.profileImage ?? null,
        summary: `Reimbursement (${r.amount})`,
        // What the employee wrote on the claim, with its category, so the approver can read it without opening the claim.
        reason: [r.category && r.category !== 'OTHER' ? `${r.category.charAt(0)}${r.category.slice(1).toLowerCase()}` : null, r.description?.trim() || null]
          .filter(Boolean)
          .join(' · ') || null,
        date: r.claimDate,
        endDate: null as string | null,
        requestedAt: r.createdAt,
      })),
      ...loans.map((l) => ({
        type: 'LOAN' as const,
        id: l.id,
        employee: l.employee.name,
        employeeId: l.employee.employeeId,
        profileImage: l.employee.profileImage ?? null,
        summary: `${l.loanType === 'ADVANCE' ? 'Advance' : 'Loan'} (${l.principal})`,
        // What the approver needs to set the repayment terms (the mobile sheet decides without opening the loan).
        loanType: l.loanType,
        principal: l.principal,
        tenureMonths: l.tenureMonths,
        reason: l.reason,
        // Which of "Confirmed" / "Permanent" the employee does not meet (null when both), for the approver to weigh.
        eligibilityNote: loanIneligibilityReason(l.employee),
        date: l.createdAt.toISOString().slice(0, 10),
        endDate: null as string | null,
        requestedAt: l.createdAt,
      })),
      ...encashments.map((e) => ({
        type: 'ENCASHMENT' as const,
        id: e.id,
        employee: e.employee.name,
        employeeId: e.employee.employeeId,
        profileImage: e.employee.profileImage ?? null,
        summary: `Leave encashment (${days(e.days)})`,
        date: e.createdAt.toISOString().slice(0, 10),
        endDate: null as string | null,
        requestedAt: e.createdAt,
      })),
      ...resignations.map((r) =>
        r.status === ResignationStatus.APPROVED
          ? {
              type: 'RESIGNATION_WITHDRAWAL' as const,
              id: r.id,
              employee: r.employee.name,
              employeeId: r.employee.employeeId,
              profileImage: r.employee.profileImage ?? null,
              summary: 'Withdrawal of approved resignation',
              reason: r.withdrawalReason?.trim() || null,
              date: (r.withdrawalRequestedAt ?? r.createdAt)
                .toISOString()
                .slice(0, 10),
              endDate: null as string | null,
              requestedAt: r.withdrawalRequestedAt ?? r.createdAt,
            }
          : {
              type: 'RESIGNATION' as const,
              id: r.id,
              employee: r.employee.name,
              employeeId: r.employee.employeeId,
              profileImage: r.employee.profileImage ?? null,
              summary: 'Resignation, last working day',
              reason: r.reason?.trim() || null,
              date: r.requestedLwd,
              endDate: null as string | null,
              requestedAt: r.createdAt,
            },
      ),
    ];
    const wfhLimited = await withWfhMonthLimit(this.scopedPrisma, organizationId, wfh);
    // Overtime: the day's punches and the most hours the approver may approve, so the app can show and edit them.
    const otFacts = await this.overtimeReviewFacts(organizationId, overtime);
    const items = [
      ...hrItems,
      ...leaves.map((l) => ({
        type: 'LEAVE' as const,
        id: l.id,
        employee: l.employee.name,
        employeeId: l.employee.employeeId,
        profileImage: l.employee.profileImage ?? null,
        // An approved leave in this list is a cancellation request: it is decided on its own endpoint.
        cancellation: l.status === LeaveStatus.APPROVED,
        cancelReason:
          l.status === LeaveStatus.APPROVED ? l.cancelRequestReason : null,
        summary: `${l.status === LeaveStatus.APPROVED ? 'Cancel request: ' : ''}${l.leaveType.name} (${days(l.totalDays)})`,
        date: l.startDate,
        endDate: l.endDate === l.startDate ? null : l.endDate,
        requestedAt:
          l.status === LeaveStatus.APPROVED
            ? (l.cancelRequestedAt ?? l.createdAt)
            : l.createdAt,
        // Set once the reporting manager has signed off level 1 of a two-level leave type; the request then waits
        // for HR/Admin's final decision, so the list can say so instead of offering the manager Approve again.
        levelOneApprovedAt: l.level1ApprovedAt,
        // What the reviewer needs to see the employee's balance for this leave type (GET /leaves/balance?employeeId=): the person's
        // user id, the leave type and the days asked for (employeeId above is the employee code).
        employeeUserId: l.employeeId,
        leaveTypeId: l.leaveTypeId,
        totalDays: l.totalDays,
        // The employee's remarks on the leave (a cancellation shows its own reason instead).
        reason: l.status === LeaveStatus.APPROVED ? null : l.remarks?.trim() || null,
        // The supporting document the employee attached, as a signed short-lived link, so the approver can open it.
        attachmentUrl: l.attachmentUrl
          ? `/files/${signFileToken(organizationId, l.attachmentUrl)}`
          : null,
        attachmentFileName: l.attachmentUrl
          ? (l.attachmentUrl.split('/').pop() ?? null)
          : null,
      })),
      ...regularizations.map((a) => {
        // What was actually punched and what is being asked for, in the organization's own clock, so the reviewer sees
        // both without opening the request (the Approvals dialog and the mobile card both show this line).
        const reg = a.regularization as unknown as {
          requestedInTime?: string | null;
          requestedOutTime?: string | null;
          reason?: string | null;
          evidenceUrl?: string | null;
        } | null;
        const clock = (v: Date | string | null | undefined, none: string) =>
          v
            ? formatTimeInZone(
                new Date(v),
                timeCtx.timezone,
                timeCtx.timeFormat,
              )
            : none;
        const actual =
          a.inTime || a.outTime
            ? `${clock(a.inTime, 'no check-in')} - ${clock(a.outTime, 'no check-out')}`
            : 'no punch';
        const asked = `${clock(reg?.requestedInTime, '-')} - ${clock(reg?.requestedOutTime, '-')}`;
        return {
          type: 'REGULARIZATION' as const,
          id: a.id,
          employee: a.employee.name,
          employeeId: a.employee.employeeId,
          profileImage: a.employee.profileImage ?? null,
          summary: `Attendance regularization (actual ${actual}; requested ${asked})`,
          date: a.date,
          endDate: null,
          requestedAt: a.updatedAt,
          // Why the employee asked for the correction: the approver needs it to decide.
          reason: reg?.reason?.trim() || null,
          // Two approvals (attendance rules): the manager has approved, HR / Admin give the final decision.
          levelOneApprovedAt: (reg as { levelOneApprovedAt?: string | null } | null)?.levelOneApprovedAt ?? null,
          // The supporting document, as a signed short-lived link (the stored value is a bare key that serves nothing).
          evidenceUrl: reg?.evidenceUrl
            ? `/files/${signFileToken(organizationId, reg.evidenceUrl)}`
            : null,
          evidenceFileName: reg?.evidenceUrl
            ? (reg.evidenceUrl.split('/').pop() ?? null)
            : null,
        };
      }),
      ...this.groupWfhRows(wfhLimited).map((g) => ({
        type: 'WFH' as const,
        // Past the company's monthly WFH limit: the approver is told (advice; the request can still be approved).
        wfhLimitNote: wfhLimitNote(g.rows),
        // A multi-day request is decided as one, through its request id (groupId); a single day by its row id.
        id: g.rows[0].id,
        groupId: g.requestId,
        employee: g.rows[0].employee.name,
        employeeId: g.rows[0].employee.employeeId,
        summary:
          g.rows.length > 1
            ? `Work From Home (${days(g.rows.length)})`
            : 'Work From Home',
        date: g.rows[0].date,
        endDate: g.rows.length > 1 ? g.rows[g.rows.length - 1].date : null,
        requestedAt: g.rows[0].updatedAt,
        // The employee's reason; every day of a multi-day request carries the same one.
        reason: g.rows[0].workArrangementReason ?? null,
      })),
      ...overtime.map((o) => ({
        type: 'OVERTIME' as const,
        id: o.id,
        employee: o.employee.name,
        employeeId: o.employee.employeeId,
        profileImage: o.employee.profileImage ?? null,
        summary: `Overtime (${formatHours(o.hours)})`,
        date: o.date,
        endDate: null,
        requestedAt: o.createdAt,
        // Weekend / holiday work is compensated by the approver's choice, so the app needs these to offer it.
        overtimeType: o.type,
        employeeUserId: o.employeeId,
        hours: o.hours,
        punchIn: otFacts.get(o.id)?.punchIn ?? null,
        punchOut: otFacts.get(o.id)?.punchOut ?? null,
        approverMaxHours: otFacts.get(o.id)?.approverMaxHours ?? null,
      })),
      ...compOffs.map((c) => ({
        type: 'COMP_OFF' as const,
        id: c.id,
        employee: c.employee.name,
        employeeId: c.employee.employeeId,
        profileImage: c.employee.profileImage ?? null,
        summary: `Comp-off (${days(c.daysEarned)})`,
        date: c.earnedForDate,
        endDate: null,
        requestedAt: c.createdAt,
        reason: c.reason?.trim() || null,
      })),
    ];
    // Newest first: the latest request is on top. With more than LIMIT waiting the list is the LIMIT newest (each
    // type was also read newest first), and the counts beside it come from pending-counts, so nothing is hidden
    // silently.
    // Requests of a module the Super Admin switched off for this company are not shown.
    const sorted = items
      .filter((i) => !off.has(REQUEST_TYPE_MODULE[i.type] ?? ''))
      .filter((i) => !options?.type || i.type === options.type)
      .sort((a, b) => b.requestedAt.getTime() - a.requestedAt.getTime());
    if (options?.page) {
      return { ...slicePage(sorted, options.page), ...options.page };
    }
    return sorted.slice(0, LIMIT);
  }

  // Working days = every date of the month that is neither one of the employee's weekly offs (department schedule,
  // else the org default) nor a holiday that applies to them, and not before their joining date.
  private async workingDaysThisMonth(
    employeeId: string,
    organizationId: string,
    monthPrefix: string,
    today: string,
  ): Promise<{
    total: number;
    elapsed: number;
    holidayDays: string[];
    weeklyOffDays: string[];
  }> {
    const [employee, org] = await Promise.all([
      this.scopedPrisma.user.findFirst({
        where: { id: employeeId, organizationId },
        include: { department: true },
      }),
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { attendancePayrollPrefs: true },
      }),
    ]);
    const [year, month] = monthPrefix.split('-').map(Number);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const dates = enumerateDateStrings(
      `${monthPrefix}-01`,
      `${monthPrefix}-${String(lastDay).padStart(2, '0')}`,
    );
    const holidays = await this.scopedPrisma.holiday.findMany({
      where: {
        organizationId,
        AND: [holidayInEffect],
        date: { startsWith: monthPrefix },
        OR: employee?.departmentId
          ? [{ departmentId: null }, { departmentId: employee.departmentId }]
          : [{ departmentId: null }],
      },
      select: { date: true },
    });
    const holidayDates = new Set(holidays.map((h) => h.date));
    const shiftConfig = resolveShiftConfigFor(
      employee?.department,
      employee,
      (org?.attendancePayrollPrefs ??
        null) as OrganizationAttendancePrefs | null,
    );
    const joined = employee?.joiningDate?.toISOString().slice(0, 10) ?? '';
    const exit = employee?.exitDate ?? null;
    const inService = dates.filter((d) => d >= joined && (!exit || d <= exit));
    const working = inService.filter(
      (d) => !holidayDates.has(d) && !isWeeklyOff(d, shiftConfig.weeklyOffs),
    );
    return {
      total: working.length,
      elapsed: working.filter((d) => d <= today).length,
      // The days the calendar makes non-working for this person, up to and including today (a holiday wins over a
      // weekly off): what the attendance card lists as "Holiday" and "Weekly Off".
      holidayDays: inService.filter((d) => d <= today && holidayDates.has(d)),
      weeklyOffDays: inService.filter(
        (d) =>
          d <= today &&
          !holidayDates.has(d) &&
          isWeeklyOff(d, shiftConfig.weeklyOffs),
      ),
    };
  }

  // 11.3 Employee Dashboard: attendance summary, leave balance, payroll
  // snapshot, upcoming holidays.
  async employeeDashboard(actor: Actor, organizationId: string) {
    const today = todayInOrgTz(await this.getOrgTimezone(organizationId));
    const now = new Date(`${today}T00:00:00`);
    const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const settings =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const currentFinancialYear = getFinancialYear(
      now.getMonth() + 1,
      now.getFullYear(),
      settings.financialYearStartMonth,
    );

    const off = await disabledModulesOf(organizationId);
    const [
      attendanceThisMonth,
      latestPayroll,
      upcomingHolidays,
      leaveBalances,
      compOffAvailable,
      pendingLeaveCount,
      pendingReimbursementCount,
      pendingLoanCount,
      pendingRegularizationCount,
      _incompleteAttendanceCount,
      pendingCompOffCount,
      recentReimbursements,
      reimbursementPending,
      activeLoan,
      taxDeclaration,
    ] = await Promise.all([
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.findMany({
        where: {
          organizationId,
          employeeId: actor.id,
          date: { startsWith: monthPrefix },
        },
      }), []),
      gate(off, 'module.payroll', async () => this.scopedPrisma.payrollRun.findFirst({
        where: {
          organizationId,
          employeeId: actor.id,
          // Final payslips only: an approved one can still change (see EMPLOYEE_VISIBLE_STATUSES in payroll.service.ts).
          status: { in: [PayrollRunStatus.LOCKED, PayrollRunStatus.PAID] },
          publishedAt: { not: null },
          // The monthly salary: an arrears / off-cycle payment or the final settlement of the same month is not it, and
          // would otherwise be picked arbitrarily when the months tie.
          isFinalSettlement: false,
          runSequence: 0,
        },
        orderBy: [{ year: 'desc' }, { month: 'desc' }],
      }), null),
      this.scopedPrisma.holiday.findMany({
        where: {
          organizationId,
          isActive: true,
          date: { gte: today },
          // Same department-scoping HolidaysService.findAll applies — an
          // employee's own dashboard must not surface another
          // department's department-specific holidays alongside org-wide
          // (departmentId: null) ones.
          OR: actor.departmentId
            ? [{ departmentId: null }, { departmentId: actor.departmentId }]
            : [{ departmentId: null }],
        },
        orderBy: { date: 'asc' },
        take: 5,
      }),
      gate(off, 'module.leave', async () => this.scopedPrisma.leaveBalance.findMany({
        where: {
          organizationId,
          employeeId: actor.id,
          year: await this.currentLeaveYearKey(organizationId),
        },
        include: {
          leaveType: {
            select: {
              name: true,
              code: true,
              color: true,
              countInTotalBalance: true,
            },
          },
        },
      }), []),
      gate(off, 'module.leave', async () => this.compOffService.available(actor.id, organizationId), 0),
      gate(off, 'module.leave', async () => this.scopedPrisma.leave.count({
        where: {
          organizationId,
          employeeId: actor.id,
          status: LeaveStatus.PENDING,
        },
      }), 0),
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.reimbursement.count({
        where: {
          organizationId,
          employeeId: actor.id,
          status: ReimbursementStatus.PENDING,
        },
      }), 0),
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.loan.count({
        where: {
          organizationId,
          employeeId: actor.id,
          status: LoanStatus.PENDING,
        },
      }), 0),
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          employeeId: actor.id,
          regularization: { path: ['status'], equals: 'pending' },
        },
      }), 0),
      // Days this month that still need a regularization request submitted
      // (not counted via the `regularization` JSON above — that only
      // tracks requests already made) — this is the "you need to act"
      // nudge, surfaced separately from the "waiting on HR" count.
      Promise.resolve(0), // worked out below from this month's rows, leaving out days already sent for regularization
      gate(off, 'module.feature_comp_off', async () => this.scopedPrisma.compOff.count({
        where: {
          organizationId,
          employeeId: actor.id,
          status: CompOffStatus.PENDING,
        },
      }), 0),
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.reimbursement.findMany({
        where: { organizationId, employeeId: actor.id },
        orderBy: { claimDate: 'desc' },
        take: 5,
      }), []),
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.reimbursement.aggregate({
        where: {
          organizationId,
          employeeId: actor.id,
          status: ReimbursementStatus.PENDING,
        },
        _sum: { amount: true },
        _count: true,
      }), { _sum: { amount: 0 }, _count: 0 }),
      gate(off, 'module.loans_reimbursements', async () => this.scopedPrisma.loan.findFirst({
        where: {
          organizationId,
          employeeId: actor.id,
          status: LoanStatus.ACTIVE,
        },
        orderBy: { createdAt: 'desc' },
      }), null),
      gate(off, 'module.statutory', async () => this.scopedPrisma.employeeTaxDeclaration.findFirst({
        where: {
          organizationId,
          employeeId: actor.id,
          financialYear: currentFinancialYear,
        },
      }), null),
    ]);

    // Incomplete days still needing a request: the ones with a regularization already waiting are not asked for again.
    const incompleteNeedingRequest = attendanceThisMonth.filter(
      (r) =>
        r.status === AttendanceStatus.INCOMPLETE &&
        (r.regularization as { status?: string } | null)?.status !== 'pending',
    ).length;
    const summary: Record<string, number> = {
      PRESENT: 0,
      HALF_DAY: 0,
      ABSENT: 0,
      ON_LEAVE: 0,
      HOLIDAY: 0,
      WEEKLY_OFF: 0,
      INCOMPLETE: 0,
    };
    // The calendar's holidays and weekly offs up to today are listed whether or not a row has been written for them yet
    // (the nightly job writes them after the day), except where the person actually worked or took leave that day.
    const calendar = await gate(
      off,
      'module.attendance',
      async () =>
        this.workingDaysThisMonth(actor.id, organizationId, monthPrefix, today),
      { total: 0, elapsed: 0, holidayDays: [], weeklyOffDays: [] },
    );
    const offKind = new Map<string, AttendanceStatus>([
      ...calendar.weeklyOffDays.map((d) => [d, AttendanceStatus.WEEKLY_OFF] as const),
      ...calendar.holidayDays.map((d) => [d, AttendanceStatus.HOLIDAY] as const),
    ]);
    for (const row of attendanceThisMonth) {
      const calendarOff = offKind.get(row.date);
      if (
        calendarOff &&
        (row.status === AttendanceStatus.ABSENT ||
          row.status === AttendanceStatus.WEEKLY_OFF ||
          row.status === AttendanceStatus.HOLIDAY)
      ) {
        // Counted below, once, as the calendar's own kind of off day.
        offKind.set(row.date, calendarOff);
        continue;
      }
      if (calendarOff) offKind.delete(row.date); // worked / on leave that day: it is that, not an off day
      // "This month so far": a row dated after today is something planned - an approved Work From Home day (kept as an
      // empty ABSENT row until it happens), approved leave still to come - not attendance yet. It is counted on the day
      // it arrives, not before, so it neither reads as Absent nor as On Leave ahead of time.
      if (row.date > today) continue;
      summary[row.status] = (summary[row.status] ?? 0) + 1;
    }
    for (const kind of offKind.values()) summary[kind] = (summary[kind] ?? 0) + 1;

    // Work From Home this month. It is where the day was worked, not a status of its own (a day worked from home is
    // still Present above), so it is counted separately: approved days so far, approved days still to come, and
    // requests waiting for a decision.
    const wfhThisMonth = { approved: 0, upcoming: 0, pending: 0 };
    for (const row of attendanceThisMonth) {
      if (row.workArrangement !== WorkArrangement.WFH) continue;
      // A day that is a full day of leave is not worked from home (it is counted as On Leave above), so it is not a
      // Work From Home day here either - an approval older than the leave must not show up as one.
      if (row.status === AttendanceStatus.ON_LEAVE) continue;
      // Nor is a day the person was absent: one HR marked, or a past one. Today and later are still to be worked.
      if (row.status === AttendanceStatus.ABSENT && (row.absentReason || row.date < today)) continue;
      if (row.workArrangementStatus === WfhApprovalStatus.PENDING) {
        wfhThisMonth.pending += 1;
      } else if (row.workArrangementStatus === WfhApprovalStatus.APPROVED) {
        if (row.date > today) wfhThisMonth.upcoming += 1;
        else wfhThisMonth.approved += 1;
      }
    }

    // Today: the shift, the punches and the hours so far; this month's overtime (null when overtime is off).
    const me = await this.scopedPrisma.user.findFirst({ where: { id: actor.id, organizationId }, include: { department: true } });
    const [todayRow, shiftRules, myOvertime] = await Promise.all([
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.findFirst({
        where: { organizationId, employeeId: actor.id, date: today },
        select: { status: true, inTime: true, outTime: true, isLate: true, workArrangement: true },
      }), null),
      this.scopedPrisma.shiftRule.findMany({ where: { organizationId, isActive: true } }),
      this.overtimeMonth(organizationId, monthPrefix, [actor.id], actor.id),
    ]);
    const shiftDept = me ? shiftDepartmentFor(me.department, me, shiftRules) : null;
    const todayCard = off.has('module.attendance') ? null : {
      date: today,
      shift: shiftDept ? { name: (shiftDept as { shiftRuleName?: string | null }).shiftRuleName ?? shiftDept.name ?? null, start: shiftDept.shiftStartTime, end: shiftDept.shiftEndTime } : null,
      status: todayRow?.status ?? null,
      inTime: todayRow?.inTime ?? null,
      outTime: todayRow?.outTime ?? null,
      isLate: todayRow?.isLate ?? false,
      workArrangement: todayRow?.workArrangement ?? null,
    };

    return {
      today: todayCard,
      myOvertime,
      attendanceSummary: summary,
      wfhThisMonth,
      // Working days in this month for the employee's own schedule (weekly offs + holidays excluded), and how many
      // of them have passed — the "x / working days" figure on the attendance card.
      attendanceWorkingDays: { total: calendar.total, elapsed: calendar.elapsed },
      leaveBalances,
      compOffAvailable,
      payrollSnapshot: latestPayroll,
      upcomingHolidays,
      // "What am I still waiting on" — rolled up across every module an
      // employee can submit a request through, so the dashboard answers
      // that without a trip to five separate pages.
      pendingRequests: {
        leave: pendingLeaveCount,
        reimbursement: pendingReimbursementCount,
        loan: pendingLoanCount,
        regularization: pendingRegularizationCount,
        compOff: pendingCompOffCount,
      },
      // Days this month marked Incomplete (punch-out missing) that the
      // employee hasn't yet requested regularization for — drives the
      // "N day(s) need your attention" dashboard nudge.
      incompleteAttendanceCount: incompleteNeedingRequest,
      reimbursements: {
        recent: recentReimbursements,
        pendingCount: reimbursementPending._count,
        pendingAmount: reimbursementPending._sum.amount ?? 0,
      },
      activeLoan,
      taxDeclaration: {
        financialYear: currentFinancialYear,
        status: taxDeclaration?.status ?? null,
      },
    };
  }

  // 11.4 Executive Dashboard: company-wide headcount trend, upcoming
  // birthdays, and upcoming work anniversaries. Admin/HR only, distinct
  // from the operational HR dashboard (today/this-month focused vs.
  // trend/company-health focused).
  //
  // Headcount "leavers" are sourced from completed OffboardingCases instead of an EMPLOYEE_DEACTIVATED audit-log action
  // (the original release's source) — a dedicated event, not an inferred one. A leaver is counted in the month of
  // their LAST WORKING DAY, not the day the exit was marked complete in the portal (which can be weeks later). This deliberately does NOT
  // attempt to reconstruct exact historical total headcount for each past
  // month — it reports joiners, leavers, and net change per month, which
  // is honest given what's actually recorded, plus the current live
  // headcount, total joiners/leavers, and an attrition rate as reference
  // figures (all straight from computeHeadcountTrend below, shared with
  // the Reports module's headcount-trend/attrition reports — one DB
  // round-trip, reused everywhere headcount trend numbers are needed).
  //
  // Birthdays read personalData.dateOfBirth (added in the Employee
  // rich-profile batch, after this method was first written — an employee
  // with no dateOfBirth set just never appears in the widget, same as an
  // employee with no personalData at all).
  async computeHeadcountTrend(months: number, organizationId: string) {
    // "Now" is the organisation's calendar day, not the server clock. Joining dates are calendar dates stored at UTC
    // midnight, so they are bucketed by their UTC fields; a last working day is a plain YYYY-MM-DD calendar date.
    const today = await this.orgNow(organizationId);
    const windowStart = new Date(
      Date.UTC(today.getFullYear(), today.getMonth() - (months - 1), 1),
    );
    const windowStartDateStr = windowStart.toISOString().slice(0, 10);
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

    // Someone whose account was switched off without a completed exit (an onboarding cancelled, a duplicate, a test
    // account) never worked here as far as headcount goes: counting them as a joiner with no matching leaver left the
    // figures unable to add up (15 joiners, 0 leavers, but 6 active). Only people who are active, or who left through
    // a completed exit, count on either side.
    const exited = await this.scopedPrisma.offboardingCase.findMany({
      where: { organizationId, status: OffboardingStatus.COMPLETED },
      select: { employeeId: true },
    });
    const countedPeople = {
      OR: [{ isActive: true }, { id: { in: exited.map((e) => e.employeeId) } }],
    };

    const [
      joiners,
      leavers,
      currentActiveHeadcount,
      joinedBeforeWindow,
      leftBeforeWindow,
    ] = await Promise.all([
      this.scopedPrisma.user.findMany({
        // Someone whose joining date is still ahead has not joined yet, so is neither a joiner nor in the headcount (the HR Overview counts the same way).
        where: { organizationId, joiningDate: { gte: windowStart, lte: new Date(`${todayStr}T23:59:59.999Z`) }, ...countedPeople },
        select: { joiningDate: true },
      }),
      this.scopedPrisma.offboardingCase.findMany({
        where: {
          organizationId,
          status: OffboardingStatus.COMPLETED,
          lastWorkingDay: { gte: windowStartDateStr },
        },
        select: { lastWorkingDay: true },
      }),
      this.scopedPrisma.user.count({
        where: { organizationId, isActive: true, ...employedOnWhere(todayStr) },
      }),
      this.scopedPrisma.user.count({
        where: { organizationId, joiningDate: { lt: windowStart }, ...countedPeople },
      }),
      this.scopedPrisma.offboardingCase.count({
        where: {
          organizationId,
          status: OffboardingStatus.COMPLETED,
          lastWorkingDay: { lt: windowStartDateStr },
        },
      }),
    ]);

    const joinersByKey = new Map<string, number>();
    for (const j of joiners) {
      const key = `${j.joiningDate.getUTCFullYear()}-${j.joiningDate.getUTCMonth() + 1}`;
      joinersByKey.set(key, (joinersByKey.get(key) ?? 0) + 1);
    }
    const leaversByKey = leaversByMonth(leavers.map((l) => l.lastWorkingDay));

    const rows: {
      year: number;
      month: number;
      label: string;
      joiners: number;
      leavers: number;
      net: number;
    }[] = [];
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${d.getMonth() + 1}`;
      const j = joinersByKey.get(key) ?? 0;
      const l = leaversByKey.get(key) ?? 0;
      rows.push({
        year: d.getFullYear(),
        month: d.getMonth() + 1,
        label: `${MONTH_LABELS[d.getMonth()]} ${d.getFullYear()}`,
        joiners: j,
        leavers: l,
        net: j - l,
      });
    }

    const totalJoiners = rows.reduce((s, r) => s + r.joiners, 0);
    const totalLeavers = rows.reduce((s, r) => s + r.leavers, 0);
    // Average-headcount-based attrition rate over the window: leavers
    // divided by the average of (current headcount) and (headcount at
    // window start).
    //
    // Headcount at window start is queried directly (employees who joined
    // before the window, minus those already offboarded before the
    // window) rather than back-solved as `current - (joiners - leavers)`.
    // The back-solved version breaks down for any organization younger
    // than the trend window (very common — new/demo/QA orgs, or any
    // startup under a year old): once joiners-in-window minus
    // leavers-in-window reaches or exceeds current headcount, the
    // back-solved start clamps to 0, which collapses avgHeadcount to
    // roughly half of current headcount and inflates the attrition rate
    // to well above what any standard formula would produce — e.g. 9
    // active / 12 joiners / 3 leavers over 12mo back-solved to 66.7%
    // instead of a sane figure.
    const startHeadcount = Math.max(0, joinedBeforeWindow - leftBeforeWindow);
    const avgHeadcount = (currentActiveHeadcount + startHeadcount) / 2;
    const attritionRatePercent =
      avgHeadcount > 0
        ? Math.round((totalLeavers / avgHeadcount) * 1000) / 10
        : 0;

    return {
      rows,
      currentActiveHeadcount,
      totalJoiners,
      totalLeavers,
      attritionRatePercent,
    };
  }

  // What the HR Overview adds beyond the original snapshot: the workforce strip, today's late / WFH counts, the extra
  // pending chips (probation confirmations, documents to verify), a one-card payroll overview, the next week's
  // events, and the alert rows (shown only when non-zero). Every number is a count over data that already exists.
  private async hrOverviewExtras(args: {
    organizationId: string;
    today: string;
    off: Set<string>;
    onBooksToday: Prisma.UserWhereInput;
    totalEmployees: number;
    payrollMonth: { month: number; year: number };
    statutoryOn: { pf: boolean; esi: boolean; pt: boolean; lwf: boolean };
  }) {
    const { organizationId, today, off, onBooksToday, totalEmployees } = args;
    const { month, year } = args.payrollMonth;
    const probationStatuses = [
      EmploymentStatus.PROBATION,
      EmploymentStatus.EXTENDED_PROBATION,
    ];
    const addDays = (dateStr: string, days: number) => {
      const d = new Date(`${dateStr}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };
    const in7 = addDays(today, 7);

    const [
      onRecord,
      onProbation,
      onNotice,
      lateToday,
      earlyOutToday,
      wfhToday,
      halfDayToday,
      probationDue,
      probationEnds,
      documentsToVerify,
      milestones,
      payrollRuns,
      missingDocuments,
    ] = await Promise.all([
      this.scopedPrisma.user.count({ where: { organizationId } }),
      this.scopedPrisma.user.count({
        where: {
          organizationId,
          ...onBooksToday,
          employmentStatus: { in: probationStatuses },
        },
      }),
      this.scopedPrisma.user.count({
        where: {
          organizationId,
          ...onBooksToday,
          employmentStatus: EmploymentStatus.NOTICE_PERIOD,
        },
      }),
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          date: today,
          isLate: true,
          employee: onBooksToday,
          status: { in: [AttendanceStatus.PRESENT, AttendanceStatus.HALF_DAY] },
        },
      }), 0),
      // Left before the shift ended (beyond the early-out threshold), among those who worked today.
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          date: today,
          isEarlyOut: true,
          employee: onBooksToday,
          status: { in: [AttendanceStatus.PRESENT, AttendanceStatus.HALF_DAY] },
        },
      }), 0),
      // Working from home today: an approved (or admin-set) WFH day, not one still waiting or turned down.
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          date: today,
          workArrangement: WorkArrangement.WFH,
          workArrangementStatus: {
            notIn: [WfhApprovalStatus.PENDING, WfhApprovalStatus.REJECTED],
          },
          employee: onBooksToday,
        },
      }), 0),
      gate(off, 'module.attendance', async () => this.scopedPrisma.attendance.count({
        where: {
          organizationId,
          date: today,
          employee: onBooksToday,
          status: AttendanceStatus.HALF_DAY,
        },
      }), 0),
      // On probation with the end date within the coming week or already past: confirmation is due.
      this.scopedPrisma.user.count({
        where: {
          organizationId,
          ...onBooksToday,
          employmentStatus: { in: probationStatuses },
          probationEndDate: { not: null, lte: in7 },
        },
      }),
      this.scopedPrisma.user.findMany({
        where: {
          organizationId,
          ...onBooksToday,
          employmentStatus: { in: probationStatuses },
          probationEndDate: { gte: today, lte: in7 },
        },
        select: { id: true, name: true, employeeId: true, profileImage: true, probationEndDate: true },
        orderBy: { probationEndDate: 'asc' },
        take: 10,
      }),
      this.scopedPrisma.employeeDocument.count({
        where: {
          organizationId,
          category: EmployeeDocumentCategory.DOCUMENT,
          status: EmployeeDocumentStatus.PENDING,
          employee: onBooksToday,
        },
      }),
      this.peopleMilestones(organizationId, 7),
      gate(off, 'module.payroll', async () => this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId,
          month,
          year,
          isFinalSettlement: false,
          runSequence: 0,
        },
        select: { status: true },
      }), []),
      this.countEmployeesMissingMandatoryDocuments(organizationId, onBooksToday),
    ]);

    // People about to be paid without what payroll needs: bank account number / IFSC, and PAN for the tax deducted.
    const payPeople = off.has('module.payroll') ? [] : await this.scopedPrisma.user.findMany({
      where: { organizationId, ...onBooksToday },
      select: { personalData: true },
    });
    const has = (pd: unknown, key: string) => typeof (pd as Record<string, unknown> | null)?.[key] === 'string' && String((pd as Record<string, unknown>)[key]).trim() !== '';
    const missingPayDetails = off.has('module.payroll') ? null : {
      bank: payPeople.filter((u) => !has(u.personalData, 'bankAccountNo') || !has(u.personalData, 'bankIFSC')).length,
      pan: payPeople.filter((u) => !has(u.personalData, 'panNumber')).length,
    };
    const overtimeThisMonth = await this.overtimeMonth(organizationId, today.slice(0, 7), null, null);

    // Payroll: the month's stage is the least advanced run (the month isn't done until every run is).
    const STAGE: PayrollRunStatus[] = [
      PayrollRunStatus.DRAFT,
      PayrollRunStatus.CALCULATED,
      PayrollRunStatus.VERIFIED,
      PayrollRunStatus.APPROVED,
      PayrollRunStatus.LOCKED,
      PayrollRunStatus.PAID,
    ];
    const processedStatuses = STAGE.slice(1);
    const payslipStatuses: PayrollRunStatus[] = [
      PayrollRunStatus.APPROVED,
      PayrollRunStatus.LOCKED,
      PayrollRunStatus.PAID,
    ];
    const processed = payrollRuns.filter((r) =>
      processedStatuses.includes(r.status),
    ).length;
    const payrollOverview = off.has('module.payroll')
      ? null
      : {
          label: `${MONTH_LABELS[month - 1]} ${year}`,
          // NOT_STARTED when no run exists yet; otherwise the least advanced stage across the month's runs.
          status:
            payrollRuns.length === 0
              ? 'NOT_STARTED'
              : STAGE[Math.min(...payrollRuns.map((r) => STAGE.indexOf(r.status)))],
          processed,
          pending: Math.max(0, totalEmployees - processed),
          payslipsGenerated: payrollRuns.filter((r) =>
            payslipStatuses.includes(r.status),
          ).length,
          totalEmployees,
        };

    const compliance = off.has('module.payroll')
      ? []
      : await this.complianceReminders({
          organizationId,
          today,
          statutoryOn: args.statutoryOn,
        });

    return {
      workforce: { active: totalEmployees, onRecord, onProbation, onNotice },
      todayExtra: { lateToday, earlyOutToday, wfhToday, halfDayToday },
      pendingExtra: {
        probationConfirmationsDue: probationDue,
        documentsToVerify,
      },
      payrollOverview,
      upcoming: {
        birthdays: milestones.upcomingBirthdays.slice(0, 10),
        anniversaries: milestones.upcomingAnniversaries.slice(0, 10),
        probationEnds: probationEnds.map((u) => ({
          id: u.id,
          name: u.name,
          employeeId: u.employeeId,
          profileImage: u.profileImage,
          date: u.probationEndDate,
        })),
      },
      alerts: { missingDocuments, compliance, missingPayDetails },
      overtimeThisMonth,
    };
  }

  // Employees on the books who have not uploaded every mandatory document the organisation requires (a rejected upload
  // does not count as uploaded).
  private async countEmployeesMissingMandatoryDocuments(
    organizationId: string,
    onBooksToday: Prisma.UserWhereInput,
  ): Promise<number> {
    const requirements = await this.scopedPrisma.documentRequirement.findMany({
      where: { organizationId, isActive: true, isMandatory: true },
      select: { name: true },
    });
    if (requirements.length === 0) return 0;
    const [employees, docs] = await Promise.all([
      this.scopedPrisma.user.findMany({
        where: { organizationId, ...onBooksToday },
        select: { id: true },
      }),
      this.scopedPrisma.employeeDocument.findMany({
        where: {
          organizationId,
          category: EmployeeDocumentCategory.DOCUMENT,
          status: { not: EmployeeDocumentStatus.REJECTED },
        },
        select: { employeeId: true, docType: true },
      }),
    ]);
    const have = new Map<string, Set<string>>();
    for (const d of docs) {
      const set = have.get(d.employeeId) ?? new Set<string>();
      set.add(d.docType);
      have.set(d.employeeId, set);
    }
    return employees.filter((e) => {
      const got = have.get(e.id);
      return requirements.some((r) => !got?.has(r.name));
    }).length;
  }

  // Filing reminders from the standard monthly calendar (TDS challan by the 7th, PF and ESI by the 15th, for the month
  // before). A reminder only - there is no filing tracker, except that a TDS challan recorded for the month clears its
  // reminder. Only shown for a month that actually had final payroll, and for PF / ESI only when they are enabled.
  private async complianceReminders(args: {
    organizationId: string;
    today: string;
    statutoryOn: { pf: boolean; esi: boolean; pt: boolean; lwf: boolean };
  }) {
    const { organizationId, today, statutoryOn } = args;
    const [y, m, d] = today.split('-').map(Number);
    const prevMonth = m === 1 ? 12 : m - 1;
    const prevYear = m === 1 ? y - 1 : y;
    const prevRuns = await this.scopedPrisma.payrollRun.count({
      where: {
        organizationId,
        month: prevMonth,
        year: prevYear,
        isFinalSettlement: false,
        runSequence: 0,
        status: { in: EXPORTABLE_RUN_STATUSES },
      },
    });
    if (prevRuns === 0) return [];
    const period = `${MONTH_LABELS[prevMonth - 1]} ${prevYear}`;
    const dueDate = (day: number) =>
      `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const out: {
      key: string;
      label: string;
      period: string;
      dueDate: string;
      daysAway: number;
    }[] = [];

    // Each company deposits under its own TAN: the reminder stays until every company that ran payroll has a challan recorded.
    const runCompanies = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        month: prevMonth,
        year: prevYear,
        isFinalSettlement: false,
        runSequence: 0,
        status: { in: EXPORTABLE_RUN_STATUSES },
      },
      select: { brandId: true },
      distinct: ['brandId'],
    });
    const challanCompanies = new Set(
      (
        await this.scopedPrisma.tdsChallan.findMany({
          where: { organizationId, month: prevMonth, year: prevYear },
          select: { brandId: true },
        })
      ).map((c) => c.brandId),
    );
    const challanMissing = runCompanies.some(
      (r) => !challanCompanies.has(r.brandId),
    );
    // TDS: due by the 7th (March's deposit, paid in April, by 30 April). Shown from the 1st; once past, it stays (as overdue)
    // until the challan is recorded.
    if (challanMissing) {
      const tdsDay = m === 4 ? 30 : 7;
      out.push({
        key: 'TDS',
        label: 'TDS challan',
        period,
        dueDate: dueDate(tdsDay),
        daysAway: tdsDay - d,
      });
    }
    // PF / ESI: due by the 15th. Shown for the week before it, and on the day.
    const dueSoon = 15 - d;
    if (dueSoon >= 0 && dueSoon <= 7) {
      if (statutoryOn.pf) {
        out.push({ key: 'PF', label: 'PF contribution', period, dueDate: dueDate(15), daysAway: dueSoon });
      }
      if (statutoryOn.esi) {
        out.push({ key: 'ESI', label: 'ESI contribution', period, dueDate: dueDate(15), daysAway: dueSoon });
      }
    }
    return out.sort((a, b) => a.daysAway - b.daysAway);
  }

  // The next `windowDays` of birthdays and work anniversaries, nearest first. Shared by the Executive Summary (30 days) and
  // the HR Overview's Upcoming card (7 days).
  private async peopleMilestones(organizationId: string, windowDays: number) {
    const today = await this.orgNow(organizationId);
    const todayStr = todayInOrgTz(await this.getOrgTimezone(organizationId));

    // Joined on or before today, whatever the time on the stored joining date (see employedOnWhere).
    // Birthdays only need the date of birth, which is stored as plain text inside personalData. Reading the whole
    // personalData would decrypt every employee's PAN / Aadhaar / bank fields just to throw them away, so the one key is
    // read in SQL (organizationId is a bound parameter).
    const activeEmployees = await this.scopedPrisma.$queryRaw<
      {
        id: string;
        name: string;
        employeeId: string;
        profileImage: string | null;
        joiningDate: Date;
        dateOfBirth: string | null;
      }[]
    >`SELECT "id", "name", "employeeId", "profileImage", "joiningDate",
             "personalData"->>'dateOfBirth' AS "dateOfBirth"
        FROM "users"
       WHERE "organizationId" = ${organizationId} AND "isActive" = true
         AND "joiningDate" <= ${new Date(`${todayStr}T23:59:59.999Z`)}
         AND ("exitDate" IS NULL OR "exitDate" >= ${todayStr})
       ORDER BY "employeeId" ASC`;

    const upcomingAnniversaries: {
      id: string;
      name: string;
      employeeId: string;
      profileImage: string | null;
      daysAway: number;
      // YYYY-MM-DD of the coming anniversary.
      date: string;
      years: number;
    }[] = [];
    const upcomingBirthdays: {
      id: string;
      name: string;
      employeeId: string;
      profileImage: string | null;
      daysAway: number;
      // YYYY-MM-DD of the coming birthday.
      date: string;
    }[] = [];
    // The calendar day `days` after today, as YYYY-MM-DD.
    const dateAfter = (days: number): string => {
      const d = new Date(today);
      d.setDate(today.getDate() + days);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    for (const e of activeEmployees) {
      const jd = e.joiningDate;
      const days = daysUntilNextOccurrence(
        jd.getUTCMonth() + 1,
        jd.getUTCDate(),
        today,
      );
      if (days <= windowDays) {
        const anniversaryDate = new Date(today);
        anniversaryDate.setDate(today.getDate() + days);
        const years = anniversaryDate.getFullYear() - jd.getUTCFullYear();
        if (years >= 1) {
          upcomingAnniversaries.push({
            id: e.id,
            name: e.name,
            employeeId: e.employeeId,
            profileImage: e.profileImage,
            daysAway: days,
            date: dateAfter(days),
            years,
          });
        }
      }

      const dob = e.dateOfBirth;
      // YYYY-MM-DD, read as the calendar date it is (not through a time zone).
      const dobParts = /^(\d{4})-(\d{2})-(\d{2})/.exec(dob ?? '');
      if (dobParts) {
        const birthdayDays = daysUntilNextOccurrence(
          Number(dobParts[2]),
          Number(dobParts[3]),
          today,
        );
        if (birthdayDays <= windowDays) {
          upcomingBirthdays.push({
            id: e.id,
            name: e.name,
            employeeId: e.employeeId,
            profileImage: e.profileImage,
            daysAway: birthdayDays,
            date: dateAfter(birthdayDays),
          });
        }
      }
    }
    upcomingAnniversaries.sort((a, b) => a.daysAway - b.daysAway);
    upcomingBirthdays.sort((a, b) => a.daysAway - b.daysAway);
    return { upcomingBirthdays, upcomingAnniversaries };
  }

  async executiveDashboard(organizationId: string) {
    const [headcount, milestones] = await Promise.all([
      this.computeHeadcountTrend(12, organizationId),
      this.peopleMilestones(organizationId, 30),
    ]);
    return {
      headcount,
      upcomingBirthdays: milestones.upcomingBirthdays.slice(0, 10),
      upcomingAnniversaries: milestones.upcomingAnniversaries.slice(0, 10),
    };
  }

  // The module-gate set with a synthetic 'module.overtime' added when the org has switched Overtime off, so overtime counts and
  // pending items drop out of the dashboard.
  private async offWithOvertime(off: Set<string>, organizationId: string): Promise<Set<string>> {
    return (await isOvertimePayEnabled(this.scopedPrisma, organizationId)) ? off : new Set([...off, 'module.overtime']);
  }
}
