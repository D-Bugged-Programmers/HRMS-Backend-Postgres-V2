// Purpose: Monthly ESIC contribution upload sheet and Professional Tax return working papers, built from locked
//   payroll.
// Responsibilities: reads finalized PayrollRun snapshots (regular and final-settlement runs merged per employee),
//   decrypts the ESIC number through a top-level user read, resolves each employee's work-location state for PT, and
//   hands the rows to the pure builders (esic-return.ts / pt-return.ts).
// Important: the wages and contributions are the ones payroll stored on each run; nothing is recomputed here.
import { BrandingLookupService } from '../company-brands/branding-lookup.service';
import { EXPORTABLE_RUNS } from '../payroll/exportable-runs';
import { Inject, Injectable } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { SettlementStatus, StatutoryModule } from '@prisma/client';
import {
  computeStatutoryBonus,
  type BonusMonthInput,
} from '../payroll/statutory-bonus';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { SALARY_COMPONENT_CODES } from '../common/reserved-codes';
import { effectiveWorkLocation } from '../common/effective-work-location';
import {
  buildEsicRows,
  ESIC_HEADERS,
  type EsicMemberInput,
} from './esic-return';
import { buildPtReturn, NO_STATE, type PtMemberInput } from './pt-return';
import type { ReportPayload } from './reports.service';
import { formatDateDisplay } from '../payroll/format-date';

interface Line {
  code: string;
  amount: number;
  wages?: number;
}

