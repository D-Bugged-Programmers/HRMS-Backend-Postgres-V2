// Purpose: uploading past months' payslips from a salary sheet (Payroll > Upload past payroll). Admin only.
// Responsibilities: checks every row (dry run), then saves the rows that pass as PAID payslips with the sheet's amounts.
// Important: nothing is calculated, notified, published or charged: loans and leave balances are left alone
//   (lockEffectsAppliedAt is set so they are never applied later). A locked or paid payslip that was not itself uploaded
//   is never overwritten.
import { trackProgress } from '../common/bulk-progress';
import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { PayrollRunStatus, Prisma, User } from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { PayrollSettingsService } from '../payroll-settings/payroll-settings.service';
import { getFinancialYear } from '../payroll-settings/financial-year';
import { AuditLogService } from '../audit-log/audit-log.service';
import { issueDocumentNumber } from '../organizations/document-numbering';
import { todayInOrgTz } from '../common/org-date';
import { amountInWords } from './number-to-words';
import { monthsBeforeInFY } from './opening-balances';
import { ageOnDate } from './formula-context';
import { employeeDob } from './fy-employment';
import { historyLines, historyRowProblem, historyValues, previousHistoryValues } from './payroll-history';
import type { PayrollHistoryImportDto } from './dto/payroll-history.dto';

type Actor = Omit<User, 'password'>;

export interface HistoryRowResult {
  row: number;
  status: 'OK' | 'IMPORTED' | 'ERROR';
  message?: string;
  employeeCode: string;
  name: string;
  payableDays: number;
  gross: number;
  deductions: number;
  netPay: number;
  // Every amount in the sheet row, and the same fields on the payroll it would replace (null when there is none), so
  // the preview can show all columns and mark what changes.
  values?: Record<string, number>;
  previous?: Record<string, number> | null;
}

@Injectable()
export class PayrollHistoryService {
  private readonly logger = new Logger(PayrollHistoryService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ExtendedPrismaClient,
    private readonly payrollSettings: PayrollSettingsService,
    private readonly auditLog: AuditLogService,
  ) {}

