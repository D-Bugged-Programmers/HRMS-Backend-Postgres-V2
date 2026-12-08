// Purpose: Payroll-specific exportable reports — salary register, bank transfer, income tax, PF/ESI/PT,
// employer contributions, bonus, CTC, Form 16 summary, and payroll audit trail.
// Responsibilities: Owns per-report row/column shaping only; all read from already-persisted, already-
// calculated PayrollRun snapshots (or the audit log) rather than recomputing anything.
// Important: reports filter by each run's own snapshot data (e.g. "has an INCOME_TAX deduction line") rather
// than re-deriving current settings/statutory-overlay for the period, since a run's own snapshot is
// authoritative for what applied at that time even if settings changed since. bankTransferReport's account
// fields read from personalData.bank* (see that method).
import { epfAdminTopUp, pfAdminRule } from './epf-admin-minimum';
import { HR_HIDDEN_ACTOR_ROLES } from '../audit-log/audit-log.service';
import { BrandingLookupService } from '../company-brands/branding-lookup.service';
import { previousMonthPeriod } from './report-period';
import { EXPORTABLE_RUNS, isExportableRun } from '../payroll/exportable-runs';
import { EMPLOYEE_RELATION_ORDER_BY, compareEmployees } from '../common/employee-order';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { AuditModule, Prisma, TaxRegime, Role } from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { ReportColumn } from './report-export';
import {
  PayrollAuditReportQueryDto,
  PayrollReportQueryDto,
} from './dto/report-queries.dto';
import { Form16ReportQueryDto } from './dto/form16-report-query.dto';
import { ReportPayload } from './reports.service';
import {
  formatDateTimeDisplay,
  resolveOrgDateTimeFormat,
} from '../payroll/format-date';
import { SALARY_COMPONENT_CODES } from '../common/reserved-codes';
import {
  REPORT_ROW_LIMIT,
  assertValidDateRange,
  assertWithinReportLimit,
} from './report-limits';
import { dayRangeInOrgTz } from '../common/org-date';
import { componentLabel, enabledComponents, withComponentColumns } from './component-columns';

interface PayrollLine {
  code: string;
  name: string;
  amount: number;
}

interface TaxDetailsShape {
  regime?: TaxRegime;
  taxableIncome?: number;
  totalAnnualTax?: number;
}

// Reports (salary register, statutory returns, tax, bank file) are built only from runs that are LOCKED or PAID (see
// exportable-runs.ts), so a statutory challan, the register and the bank transfer file can never be generated from
// figures that can still change, and always reconcile with each other.

const linesOf = (json: unknown): PayrollLine[] =>
  (json as PayrollLine[] | null) ?? [];
const findLine = (lines: unknown, code: string): PayrollLine | undefined =>
  linesOf(lines).find((l) => l.code === code);
// Sum of every line with this code: one payslip can carry several (e.g. one LOAN_EMI per active loan), and a
// report column must add up to the payslip's totals, not show only the first.
const lineAmount = (lines: unknown, code: string): number =>
  linesOf(lines)
    .filter((l) => l.code === code)
    .reduce((sum, l) => sum + (l.amount ?? 0), 0);
const runType = (r: {
  isFinalSettlement: boolean;
  runSequence?: number;
  runLabel?: string | null;
}): string =>
  r.isFinalSettlement
    ? 'Final Settlement'
    : (r.runSequence ?? 0) > 0
      ? `Supplementary${r.runLabel ? ` - ${r.runLabel}` : ''}`
      : 'Regular';

// A part-month run (joiner, exit, unpaid leave) holds only the days that were paid, so multiplying it by 12 understates
// the package. The annual figure is the full-month rate: scaled back up by days in the month over payable days.
// A final settlement is a one-off, not a monthly rate, so it is left as it is.
export function annualisedCtc(
  ctcMonthly: number,
  attendanceSummary: unknown,
  type: string,
): number {
  const summary = (attendanceSummary ?? {}) as {
    payableDays?: number;
    totalDaysInMonth?: number;
  };
  const payable = Number(summary.payableDays);
  const total = Number(summary.totalDaysInMonth);
  const scale =
    type === 'Regular' &&
    Number.isFinite(payable) &&
    Number.isFinite(total) &&
    payable > 0 &&
    payable < total
      ? total / payable
      : 1;
  return Math.round(ctcMonthly * scale * 12);
}