const MONTH_NAMES = [
  '',
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const linesOf = (json: unknown): Line[] => (json as Line[] | null) ?? [];
const amountOf = (lines: unknown, code: string): number =>
  linesOf(lines).find((l) => l.code === code)?.amount ?? 0;
const hasLine = (lines: unknown, code: string): boolean =>
  linesOf(lines).some((l) => l.code === code);
const pad = (n: number) => String(n).padStart(2, '0');

@Injectable()
export class StatutoryReturnsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly brandingLookup: BrandingLookupService,
  ) {}

  // ── ESIC ────────────────────────────────────────────────────────────────

  async esic(
    month: number,
    year: number,
    organizationId: string,
    companyId?: string,
  ) {
    // One company's return: only its people, and its own ESIC employer code.
    const scope = await this.brandingLookup.companyScope(
      organizationId,
      companyId,
    );
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        month,
        year,
        ...EXPORTABLE_RUNS,
        ...scope.runWhere,
      },
      orderBy: [{ isFinalSettlement: 'asc' }, { createdAt: 'asc' }],
    });
    const esiRuns = runs.filter(
      (r) =>
        hasLine(r.deductions, SALARY_COMPONENT_CODES.ESI) ||
        hasLine(r.employerContributions, SALARY_COMPONENT_CODES.ESI_EMPLOYER) ||
        // ESI on arrears is paid with the month the arrears are paid in.
        hasLine(r.deductions, 'ESI_ARREAR') ||
        hasLine(r.employerContributions, 'ESI_EMPLOYER_ARREAR'),
    );

    // Contribution periods are Apr-Sep and Oct-Mar: someone covered earlier in the period stays on the sheet even
    // in a month with no wages.
    const periodMonths: { year: number; month: number }[] = [];
    const periodFirst = month >= 4 && month <= 9 ? 4 : 10;
    for (let i = 0; i < 6; i += 1) {
      const m = ((periodFirst - 1 + i) % 12) + 1;
      const y =
        m >= 4 ? (month >= 4 ? year : year - 1) : month >= 4 ? year + 1 : year;
      if (y * 12 + m < year * 12 + month)
        periodMonths.push({ year: y, month: m });
    }
    const earlier = periodMonths.length
      ? await this.scopedPrisma.payrollRun.findMany({
          where: {
            organizationId,
            AND: [EXPORTABLE_RUNS, { OR: periodMonths }],
            employeeId: { in: [...new Set(esiRuns.map((r) => r.employeeId))] },
          },
          select: { employeeId: true, deductions: true },
        })
      : [];
    const coveredEarlier = new Set(
      earlier
        .filter((r) => amountOf(r.deductions, SALARY_COMPONENT_CODES.ESI) > 0)
        .map((r) => r.employeeId),
    );

    const ids = [...new Set(esiRuns.map((r) => r.employeeId))];
    const [users, settlements] = await Promise.all([
      this.scopedPrisma.user.findMany({
        where: { organizationId, id: { in: ids } },
        select: { id: true, name: true, personalData: true },
      }),
      this.scopedPrisma.settlement.findMany({
        where: {
          organizationId,
          employeeId: { in: ids },
          // A paid settlement is as final as a processed one: the member's exit must still be reported.
          status: { in: [SettlementStatus.PROCESSED, SettlementStatus.PAID] },
          lastWorkingDay: {
            lte: `${year}-${pad(month)}-${pad(daysInMonth)}`,
          },
        },
        select: { employeeId: true, lastWorkingDay: true },
        orderBy: { lastWorkingDay: 'desc' },
      }),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const lwdById = new Map<string, string>();
    for (const s of settlements)
      if (!lwdById.has(s.employeeId))
        lwdById.set(s.employeeId, s.lastWorkingDay.slice(0, 10));

    const merged = new Map<
      string,
      EsicMemberInput & { contribution: number }
    >();
    for (const r of esiRuns) {
      const u = userById.get(r.employeeId);
      const pd = (u?.personalData ?? {}) as Record<string, unknown>;
      const att = (r.attendanceSummary ?? {}) as {
        payableDays?: number;
        unpaidLeaveDays?: number;
      };
      const employerLine = linesOf(r.employerContributions).find(
        (l) => l.code === SALARY_COMPONENT_CODES.ESI_EMPLOYER,
      );
      const lwd = lwdById.get(r.employeeId) ?? null;
      const cur = merged.get(r.employeeId) ?? {
        ipNumber: typeof pd.esicNumber === 'string' ? pd.esicNumber.trim() : '',
        name: u?.name ?? '',
        payableDays: 0,
        wages: 0,
        unpaidLeaveDays: 0,
        lastWorkingDay: lwd,
        contribution: 0,
      };
      cur.contribution += amountOf(r.deductions, SALARY_COMPONENT_CODES.ESI) + amountOf(r.deductions, 'ESI_ARREAR');
      const regular =
        !!employerLine || hasLine(r.deductions, SALARY_COMPONENT_CODES.ESI);
      const arrearWages = ((r.arrearsDetail ?? []) as unknown as { amount: number; esi?: number; esiEmployer?: number }[])
        .filter((a) => (a.esi ?? 0) > 0 || (a.esiEmployer ?? 0) > 0)
        .reduce((s, a) => s + a.amount, 0);
      // This month's ESI wages (the line already leaves arrears out) plus the arrears ESI is charged on.
      cur.wages += (regular ? (employerLine?.wages ?? r.grossSalary) : 0) + arrearWages;
      cur.unpaidLeaveDays += att.unpaidLeaveDays ?? 0;
      // A final-settlement run carries no attendance: the days worked are those up to the last working day.
      cur.payableDays +=
        r.isFinalSettlement && att.payableDays === undefined
          ? lwd && lwd.startsWith(`${year}-${pad(month)}`)
            ? Number(lwd.slice(8, 10))
            : 0
          : (att.payableDays ?? 0);
      merged.set(r.employeeId, cur);
    }
    // Only people actually covered: a contribution this month, or covered earlier in the period.
    const members = [...merged.entries()]
      .filter(([id, m]) => m.contribution > 0 || coveredEarlier.has(id))
      .map(([, m]) => m);

    const built = buildEsicRows(members, { daysInMonth, month, year });
    const errors = built.issues.filter((i) => i.level === 'error');
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { esicEmployerCode: true },
    });
    const employerCodeRaw =
      (scope.registration
        ? scope.registration.esicEmployerCode
        : org?.esicEmployerCode) ?? '';
    const code = employerCodeRaw.replace(/[^A-Za-z0-9]/g, '');
    const due =
      month === 12 ? `${year + 1}-01-15` : `${year}-${pad(month + 1)}-15`;
    return {
      month,
      year,
      monthLabel: `${MONTH_NAMES[month]} ${year}`,
      employerCode: employerCodeRaw,
      company: scope.company,
      employerCodeMissing: !!scope.company && !employerCodeRaw,
      fileBase: `ESIC_MC_${code || 'EMPLOYER'}_${pad(month)}${year}`,
      dueDate: due,
      members: members.length,
      rows: built.rows,
      issues: built.issues,
      errors,
      ready: errors.length === 0 && built.rows.length > 0,
      totals: built.totals,
      employeeContribution: members.reduce((s, m) => s + m.contribution, 0),
      // The employer's share (3.25% of ESI wages), so the challan total can be shown: both shares are paid together.
      employerContribution: esiRuns.reduce(
        (s, r) =>
          s +
          amountOf(
            r.employerContributions,
            SALARY_COMPONENT_CODES.ESI_EMPLOYER,
          ) +
          amountOf(r.employerContributions, 'ESI_EMPLOYER_ARREAR'),
        0,
      ),
    };
  }

  // The upload sheet itself — the portal's column order, header row first, data from row 2.
  esicWorkbook(
    rows: ReturnType<typeof buildEsicRows>['rows'],
  ): ExcelJS.Workbook {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('MC Template');
    sheet.addRow([...ESIC_HEADERS]);
    sheet.getRow(1).font = { bold: true };
    sheet.getRow(1).alignment = { wrapText: true, vertical: 'top' };
    sheet.getRow(1).height = 60;
    sheet.columns = [
      { width: 16 },
      { width: 30 },
      { width: 22 },
      { width: 18 },
      { width: 28 },
      { width: 22 },
    ];
    for (const r of rows) {
      const row = sheet.addRow([
        r.ipNumber,
        r.name,
        r.days,
        r.wages,
        r.reasonCode,
        r.lastWorkingDay,
      ]);
      // IP number and date stay text so no zero or format is lost.
      row.getCell(1).numFmt = '@';
      row.getCell(6).numFmt = '@';
    }
    return wb;
  }

  // ── Professional Tax ────────────────────────────────────────────────────

  async pt(
    month: number,
    year: number,
    organizationId: string,
    companyId?: string,
  ) {
    const scope = await this.brandingLookup.companyScope(
      organizationId,
      companyId,
    );
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        month,
        year,
        ...EXPORTABLE_RUNS,
        ...scope.runWhere,
      },
    });
    const ptRuns = runs.filter((r) =>
      hasLine(r.deductions, SALARY_COMPONENT_CODES.PT),
    );
    const ids = [...new Set(ptRuns.map((r) => r.employeeId))];
    const users = await this.scopedPrisma.user.findMany({
      where: { organizationId, id: { in: ids } },
      select: {
        id: true,
        name: true,
        employeeId: true,
        gender: true,
        workLocation: { select: { state: true } },
        department: { select: { workLocation: { select: { state: true } } } },
      },
    });
    const userById = new Map(users.map((u) => [u.id, u]));
    const merged = new Map<string, PtMemberInput>();
    for (const r of ptRuns) {
      const u = userById.get(r.employeeId);
      const state = (u && effectiveWorkLocation(u)?.state) || NO_STATE;
      const cur = merged.get(r.employeeId) ?? {
        state,
        employeeCode: u?.employeeId ?? '',
        name: u?.name ?? '',
        gender: u?.gender ?? null,
        wages: 0,
        pt: 0,
      };
      cur.wages += r.isFinalSettlement
        ? linesOf(r.earnings)
            .filter(
              (l) =>
                ![
                  'GRATUITY',
                  'LEAVE_ENCASHMENT',
                  'REIMBURSEMENT',
                  'BONUS',
                ].includes(l.code),
            )
            .reduce((s, l) => s + (l.amount || 0), 0)
        : r.grossSalary;
      cur.pt += amountOf(r.deductions, SALARY_COMPONENT_CODES.PT);
      merged.set(r.employeeId, cur);
    }
    const members = [...merged.values()].sort(
      (a, b) =>
        a.state.localeCompare(b.state) ||
        a.employeeCode.localeCompare(b.employeeCode),
    );
    return {
      month,
      year,
      monthLabel: `${MONTH_NAMES[month]} ${year}`,
      members,
      ...buildPtReturn(members, month, year),
    };
  }

  // ── Statutory bonus (annual) ────────────────────────────────────────────

  // The annual statutory bonus for every employee with signed-off payroll in a financial year, on the bonus module's
  // configuration in force at the year's end: rate, eligibility ceiling and the calculation base (higher of ₹7,000 and
  // the applicable minimum wage). This is the amount to pay; paying it is a separate supplementary run.
  async statutoryBonus(
    financialYear: string,
    organizationId: string,
    companyId?: string,
  ) {
    const scope = await this.brandingLookup.companyScope(
      organizationId,
      companyId,
    );
    const startYear = Number(financialYear.slice(0, 4));
    const yearEnd = `${startYear + 1}-03-31`;
    const version = await this.scopedPrisma.statutoryConfigVersion.findFirst({
      where: {
        organizationId,
        module: StatutoryModule.BONUS,
        effectiveFrom: { lte: yearEnd },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: yearEnd } }],
      },
      orderBy: { effectiveFrom: 'desc' },
    });
    const c = (version?.config ?? {}) as {
      rate?: number;
      eligibilityCeiling?: number;
      calculationCeiling?: number;
      minimumWage?: number;
    };
    const config = {
      rate: c.rate ?? 8.33,
      eligibilityCeiling: c.eligibilityCeiling ?? 21000,
      calculationCeiling: c.calculationCeiling ?? 7000,
      minimumWage: c.minimumWage,
    };
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        financialYear,
        runSequence: 0,
        ...EXPORTABLE_RUNS,
        ...scope.runWhere,
      },
      select: {
        employeeId: true,
        month: true,
        year: true,
        earnings: true,
        attendanceSummary: true,
      },
    });
    const byEmployee = new Map<string, BonusMonthInput[]>();
    for (const r of runs) {
      const att = (r.attendanceSummary ?? {}) as {
        payableDays?: number;
        totalDaysInMonth?: number;
      };
      const basicDa = linesOf(r.earnings)
        .filter((l) => l.code === 'BASIC' || l.code === 'DA')
        .reduce((sum, l) => sum + (l.amount || 0), 0);
      const list = byEmployee.get(r.employeeId) ?? [];
      list.push({
        month: r.month,
        year: r.year,
        basicDaEarned: basicDa,
        payableDays: att.payableDays ?? 0,
        totalDays:
          att.totalDaysInMonth ??
          new Date(Date.UTC(r.year, r.month, 0)).getUTCDate(),
      });
      byEmployee.set(r.employeeId, list);
    }
    const users = await this.scopedPrisma.user.findMany({
      where: { organizationId, id: { in: [...byEmployee.keys()] } },
      select: { id: true, name: true, employeeId: true },
    });
    const userById = new Map(users.map((u) => [u.id, u]));
    const rows = [...byEmployee.entries()]
      .map(([employeeId, months]) => {
        const u = userById.get(employeeId);
        return {
          employeeId,
          employeeCode: u?.employeeId ?? '',
          name: u?.name ?? '',
          ...computeStatutoryBonus(months, config),
        };
      })
      .sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
    return {
      financialYear,
      config: {
        ...config,
        // Without it the base falls back to ₹7,000, which is below the applicable minimum wage in most states.
        minimumWageMissing: config.minimumWage === undefined,
      },
      rows,
      totals: {
        employees: rows.length,
        eligible: rows.filter((r) => r.eligible).length,
        bonus: rows.reduce((s, r) => s + r.bonus, 0),
      },
    };
  }

  // ── Labour Welfare Fund ─────────────────────────────────────────────────

  // Members with an LWF contribution this month, grouped by work-location state. LWF is deducted only in the
  // months a state's schedule says (e.g. June and December), so most months are empty.
  async lwf(
    month: number,
    year: number,
    organizationId: string,
    companyId?: string,
  ) {
    const scope = await this.brandingLookup.companyScope(
      organizationId,
      companyId,
    );
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        month,
        year,
        ...EXPORTABLE_RUNS,
        ...scope.runWhere,
      },
    });
    const lwfRuns = runs.filter(
      (r) =>
        amountOf(r.deductions, SALARY_COMPONENT_CODES.LWF) > 0 ||
        amountOf(r.employerContributions, 'LWF_EMPLOYER') > 0,
    );
    const ids = [...new Set(lwfRuns.map((r) => r.employeeId))];
    const users = await this.scopedPrisma.user.findMany({
      where: { organizationId, id: { in: ids } },
      select: {
        id: true,
        name: true,
        employeeId: true,
        workLocation: { select: { state: true } },
        department: { select: { workLocation: { select: { state: true } } } },
      },
    });
    const userById = new Map(users.map((u) => [u.id, u]));
    const merged = new Map<
      string,
      {
        state: string;
        employeeCode: string;
        name: string;
        wages: number;
        employee: number;
        employer: number;
      }
    >();
    for (const r of lwfRuns) {
      const u = userById.get(r.employeeId);
      const cur = merged.get(r.employeeId) ?? {
        state: (u && effectiveWorkLocation(u)?.state) || NO_STATE,
        employeeCode: u?.employeeId ?? '',
        name: u?.name ?? '',
        wages: 0,
        employee: 0,
        employer: 0,
      };
      cur.wages += r.grossSalary;
      cur.employee += amountOf(r.deductions, SALARY_COMPONENT_CODES.LWF);
      cur.employer += amountOf(r.employerContributions, 'LWF_EMPLOYER');
      merged.set(r.employeeId, cur);
    }
    const members = [...merged.values()].sort(
      (a, b) =>
        a.state.localeCompare(b.state) ||
        a.employeeCode.localeCompare(b.employeeCode),
    );
    const states = [...new Set(members.map((m) => m.state))].map((state) => {
      const list = members.filter((m) => m.state === state);
      const employee = list.reduce((s, m) => s + m.employee, 0);
      const employer = list.reduce((s, m) => s + m.employer, 0);
      return {
        state,
        employees: list.length,
        employeeContribution: employee,
        employerContribution: employer,
        total: employee + employer,
        dueNote:
          state === 'Maharashtra'
            ? 'Half-yearly: 15 July (period to 30 June) and 15 January (period to 31 December) — confirm with the state.'
            : "Due date follows this state's own LWF schedule — confirm on the state portal.",
      };
    });
    return {
      month,
      year,
      monthLabel: `${MONTH_NAMES[month]} ${year}`,
      members,
      states,
      totals: {
        employees: members.length,
        employeeContribution: members.reduce((s, m) => s + m.employee, 0),
        employerContribution: members.reduce((s, m) => s + m.employer, 0),
      },
      warnings: members.some((m) => m.state === NO_STATE)
        ? [
            'Some employees have no work-location state, so their LWF cannot be placed in a state return.',
          ]
        : [],
    };
  }

  async lwfReport(
    month: number,
    year: number,
    organizationId: string,
    companyId?: string,
  ): Promise<ReportPayload> {
    const r = await this.lwf(month, year, organizationId, companyId);
    return {
      title: `Labour Welfare Fund — Employee-wise (${r.monthLabel})`,
      subtitle:
        r.states
          .map(
            (s) =>
              `${s.state}: employee ${s.employeeContribution} + employer ${s.employerContribution} = ${s.total}`,
          )
          .join(' | ') || 'No LWF contribution this month',
      columns: [
        { header: 'State', key: 'state', width: 18 },
        { header: 'Employee ID', key: 'employeeCode', width: 14 },
        { header: 'Name', key: 'name', width: 24 },
        { header: 'Wages', key: 'wages', width: 14 },
        { header: 'Employee Contribution', key: 'employee', width: 18 },
        { header: 'Employer Contribution', key: 'employer', width: 18 },
      ],
      rows: r.members,
      filename: `lwf_return_${year}_${pad(month)}`,
    };
  }

  async ptMemberReport(
    month: number,
    year: number,
    organizationId: string,
    companyId?: string,
  ): Promise<ReportPayload> {
    const r = await this.pt(month, year, organizationId, companyId);
    return {
      title: `Professional Tax — Employee-wise (${r.monthLabel})`,
      subtitle:
        r.states
          .map(
            (s) =>
              `${s.state}: PT ${s.totalPt}${s.dueDate ? ` (due ${formatDateDisplay(s.dueDate)})` : ''}`,
          )
          .join(' | ') || undefined,
      columns: [
        { header: 'State', key: 'state', width: 18 },
        { header: 'Employee ID', key: 'employeeCode', width: 14 },
        { header: 'Name', key: 'name', width: 24 },
        { header: 'Gender', key: 'gender', width: 10 },
        { header: 'Wages', key: 'wages', width: 14 },
        { header: 'Professional Tax', key: 'pt', width: 16 },
      ],
      rows: r.members.map((m) => ({ ...m, gender: m.gender ?? '-' })),
      filename: `pt_employee_wise_${year}_${pad(month)}`,
    };
  }

  async ptSummaryReport(
    month: number,
    year: number,
    organizationId: string,
    companyId?: string,
  ): Promise<ReportPayload> {
    const r = await this.pt(month, year, organizationId, companyId);
    return {
      title: `Professional Tax Return Summary (${r.monthLabel})`,
      subtitle:
        'Slab-wise head-count and tax per state — the figures a state PT return asks for.',
      columns: [
        { header: 'State', key: 'state', width: 18 },
        { header: 'PT per employee', key: 'amount', width: 16 },
        { header: 'Employees', key: 'employees', width: 12 },
        { header: 'Tax', key: 'tax', width: 14 },
        { header: 'State total wages', key: 'totalWages', width: 18 },
        { header: 'State total PT', key: 'totalPt', width: 16 },
        { header: 'Due date', key: 'dueDate', width: 14 },
      ],
      rows: r.states.flatMap((s) =>
        s.slabs.map((sl, i) => ({
          state: s.state,
          amount: sl.amount,
          employees: sl.employees,
          tax: sl.tax,
          totalWages: i === 0 ? s.totalWages : '',
          totalPt: i === 0 ? s.totalPt : '',
          dueDate:
            i === 0
              ? s.dueDate
                ? formatDateDisplay(s.dueDate)
                : 'per state rules'
              : '',
        })),
      ),
      filename: `pt_return_summary_${year}_${pad(month)}`,
    };
  }
}