  async importRows(dto: PayrollHistoryImportDto, month: number, year: number, actor: Actor, organizationId: string) {
    const org = await this.prisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } });
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    if (year * 12 + month >= Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7))) {
      throw new BadRequestException('Only a month that has ended can be uploaded. Run payroll for the current month instead.');
    }

    const settings = await this.payrollSettings.getOrCreate(organizationId);
    const start = settings.financialYearStartMonth;
    const financialYear = getFinancialYear(month, year, start);
    const daysInMonth = new Date(year, month, 0).getDate();
    const monthEnd = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

    const [users, components, runs, openings] = await Promise.all([
      this.prisma.user.findMany({
        where: { organizationId },
        select: { id: true, name: true, employeeId: true, brandId: true, designation: true, gradeLevel: true, departmentId: true, joiningDate: true, personalData: true },
      }),
      this.prisma.salaryComponent.findMany({ where: { organizationId }, select: { code: true, name: true } }),
      this.prisma.payrollRun.findMany({ where: { organizationId, month, year, runSequence: 0 } }),
      this.prisma.employeeOpeningBalance.findMany({ where: { organizationId, financialYear } }),
    ]);
    const byCode = new Map(users.map((u) => [String(u.employeeId ?? '').trim().toLowerCase(), u]));
    const names = new Map(components.map((c) => [c.code, c.name]));
    const departments = await this.prisma.department.findMany({ where: { organizationId }, select: { id: true, name: true } });
    const departmentName = new Map(departments.map((d) => [d.id, d.name]));

    const seen = new Set<string>();
    const results: HistoryRowResult[] = [];
    let imported = 0;

    const tick = trackProgress(dto.rows.length);
    for (const [i, row] of dto.rows.entries()) {
      tick();
      const code = row.employeeCode.trim();
      const user = byCode.get(code.toLowerCase());
      const result: HistoryRowResult = {
        row: i + 1,
        status: 'OK',
        employeeCode: code,
        name: user?.name ?? '',
        payableDays: row.workingDays,
        gross: row.totalGross,
        deductions: row.totalDeduction,
        netPay: row.netPay,
      };
      results.push(result);
      const existingForPreview = runs.find((r) => r.employeeId === user?.id && !r.isFinalSettlement);
      result.values = historyValues(row);
      result.previous = existingForPreview ? previousHistoryValues(existingForPreview) : null;

      const mine = runs.filter((r) => r.employeeId === user?.id);
      const existing = mine.find((r) => !r.isFinalSettlement);
      const opening = openings.find((o) => o.employeeId === user?.id);
      const joined = user?.joiningDate ? new Date(user.joiningDate).toISOString().slice(0, 10) : null;
      // An earlier upload (now Calculated, or an older one saved as Paid) and a calculated payroll can be replaced; anything
      // verified, approved or locked since is left alone.
      const replaceable =
        !existing ||
        (!!existing.importedAt && existing.status === PayrollRunStatus.PAID) ||
        existing.status === PayrollRunStatus.DRAFT ||
        existing.status === PayrollRunStatus.CALCULATED;
      const problem = !user
        ? 'No employee has this code.'
        : seen.has(user.id)
          ? 'This employee is in the file more than once.'
          : joined && joined > monthEnd
            ? `Joined on ${joined}, after this month.`
            : mine.some((r) => r.isFinalSettlement)
              ? 'This month has a final settlement.'
              : !replaceable
                ? `Payroll for this month is already ${existing.status.toLowerCase()}.`
                : existing?.heldAt
                  ? 'Salary is on hold for this month. Release the hold first.'
                  : opening && monthsBeforeInFY(month, start) < opening.monthsCovered
                    ? 'Opening Balances already include this month, so it would be counted twice.'
                    : historyRowProblem(row, daysInMonth);
      if (problem || !user) {
        result.status = 'ERROR';
        result.message = problem ?? 'No employee has this code.';
        continue;
      }
      seen.add(user.id);
      if (existing) result.message = existing.importedAt ? 'Replaces the earlier upload' : 'Replaces the calculated payroll';
      if (dto.dryRun) continue;

      const lines = historyLines(row, settings, ageOnDate(employeeDob(user.personalData), monthEnd), names);
      const now = new Date();
      const payslipNumber =
        existing?.payslipNumber ??
        (await this.prisma.$transaction((tx) =>
          issueDocumentNumber(tx, organizationId, 'payslip', new Date(year, month, 0), user.employeeId, user.name),
        ));
      const data = {
        brandId: user.brandId ?? null,
        financialYear,
        // Calculated, not Paid: an uploaded month goes through Verify, Approve, Lock and Pay like any other payroll.
        status: PayrollRunStatus.CALCULATED,
        verifiedAt: null,
        verifiedById: null,
        approvedAt: null,
        approvedById: null,
        payslipNumber,
        attendanceSummary: {
          totalDaysInMonth: daysInMonth,
          payableDays: row.workingDays,
          lopDays: row.lopDays,
          arrearDays: row.arrearDays,
        },
        earnings: lines.earnings as unknown as Prisma.InputJsonValue,
        deductions: lines.deductions as unknown as Prisma.InputJsonValue,
        employerContributions: lines.employerContributions as unknown as Prisma.InputJsonValue,
        taxDetails: Prisma.JsonNull,
        heldVariablePay: [],
        arrearsDetail: Prisma.JsonNull,
        grossSalary: lines.grossSalary,
        taxableGross: lines.grossSalary,
        totalDeductions: lines.totalDeductions,
        totalEmployerContributions: lines.totalEmployerContributions,
        netPay: lines.netPay,
        ctcMonthly: lines.grossSalary + lines.totalEmployerContributions,
        netPayInWords: amountInWords(lines.netPay),
        calculatedAt: now,
        calculatedById: actor.id,
        lockedAt: null,
        lockedById: null,
        paidAt: null,
        paidById: null,
        lockEffectsAppliedAt: null,
        payslipSnapshot: Prisma.DbNull,
        // Marks the figures as uploaded: a recalculation leaves them alone (it would replace them with a calculation).
        importedAt: now,
        publishedAt: null,
        publishedById: null,
        inputsChangedAt: null,
        designation: user.designation,
        gradeLevel: user.gradeLevel,
        departmentName: user.departmentId ? (departmentName.get(user.departmentId) ?? null) : null,
      };
      try {
        if (existing) {
          // Re-asserts what was checked: a run signed off since then is left as it is.
          const { count } = await this.prisma.payrollRun.updateMany({
            where: {
              id: existing.id,
              organizationId,
              OR: [{ importedAt: { not: null }, status: { in: [PayrollRunStatus.PAID, PayrollRunStatus.CALCULATED] } }, { status: { in: [PayrollRunStatus.DRAFT, PayrollRunStatus.CALCULATED] } }],
            },
            data,
          });
          if (count === 0) throw new BadRequestException('Payroll changed while uploading. Check the file again.');
        } else {
          await this.prisma.payrollRun.create({ data: { ...data, organizationId, employeeId: user.id, month, year } });
        }
        result.status = 'IMPORTED';
        imported += 1;
      } catch (err) {
        this.logger.error(`Past payroll upload, row ${result.row}: ${(err as Error).message}`);
        result.status = 'ERROR';
        result.message = err instanceof BadRequestException ? err.message : 'Could not save this row.';
      }
    }

    if (imported > 0) {
      await this.auditLog.log({
        actorId: actor.id,
        action: 'PAYROLL_HISTORY_UPLOADED',
        module: 'PAYROLL',
        organizationId,
        details: { month, year, imported },
      });
    }
    const failed = results.filter((r) => r.status === 'ERROR').length;
    return { dryRun: dto.dryRun, total: results.length, ok: results.length - failed, imported, failed, rows: results };
  }
}