@Injectable()
export class PayrollReportsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly brandingLookup: BrandingLookupService,
  ) {}

  private async fetchRuns(
    query: PayrollReportQueryDto,
    organizationId: string,
  ) {
    // Final-settlement runs are included: a leaver's last pay (and its statutory lines) belongs in the same
    // register, bank file and returns as the regular run; rows carry a Type to tell them apart.
    // A chosen company: only its people. (Blank / ALL = everyone, as before.)
    const scope = await this.brandingLookup.companyScope(
      organizationId,
      query.companyId,
    );
    const where: Prisma.PayrollRunWhereInput = {
      organizationId,
      ...EXPORTABLE_RUNS,
      ...scope.runWhere,
    };
    if (query.month) where.month = query.month;
    if (query.year) where.year = query.year;

    const runs = await this.scopedPrisma.payrollRun.findMany({
      where,
      include: { employee: { select: { name: true, employeeId: true, companyRank: true } } },
      take: REPORT_ROW_LIMIT + 1,
      orderBy: [
        ...EMPLOYEE_RELATION_ORDER_BY,
        { year: 'desc' },
        { month: 'desc' },
      ],
    });
    assertWithinReportLimit(runs);
    return runs;
  }

  // Every earning/deduction code that appears anywhere in the selected
  // period becomes its own column, auto-detected (no hardcoded component
  // list, since components are fully configurable).
  async salaryRegisterReport(
    query: PayrollReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    const runs = await this.fetchRuns(query, organizationId);

    // Every switched-on component gets a column, even with nothing paid; one since switched off stays while the period's
    // payslips carry it.
    const enabled = (await enabledComponents(this.scopedPrisma, organizationId)).filter((c) => !c.isEmployerContribution);
    const earningCodes = [
      ...new Set([
        ...runs.flatMap((r) => linesOf(r.earnings).map((e) => e.code)),
        ...enabled.filter((c) => c.type === 'EARNING').map((c) => c.code),
      ]),
    ];
    const deductionCodes = [
      ...new Set([
        ...runs.flatMap((r) => linesOf(r.deductions).map((d) => d.code)),
        ...enabled.filter((c) => c.type === 'DEDUCTION').map((c) => c.code),
      ]),
    ];

    const rows = runs.map((r) => {
      const row: Record<string, unknown> = {
        employeeId: r.employee.employeeId,
        name: r.employee.name,
        month: r.month,
        year: r.year,
        type: runType(r),
      };
      // The same figures as the Payroll screen. A supplementary or settlement payslip carries no attendance: left blank.
      const days = (r.attendanceSummary ?? {}) as { payableDays?: number; lopDays?: number };
      row.payableDays = days.payableDays ?? '';
      row.lopDays = days.lopDays ?? '';
      earningCodes.forEach((code) => {
        row[`e_${code}`] = lineAmount(r.earnings, code);
      });
      deductionCodes.forEach((code) => {
        row[`d_${code}`] = lineAmount(r.deductions, code);
      });
      row.grossSalary = r.grossSalary;
      row.totalDeductions = r.totalDeductions;
      row.netPay = r.netPay;
      return row;
    });

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      { header: 'Type', key: 'type', width: 16 },
      { header: 'Payable Days', key: 'payableDays', width: 14 },
      { header: 'LOP Days', key: 'lopDays', width: 10 },
      ...earningCodes.map((code) => ({
        header: componentLabel(code, runs, enabled),
        key: `e_${code}`,
        width: 14,
      })),
      ...deductionCodes.map((code) => ({
        header: componentLabel(code, runs, enabled),
        key: `d_${code}`,
        width: 14,
      })),
      { header: 'Gross Salary', key: 'grossSalary', width: 14 },
      { header: 'Total Deductions', key: 'totalDeductions', width: 16 },
      { header: 'Net Pay', key: 'netPay', width: 14 },
    ];

    return {
      title: 'Salary Register',
      columns,
      rows,
      filename: 'salary_register',
    };
  }

  // No bank fields exist on backend-v2's User model yet (same gap as the
  // Bank account fields read from personalData.bank* — fetched separately
  // here (not via fetchRuns' shared employee select, which every other
  // report method also uses and shouldn't carry this JSON blob for no
  // reason) rather than joined onto the run itself.
  async bankTransferReport(
    query: PayrollReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    // One bank file covers one pay period. Without a month and year this used to return every locked run ever (all
    // months mixed together), and uploading that to a bank would pay old months again.
    if (!query.month || !query.year) {
      throw new BadRequestException(
        'Choose a month and year for the bank transfer file.',
      );
    }
    const runs = await this.fetchRuns(query, organizationId);
    // Only runs with something to transfer: a settlement that nets to a recovery (zero or negative) has no payout.
    const paidRuns = runs.filter((r) => isExportableRun(r) && r.netPay > 0);
    const employeeIds = [...new Set(paidRuns.map((r) => r.employeeId))];
    const personalDataById = new Map(
      employeeIds.length
        ? (
            await this.scopedPrisma.user.findMany({
              where: { organizationId, id: { in: employeeIds } },
              select: { id: true, personalData: true },
            })
          ).map((e) => [e.id, e.personalData as Record<string, unknown> | null])
        : [],
    );
    const bankField = (employeeId: string, key: string): string => {
      const v = personalDataById.get(employeeId)?.[key];
      return typeof v === 'string' && v.trim() ? v.trim() : '-';
    };
    const MONTH_ABBR = [
      '',
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ];
    const rows = paidRuns.map((r) => {
      const bankAccountNo = bankField(r.employeeId, 'bankAccountNo');
      const bankIFSC = bankField(r.employeeId, 'bankIFSC');
      return {
        employeeId: r.employee.employeeId,
        name: r.employee.name,
        bankAccountNo,
        bankIFSC,
        bankName: bankField(r.employeeId, 'bankName'),
        type: runType(r),
        netPay: r.netPay,
        payslipNumber: r.payslipNumber ?? '-',
        paymentMode: r.paymentMode ?? '-',
        paymentReference: r.paymentReference ?? '-',
        paymentDate: r.paymentDate ?? '-',
        narration: `Salary ${MONTH_ABBR[r.month]}-${r.year}${r.runSequence > 0 && r.runLabel ? ` ${r.runLabel}` : ''}`,
        check:
          bankAccountNo === '-' || bankIFSC === '-'
            ? 'MISSING BANK DETAILS'
            : '',
      };
    });

    // 'bulk': one beneficiary per row in the shape bank bulk-upload portals take. Payslip number is the reference, so
    // the bank's statement can be matched back (POST /payroll/payments/import). Bank-specific templates differ in
    // column order and headers; this is a neutral layout to adapt, not a certified bank format.
    if (query.layout === 'bulk') {
      return {
        title: 'Bank Transfer - Bulk Upload',
        columns: [
          { header: 'Beneficiary Name', key: 'name', width: 26 },
          {
            header: 'Beneficiary Account Number',
            key: 'bankAccountNo',
            width: 24,
          },
          { header: 'IFSC', key: 'bankIFSC', width: 14 },
          { header: 'Amount', key: 'netPay', width: 14 },
          { header: 'Payment Mode', key: 'mode', width: 14 },
          { header: 'Narration', key: 'narration', width: 28 },
          { header: 'Reference (Payslip No)', key: 'payslipNumber', width: 22 },
          { header: 'Check', key: 'check', width: 22 },
        ],
        rows: rows.map((r) => ({
          ...r,
          mode: r.paymentMode !== '-' ? r.paymentMode : 'NEFT',
        })),
        filename: 'bank_transfer_bulk_upload',
      };
    }

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Account Number', key: 'bankAccountNo', width: 20 },
      { header: 'IFSC', key: 'bankIFSC', width: 14 },
      { header: 'Bank Name', key: 'bankName', width: 20 },
      { header: 'Type', key: 'type', width: 16 },
      { header: 'Net Pay', key: 'netPay', width: 14 },
      { header: 'Payslip No', key: 'payslipNumber', width: 16 },
      { header: 'Payment Mode', key: 'paymentMode', width: 14 },
      { header: 'Payment Reference', key: 'paymentReference', width: 22 },
      { header: 'Payment Date', key: 'paymentDate', width: 14 },
      // Same flag as the bulk layout: a transfer cannot be made to an account that is not on file.
      { header: 'Check', key: 'check', width: 22 },
    ];

return withComponentColumns(
      { title: 'Bank Transfer Report', columns, rows, filename: 'bank_transfer_report' },
      paidRuns,
      await enabledComponents(this.scopedPrisma, organizationId),
    );
  }

  // Accounting journal for one month's signed-off payroll: salary and employer-cost expense against the statutory
  // liabilities, recoveries and net salary payable. Always balances (gross + employer cost = deductions + employer
  // liabilities + net pay); the last row says so. Ledger names are fixed defaults here - map them to the books'
  // chart of accounts on import.
  async journalReport(
    query: PayrollReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    // A journal is for one month: not given, the month that has just ended.
    if (!query.month || !query.year) {
      query = { ...query, ...previousMonthPeriod() };
    }
    const runs = await this.fetchRuns(query, organizationId);
    const debit = new Map<string, number>();
    const credit = new Map<string, number>();
    const add = (m: Map<string, number>, account: string, amount: number) => {
      if (amount !== 0) m.set(account, (m.get(account) ?? 0) + amount);
    };
    const DEDUCTION_LIABILITY: Record<string, string> = {
      PF: 'Provident Fund Payable',
      ESI: 'ESI Payable',
      PT: 'Professional Tax Payable',
      LWF: 'Labour Welfare Fund Payable',
      INCOME_TAX: 'TDS on Salary Payable',
      LOAN_EMI: 'Employee Loans & Advances Recoverable',
    };
    const EMPLOYER_LIABILITY: Record<string, string> = {
      PF_EMPLOYER: 'Provident Fund Payable',
      EDLI_EMPLOYER: 'Provident Fund Payable',
      EPF_ADMIN_EMPLOYER: 'Provident Fund Payable',
      ESI_EMPLOYER: 'ESI Payable',
      LWF_EMPLOYER: 'Labour Welfare Fund Payable',
      NPS_EMPLOYER: 'NPS Payable',
      GRATUITY_ACCRUAL: 'Gratuity Provision',
      BONUS_ACCRUAL: 'Bonus Provision',
    };
    for (const r of runs) {
      for (const e of linesOf(r.earnings)) {
        add(debit, `Salaries & Wages - ${e.name ?? e.code}`, e.amount ?? 0);
      }
      for (const e of linesOf(r.employerContributions)) {
        add(
          debit,
          `Employer Contribution Expense - ${e.name ?? e.code}`,
          e.amount ?? 0,
        );
        add(
          credit,
          EMPLOYER_LIABILITY[e.code] ??
            `Employer Contribution Payable - ${e.name ?? e.code}`,
          e.amount ?? 0,
        );
      }
      for (const d of linesOf(r.deductions)) {
        add(
          credit,
          DEDUCTION_LIABILITY[d.code] ??
            `Other Deductions Payable - ${d.name ?? d.code}`,
          d.amount ?? 0,
        );
      }
      add(credit, 'Net Salary Payable', r.netPay);
    }
    const adminTopUp = epfAdminTopUp(runs, await pfAdminRule(this.scopedPrisma, organizationId, query.month!, query.year!));
    add(debit, 'Employer Contribution Expense - EPF Administration Charge (minimum)', adminTopUp);
    add(credit, 'Provident Fund Payable', adminTopUp);
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const narration = `Payroll ${query.month}/${query.year}`;
    const toRows = (m: Map<string, number>, side: 'debit' | 'credit') =>
      [...m.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([account, amount]) => ({
          account,
          debit: side === 'debit' ? round2(amount) : '',
          credit: side === 'credit' ? round2(amount) : '',
          narration,
        }));
    const totalDebit = round2([...debit.values()].reduce((s, v) => s + v, 0));
    const totalCredit = round2([...credit.values()].reduce((s, v) => s + v, 0));
    const rows = [
      ...toRows(debit, 'debit'),
      ...toRows(credit, 'credit'),
      {
        account:
          Math.abs(totalDebit - totalCredit) < 0.5
            ? 'TOTAL (balanced)'
            : 'TOTAL (OUT OF BALANCE)',
        debit: totalDebit,
        credit: totalCredit,
        narration,
      },
    ];
    return {
      title: `Payroll Journal ${query.month}-${query.year}`,
      columns: [
        { header: 'Account', key: 'account', width: 46 },
        { header: 'Debit', key: 'debit', width: 16 },
        { header: 'Credit', key: 'credit', width: 16 },
        { header: 'Narration', key: 'narration', width: 22 },
      ],
      rows,
      filename: `payroll_journal_${query.year}_${query.month}`,
    };
  }

  // Includes only runs that actually carry an INCOME_TAX deduction line,
  // rather than re-checking current PayrollSettings/statutory-overlay for
  // the queried period — the run's own snapshot is authoritative for what
  // applied that period (settings may have changed since), and this
  // avoids re-deriving the overlay for an arbitrary date range.
  async incomeTaxReport(
    query: PayrollReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    const runs = await this.fetchRuns(query, organizationId);
    const taxed = runs.filter((r) => findLine(r.deductions, SALARY_COMPONENT_CODES.INCOME_TAX));
    const rows = taxed
      .map((r) => {
        const taxDetails = r.taxDetails as TaxDetailsShape | null;
        return {
          employeeId: r.employee.employeeId,
          name: r.employee.name,
          month: r.month,
          year: r.year,
          regime: taxDetails?.regime ?? '-',
          taxableIncome: taxDetails?.taxableIncome ?? 0,
          monthlyTDS: lineAmount(
            r.deductions,
            SALARY_COMPONENT_CODES.INCOME_TAX,
          ),
          annualTaxProjection: taxDetails?.totalAnnualTax ?? 0,
        };
      });

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      { header: 'Regime', key: 'regime', width: 10 },
      { header: 'Taxable Income', key: 'taxableIncome', width: 16 },
      { header: 'Monthly TDS', key: 'monthlyTDS', width: 14 },
      {
        header: 'Annual Tax Projection',
        key: 'annualTaxProjection',
        width: 18,
      },
    ];

return withComponentColumns(
      { title: 'Income Tax Report', columns, rows, filename: 'income_tax_report' },
      taxed,
      await enabledComponents(this.scopedPrisma, organizationId),
    );
  }

  // These reports are meant to be handed to (or filed with) the
  // corresponding government body — without the org's own establishment/
  // registration number printed on them, there's nothing tying the report
  // to a specific employer. Returns undefined (no subtitle line at all)
  // when the org hasn't filled that field in yet, rather than printing a
  // misleading "Not set".
  private async registrationSubtitle(
    organizationId: string,
    label: string,
    field:
      | 'epfoEstablishmentCode'
      | 'esicEmployerCode'
      | 'ptRegistrationNumber'
      | 'tan'
      | 'pan',
    companyId?: string,
  ): Promise<string | undefined> {
    // A chosen sister company prints its OWN number (or none), never the parent's.
    const scope = await this.brandingLookup.companyScope(
      organizationId,
      companyId,
    );
    const org = scope.registration
      ? scope.registration
      : await this.scopedPrisma.organization.findFirst({
          where: { id: organizationId },
          select: { [field]: true },
        });
    const value = (org as Record<string, string | null> | null)?.[field];
    return value ? `${label}: ${value}` : undefined;
  }

  // Shared shape for PF / ESI / PT — each just filters on a different
  // deduction/employer-contribution code pair, including only runs that
  // actually carry that line (same reasoning as incomeTaxReport).
  private async statutoryContributionReport(
    query: PayrollReportQueryDto,
    organizationId: string,
    code: string,
    employerCode: string | null,
    title: string,
    filename: string,
    subtitle?: string,
  ): Promise<ReportPayload> {
    const runs = await this.fetchRuns(query, organizationId);
    const charged = runs.filter(
      (r) =>
        findLine(r.deductions, code) ||
        (employerCode && findLine(r.employerContributions, employerCode)),
    );
    const rows = charged
      .map((r) => ({
        employeeId: r.employee.employeeId,
        name: r.employee.name,
        month: r.month,
        year: r.year,
        employeeContribution: lineAmount(r.deductions, code),
        employerContribution: employerCode
          ? lineAmount(r.employerContributions, employerCode)
          : 0,
      }));

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      {
        header: 'Employee Contribution',
        key: 'employeeContribution',
        width: 18,
      },
      {
        header: 'Employer Contribution',
        key: 'employerContribution',
        width: 18,
      },
    ];

    return withComponentColumns(
      { title, subtitle, columns, rows, filename },
      charged,
      await enabledComponents(this.scopedPrisma, organizationId),
    );
  }

  // Personal identifiers (UAN, ESIC IP number) for the employees in a report — stored encrypted inside
  // personalData, so they are read through the tenant-scoped client (which decrypts) rather than joined in SQL.
  private async identifiersFor(
    employeeIds: string[],
    organizationId: string,
  ): Promise<(employeeId: string, key: string) => string> {
    const ids = [...new Set(employeeIds)];
    const byId = new Map(
      ids.length
        ? (
            await this.scopedPrisma.user.findMany({
              where: { organizationId, id: { in: ids } },
              select: { id: true, personalData: true },
            })
          ).map((e) => [e.id, e.personalData as Record<string, unknown> | null])
        : [],
    );
    return (employeeId, key) => {
      const v = byId.get(employeeId)?.[key];
      return typeof v === 'string' && v.trim() ? v.trim() : '-';
    };
  }

  // PF contribution report laid out in the order of the EPFO ECR (Electronic Challan cum Return): UAN, wages
  // (gross, EPF, EPS, EDLI), the employee's EPF share, the employer's EPS and EPF-difference shares, non-
  // contributing days — plus the employer-only EDLI and administration charges. Every figure comes from the
  // run's own snapshot.
  async pfReport(query: PayrollReportQueryDto, organizationId: string) {
    const runs = (await this.fetchRuns(query, organizationId)).filter(
      (r) =>
        findLine(r.deductions, SALARY_COMPONENT_CODES.PF) ||
        findLine(r.employerContributions, SALARY_COMPONENT_CODES.PF_EMPLOYER),
    );
    const ident = await this.identifiersFor(
      runs.map((r) => r.employeeId),
      organizationId,
    );
    const rows = runs.map((r) => {
      const employerLine = linesOf(r.employerContributions).find(
        (e) => e.code === SALARY_COMPONENT_CODES.PF_EMPLOYER,
      ) as
        | {
            amount: number;
            wages?: number;
            breakup?: { eps: number; epf: number; epsWages?: number };
          }
        | undefined;
      const employeePf = lineAmount(r.deductions, SALARY_COMPONENT_CODES.PF);
      // Runs saved before wages were recorded: back out the wage base from the 12% employee share.
      const wages = employerLine?.wages ?? Math.round(employeePf / 0.12);
      const att = (r.attendanceSummary ?? {}) as { lopDays?: number; unpaidLeaveDays?: number };
      return {
        uan: ident(r.employeeId, 'uanNumber'),
        employeeId: r.employee.employeeId,
        name: r.employee.name,
        month: r.month,
        year: r.year,
        grossWages: r.grossSalary,
        epfWages: wages,
        // Nobody outside the pension scheme has EPS wages (same rule as the ECR file).
        epsWages: (employerLine?.breakup?.eps ?? 0) > 0 ? Math.min(employerLine?.breakup?.epsWages ?? wages, wages) : 0,
        edliWages: wages,
        epfEmployee: employeePf,
        eps: employerLine?.breakup?.eps ?? 0,
        epfDifference: employerLine?.breakup?.epf ?? 0,
        employerContribution: employerLine?.amount ?? 0,
        edli: lineAmount(r.employerContributions, 'EDLI_EMPLOYER'),
        adminCharges: lineAmount(r.employerContributions, 'EPF_ADMIN_EMPLOYER'),
        // Days with no pay, as in the ECR file: loss of pay and Leave Without Pay.
        ncpDays: (att.lopDays ?? 0) + (att.unpaidLeaveDays ?? 0),
        // PF on arrears of earlier months: filed separately from the month's regular contribution.
        arrearEmployee: lineAmount(r.deductions, 'PF_ARREAR'),
        arrearEmployer: lineAmount(r.employerContributions, 'PF_EMPLOYER_ARREAR'),
        arrearCharges: lineAmount(r.employerContributions, 'PF_CHARGES_ARREAR'),
      };
    });
    const columns: ReportColumn[] = [
      { header: 'UAN', key: 'uan', width: 16 },
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      { header: 'Gross Wages', key: 'grossWages', width: 14 },
      { header: 'EPF Wages', key: 'epfWages', width: 14 },
      { header: 'EPS Wages', key: 'epsWages', width: 14 },
      { header: 'EDLI Wages', key: 'edliWages', width: 14 },
      { header: 'EPF Contribution (Employee)', key: 'epfEmployee', width: 18 },
      { header: 'EPS Contribution (Employer)', key: 'eps', width: 18 },
      {
        header: 'EPF-EPS Difference (Employer)',
        key: 'epfDifference',
        width: 18,
      },
      {
        header: 'Employer Contribution (Total)',
        key: 'employerContribution',
        width: 18,
      },
      { header: 'EDLI', key: 'edli', width: 10 },
      { header: 'Admin Charges', key: 'adminCharges', width: 14 },
      { header: 'NCP Days', key: 'ncpDays', width: 10 },
      { header: 'Arrear PF (Employee)', key: 'arrearEmployee', width: 18 },
      { header: 'Arrear PF (Employer)', key: 'arrearEmployer', width: 18 },
      { header: 'Arrear PF Charges', key: 'arrearCharges', width: 16 },
    ];
    return withComponentColumns(
      {
      title: 'PF Report - ECR layout',
      subtitle: await this.registrationSubtitle(
        organizationId,
        'EPFO Establishment Code',
        'epfoEstablishmentCode',
        query.companyId,
      ),
      columns,
      rows,
      filename: 'pf_report',
    },
      runs,
      await enabledComponents(this.scopedPrisma, organizationId),
    );
  }

  // ESIC contribution report: IP number, days worked, total wages and both contributions per employee.
  async esiReport(query: PayrollReportQueryDto, organizationId: string) {
    // Only people ESI is actually charged on: a run carries an ESI line (at 0) for every employee whose wages are above
    // the ceiling, who are not covered and have no business in this report.
    const runs = (await this.fetchRuns(query, organizationId)).filter(
      (r) =>
        lineAmount(r.deductions, SALARY_COMPONENT_CODES.ESI) > 0 ||
        lineAmount(r.deductions, 'ESI_ARREAR') > 0 ||
        lineAmount(r.employerContributions, 'ESI_EMPLOYER_ARREAR') > 0 ||
        lineAmount(
          r.employerContributions,
          SALARY_COMPONENT_CODES.ESI_EMPLOYER,
        ) > 0,
    );
    const ident = await this.identifiersFor(
      runs.map((r) => r.employeeId),
      organizationId,
    );
    const rows = runs.map((r) => {
      const employerLine = linesOf(r.employerContributions).find(
        (e) => e.code === SALARY_COMPONENT_CODES.ESI_EMPLOYER,
      ) as { amount: number; wages?: number } | undefined;
      const att = (r.attendanceSummary ?? {}) as { payableDays?: number };
      return {
        ipNumber: ident(r.employeeId, 'esicNumber'),
        employeeId: r.employee.employeeId,
        name: r.employee.name,
        month: r.month,
        year: r.year,
        daysWorked: att.payableDays ?? 0,
        totalWages: employerLine?.wages ?? r.grossSalary,
        employeeContribution: lineAmount(
          r.deductions,
          SALARY_COMPONENT_CODES.ESI,
        ),
        employerContribution: employerLine?.amount ?? 0,
        arrearEmployee: lineAmount(r.deductions, 'ESI_ARREAR'),
        arrearEmployer: lineAmount(r.employerContributions, 'ESI_EMPLOYER_ARREAR'),
      };
    });
    const columns: ReportColumn[] = [
      { header: 'ESIC IP Number', key: 'ipNumber', width: 16 },
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      { header: 'Days Worked', key: 'daysWorked', width: 12 },
      { header: 'Total Wages', key: 'totalWages', width: 14 },
      {
        header: 'Employee Contribution',
        key: 'employeeContribution',
        width: 18,
      },
      {
        header: 'Employer Contribution',
        key: 'employerContribution',
        width: 18,
      },
      { header: 'Arrear ESI (Employee)', key: 'arrearEmployee', width: 18 },
      { header: 'Arrear ESI (Employer)', key: 'arrearEmployer', width: 18 },
    ];
    return withComponentColumns(
      {
      title: 'ESI Report',
      subtitle: await this.registrationSubtitle(
        organizationId,
        'ESIC Employer Code',
        'esicEmployerCode',
        query.companyId,
      ),
      columns,
      rows,
      filename: 'esi_report',
    },
      runs,
      await enabledComponents(this.scopedPrisma, organizationId),
    );
  }

  // NPS contribution report: PRAN, the employee's own contribution (deducted from pay) and the employer's, per employee.
  async npsReport(query: PayrollReportQueryDto, organizationId: string) {
    const runs = (await this.fetchRuns(query, organizationId)).filter(
      (r) =>
        lineAmount(r.deductions, SALARY_COMPONENT_CODES.NPS_EMPLOYEE) > 0 ||
        lineAmount(r.employerContributions, SALARY_COMPONENT_CODES.NPS_EMPLOYER) > 0,
    );
    const ident = await this.identifiersFor(
      runs.map((r) => r.employeeId),
      organizationId,
    );
    const rows = runs.map((r) => {
      const employee = lineAmount(r.deductions, SALARY_COMPONENT_CODES.NPS_EMPLOYEE);
      const employer = lineAmount(r.employerContributions, SALARY_COMPONENT_CODES.NPS_EMPLOYER);
      return {
        pran: ident(r.employeeId, 'pranNumber'),
        employeeId: r.employee.employeeId,
        name: r.employee.name,
        month: r.month,
        year: r.year,
        employeeContribution: employee,
        employerContribution: employer,
        total: employee + employer,
      };
    });
    const columns: ReportColumn[] = [
      { header: 'PRAN', key: 'pran', width: 16 },
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      { header: 'Employee Contribution', key: 'employeeContribution', width: 20 },
      { header: 'Employer Contribution', key: 'employerContribution', width: 20 },
      { header: 'Total', key: 'total', width: 12 },
    ];
    return withComponentColumns(
      {
      title: 'NPS Report',
      subtitle: 'National Pension System contributions',
      columns,
      rows,
      filename: 'nps_report',
    },
      runs,
      await enabledComponents(this.scopedPrisma, organizationId),
    );
  }

  async ptReport(query: PayrollReportQueryDto, organizationId: string) {
    return this.statutoryContributionReport(
      query,
      organizationId,
      SALARY_COMPONENT_CODES.PT,
      null,
      'Professional Tax Report',
      'pt_report',
      await this.registrationSubtitle(
        organizationId,
        'PT Registration Number',
        'ptRegistrationNumber',
        query.companyId,
      ),
    );
  }

  async employerContributionsReport(
    query: PayrollReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    const runs = await this.fetchRuns(query, organizationId);
    const enabled = await enabledComponents(this.scopedPrisma, organizationId);
    const codes = [
      ...new Set([
        ...runs.flatMap((r) =>
          linesOf(r.employerContributions).map((e) => e.code),
        ),
        ...enabled.filter((c) => c.isEmployerContribution).map((c) => c.code),
      ]),
    ];

    const rows = runs.map((r) => {
      const row: Record<string, unknown> = {
        employeeId: r.employee.employeeId,
        name: r.employee.name,
        month: r.month,
        year: r.year,
      };
      codes.forEach((code) => {
        row[code] = lineAmount(r.employerContributions, code);
      });
      row.total = r.totalEmployerContributions;
      return row;
    });

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      ...codes.map((code) => ({ header: componentLabel(code, runs, enabled), key: code, width: 16 })),
      { header: 'Total', key: 'total', width: 14 },
    ];

    return {
      title: 'Employer Contributions Report',
      columns,
      rows,
      filename: 'employer_contributions_report',
    };
  }

  async bonusReport(
    query: PayrollReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    const runs = await this.fetchRuns(query, organizationId);
    const paid = runs.filter((r) => lineAmount(r.earnings, 'BONUS') > 0);
    const rows = paid.map((r) => ({
      employeeId: r.employee.employeeId,
      name: r.employee.name,
      month: r.month,
      year: r.year,
      bonus: lineAmount(r.earnings, 'BONUS'),
    }));

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      { header: 'Bonus', key: 'bonus', width: 14 },
    ];

    return withComponentColumns(
      { title: 'Bonus Report', columns, rows, filename: 'bonus_report' },
      paid,
      await enabledComponents(this.scopedPrisma, organizationId),
    );
  }

  async ctcReport(
    query: PayrollReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    const runs = await this.fetchRuns(query, organizationId);
    const rows = runs.map((r) => ({
      employeeId: r.employee.employeeId,
      name: r.employee.name,
      month: r.month,
      year: r.year,
      grossSalary: r.grossSalary,
      employerContributions: r.totalEmployerContributions,
      ctcMonthly: r.ctcMonthly,
      ctcAnnual: annualisedCtc(r.ctcMonthly, r.attendanceSummary, runType(r)),
    }));

    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'Month', key: 'month', width: 8 },
      { header: 'Year', key: 'year', width: 8 },
      { header: 'Gross Salary', key: 'grossSalary', width: 14 },
      {
        header: 'Employer Contributions',
        key: 'employerContributions',
        width: 18,
      },
      { header: 'CTC (Monthly)', key: 'ctcMonthly', width: 14 },
      {
        header: 'CTC (Annualized, full-month rate)',
        key: 'ctcAnnual',
        width: 22,
      },
    ];

    return withComponentColumns(
      { title: 'CTC Report', columns, rows, filename: 'ctc_report' },
      runs,
      await enabledComponents(this.scopedPrisma, organizationId),
    );
  }

  // Annual tax-summary per employee for the financial year — the figures a Form 16 (Form 130 from 1-Apr-2026)
  // is built from: PAN, taxable salary, the regime and the final annual tax position, and the total TDS
  // withheld. Final-settlement runs are included (their income and TDS belong to the year); regime / taxable
  // income / annual tax come from the employee's LATEST run of the year, not whichever row happened to sort
  // first. Not the official e-filing format.
  async form16Report(
    query: Form16ReportQueryDto,
    organizationId: string,
  ): Promise<ReportPayload> {
    // The certificate must name the deductor (TAN and PAN) next to the figures.
    const [runs, deductor] = await Promise.all([
      this.scopedPrisma.payrollRun.findMany({
        where: {
          organizationId,
          financialYear: query.financialYear,
          ...EXPORTABLE_RUNS,
        },
        include: {
          employee: {
            select: { name: true, employeeId: true, companyRank: true },
          },
        },
        orderBy: [{ year: 'asc' }, { month: 'asc' }],
      }),
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { tan: true, pan: true },
      }),
    ]);
    const deductorBits = [
      deductor?.tan && `Deductor TAN: ${deductor.tan}`,
      deductor?.pan && `Deductor PAN: ${deductor.pan}`,
    ].filter(Boolean);
    const subtitle =
      deductorBits.length > 0 ? deductorBits.join('  |  ') : undefined;

    // Identifiers are encrypted at rest; only a top-level read decrypts them (a nested include returns ciphertext).
    const ident = await this.identifiersFor(
      runs.map((r) => r.employeeId),
      organizationId,
    );
    const byEmployee = new Map<
      string,
      {
        companyRank: number;
        employeeId: string;
        name: string;
        pan: string;
        financialYear: string;
        grossSalary: number;
        taxableSalary: number;
        totalTaxDeducted: number;
        regime: string;
        taxableIncome: number;
        annualTax: number;
      }
    >();
    for (const r of runs) {
      const taxDetails = r.taxDetails as TaxDetailsShape | null;
      const existing = byEmployee.get(r.employeeId) ?? {
        companyRank: r.employee.companyRank,
        employeeId: r.employee.employeeId,
        name: r.employee.name,
        pan: ident(r.employeeId, 'panNumber'),
        financialYear: query.financialYear,
        grossSalary: 0,
        taxableSalary: 0,
        totalTaxDeducted: 0,
        regime: '-',
        taxableIncome: 0,
        annualTax: 0,
      };
      existing.grossSalary += r.grossSalary;
      existing.taxableSalary += r.taxableGross ?? r.grossSalary;
      existing.totalTaxDeducted += lineAmount(
        r.deductions,
        SALARY_COMPONENT_CODES.INCOME_TAX,
      );
      // Runs arrive oldest-first, so the last one with a computation wins.
      if (taxDetails) {
        existing.regime = taxDetails.regime ?? existing.regime;
        existing.taxableIncome =
          taxDetails.taxableIncome ?? existing.taxableIncome;
        existing.annualTax =
          (taxDetails as { totalAnnualTax?: number }).totalAnnualTax ??
          existing.annualTax;
      }
      byEmployee.set(r.employeeId, existing);
    }

    const rows = [...byEmployee.values()].sort(compareEmployees);
    const columns: ReportColumn[] = [
      { header: 'Employee ID', key: 'employeeId', width: 14 },
      { header: 'Name', key: 'name', width: 22 },
      { header: 'PAN', key: 'pan', width: 14 },
      { header: 'Financial Year', key: 'financialYear', width: 14 },
      { header: 'Regime', key: 'regime', width: 10 },
      { header: 'Gross Salary (Annual)', key: 'grossSalary', width: 18 },
      { header: 'Taxable Salary', key: 'taxableSalary', width: 16 },
      { header: 'Taxable Income (final)', key: 'taxableIncome', width: 18 },
      { header: 'Annual Tax (final)', key: 'annualTax', width: 16 },
      { header: 'Total Tax Deducted', key: 'totalTaxDeducted', width: 18 },
    ];

    return {
      title:
        Number(query.financialYear.slice(0, 4)) >= 2026
          ? `Form 130 Summary — Tax Year ${query.financialYear}`
          : `Form 16 Summary — FY ${query.financialYear}`,
      subtitle,
      columns,
      rows,
      filename:
        Number(query.financialYear.slice(0, 4)) >= 2026
          ? 'form130_summary'
          : 'form16_summary',
    };
  }

  // "Name (Employee ID)" for every employee, and for the employee of every payroll run, that the entries refer to.
  private async auditPeople(
    logs: { targetId: string | null; details: unknown }[],
    organizationId: string,
  ): Promise<Map<string, string>> {
    const ids = [
      ...new Set(
        logs.flatMap((l) => [
          l.targetId,
          ...Object.values((l.details ?? {}) as Record<string, unknown>),
        ]),
      ),
    ].filter((v): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v));
    const names = new Map<string, string>();
    if (ids.length === 0) return names;
    const person = (u: { name: string; employeeId: string }) => `${u.name} (${u.employeeId})`;
    const [users, runs] = await Promise.all([
      this.scopedPrisma.user.findMany({
        where: { organizationId, id: { in: ids } },
        select: { id: true, name: true, employeeId: true },
      }),
      this.scopedPrisma.payrollRun.findMany({
        where: { organizationId, id: { in: ids } },
        select: { id: true, employee: { select: { name: true, employeeId: true } } },
      }),
    ]);
    users.forEach((u) => names.set(u.id, person(u)));
    runs.forEach((r) => names.set(r.id, person(r.employee)));
    return names;
  }

  async payrollAuditReport(
    query: PayrollAuditReportQueryDto,
    organizationId: string,
    viewerRole?: Role,
  ): Promise<ReportPayload> {
    assertValidDateRange(query.from, query.to);
    const where: Prisma.AuditLogWhereInput = {
      organizationId,
      module: AuditModule.PAYROLL,
      // The same entries as the Audit Logs page: HR does not see what Admins and Managers did.
      ...(viewerRole === Role.HR && { actor: { role: { notIn: HR_HIDDEN_ACTOR_ROLES } } }),
    };
    // From/To are calendar days in the organization's time zone: From starts at the beginning of that day and To
    // runs through the END of its day (a bare `lte: new Date('2026-10-31')` is midnight UTC, dropping the day).
    if (query.from || query.to) {
      const org = await this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { timezone: true },
      });
      const timezone = org?.timezone ?? 'Asia/Kolkata';
      where.createdAt = {
        ...(query.from && {
          gte: dayRangeInOrgTz(query.from.slice(0, 10), timezone).gte,
        }),
        ...(query.to && {
          lt: dayRangeInOrgTz(query.to.slice(0, 10), timezone).lt,
        }),
      };
    }

    const logs = await this.scopedPrisma.auditLog.findMany({
      where,
      include: { actor: { select: { name: true, employeeId: true } } },
      take: REPORT_ROW_LIMIT + 1,
      orderBy: { createdAt: 'desc' },
    });
    assertWithinReportLimit(logs);

    // The audit timestamps are read in the organisation's timezone and Time Format (General Settings).
    const { dateFormat, timeFormat, timeZone } = await resolveOrgDateTimeFormat(
      this.scopedPrisma,
      organizationId,
    );
    const nameOfId = await this.auditPeople(logs, organizationId);
    const rows = logs.map((l) => ({
      // Whose record was changed: the entry's target, or the employee named in its details.
      employee:
        nameOfId.get(l.targetId ?? '') ??
        nameOfId.get(String((l.details as { employeeId?: unknown } | null)?.employeeId ?? '')) ??
        '-',
      timestamp: formatDateTimeDisplay(
        l.createdAt,
        '',
        dateFormat,
        timeFormat,
        timeZone,
      ),
      actor: l.actor?.name || '-',
      action: l.action,
      targetId: l.targetId || '-',
      // Employees read by name, not by their internal ID.
      details: JSON.stringify(
        Object.fromEntries(
          Object.entries((l.details || {}) as Record<string, unknown>).map(([key, value]) => {
            const name = typeof value === 'string' ? nameOfId.get(value) : undefined;
            return name ? [key.replace(/(Id)$/, ''), name] : [key, value];
          }),
        ),
      ),
    }));

    const columns: ReportColumn[] = [
      { header: 'Timestamp', key: 'timestamp', width: 20 },
      { header: 'Actor', key: 'actor', width: 20 },
      { header: 'Employee', key: 'employee', width: 30 },
      { header: 'Action', key: 'action', width: 26 },
      { header: 'Target ID', key: 'targetId', width: 38, optional: true },
      { header: 'Details', key: 'details', width: 40 },
    ];

    return {
      title: 'Payroll Audit Report',
      columns,
      rows,
      filename: 'payroll_audit_report',
    };
  }
}
